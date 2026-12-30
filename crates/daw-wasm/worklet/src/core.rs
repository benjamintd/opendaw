//! Safe implementation of every `ABI.md` function on top of `daw_dsp::AudioEngine`.

use crate::resident::ResidentPool;
use daw_dsp::{AudioEngine, EngineConfig, ParamOverrideTarget, QuantumTransport, VoiceSource};
use daw_graph::{CompiledClip, GraphCodecError, MAX_ENCODED_GRAPH_BYTES};
use daw_model::limits::{MAX_STREAMING_VOICES, MAX_TRACKS, RENDER_QUANTUM_SAMPLES};
use daw_model::{AssetHash, EntityId};

pub const ABI_VERSION: i32 = 3;
pub const GRAPH_REGION_BYTES: usize = 3_145_728;
const _: () = assert!(MAX_ENCODED_GRAPH_BYTES <= GRAPH_REGION_BYTES);

/// Peaks are clamped to this before scaling so the fixed-point value fits in an `i32`.
const MAX_PEAK_LINEAR: f32 = 2_147.0;
const PEAK_SCALE: f32 = 1_000_000.0;

/// Word offsets in the `TRANSPORT` region.
pub mod transport_word {
    pub const TRANSPORT_SAMPLE: usize = 0;
    pub const PLAYBACK_CLOCK: usize = 1;
    pub const IS_PLAYING: usize = 2;
    pub const LOOP_ENABLED: usize = 3;
    pub const LOOP_START: usize = 4;
    pub const LOOP_END: usize = 5;
    pub const METRONOME_ENABLED: usize = 6;
    pub const METRONOME_GAIN: usize = 7;
    pub const HAS_ARMED_TRACK: usize = 8;
    pub const ARMED_TRACK_ID: usize = 9;
    pub const INPUT_MONITORING: usize = 13;
}

/// Word offsets in each `VOICE_META` slot.
pub mod voice_meta_word {
    pub const ACTIVE: usize = 0;
    pub const CLIP_ID: usize = 1;
    pub const VALID_FROM: usize = 5;
    pub const VALID_TO: usize = 6;
}

/// `kind` argument of `daw_set_param` / `daw_clear_param`.
pub mod param_kind {
    pub const TRACK_GAIN: i32 = 0;
    pub const TRACK_PAN: i32 = 1;
    pub const ROUTE_GAIN: i32 = 2;
    pub const PLUGIN_PARAM: i32 = 3;
    pub const CLIP_GAIN: i32 = 4;
}

pub const STATUS_NAN_GUARD_FAULTS: usize = 0;
pub const STATUS_ACTIVE_GRAPH_SEQ: usize = 1;
pub const STATUS_MASTER_PDC_LATENCY: usize = 2;
const STATUS_ABI_VERSION: usize = 3;

type StereoQuantum = [[f32; RENDER_QUANTUM_SAMPLES]; 2];

/// Staging region for the single live plugin analysis tap (PRD 0022).
/// `meta`: `[0]` captured (0/1), `[1]` has_pre (0/1), `[2..4]` reserved.
/// `samples`: `[0]` pre L, `[1]` pre R, `[2]` post L, `[3]` post R.
#[repr(C)]
pub struct AnalysisTapRegion {
    pub meta: [i32; 4],
    pub samples: [[f32; RENDER_QUANTUM_SAMPLES]; 4],
}

/// Memory shared with JS. `repr(C)` with `id` last keeps every region 4-byte aligned.
#[repr(C, align(16))]
pub struct Regions {
    pub transport: [i32; 16],
    pub input: StereoQuantum,
    pub output: StereoQuantum,
    pub voices: [StereoQuantum; MAX_STREAMING_VOICES],
    pub voice_meta: [[i32; 8]; MAX_STREAMING_VOICES],
    pub peaks: [i32; MAX_TRACKS * 2],
    pub status: [i32; 4],
    pub analysis_tap: AnalysisTapRegion,
    pub graph: Box<[u8]>,
    pub id: [u8; 32],
}

/// Reassembles raw ID bytes that JS copied into `i32` words (WASM memory is little-endian).
fn id_from_words(words: &[i32]) -> EntityId {
    let mut bytes = [0u8; 16];
    for (dst, word) in bytes.chunks_exact_mut(4).zip(words) {
        dst.copy_from_slice(&word.to_le_bytes());
    }
    EntityId::from_bytes(bytes)
}

/// Implements the `ABI.md` voice lookup: staging slot, then resident asset, then silence.
struct AbiVoices<'a> {
    voices: &'a [StereoQuantum; MAX_STREAMING_VOICES],
    meta: &'a [[i32; 8]; MAX_STREAMING_VOICES],
    resident: &'a ResidentPool,
}

impl VoiceSource for AbiVoices<'_> {
    fn read_clip(
        &self,
        clip: &CompiledClip,
        clip_timeline_sample: u64,
        playback_clock_offset: usize,
        left: &mut [f32],
        right: &mut [f32],
    ) -> bool {
        for (slot, meta) in self.voices.iter().zip(self.meta) {
            if meta[voice_meta_word::ACTIVE] == 0 {
                continue;
            }
            let from = meta[voice_meta_word::VALID_FROM].max(0) as usize;
            let to = (meta[voice_meta_word::VALID_TO].max(0) as usize).min(RENDER_QUANTUM_SAMPLES);
            if !(from..to).contains(&playback_clock_offset)
                || id_from_words(&meta[voice_meta_word::CLIP_ID..][..4]) != clip.clip_id
            {
                continue;
            }
            let n = left.len().min(to - playback_clock_offset);
            left[..n].copy_from_slice(&slot[0][playback_clock_offset..][..n]);
            right[..n].copy_from_slice(&slot[1][playback_clock_offset..][..n]);
            left[n..].fill(0.0);
            right[n..].fill(0.0);
            return true;
        }

        let into_clip = clip_timeline_sample.saturating_sub(clip.start_sample);
        self.resident.read(
            clip.asset_hash,
            clip.asset_offset_samples.saturating_add(into_clip),
            left,
            right,
        )
    }

    fn read_pack(&self, pack: usize, zone: usize, start: usize, out: &mut [[i16; 2]]) -> bool {
        host::read_pack(pack, zone, start, out)
    }

    fn read_asset(
        &self,
        asset: AssetHash,
        _channels: u8,
        start: u64,
        left: &mut [f32],
        right: &mut [f32],
    ) -> bool {
        self.resident.read(asset, start, left, right)
    }
}

/// Sample packs are too large for this module's memory: JS keeps them and copies what is asked.
#[cfg(target_arch = "wasm32")]
use crate::ffi as host;

#[cfg(not(target_arch = "wasm32"))]
mod host {
    /// Native builds of the worklet have no host, so no pack is ever loaded.
    pub fn read_pack(_: usize, _: usize, _: usize, _: &mut [[i16; 2]]) -> bool {
        false
    }
}

/// Negative `daw_decode_graph` results. `-1` also covers a `byte_len` outside `GRAPH`.
fn decode_error_code(err: GraphCodecError) -> i32 {
    match err {
        GraphCodecError::BufferTooSmall { .. } => -1,
        GraphCodecError::InvalidMagic => -2,
        GraphCodecError::UnsupportedVersion(_) => -3,
        GraphCodecError::UnexpectedEof => -4,
        GraphCodecError::TrailingBytes => -5,
        GraphCodecError::InvalidBool(_) => -6,
        GraphCodecError::InvalidEnumTag { .. } => -7,
        GraphCodecError::NonFiniteFloat => -8,
        GraphCodecError::InvalidTimeSignature { .. } => -9,
        GraphCodecError::CountExceedsLimit { .. } => -10,
        GraphCodecError::InvalidIndex { .. } => -11,
        GraphCodecError::InvalidRange { .. } => -12,
    }
}

/// The whole worklet: DSP engine, resident pool and JS-visible regions.
/// Only [`Worklet::new`] allocates.
pub struct Worklet {
    engine: Box<AudioEngine>,
    resident: ResidentPool,
    pub regions: Regions,
}

impl Worklet {
    pub fn new(debug_assert_finite: bool) -> Box<Self> {
        let mut worklet = Box::new(Self {
            engine: AudioEngine::new(EngineConfig {
                debug_assert_finite,
            }),
            resident: ResidentPool::new(),
            regions: Regions {
                transport: [0; 16],
                input: [[0.0; RENDER_QUANTUM_SAMPLES]; 2],
                output: [[0.0; RENDER_QUANTUM_SAMPLES]; 2],
                voices: [[[0.0; RENDER_QUANTUM_SAMPLES]; 2]; MAX_STREAMING_VOICES],
                voice_meta: [[0; 8]; MAX_STREAMING_VOICES],
                peaks: [0; MAX_TRACKS * 2],
                status: [0; 4],
                analysis_tap: AnalysisTapRegion {
                    meta: [0; 4],
                    samples: [[0.0; RENDER_QUANTUM_SAMPLES]; 4],
                },
                graph: vec![0; GRAPH_REGION_BYTES].into_boxed_slice(),
                id: [0; 32],
            },
        });
        worklet.regions.status[STATUS_ABI_VERSION] = ABI_VERSION;
        worklet
    }

    pub fn resident(&self) -> &ResidentPool {
        &self.resident
    }

    pub fn resident_mut(&mut self) -> &mut ResidentPool {
        &mut self.resident
    }

    pub fn decode_graph(&mut self, byte_len: i32, write_seq: i32) -> i32 {
        let Some(bytes) = usize::try_from(byte_len)
            .ok()
            .and_then(|len| self.regions.graph.get(..len))
        else {
            return -1;
        };
        if let Err(err) = self.engine.decode_graph_into_inactive(bytes, write_seq) {
            return decode_error_code(err);
        }
        self.engine.commit_inactive_graph();
        self.publish_status();
        0
    }

    pub fn seek(&mut self, sample: i32) {
        self.engine.reset_for_seek(sample.max(0) as u64);
    }

    pub fn set_param(&mut self, kind: i32, param_id: i32, value: f32, graph_seq: i32) {
        if let Some(target) = self.param_target(kind, param_id) {
            self.engine
                .set_param_override_at_seq(target, value, graph_seq);
        }
    }

    pub fn clear_param(&mut self, kind: i32, param_id: i32) {
        if let Some(target) = self.param_target(kind, param_id) {
            self.engine.clear_param_override(target);
        }
    }

    /// Plays a note on the track in `ID`, or releases it when `velocity` is 0.
    pub fn live_note(&mut self, pitch: i32, velocity: i32) {
        if let Ok(pitch) = u8::try_from(pitch) {
            let velocity = velocity.clamp(0, 127) as u8;
            self.engine.live_note(self.entity_id(), pitch, velocity);
        }
    }

    pub fn release_live_notes(&mut self) {
        self.engine.release_live_notes();
    }

    /// Targets the single live plugin analysis tap at the entity in `ID` (when `enabled != 0`)
    /// or disables it (when `enabled == 0`). Zero heap allocations.
    pub fn set_analysis_tap(&mut self, enabled: i32, capture_pre: i32) {
        let plugin_id = (enabled != 0).then(|| self.entity_id());
        self.engine.set_analysis_tap(plugin_id, capture_pre != 0);
        self.regions.analysis_tap.meta = [0; 4];
    }

    fn entity_id(&self) -> EntityId {
        let mut bytes = [0u8; 16];
        bytes.copy_from_slice(&self.regions.id[..16]);
        EntityId::from_bytes(bytes)
    }

    fn param_target(&self, kind: i32, param_id: i32) -> Option<ParamOverrideTarget> {
        let id = self.entity_id();
        match kind {
            param_kind::TRACK_GAIN => Some(ParamOverrideTarget::TrackGain(id)),
            param_kind::TRACK_PAN => Some(ParamOverrideTarget::TrackPan(id)),
            param_kind::ROUTE_GAIN => Some(ParamOverrideTarget::RouteGain(id)),
            param_kind::PLUGIN_PARAM => Some(ParamOverrideTarget::PluginParam {
                plugin_id: id,
                param_id: param_id as u32,
            }),
            param_kind::CLIP_GAIN => Some(ParamOverrideTarget::ClipGain(id)),
            _ => None,
        }
    }

    fn asset_hash(&self) -> AssetHash {
        AssetHash::from_bytes(self.regions.id)
    }

    /// Reserves pool space for the asset in `ID`; returns its offset in `f32`s.
    pub fn resident_alloc(&mut self, channels: i32, frames: i32) -> Option<usize> {
        let channels = usize::try_from(channels).ok()?;
        let frames = usize::try_from(frames).ok()?;
        self.resident.alloc(self.asset_hash(), channels, frames)
    }

    pub fn resident_commit(&mut self) -> i32 {
        if self.resident.commit(self.asset_hash()) {
            0
        } else {
            -1
        }
    }

    pub fn resident_evict(&mut self) -> i32 {
        if self.resident.evict(self.asset_hash()) {
            0
        } else {
            -1
        }
    }

    pub fn process(&mut self) {
        let transport = self.read_transport();
        let Regions {
            input,
            output,
            voices,
            voice_meta,
            ..
        } = &mut self.regions;
        let [out_l, out_r] = output;
        self.engine.process_quantum(
            transport,
            &[&input[0], &input[1]],
            &AbiVoices {
                voices,
                meta: voice_meta,
                resident: &self.resident,
            },
            &mut [out_l, out_r],
        );

        let fixed = self.regions.peaks.iter_mut();
        for (dst, &peak) in fixed.zip(self.engine.track_peaks().as_flattened()) {
            *dst = (peak.min(MAX_PEAK_LINEAR) * PEAK_SCALE) as i32;
        }

        let tap = self.engine.analysis_tap();
        if tap.captured {
            self.regions.analysis_tap.meta[0] = 1;
            self.regions.analysis_tap.meta[1] = i32::from(tap.has_pre);
            if tap.has_pre {
                self.regions.analysis_tap.samples[0] = tap.pre[0];
                self.regions.analysis_tap.samples[1] = tap.pre[1];
            }
            self.regions.analysis_tap.samples[2] = tap.post[0];
            self.regions.analysis_tap.samples[3] = tap.post[1];
        } else {
            self.regions.analysis_tap.meta[0] = 0;
            self.regions.analysis_tap.meta[1] = 0;
        }

        self.publish_status();
    }

    fn publish_status(&mut self) {
        let status = &mut self.regions.status;
        status[STATUS_NAN_GUARD_FAULTS] =
            i32::try_from(self.engine.nan_guard_faults()).unwrap_or(i32::MAX);
        status[STATUS_ACTIVE_GRAPH_SEQ] = self.engine.active_graph_seq();
        status[STATUS_MASTER_PDC_LATENCY] = self.engine.active_graph().pdc_master_latency as i32;
    }

    fn read_transport(&self) -> QuantumTransport {
        use transport_word as w;
        let t = &self.regions.transport;
        QuantumTransport {
            transport_sample: i64::from(t[w::TRANSPORT_SAMPLE]),
            playback_clock: t[w::PLAYBACK_CLOCK],
            is_playing: t[w::IS_PLAYING] != 0,
            loop_enabled: t[w::LOOP_ENABLED] != 0,
            loop_start: t[w::LOOP_START].max(0) as u64,
            loop_end: t[w::LOOP_END].max(0) as u64,
            metronome_enabled: t[w::METRONOME_ENABLED] != 0,
            metronome_gain: f32::from_bits(t[w::METRONOME_GAIN] as u32),
            armed_track_id: (t[w::HAS_ARMED_TRACK] != 0)
                .then(|| id_from_words(&t[w::ARMED_TRACK_ID..][..4])),
            input_monitoring: t[w::INPUT_MONITORING] != 0,
        }
    }
}
