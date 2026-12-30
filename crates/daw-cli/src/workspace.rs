//! On-disk workspace: `.daw/` state files, TOML files and discovery (ADR 0005 §2.1).

use crate::diff::{self, Plan};
use crate::error::{CliError, Result};
use crate::fsio::{Lock, atomic_write, read_bounded};
use crate::group::PendingGroup;
use crate::project::{Files, SONG_FILE, project};
use daw_crdt::{BatchAck, ChangeBatch, CrdtStore, Hlc, HlcClock, compute_asset_hash};
use daw_model::{ActorId, AudioAsset, validate_audio_asset};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

pub const DEFAULT_TOKEN_ENV: &str = "DAW_AGENT_TOKEN";
const MAX_TOML_BYTES: u64 = 32 << 20;
const MAX_STATE_BYTES: u64 = 512 << 20;
const MAX_TOML_FILES: usize = 4_096;
const PROJECTED_DIRS: [&str; 2] = ["tracks", "automation"];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Config {
    pub server_url: String,
    pub song_id: String,
    /// Name of the environment variable holding the token, never the token itself.
    pub token_env: String,
}

/// `.daw/store.json`. The R2 `asset_token` is deliberately not persisted: it is a credential.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoreFile {
    pub last_seen_seq: u64,
    pub assigned_actor_id: ActorId,
    pub clock_offset_ms: i64,
    pub hlc_last_wall_ms: u64,
    pub hlc_last_counter: u16,
    /// Sent but never acknowledged; resent with the same `batch_id` by the next push.
    #[serde(default)]
    pub pending_push: Option<ChangeBatch>,
    /// What comes after `pending_push`, if a big push was split.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_group: Option<PendingGroup>,
    pub crdt_store: CrdtStore,
}

impl StoreFile {
    /// Local clock corrected by the last known server offset.
    pub fn now_ms(&self) -> u64 {
        crate::fsio::local_now_ms().saturating_add_signed(self.clock_offset_ms)
    }

    pub fn set_server_now(&mut self, server_now_ms: u64) {
        let local = crate::fsio::local_now_ms() as i64;
        self.clock_offset_ms = i64::try_from(server_now_ms).unwrap_or(local) - local;
    }

    pub fn clock(&self) -> HlcClock {
        HlcClock::from_last(
            self.assigned_actor_id,
            self.hlc_last_wall_ms,
            self.hlc_last_counter,
        )
    }

    pub fn save_clock(&mut self, clock: &HlcClock) {
        (self.hlc_last_wall_ms, self.hlc_last_counter) = clock.last_stamp();
    }

    /// Mints the next HLC for this actor.
    pub fn tick(&mut self) -> Result<Hlc> {
        let mut clock = self.clock();
        let now = self.now_ms();
        let hlc = clock
            .tick(now)
            // The counter is exhausted within one millisecond: borrow the next one.
            .or_else(|_| clock.tick(clock.last_wall_ms().max(now) + 1))
            .map_err(|e| CliError::runtime("clock", e.to_string()))?;
        self.save_clock(&clock);
        Ok(hlc)
    }

    /// Cursor rule for acks (ADR 0002 §2.5.B.3).
    pub fn advance_from_ack(&mut self, ack: &BatchAck) {
        if ack.applied_count > 0 && Some(ack.server_seq) == self.last_seen_seq.checked_add(1) {
            self.last_seen_seq = ack.server_seq;
        }
    }
}

#[derive(Debug)]
pub struct Workspace {
    pub root: PathBuf,
    pub config: Config,
    pub store: StoreFile,
    pub staged: Vec<AudioAsset>,
    pub files: Files,
}

pub fn daw_dir(root: &Path) -> PathBuf {
    root.join(".daw")
}

/// Walks up from `start` to the nearest directory with `.daw/config.json`.
pub fn discover(start: &Path) -> Option<PathBuf> {
    start
        .ancestors()
        .find(|dir| daw_dir(dir).join("config.json").is_file())
        .map(Path::to_path_buf)
}

pub fn require_root(start: &Path) -> Result<PathBuf> {
    discover(start).ok_or_else(|| {
        CliError::invalid(
            "not_a_workspace",
            "no .daw workspace here or above; run `daw pull <song_id> --server <url>` first",
        )
    })
}

fn read_json<T: DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    let Some(bytes) = read_bounded(path, MAX_STATE_BYTES)? else {
        return Ok(None);
    };
    serde_json::from_slice(&bytes).map(Some).map_err(|e| {
        CliError::invalid(
            "corrupt_state",
            format!(
                "{} is corrupt ({e}); run `daw pull --force`, which discards local edits",
                path.display()
            ),
        )
    })
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    let mut bytes = serde_json::to_vec(value)
        .map_err(|e| CliError::runtime("serialize", format!("{}: {e}", path.display())))?;
    bytes.push(b'\n');
    atomic_write(path, &bytes)
}

/// Reads song.toml, tracks/*.toml and automation/*.toml.
pub fn read_files(root: &Path) -> Result<Files> {
    let mut paths = vec![SONG_FILE.to_string()];
    for dir in PROJECTED_DIRS {
        let full = root.join(dir);
        let entries = match fs::read_dir(&full) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(CliError::io(&format!("cannot list {}", full.display()), &e)),
        };
        for entry in entries {
            let entry =
                entry.map_err(|e| CliError::io(&format!("cannot list {}", full.display()), &e))?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if name.ends_with(".toml") && !name.starts_with('.') && entry.path().is_file() {
                paths.push(format!("{dir}/{name}"));
            }
        }
        if paths.len() > MAX_TOML_FILES {
            return Err(CliError::invalid(
                "too_many_files",
                format!("more than {MAX_TOML_FILES} TOML files"),
            ));
        }
    }
    let mut files = Files::new();
    for path in paths {
        if let Some(bytes) = read_bounded(&root.join(&path), MAX_TOML_BYTES)? {
            let text = String::from_utf8(bytes).map_err(|_| {
                CliError::invalid("invalid_toml", format!("{path}: not valid UTF-8"))
            })?;
            files.insert(path, text);
        }
    }
    Ok(files)
}

/// Makes the TOML tree equal to `wanted`, touching only files that differ.
pub fn write_files(root: &Path, wanted: &Files) -> Result<()> {
    let current = existing_paths(root)?;
    for (path, text) in wanted {
        let full = root.join(path);
        let same = fs::read(&full).is_ok_and(|bytes| bytes == text.as_bytes());
        if !same {
            atomic_write(&full, text.as_bytes())?;
        }
    }
    // Case-insensitive filesystems may list a wanted file under another spelling.
    let keep: Vec<String> = wanted.keys().map(|p| p.to_lowercase()).collect();
    for path in current {
        if !keep.contains(&path.to_lowercase()) {
            let full = root.join(&path);
            fs::remove_file(&full)
                .map_err(|e| CliError::io(&format!("cannot remove {}", full.display()), &e))?;
        }
    }
    Ok(())
}

fn existing_paths(root: &Path) -> Result<Vec<String>> {
    let mut out = Vec::new();
    for dir in PROJECTED_DIRS {
        let Ok(entries) = fs::read_dir(root.join(dir)) else {
            continue;
        };
        for name in entries
            .flatten()
            .filter_map(|e| e.file_name().into_string().ok())
        {
            if name.ends_with(".toml") && !name.starts_with('.') {
                out.push(format!("{dir}/{name}"));
            }
        }
    }
    Ok(out)
}

impl Workspace {
    pub fn lock(root: &Path, exclusive: bool) -> Result<Lock> {
        Lock::acquire(&daw_dir(root).join("lock"), exclusive)
    }

    /// A workspace that has never synced.
    pub fn empty(root: &Path, config: Config) -> Self {
        Self {
            root: root.to_path_buf(),
            config,
            store: StoreFile::default(),
            staged: Vec::new(),
            files: Files::new(),
        }
    }

    pub fn load_config(root: &Path) -> Result<Config> {
        read_json(&daw_dir(root).join("config.json"))?.ok_or_else(|| {
            CliError::invalid("corrupt_state", ".daw/config.json is missing; pull again")
        })
    }

    /// Loads everything except the TOML files.
    pub fn load_state(root: &Path) -> Result<Self> {
        let dir = daw_dir(root);
        let config = Self::load_config(root)?;
        let store = read_json(&dir.join("store.json"))?.ok_or_else(|| {
            CliError::invalid(
                "corrupt_state",
                ".daw/store.json is missing; run `daw pull --force`",
            )
        })?;
        let staged: Vec<AudioAsset> =
            read_json(&dir.join("staged_assets.json"))?.unwrap_or_default();
        for a in &staged {
            if validate_audio_asset(a).is_err() || compute_asset_hash(a) != a.hash {
                return Err(CliError::invalid(
                    "corrupt_state",
                    ".daw/staged_assets.json holds an invalid asset; delete it and import again",
                ));
            }
        }
        Ok(Self {
            root: root.to_path_buf(),
            config,
            store,
            staged,
            files: Files::new(),
        })
    }

    pub fn load(root: &Path) -> Result<Self> {
        let mut ws = Self::load_state(root)?;
        ws.files = read_files(root)?;
        Ok(ws)
    }

    pub fn plan(&self) -> Result<Plan> {
        diff::plan(&self.store.crdt_store, &self.staged, &self.files)
    }

    pub fn save_config(&self) -> Result<()> {
        write_json(&daw_dir(&self.root).join("config.json"), &self.config)
    }

    pub fn save_store(&self) -> Result<()> {
        write_json(&daw_dir(&self.root).join("store.json"), &self.store)
    }

    pub fn save_staged(&self) -> Result<()> {
        write_json(
            &daw_dir(&self.root).join("staged_assets.json"),
            &self.staged,
        )
    }

    /// Rewrites the TOML tree from a full state.
    pub fn write_projection(&mut self, state: &daw_model::SongState) -> Result<()> {
        let files = project(state);
        write_files(&self.root, &files)?;
        self.files = files;
        Ok(())
    }

    /// Turns `writes` on top of the current edits into new TOML files.
    ///
    /// Validates everything (including `max_writes`) before touching the disk.
    pub fn apply_local_edit(
        &mut self,
        plan: &Plan,
        writes: &[diff::Write],
        new_asset: Option<AudioAsset>,
        max_writes: usize,
    ) -> Result<Plan> {
        let mut store = plan.desired_store.clone();
        let mut staged = self.staged.clone();
        if let Some(asset) = new_asset {
            store.assets.entry(asset.hash).or_insert(asset.clone());
            if !staged.iter().any(|a| a.hash == asset.hash) {
                staged.push(asset);
            }
        }
        diff::apply_speculative(&mut store, writes);
        let (state, _) = daw_crdt::materialize(&store);
        let files = project(&state);
        let next = diff::plan(&self.store.crdt_store, &staged, &files)?;
        if next.writes.len() > max_writes {
            return Err(crate::sync::too_many_writes(next.writes.len(), max_writes));
        }
        if staged != self.staged {
            self.staged = staged;
            self.save_staged()?;
        }
        write_files(&self.root, &files)?;
        self.files = files;
        Ok(next)
    }
}
