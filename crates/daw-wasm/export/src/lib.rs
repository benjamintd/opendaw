//! Lazy-loaded streaming offline audio export WASM module (PRD 0011 Phases 1 & 2a).
//!
//! Runs inside a dedicated Web Worker: decodes a `.dgrf` graph, steps `daw-dsp::OfflineSession`
//! incrementally with `O(1)` memory, streams `daw-analysis` LUFS & 4× True Peak metering
//! (without `rustfft`), and encodes bit-exact WAV 16-bit TPDF / 24-bit / 32-bit float chunks
//! for both single-file mixes and one-pass multi-track stem archives.

use daw_analysis::{LufsMeter, TruePeakMeter};
use daw_dsp::{
    AssetReader, EngineConfig, OfflineSession, Sha256, TrackTap, WavEncoding, WavStreamEncoder,
    force_track_audible, sha256_hex,
};
use daw_graph::{
    CompileOptions, CompiledGraph, compile_into, decode_graph_into, encode_graph_into, encoded_size,
};
use daw_model::limits::{ASSET_CHUNK_SAMPLES, CANONICAL_SAMPLE_RATE_HZ};
use daw_model::packs;
use daw_model::{
    AssetHash, AudioAsset, AutomationPoint, Clip, ClipKind, EntityId, FiniteF32, Groove, Marker,
    Note, PluginInstance, Route, SongMeta, SongState, TempoEvent, TimelinePos, Track,
};
use serde::Deserialize;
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

    fn drop_chunk(&mut self, asset_hash: AssetHash, chunk_index: u32) {
        if let Some(store) = self.assets.get_mut(&asset_hash) {
            store.chunks.remove(&chunk_index);
        }
    }

    fn load_zone(&mut self, pack: usize, zone: usize, pcm: Vec<i16>) -> Result<(), String> {
        let frames = packs::pack(pack)
            .and_then(|p| p.zones.get(zone))
            .ok_or_else(|| "no such recording".to_string())?
            .frames;
        if pcm.len() != frames as usize * 2 {
            return Err(format!("expected {frames} frames, got {}", pcm.len() / 2));
        }
        self.zones.insert((pack, zone), pcm);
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

// ─── SongStateDto Deserializer & Forced-Audible Selected Track Compiler ──────

#[derive(Deserialize)]
struct ClipDtoDe {
    track_id: EntityId,
    name: String,
    start: TimelinePos,
    mute: bool,
    #[serde(flatten)]
    kind: ClipKindDtoDe,
    deleted: bool,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum ClipKindDtoDe {
    Audio {
        asset_hash: AssetHash,
        asset_offset_samples: u64,
        length_samples: u64,
        gain_db: FiniteF32,
        fade_in_samples: u32,
        fade_out_samples: u32,
    },
    Midi {
        length_ticks: u64,
        offset_ticks: u64,
    },
}

#[derive(Deserialize)]
struct SongStateDtoDe {
    meta: SongMeta,
    tempo_events: BTreeMap<EntityId, TempoEvent>,
    tracks: BTreeMap<EntityId, Track>,
    audio_assets: BTreeMap<AssetHash, AudioAsset>,
    clips: BTreeMap<EntityId, ClipDtoDe>,
    plugins: BTreeMap<EntityId, PluginInstance>,
    plugin_params: BTreeMap<String, FiniteF32>,
    pad_samples: BTreeMap<String, AssetHash>,
    automation_points: BTreeMap<EntityId, AutomationPoint>,
    routes: BTreeMap<EntityId, Route>,
    notes: BTreeMap<EntityId, Note>,
    #[serde(default)]
    markers: BTreeMap<EntityId, Marker>,
    #[serde(default)]
    grooves: BTreeMap<EntityId, Groove>,
}

fn split_pair_key(key: &str) -> Result<(EntityId, u32), String> {
    let (id_str, idx_str) = key
        .rsplit_once(':')
        .ok_or_else(|| format!("malformed composite key: {key}"))?;
    let id = EntityId::from_str(id_str).map_err(|e| e.to_string())?;
    let idx = idx_str
        .parse::<u32>()
        .map_err(|e| format!("bad composite index in {key}: {e}"))?;
    Ok((id, idx))
}

/// Parses a browser `SongStateDto` JSON payload back into `daw_model::SongState`.
pub fn parse_song_state_dto(json: &str) -> Result<SongState, String> {
    let dto: SongStateDtoDe =
        serde_json::from_str(json).map_err(|e| format!("invalid song state json: {e}"))?;
    let clips = dto
        .clips
        .into_iter()
        .map(|(id, c)| {
            let kind = match c.kind {
                ClipKindDtoDe::Audio {
                    asset_hash,
                    asset_offset_samples,
                    length_samples,
                    gain_db,
                    fade_in_samples,
                    fade_out_samples,
                } => ClipKind::Audio {
                    asset_hash,
                    asset_offset_samples,
                    length_samples,
                    gain_db,
                    fade_in_samples,
                    fade_out_samples,
                },
                ClipKindDtoDe::Midi {
                    length_ticks,
                    offset_ticks,
                } => ClipKind::Midi {
                    length_ticks,
                    offset_ticks,
                },
            };
            (
                id,
                Clip {
                    track_id: c.track_id,
                    name: c.name,
                    start: c.start,
                    mute: c.mute,
                    kind,
                    deleted: c.deleted,
                },
            )
        })
        .collect();

    let mut plugin_params = BTreeMap::new();
    for (k, v) in dto.plugin_params {
        plugin_params.insert(split_pair_key(&k)?, v);
    }

    let mut pad_samples = BTreeMap::new();
    for (k, v) in dto.pad_samples {
        pad_samples.insert(split_pair_key(&k)?, v);
    }

    Ok(SongState {
        meta: dto.meta,
        tempo_events: dto.tempo_events,
        tracks: dto.tracks,
        audio_assets: dto.audio_assets,
        clips,
        plugins: dto.plugins,
        plugin_params,
        pad_samples,
        automation_points: dto.automation_points,
        routes: dto.routes,
        notes: dto.notes,
        markers: dto.markers,
        grooves: dto.grooves,
    })
}

/// Compiles a temporary snapshot forcing `track_id` audible (PRD 0011 §3.2) and returns
/// the encoded `.dgrf` binary graph without mutating CRDT state.
pub fn compile_selected_track_graph(
    song_state_json: &str,
    track_id: EntityId,
) -> Result<Vec<u8>, String> {
    let state = parse_song_state_dto(song_state_json)?;
    let forced = force_track_audible(&state, track_id);
    let mut graph = CompiledGraph::new_boxed();
    compile_into(&forced, CompileOptions::default(), &mut graph);
    let mut bytes = vec![0u8; encoded_size(&graph)];
    encode_graph_into(&graph, &mut bytes).map_err(|e| format!("graph encode failed: {e}"))?;
    Ok(bytes)
}

// ─── Single-Output Streaming Exporter (Master or Selected Track) ─────────────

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
        self.reader.drop_chunk(asset_hash, chunk_index);
    }

    /// True once a clip or a drum pad played audio that was not loaded, which sounds as silence. Always false
    /// for a single track, as the audio of the other tracks is not needed then.
    pub fn is_missing_chunk(&self) -> bool {
        self.selected_track.is_none() && self.reader.missing_chunk.get()
    }

    /// One recording of a sample pack, decoded to interleaved 16-bit stereo.
    pub fn load_zone(&mut self, pack: usize, zone: usize, pcm: Vec<i16>) -> Result<(), String> {
        self.reader.load_zone(pack, zone, pcm)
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

// ─── One-Pass Multi-Stem Streaming Exporter (PRD 0011 Phase 2a) ──────────────

pub struct StemStepSummary {
    pub done: bool,
    pub frames_emitted: u64,
    pub total_requested: u64,
    pub nan_guard_faults: u32,
}

pub struct StemExportMetricsData {
    pub integrated_lufs: Option<f32>,
    pub true_peak_dbtp: Option<f32>,
    pub nan_guard_faults: u32,
    pub pcm_sha256_hex: String,
    pub clipping_stems: u32,
}

struct MultiStemTap<'a> {
    index_by_track: &'a BTreeMap<EntityId, usize>,
    encoders: &'a mut [WavStreamEncoder],
    buffers: &'a mut [Vec<u8>],
    clipped: &'a mut [bool],
    check_clip: bool,
}

impl TrackTap for MultiStemTap<'_> {
    fn on_track_samples(&mut self, track_id: EntityId, left: &[f32], right: &[f32]) {
        let Some(&idx) = self.index_by_track.get(&track_id) else {
            return;
        };
        if self.check_clip && !self.clipped[idx] {
            for (&l, &r) in left.iter().zip(right) {
                if l.abs() > 1.0 || r.abs() > 1.0 {
                    self.clipped[idx] = true;
                    break;
                }
            }
        }
        self.encoders[idx].encode_chunk(left, right, &mut self.buffers[idx]);
    }
}

/// One-pass streaming multi-stem exporter (`stream 0` = `mix.wav`, `streams 1..=K` = stems).
///
/// Reuses bounded per-batch byte buffers so 64 tracks over 1 hour stay well below 256 MB RAM.
pub struct StemExporter {
    session: OfflineSession,
    reader: MemoryAssetReader,
    encoding: WavEncoding,
    mix_encoder: WavStreamEncoder,
    mix_buf: Vec<u8>,
    stem_index: BTreeMap<EntityId, usize>,
    stem_encoders: Vec<WavStreamEncoder>,
    stem_bufs: Vec<Vec<u8>>,
    stem_clipped: Vec<bool>,
    lufs: LufsMeter,
    true_peak: TruePeakMeter,
    sha_left: Sha256,
    sha_right: Sha256,
}

impl StemExporter {
    pub fn from_graph_bytes(
        graph_bytes: &[u8],
        start_sample: u64,
        end_sample: u64,
        encoding: WavEncoding,
        stem_track_ids: Vec<EntityId>,
    ) -> Result<Self, String> {
        let mut graph = CompiledGraph::new_boxed();
        decode_graph_into(graph_bytes, &mut graph).map_err(|e| format!("bad graph: {e}"))?;
        Ok(Self::from_graph(
            &graph,
            start_sample,
            end_sample,
            encoding,
            stem_track_ids,
        ))
    }

    pub fn from_graph(
        graph: &CompiledGraph,
        start_sample: u64,
        end_sample: u64,
        encoding: WavEncoding,
        stem_track_ids: Vec<EntityId>,
    ) -> Self {
        let config = EngineConfig {
            debug_assert_finite: false,
        };
        let count = stem_track_ids.len();
        let mut stem_index = BTreeMap::new();
        for (i, id) in stem_track_ids.into_iter().enumerate() {
            stem_index.insert(id, i);
        }
        Self {
            session: OfflineSession::new(graph, start_sample, end_sample, config),
            reader: MemoryAssetReader::default(),
            encoding,
            mix_encoder: WavStreamEncoder::new(encoding, CANONICAL_SAMPLE_RATE_HZ),
            mix_buf: Vec::new(),
            stem_index,
            stem_encoders: (0..count)
                .map(|_| WavStreamEncoder::new(encoding, CANONICAL_SAMPLE_RATE_HZ))
                .collect(),
            stem_bufs: (0..count).map(|_| Vec::new()).collect(),
            stem_clipped: vec![false; count],
            lufs: LufsMeter::new(),
            true_peak: TruePeakMeter::new(),
            sha_left: Sha256::new(),
            sha_right: Sha256::new(),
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

    pub fn drop_chunk(&mut self, asset_hash: AssetHash, chunk_index: u32) {
        self.reader.drop_chunk(asset_hash, chunk_index);
    }

    pub fn is_missing_chunk(&self) -> bool {
        self.reader.missing_chunk.get()
    }

    pub fn load_zone(&mut self, pack: usize, zone: usize, pcm: Vec<i16>) -> Result<(), String> {
        self.reader.load_zone(pack, zone, pcm)
    }

    pub fn is_missing_zone(&self) -> bool {
        self.reader.missing_zone.get()
    }

    pub fn wav_header(&self) -> [u8; 44] {
        self.mix_encoder
            .header_bytes(self.session.total_requested())
    }

    /// Total streams: `1` (`mix.wav` at index `0`) + `stem_track_ids.len()` (`1..=K`).
    pub fn stream_count(&self) -> usize {
        1 + self.stem_bufs.len()
    }

    /// Encoded WAV bytes produced for `stream_idx` during the most recent [`Self::step`].
    pub fn stream_bytes(&self, stream_idx: usize) -> &[u8] {
        if stream_idx == 0 {
            &self.mix_buf
        } else {
            self.stem_bufs
                .get(stream_idx - 1)
                .map_or(&[], Vec::as_slice)
        }
    }

    pub fn step(&mut self, max_quanta: usize) -> StemStepSummary {
        self.mix_buf.clear();
        for buf in &mut self.stem_bufs {
            buf.clear();
        }

        let mix_encoder = &mut self.mix_encoder;
        let mix_buf = &mut self.mix_buf;
        let lufs = &mut self.lufs;
        let true_peak = &mut self.true_peak;
        let sha_left = &mut self.sha_left;
        let sha_right = &mut self.sha_right;
        let mut mix_sink = |l: &[f32], r: &[f32]| {
            lufs.push(l, r);
            true_peak.push(l, r);
            hash_samples(sha_left, l);
            hash_samples(sha_right, r);
            mix_encoder.encode_chunk(l, r, mix_buf);
        };

        let mut tap = MultiStemTap {
            index_by_track: &self.stem_index,
            encoders: &mut self.stem_encoders,
            buffers: &mut self.stem_bufs,
            clipped: &mut self.stem_clipped,
            check_clip: self.encoding != WavEncoding::WavF32,
        };

        let res = self
            .session
            .step(max_quanta, &self.reader, &mut mix_sink, Some(&mut tap));

        StemStepSummary {
            done: res.done,
            frames_emitted: res.frames_emitted,
            total_requested: res.total_requested,
            nan_guard_faults: res.nan_guard_faults,
        }
    }

    pub fn finish_metrics(&mut self) -> StemExportMetricsData {
        let mut combined = Sha256::new();
        combined.update(&self.sha_left.clone().finalize());
        combined.update(&self.sha_right.clone().finalize());
        let clipping_stems = self.stem_clipped.iter().filter(|&&c| c).count() as u32;
        StemExportMetricsData {
            integrated_lufs: self.lufs.finish(),
            true_peak_dbtp: self.true_peak.finish(),
            nan_guard_faults: self.session.nan_guard_faults(),
            pcm_sha256_hex: sha256_hex(&combined.finalize()),
            clipping_stems,
        }
    }
}

// ─── wasm-bindgen Browser Worker API ─────────────────────────────────────────

/// Compiles a `SongStateDto` JSON snapshot forcing `track_id` audible (PRD 0011 §3.2).
#[wasm_bindgen(js_name = compileSelectedTrackGraph)]
pub fn compile_selected_track_graph_wasm(
    song_state_json: &str,
    track_id: &str,
) -> Result<Vec<u8>, JsValue> {
    let tid = EntityId::from_str(track_id).map_err(|e| JsValue::from_str(&e.to_string()))?;
    compile_selected_track_graph(song_state_json, tid).map_err(|e| JsValue::from_str(&e))
}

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
    pub clipping_stems: u32,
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
            clipping_stems: 0,
            pcm_sha256_hex: m.pcm_sha256_hex,
        }
    }
}

#[wasm_bindgen]
pub struct WasmStemStepResult {
    pub done: bool,
    pub frames_emitted: f64,
    pub total_requested: f64,
    pub nan_guard_faults: u32,
}

#[wasm_bindgen]
pub struct WasmStemExporter {
    inner: StemExporter,
}

#[wasm_bindgen]
impl WasmStemExporter {
    #[wasm_bindgen(constructor)]
    pub fn new(
        graph_bytes: &[u8],
        start_sample: f64,
        end_sample: f64,
        format: &str,
        stem_track_ids: Vec<String>,
    ) -> Result<Self, JsValue> {
        if !start_sample.is_finite()
            || !end_sample.is_finite()
            || start_sample < 0.0
            || end_sample < 0.0
        {
            return Err(JsValue::from_str("invalid sample range"));
        }
        let encoding = parse_wav_encoding(format).map_err(|e| JsValue::from_str(&e))?;
        let mut ids = Vec::with_capacity(stem_track_ids.len());
        for s in stem_track_ids {
            ids.push(EntityId::from_str(&s).map_err(|e| JsValue::from_str(&e.to_string()))?);
        }
        let inner = StemExporter::from_graph_bytes(
            graph_bytes,
            start_sample.round() as u64,
            end_sample.round() as u64,
            encoding,
            ids,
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

    pub fn stream_count(&self) -> u32 {
        self.inner.stream_count() as u32
    }

    pub fn stream_bytes(&self, stream_idx: u32) -> Vec<u8> {
        self.inner.stream_bytes(stream_idx as usize).to_vec()
    }

    pub fn step(&mut self, max_quanta: u32) -> WasmStemStepResult {
        let res = self.inner.step(max_quanta.max(1) as usize);
        WasmStemStepResult {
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
            clipping_stems: m.clipping_stems,
            pcm_sha256_hex: m.pcm_sha256_hex,
        }
    }
}
