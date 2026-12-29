//! Lazy-loaded streaming offline audio export WASM module (PRD 0011 Phase 1).
//!
//! Runs inside a dedicated Web Worker: decodes a `.dgrf` graph, steps `daw-dsp::OfflineSession`
//! incrementally with `O(1)` memory, streams `daw-analysis` LUFS & 4× True Peak metering
//! (without `rustfft`), and encodes bit-exact WAV 16-bit TPDF / 24-bit / 32-bit float chunks.

use daw_analysis::{LufsMeter, TruePeakMeter};
use daw_dsp::{
    AssetReader, EngineConfig, OfflineSession, Sha256, TrackTap, WavEncoding, WavStreamEncoder,
    sha256_hex,
};
use daw_graph::{CompiledGraph, decode_graph_into};
use daw_model::limits::{ASSET_CHUNK_SAMPLES, CANONICAL_SAMPLE_RATE_HZ};
use daw_model::packs::SAMPLE_PACKS;
use daw_model::{AssetHash, EntityId};
use std::cell::Cell;
use std::collections::BTreeMap;
use std::str::FromStr;
use wasm_bindgen::prelude::*;

struct AssetChunkStore {
    channels: usize,
    total_samples: u64,
    chunks: BTreeMap<u32, Vec<f32>>,
}

#[derive(Default)]
struct MemoryAssetReader {
    assets: BTreeMap<AssetHash, AssetChunkStore>,
    /// Decoded recordings of sample packs, as interleaved stereo, by pack and zone.
    zones: BTreeMap<(usize, usize), Vec<i16>>,
    /// A note asked for a recording that was not loaded, so the render is wrong.
    missing_zone: Cell<bool>,
    /// The same for a clip or a drum pad and its audio.
    missing_chunk: Cell<bool>,
}

impl MemoryAssetReader {
    fn register_asset(&mut self, hash: AssetHash, channels: usize, total_samples: u64) {
        self.assets.entry(hash).or_insert_with(|| AssetChunkStore {
            channels,
            total_samples,
            chunks: BTreeMap::new(),
        });
    }

    fn load_chunk(
        &mut self,
        asset_hash: AssetHash,
        chunk_index: u32,
        expected_chunk_hash: Option<AssetHash>,
        pcm_f32_le_bytes: &[u8],
    ) -> Result<(), String> {
        let store = self
            .assets
            .get_mut(&asset_hash)
            .ok_or_else(|| "asset descriptor not registered".to_string())?;
        let chunk_samples = u64::from(ASSET_CHUNK_SAMPLES);
        let chunk_start = u64::from(chunk_index) * chunk_samples;
        if chunk_start >= store.total_samples {
            return Err("chunk index past asset end".to_string());
        }
        let expected_frames = (store.total_samples - chunk_start).min(chunk_samples) as usize;
        let expected_bytes = expected_frames
            .checked_mul(store.channels)
            .and_then(|n| n.checked_mul(4))
            .ok_or_else(|| "chunk byte size overflow".to_string())?;
        if pcm_f32_le_bytes.len() != expected_bytes {
            return Err(format!(
                "chunk byte length mismatch: expected {expected_bytes}, got {}",
                pcm_f32_le_bytes.len()
            ));
        }
        if let Some(expected_hash) = expected_chunk_hash {
            let actual = AssetHash::from_bytes(*blake3::hash(pcm_f32_le_bytes).as_bytes());
            if actual != expected_hash {
                return Err("chunk BLAKE3 mismatch".to_string());
            }
        }
        let mut samples = Vec::with_capacity(expected_frames * store.channels);
        for word in pcm_f32_le_bytes.chunks_exact(4) {
            samples.push(f32::from_le_bytes([word[0], word[1], word[2], word[3]]));
        }
        store.chunks.insert(chunk_index, samples);
        Ok(())
    }
}

impl AssetReader for MemoryAssetReader {
    fn read_samples(
        &self,
        asset_hash: AssetHash,
        start_sample: u64,
        left: &mut [f32],
        right: &mut [f32],
    ) -> usize {
        let Some(store) = self.assets.get(&asset_hash) else {
            self.missing_chunk.set(true);
            return 0;
        };
        if start_sample >= store.total_samples {
            return 0;
        }
        let want = left
            .len()
            .min(right.len())
            .min((store.total_samples - start_sample) as usize);
        let mut written = 0usize;
        let chunk_samples = u64::from(ASSET_CHUNK_SAMPLES);
        while written < want {
            let pos = start_sample + (written as u64);
            let chunk_idx = (pos / chunk_samples) as u32;
            let in_chunk = (pos % chunk_samples) as usize;
            let Some(pcm) = store.chunks.get(&chunk_idx) else {
                self.missing_chunk.set(true);
                break;
            };
            let chunk_frames = pcm.len() / store.channels;
            if in_chunk >= chunk_frames {
                break;
            }
            let take = (want - written).min(chunk_frames - in_chunk);
            if store.channels == 1 {
                for i in 0..take {
                    let s = pcm[in_chunk + i];
                    left[written + i] = s;
                    right[written + i] = s;
                }
            } else {
                // Planar: all of the left channel, then the right.
                let (l, r) = pcm.split_at(chunk_frames);
                left[written..written + take].copy_from_slice(&l[in_chunk..in_chunk + take]);
                right[written..written + take].copy_from_slice(&r[in_chunk..in_chunk + take]);
            }
            written += take;
        }
        written
    }

    fn read_pack(&self, pack: usize, zone: usize, start: usize, out: &mut [[i16; 2]]) -> bool {
        let Some(pcm) = self.zones.get(&(pack, zone)) else {
            self.missing_zone.set(true);
            return false;
        };
        let samples = &pcm[start * 2..(start + out.len()) * 2];
        out.as_flattened_mut().copy_from_slice(samples);
        true
    }
}

/// Core pure-Rust streaming exporter (shared by WASM bindings and native parity tests).
pub struct OfflineExporter {
    session: OfflineSession,
    reader: MemoryAssetReader,
    encoder: WavStreamEncoder,
    lufs: LufsMeter,
    true_peak: TruePeakMeter,
    sha_left: Sha256,
    sha_right: Sha256,
    selected_track: Option<EntityId>,
}

pub struct StepOutput {
    pub wav_bytes: Vec<u8>,
    pub done: bool,
    pub frames_emitted: u64,
    pub total_requested: u64,
    pub nan_guard_faults: u32,
}

pub struct ExportMetricsData {
    pub integrated_lufs: Option<f32>,
    pub true_peak_dbtp: Option<f32>,
    pub nan_guard_faults: u32,
    pub pcm_sha256_hex: String,
}

struct SelectedTrackTap<'a> {
    target_id: EntityId,
    encoder: &'a mut WavStreamEncoder,
    lufs: &'a mut LufsMeter,
    true_peak: &'a mut TruePeakMeter,
    sha_left: &'a mut Sha256,
    sha_right: &'a mut Sha256,
    out_bytes: &'a mut Vec<u8>,
}

impl TrackTap for SelectedTrackTap<'_> {
    fn on_track_samples(&mut self, track_id: EntityId, left: &[f32], right: &[f32]) {
        if track_id != self.target_id {
            return;
        }
        self.lufs.push(left, right);
        self.true_peak.push(left, right);
        hash_samples(self.sha_left, left);
        hash_samples(self.sha_right, right);
        self.encoder.encode_chunk(left, right, self.out_bytes);
    }
}

fn hash_samples(hasher: &mut Sha256, samples: &[f32]) {
    for &s in samples {
        let canonical = if s == 0.0 { 0.0f32 } else { s };
        hasher.update(&canonical.to_le_bytes());
    }
}

pub fn parse_wav_encoding(format: &str) -> Result<WavEncoding, String> {
    match format {
        "wav16" => Ok(WavEncoding::Wav16Tpdf),
        "wav24" => Ok(WavEncoding::Wav24),
        "wavf32" => Ok(WavEncoding::WavF32),
        other => Err(format!("unsupported export format: {other}")),
    }
}

impl OfflineExporter {
    pub fn from_graph_bytes(
        graph_bytes: &[u8],
        start_sample: u64,
        end_sample: u64,
        encoding: WavEncoding,
        selected_track: Option<EntityId>,
    ) -> Result<Self, String> {
        let mut graph = CompiledGraph::new_boxed();
        decode_graph_into(graph_bytes, &mut graph).map_err(|e| format!("bad graph: {e}"))?;
        Ok(Self::from_graph(
            &graph,
            start_sample,
            end_sample,
            encoding,
            selected_track,
        ))
    }

    pub fn from_graph(
        graph: &CompiledGraph,
        start_sample: u64,
        end_sample: u64,
        encoding: WavEncoding,
        selected_track: Option<EntityId>,
    ) -> Self {
        let config = EngineConfig {
            debug_assert_finite: false,
        };
        Self {
            session: OfflineSession::new(graph, start_sample, end_sample, config),
            reader: MemoryAssetReader::default(),
            encoder: WavStreamEncoder::new(encoding, CANONICAL_SAMPLE_RATE_HZ),
            lufs: LufsMeter::new(),
            true_peak: TruePeakMeter::new(),
            sha_left: Sha256::new(),
            sha_right: Sha256::new(),
            selected_track,
        }
    }

    pub fn register_asset(
        &mut self,
        asset_hash: AssetHash,
        channels: usize,
        total_samples: u64,
    ) -> Result<(), String> {
        if channels != 1 && channels != 2 {
            return Err(format!("unsupported channel count: {channels}"));
        }
        self.reader
            .register_asset(asset_hash, channels, total_samples);
        Ok(())
    }

    pub fn load_chunk(
        &mut self,
        asset_hash: AssetHash,
        chunk_index: u32,
        expected_chunk_hash: Option<AssetHash>,
        pcm_f32_le_bytes: &[u8],
    ) -> Result<(), String> {
        self.reader.load_chunk(
            asset_hash,
            chunk_index,
            expected_chunk_hash,
            pcm_f32_le_bytes,
        )
    }

    /// Frees a chunk that no clip plays any more, or not for a while.
    pub fn drop_chunk(&mut self, asset_hash: AssetHash, chunk_index: u32) {
        if let Some(store) = self.reader.assets.get_mut(&asset_hash) {
            store.chunks.remove(&chunk_index);
        }
    }

    /// True once a clip or a drum pad played audio that was not loaded, which sounds as silence. Always false
    /// for a single track, as the audio of the other tracks is not needed then.
    pub fn is_missing_chunk(&self) -> bool {
        self.selected_track.is_none() && self.reader.missing_chunk.get()
    }

    /// One recording of a sample pack, decoded to interleaved 16-bit stereo.
    pub fn load_zone(&mut self, pack: usize, zone: usize, pcm: Vec<i16>) -> Result<(), String> {
        let frames = SAMPLE_PACKS
            .get(pack)
            .and_then(|p| p.zones.get(zone))
            .ok_or_else(|| "no such recording".to_string())?
            .frames;
        if pcm.len() != frames as usize * 2 {
            return Err(format!("expected {frames} frames, got {}", pcm.len() / 2));
        }
        self.reader.zones.insert((pack, zone), pcm);
        Ok(())
    }

    /// True once a note needed a recording that [`Self::load_zone`] did not get.
    pub fn is_missing_zone(&self) -> bool {
        self.reader.missing_zone.get()
    }

    pub fn wav_header(&self) -> [u8; 44] {
        self.encoder.header_bytes(self.session.total_requested())
    }

    pub fn step(&mut self, max_quanta: usize) -> StepOutput {
        let mut out_bytes = Vec::new();
        let res = if let Some(target_id) = self.selected_track {
            let mut tap = SelectedTrackTap {
                target_id,
                encoder: &mut self.encoder,
                lufs: &mut self.lufs,
                true_peak: &mut self.true_peak,
                sha_left: &mut self.sha_left,
                sha_right: &mut self.sha_right,
                out_bytes: &mut out_bytes,
            };
            let mut noop = |_l: &[f32], _r: &[f32]| {};
            self.session
                .step(max_quanta, &self.reader, &mut noop, Some(&mut tap))
        } else {
            let encoder = &mut self.encoder;
            let lufs = &mut self.lufs;
            let true_peak = &mut self.true_peak;
            let sha_left = &mut self.sha_left;
            let sha_right = &mut self.sha_right;
            let mut sink = |l: &[f32], r: &[f32]| {
                lufs.push(l, r);
                true_peak.push(l, r);
                hash_samples(sha_left, l);
                hash_samples(sha_right, r);
                encoder.encode_chunk(l, r, &mut out_bytes);
            };
            self.session.step(max_quanta, &self.reader, &mut sink, None)
        };

        StepOutput {
            wav_bytes: out_bytes,
            done: res.done,
            frames_emitted: res.frames_emitted,
            total_requested: res.total_requested,
            nan_guard_faults: res.nan_guard_faults,
        }
    }

    pub fn finish_metrics(&mut self) -> ExportMetricsData {
        // Note: sha_left and sha_right are hashed separately; combine both channel digests for streaming summary.
        let mut combined = Sha256::new();
        combined.update(&self.sha_left.clone().finalize());
        combined.update(&self.sha_right.clone().finalize());
        ExportMetricsData {
            integrated_lufs: self.lufs.finish(),
            true_peak_dbtp: self.true_peak.finish(),
            nan_guard_faults: self.session.nan_guard_faults(),
            pcm_sha256_hex: sha256_hex(&combined.finalize()),
        }
    }
}

// ─── wasm-bindgen Browser Worker API ─────────────────────────────────────────

#[wasm_bindgen]
pub struct WasmStepResult {
    wav_bytes: Vec<u8>,
    pub done: bool,
    pub frames_emitted: f64,
    pub total_requested: f64,
    pub nan_guard_faults: u32,
}

#[wasm_bindgen]
impl WasmStepResult {
    #[wasm_bindgen(getter)]
    pub fn wav_bytes(&self) -> Vec<u8> {
        self.wav_bytes.clone()
    }
}

#[wasm_bindgen]
pub struct WasmExportMetrics {
    pub integrated_lufs: Option<f32>,
    pub true_peak_dbtp: Option<f32>,
    pub nan_guard_faults: u32,
    pcm_sha256_hex: String,
}

#[wasm_bindgen]
impl WasmExportMetrics {
    #[wasm_bindgen(getter)]
    pub fn pcm_sha256_hex(&self) -> String {
        self.pcm_sha256_hex.clone()
    }
}

#[wasm_bindgen]
pub struct WasmOfflineExporter {
    inner: OfflineExporter,
}

#[wasm_bindgen]
impl WasmOfflineExporter {
    #[wasm_bindgen(constructor)]
    pub fn new(
        graph_bytes: &[u8],
        start_sample: f64,
        end_sample: f64,
        format: &str,
        selected_track_id: Option<String>,
    ) -> Result<Self, JsValue> {
        if !start_sample.is_finite()
            || !end_sample.is_finite()
            || start_sample < 0.0
            || end_sample < 0.0
        {
            return Err(JsValue::from_str("invalid sample range"));
        }
        let encoding = parse_wav_encoding(format).map_err(|e| JsValue::from_str(&e))?;
        let track = match selected_track_id {
            Some(s) if !s.is_empty() => {
                Some(EntityId::from_str(&s).map_err(|e| JsValue::from_str(&e.to_string()))?)
            }
            _ => None,
        };
        let inner = OfflineExporter::from_graph_bytes(
            graph_bytes,
            start_sample.round() as u64,
            end_sample.round() as u64,
            encoding,
            track,
        )
        .map_err(|e| JsValue::from_str(&e))?;
        Ok(Self { inner })
    }

    pub fn register_asset(
        &mut self,
        asset_hash_hex: &str,
        channels: u32,
        total_samples: f64,
    ) -> Result<(), JsValue> {
        let hash =
            AssetHash::from_str(asset_hash_hex).map_err(|e| JsValue::from_str(&e.to_string()))?;
        self.inner
            .register_asset(
                hash,
                channels as usize,
                total_samples.max(0.0).round() as u64,
            )
            .map_err(|e| JsValue::from_str(&e))
    }

    pub fn load_chunk(
        &mut self,
        asset_hash_hex: &str,
        chunk_index: u32,
        expected_chunk_hash_hex: Option<String>,
        pcm_f32_le_bytes: &[u8],
    ) -> Result<(), JsValue> {
        let asset_hash =
            AssetHash::from_str(asset_hash_hex).map_err(|e| JsValue::from_str(&e.to_string()))?;
        let expected_chunk_hash = match expected_chunk_hash_hex {
            Some(h) if !h.is_empty() => {
                Some(AssetHash::from_str(&h).map_err(|e| JsValue::from_str(&e.to_string()))?)
            }
            _ => None,
        };
        self.inner
            .load_chunk(
                asset_hash,
                chunk_index,
                expected_chunk_hash,
                pcm_f32_le_bytes,
            )
            .map_err(|e| JsValue::from_str(&e))
    }

    pub fn drop_chunk(&mut self, asset_hash_hex: &str, chunk_index: u32) -> Result<(), JsValue> {
        let asset_hash =
            AssetHash::from_str(asset_hash_hex).map_err(|e| JsValue::from_str(&e.to_string()))?;
        self.inner.drop_chunk(asset_hash, chunk_index);
        Ok(())
    }

    pub fn is_missing_chunk(&self) -> bool {
        self.inner.is_missing_chunk()
    }

    pub fn load_zone(&mut self, pack: u32, zone: u32, pcm: Vec<i16>) -> Result<(), JsValue> {
        self.inner
            .load_zone(pack as usize, zone as usize, pcm)
            .map_err(|e| JsValue::from_str(&e))
    }

    pub fn is_missing_zone(&self) -> bool {
        self.inner.is_missing_zone()
    }

    pub fn wav_header(&self) -> Vec<u8> {
        self.inner.wav_header().to_vec()
    }

    pub fn step(&mut self, max_quanta: u32) -> WasmStepResult {
        let res = self.inner.step(max_quanta.max(1) as usize);
        WasmStepResult {
            wav_bytes: res.wav_bytes,
            done: res.done,
            frames_emitted: res.frames_emitted as f64,
            total_requested: res.total_requested as f64,
            nan_guard_faults: res.nan_guard_faults,
        }
    }

    pub fn finish_metrics(&mut self) -> WasmExportMetrics {
        let m = self.inner.finish_metrics();
        WasmExportMetrics {
            integrated_lufs: m.integrated_lufs,
            true_peak_dbtp: m.true_peak_dbtp,
            nan_guard_faults: m.nan_guard_faults,
            pcm_sha256_hex: m.pcm_sha256_hex,
        }
    }
}
