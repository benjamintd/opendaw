//! Fail-closed content-addressed chunk cache (`~/.cache/daw/chunks/<blake3_hex>`).

use crate::error::{CliError, Result};
use crate::fsio::{atomic_write, read_bounded};
use crate::http::{BlobKind, Client, Fail};
use crate::workspace::Config;
use daw_crdt::MAX_CHUNK_BYTES;
use daw_dsp::AssetReader;
use daw_model::limits;
use daw_model::packs::{self, Zone};
use daw_model::{AssetHash, AudioAsset, AudioCodec};
use serde_json::json;
use std::cell::{OnceCell, RefCell};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io::{Cursor, ErrorKind};
use std::path::PathBuf;
use std::rc::Rc;
use symphonia::core::audio::{AudioBufferRef, Signal};
use symphonia::core::codecs::{Decoder, DecoderOptions};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::{FormatOptions, FormatReader};
use symphonia::core::io::MediaSourceStream;
use symphonia::default::codecs::FlacDecoder;
use symphonia::default::formats::FlacReader;

/// Frames per chunk; only an asset's last chunk may be shorter.
pub const ASSET_CHUNK_SAMPLES: u64 = limits::ASSET_CHUNK_SAMPLES as u64;
pub const CACHE_ENV: &str = "DAW_CACHE_DIR";
/// Decoded chunks kept in memory while rendering (at most 768 KB each).
const MEMORY_CHUNKS: usize = 96;

/// One chunk a command is about to read, with the exact size its asset implies.
#[derive(Copy, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct ChunkNeed {
    pub hash: AssetHash,
    pub byte_len: usize,
}

fn chunk_error(code: &str, message: String, hash: AssetHash) -> CliError {
    CliError::chunk(code, message).with_details(json!({ "chunk_hash": hash }))
}

fn frames_in_chunk(asset: &AudioAsset, index: u64) -> u64 {
    let start = index.saturating_mul(ASSET_CHUNK_SAMPLES);
    asset
        .total_samples
        .saturating_sub(start)
        .min(ASSET_CHUNK_SAMPLES)
}

/// Chunks of `asset` covering frames `[start, end)`, clamped to the asset.
pub fn chunk_needs(asset: &AudioAsset, start: u64, end: u64) -> Result<Vec<ChunkNeed>> {
    if asset.codec != AudioCodec::PcmF32Le {
        return Err(chunk_error(
            "unsupported_codec",
            format!(
                "asset {} is not PCM f32; this version cannot decode it",
                asset.hash
            ),
            asset.hash,
        ));
    }
    let end = end.min(asset.total_samples);
    if start >= end {
        return Ok(Vec::new());
    }
    (start / ASSET_CHUNK_SAMPLES..=(end - 1) / ASSET_CHUNK_SAMPLES)
        .map(|i| {
            let hash = usize::try_from(i)
                .ok()
                .and_then(|i| asset.chunk_hashes.get(i))
                .ok_or_else(|| {
                    chunk_error(
                        "chunk_missing",
                        format!("asset {} does not list chunk {i}", asset.hash),
                        asset.hash,
                    )
                })?;
            let frames = frames_in_chunk(asset, i) as usize;
            Ok(ChunkNeed {
                hash: *hash,
                byte_len: frames * usize::from(asset.channels) * 4,
            })
        })
        .collect()
}

/// Verified access to chunks: local cache first, then the server unless offline.
pub struct ChunkStore {
    dir: PathBuf,
    config: Config,
    offline: bool,
    client: OnceCell<Client>,
}

impl ChunkStore {
    pub fn new(config: &Config, offline: bool) -> Result<Self> {
        let root = match std::env::var_os(CACHE_ENV) {
            Some(dir) if !dir.is_empty() => PathBuf::from(dir),
            _ => match std::env::var_os("HOME") {
                Some(home) if !home.is_empty() => PathBuf::from(home).join(".cache/daw"),
                _ => {
                    return Err(CliError::runtime(
                        "no_cache_dir",
                        format!("set HOME or {CACHE_ENV} to locate the audio cache"),
                    ));
                }
            },
        };
        Ok(Self {
            dir: root.join("chunks"),
            config: config.clone(),
            offline,
            client: OnceCell::new(),
        })
    }

    fn path(&self, hash: AssetHash) -> PathBuf {
        self.dir.join(hash.to_string())
    }

    fn client(&self) -> Result<&Client> {
        if self.client.get().is_none() {
            let _ = self.client.set(Client::new(&self.config)?);
        }
        self.client
            .get()
            .ok_or_else(|| CliError::runtime("internal", "HTTP client is unavailable"))
    }

    pub fn insert(&self, hash: AssetHash, bytes: &[u8]) -> Result<()> {
        atomic_write(&self.path(hash), bytes)
    }

    /// Reads a cached chunk. `Ok(None)` if absent, `Err` (exit 4) if it is corrupt.
    pub fn cached(&self, need: ChunkNeed) -> Result<Option<Vec<u8>>> {
        let corrupt = |why: &str| {
            chunk_error(
                "chunk_corrupt",
                format!("audio chunk {} is corrupt: {why}", need.hash),
                need.hash,
            )
        };
        let bytes = match read_bounded(&self.path(need.hash), MAX_CHUNK_BYTES as u64) {
            Ok(Some(bytes)) => bytes,
            Ok(None) => return Ok(None),
            Err(e) if e.code == "file_too_large" => return Err(corrupt("too large")),
            Err(e) => return Err(e),
        };
        verify(&bytes, need).map_err(corrupt)?;
        Ok(Some(bytes))
    }

    /// Makes every chunk available and valid locally. Returns how many were downloaded.
    pub fn ensure(&self, needs: impl IntoIterator<Item = ChunkNeed>) -> Result<usize> {
        self.ensure_kind(BlobKind::Chunk, needs)
    }

    fn ensure_kind(
        &self,
        kind: BlobKind,
        needs: impl IntoIterator<Item = ChunkNeed>,
    ) -> Result<usize> {
        let needs: BTreeSet<ChunkNeed> = needs.into_iter().collect();
        let mut downloaded = 0;
        for need in needs {
            match self.cached(need) {
                Ok(Some(_)) => continue,
                // A damaged cache entry is replaced from the server when possible.
                Err(e) if self.offline || e.code != "chunk_corrupt" => return Err(e),
                Ok(None) if self.offline => {
                    return Err(chunk_error(
                        "chunk_missing",
                        format!(
                            "audio chunk {} is not cached and --offline is set",
                            need.hash
                        ),
                        need.hash,
                    ));
                }
                _ => {}
            }
            let bytes = match self.client()?.get_blob(kind, need.hash) {
                Ok(bytes) => bytes,
                Err(Fail::Api(e)) if e.status == 404 => {
                    return Err(chunk_error(
                        "chunk_missing",
                        format!("audio chunk {} does not exist on the server", need.hash),
                        need.hash,
                    ));
                }
                Err(e) => return Err(e.into()),
            };
            verify(&bytes, need).map_err(|why| {
                chunk_error(
                    "chunk_corrupt",
                    format!("the server sent a corrupt audio chunk {}: {why}", need.hash),
                    need.hash,
                )
            })?;
            self.insert(need.hash, &bytes)?;
            downloaded += 1;
        }
        Ok(downloaded)
    }
}

/// Interleaved stereo frames of a zone.
type ZoneFrames = Rc<Vec<[i16; 2]>>;

fn load_zone(store: &ChunkStore, zone: &Zone) -> Result<ZoneFrames> {
    let need = ChunkNeed {
        hash: zone.flac_hash,
        byte_len: zone.flac_bytes as usize,
    };
    store.ensure_kind(BlobKind::Pack, [need])?;
    let fail = |why: &str| {
        chunk_error(
            "chunk_corrupt",
            format!("sample {}: {why}", need.hash),
            need.hash,
        )
    };
    let flac = store.cached(need)?.ok_or_else(|| fail("is not cached"))?;
    let frames = decode_flac16(flac).map_err(|e| fail(&e))?;
    if frames.len() != zone.frames as usize {
        return Err(fail("has the wrong length"));
    }
    Ok(Rc::new(frames))
}

/// Decodes 16-bit stereo FLAC without going through floats, so it is exact.
fn decode_flac16(bytes: Vec<u8>) -> std::result::Result<Vec<[i16; 2]>, String> {
    let stream = MediaSourceStream::new(Box::new(Cursor::new(bytes)), Default::default());
    let text = |e: SymphoniaError| e.to_string();
    let mut format = FlacReader::try_new(stream, &FormatOptions::default()).map_err(text)?;
    let params = &format.default_track().ok_or("no audio track")?.codec_params;
    let mut decoder = FlacDecoder::try_new(params, &DecoderOptions::default()).map_err(text)?;
    let mut out = Vec::new();
    loop {
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            Err(SymphoniaError::IoError(e)) if e.kind() == ErrorKind::UnexpectedEof => {
                return Ok(out);
            }
            Err(e) => return Err(text(e)),
        };
        let AudioBufferRef::S32(buffer) = decoder.decode(&packet).map_err(text)? else {
            return Err("unexpected sample format".into());
        };
        if buffer.spec().channels.count() != 2 {
            return Err("not stereo".into());
        }
        // The decoder aligns samples to the top of 32 bits.
        let frames = buffer.chan(0).iter().zip(buffer.chan(1));
        out.extend(frames.map(|(l, r)| [(l >> 16) as i16, (r >> 16) as i16]));
    }
}

fn verify(bytes: &[u8], need: ChunkNeed) -> std::result::Result<(), &'static str> {
    if *blake3::hash(bytes).as_bytes() != need.hash.0 {
        return Err("BLAKE3 mismatch");
    }
    if bytes.len() != need.byte_len {
        return Err("size does not match its asset");
    }
    Ok(())
}

type Decoded = Rc<Vec<f32>>;

#[derive(Default)]
struct Memory {
    chunks: BTreeMap<AssetHash, Decoded>,
    order: VecDeque<AssetHash>,
    zones: BTreeMap<(usize, usize), ZoneFrames>,
    fault: Option<CliError>,
}

/// `AssetReader` over verified cached chunks. The trait cannot report failures, so the first
/// one is kept for `finish`, which must be checked before using the rendered audio.
pub struct ChunkReader<'a> {
    store: &'a ChunkStore,
    assets: &'a BTreeMap<AssetHash, AudioAsset>,
    memory: RefCell<Memory>,
}

impl<'a> ChunkReader<'a> {
    pub fn new(store: &'a ChunkStore, assets: &'a BTreeMap<AssetHash, AudioAsset>) -> Self {
        Self {
            store,
            assets,
            memory: RefCell::default(),
        }
    }

    pub fn finish(self) -> Result<()> {
        match self.memory.into_inner().fault {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }

    fn chunk(&self, need: ChunkNeed) -> Result<Decoded> {
        if let Some(hit) = self.memory.borrow().chunks.get(&need.hash) {
            return Ok(Rc::clone(hit));
        }
        let bytes = self.store.cached(need)?.ok_or_else(|| {
            chunk_error(
                "chunk_missing",
                format!("audio chunk {} is not cached", need.hash),
                need.hash,
            )
        })?;
        let samples: Decoded = Rc::new(
            bytes
                .chunks_exact(4)
                .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
                .collect(),
        );
        let mut memory = self.memory.borrow_mut();
        if memory.order.len() >= MEMORY_CHUNKS
            && let Some(old) = memory.order.pop_front()
        {
            memory.chunks.remove(&old);
        }
        memory.order.push_back(need.hash);
        memory.chunks.insert(need.hash, Rc::clone(&samples));
        Ok(samples)
    }

    fn read(&self, hash: AssetHash, start: u64, l: &mut [f32], r: &mut [f32]) -> Result<usize> {
        let asset = self.assets.get(&hash).ok_or_else(|| {
            chunk_error("asset_missing", format!("asset {hash} is unknown"), hash)
        })?;
        let total = asset
            .total_samples
            .saturating_sub(start)
            .min(l.len() as u64) as usize;
        let mut done = 0;
        while done < total {
            let at = start + done as u64;
            let need = chunk_needs(asset, at, at + 1)?;
            let need = *need.first().ok_or_else(|| {
                chunk_error("asset_missing", format!("asset {hash} ends early"), hash)
            })?;
            let samples = self.chunk(need)?;
            let frames = samples.len() / usize::from(asset.channels.max(1));
            let offset = (at % ASSET_CHUNK_SAMPLES) as usize;
            let n = (total - done).min(frames.saturating_sub(offset));
            if n == 0 {
                return Err(chunk_error(
                    "chunk_corrupt",
                    format!("chunk {} is short", need.hash),
                    hash,
                ));
            }
            l[done..done + n].copy_from_slice(&samples[offset..offset + n]);
            if asset.channels == 2 {
                let right = frames + offset;
                r[done..done + n].copy_from_slice(&samples[right..right + n]);
            } else {
                r[done..done + n].copy_from_slice(&samples[offset..offset + n]);
            }
            done += n;
        }
        Ok(total)
    }
}

impl AssetReader for ChunkReader<'_> {
    fn read_samples(&self, hash: AssetHash, start: u64, l: &mut [f32], r: &mut [f32]) -> usize {
        match self.read(hash, start, l, r) {
            Ok(n) => n,
            Err(e) => {
                self.memory.borrow_mut().fault.get_or_insert(e);
                0
            }
        }
    }
    /// Zones are fetched when the first note needs them, so a render only downloads its own.
    fn read_pack(&self, pack: usize, zone: usize, start: usize, out: &mut [[i16; 2]]) -> bool {
        let cached = self.memory.borrow().zones.get(&(pack, zone)).cloned();
        let frames = match cached {
            Some(frames) => frames,
            None => match load_zone(
                self.store,
                &packs::pack(pack).expect("a known pack").zones[zone],
            ) {
                Ok(frames) => {
                    let mut memory = self.memory.borrow_mut();
                    memory.zones.insert((pack, zone), Rc::clone(&frames));
                    frames
                }
                Err(e) => {
                    self.memory.borrow_mut().fault.get_or_insert(e);
                    return false;
                }
            },
        };
        out.copy_from_slice(&frames[start..start + out.len()]);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::decode_flac16;

    const FLAC: &[u8] = include_bytes!("../../../web/src/audio/testing/fixtures/stereo16.flac");

    /// The same file and samples as the browser's decoder test.
    #[test]
    fn pack_decoding_is_exact() {
        let frames = decode_flac16(FLAC.to_vec()).unwrap();
        assert_eq!(frames.len(), 9_001);
        assert_eq!(frames[0], [0, 0]);
        assert_eq!(frames[1_500], [1234, -1234]);
        assert_eq!(frames[5_000], [-32768, 32767]);
        assert_eq!(frames[5_001], [32767, -32768]);
        assert_eq!(frames[9_000], [600 - 350, 0 - 450]);
        assert!(decode_flac16(vec![0; 64]).is_err());
    }
}
