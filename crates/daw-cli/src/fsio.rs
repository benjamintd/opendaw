//! Atomic writes, bounded reads, the workspace advisory lock and UUIDv7 minting.

use crate::error::{CliError, Result};
use daw_model::EntityId;
use std::fs::{self, File, TryLockError};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU16, AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const LOCK_TIMEOUT: Duration = Duration::from_secs(60);
const LOCK_POLL: Duration = Duration::from_millis(25);

/// Writes `bytes` to a sibling temp file and renames it over `path`.
pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let fail = |e: std::io::Error| CliError::io(&format!("cannot write {}", path.display()), &e);
    let dir = path.parent().unwrap_or(Path::new("."));
    fs::create_dir_all(dir).map_err(fail)?;
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp = dir.join(format!(".{name}.{}.{n}.tmp", std::process::id()));
    let written = File::create(&tmp).and_then(|mut f| {
        f.write_all(bytes)?;
        f.sync_all()?;
        fs::rename(&tmp, path)
    });
    written.map_err(|e| {
        let _ = fs::remove_file(&tmp);
        fail(e)
    })
}

/// Reads at most `max_bytes`. `Ok(None)` when the file does not exist.
pub fn read_bounded(path: &Path, max_bytes: u64) -> Result<Option<Vec<u8>>> {
    let fail = |e: std::io::Error| CliError::io(&format!("cannot read {}", path.display()), &e);
    let file = match File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(fail(e)),
    };
    let mut bytes = Vec::new();
    file.take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(fail)?;
    if bytes.len() as u64 > max_bytes {
        return Err(CliError::invalid(
            "file_too_large",
            format!("{} exceeds {max_bytes} bytes", path.display()),
        ));
    }
    Ok(Some(bytes))
}

/// OS advisory lock, released on drop.
#[derive(Debug)]
pub struct Lock {
    _file: File,
}

impl Lock {
    pub fn acquire(path: &Path, exclusive: bool) -> Result<Self> {
        let fail = |e: std::io::Error| CliError::io(&format!("cannot lock {}", path.display()), &e);
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir).map_err(fail)?;
        }
        let file = File::options()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(path)
            .map_err(fail)?;
        let deadline = Instant::now() + LOCK_TIMEOUT;
        loop {
            let attempt = if exclusive {
                file.try_lock()
            } else {
                file.try_lock_shared()
            };
            match attempt {
                Ok(()) => return Ok(Self { _file: file }),
                Err(TryLockError::Error(e)) => return Err(fail(e)),
                Err(TryLockError::WouldBlock) if Instant::now() >= deadline => {
                    return Err(CliError::runtime(
                        "workspace_locked",
                        "another `daw` command has held the workspace lock for 60 s",
                    ));
                }
                Err(TryLockError::WouldBlock) => std::thread::sleep(LOCK_POLL),
            }
        }
    }
}

pub fn local_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// Mints a UUIDv7; ids minted by one process in the same millisecond stay ordered.
pub fn new_id() -> Result<EntityId> {
    static SEQUENCE: AtomicU16 = AtomicU16::new(0);
    let mut b = [0u8; 16];
    getrandom::fill(&mut b[8..])
        .map_err(|e| CliError::runtime("random_source", format!("no system randomness: {e}")))?;
    b[..6].copy_from_slice(&local_now_ms().to_be_bytes()[2..]);
    let seq = SEQUENCE.fetch_add(1, Ordering::Relaxed) & 0x0fff;
    b[6..8].copy_from_slice(&(0x7000 | seq).to_be_bytes());
    b[8] = (b[8] & 0x3f) | 0x80;
    Ok(EntityId(b))
}
