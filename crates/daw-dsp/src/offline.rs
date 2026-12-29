//! Deterministic `OfflineRenderer` with exact PDC alignment and single-pass
//! PDC-trimmed `TrackTap` (ADR 0003 §2.6, ADR 0005 §2.3, ADR 0006 Pillar 3).

use crate::engine::{AudioEngine, EngineConfig, QuantumTransport, VoiceSource};
use daw_graph::{CompiledClip, CompiledGraph};
use daw_model::limits::RENDER_QUANTUM_SAMPLES;
use daw_model::{AssetHash, EntityId};

/// Read-only asset sample source for deterministic offline rendering.
pub trait AssetReader {
    /// Reads up to `left.len()` stereo samples from `asset_hash` starting at `start_sample`
    /// into `left` and `right`, returning the number of samples populated.
    ///
    /// For mono assets, `left[..n]` contains the mono channel (`OfflineRenderer` duplicates
    /// `left[..n]` into `right[..n]` when `clip.channels == 1`).
    fn read_samples(
        &self,
        asset_hash: AssetHash,
        start_sample: u64,
        left: &mut [f32],
        right: &mut [f32],
    ) -> usize;

    /// Same as [`VoiceSource::read_pack`].
    fn read_pack(&self, _pack: usize, _zone: usize, _start: usize, _out: &mut [[i16; 2]]) -> bool {
        false
    }
}

/// Per-track post-fader sample observer invoked in a single pass during offline rendering.
///
/// Each active track's delivered samples are trimmed strictly to
/// `[cumulative_latency(track) .. cumulative_latency(track) + (end_sample - start_sample)]`
/// so per-track stems and telemetry have zero leading or trailing PDC bleed.
pub trait TrackTap {
    fn on_track_samples(&mut self, track_id: EntityId, left: &[f32], right: &[f32]);
}

/// Result of [`OfflineRenderer::render_range`].
#[derive(Clone, Debug, PartialEq)]
pub struct RenderOutput {
    pub left: Vec<f32>,
    pub right: Vec<f32>,
    pub nan_guard_faults: u32,
}

struct AssetVoiceSource<'a> {
    assets: &'a dyn AssetReader,
}

impl VoiceSource for AssetVoiceSource<'_> {
    fn read_clip(
        &self,
        clip: &CompiledClip,
        clip_timeline_sample: u64,
        _playback_clock_offset: usize,
        left: &mut [f32],
        right: &mut [f32],
    ) -> bool {
        let rel = clip_timeline_sample.saturating_sub(clip.start_sample);
        let asset_pos = clip.asset_offset_samples.saturating_add(rel);
        let read = self
            .assets
            .read_samples(clip.asset_hash, asset_pos, left, right);
        if read == 0 {
            return false;
        }
        if clip.channels == 1 {
            right[..read].copy_from_slice(&left[..read]);
        }
        if read < left.len() {
            left[read..].fill(0.0);
            right[read..].fill(0.0);
        }
        true
    }

    fn read_pack(&self, pack: usize, zone: usize, start: usize, out: &mut [[i16; 2]]) -> bool {
        self.assets.read_pack(pack, zone, start, out)
    }
}

/// Deterministic offline renderer sharing the exact same `AudioEngine` DSP path
/// as the browser `AudioWorklet`.
pub struct OfflineRenderer;

impl OfflineRenderer {
    /// Renders `[start_sample .. end_sample)` from `graph`, discarding the leading
    /// `graph.pdc_master_latency` samples on Master and trimming every track's `TrackTap`
    /// strictly to `[cumulative_latency(track) .. cumulative_latency(track) + requested_len)`.
    pub fn render_range(
        graph: &CompiledGraph,
        assets: &dyn AssetReader,
        start_sample: u64,
        end_sample: u64,
        mut track_tap: Option<&mut dyn TrackTap>,
        config: EngineConfig,
    ) -> RenderOutput {
        if end_sample <= start_sample {
            return RenderOutput {
                left: Vec::new(),
                right: Vec::new(),
                nan_guard_faults: 0,
            };
        }

        let requested_len_u64 = end_sample - start_sample;
        let requested_len = requested_len_u64 as usize;
        let master_pdc = u64::from(graph.pdc_master_latency);
        let total_frames = align_up_128(requested_len_u64.saturating_add(master_pdc));

        let mut engine = AudioEngine::new(config);
        engine.hydrate_graph_immediate(graph, start_sample);

        let voice_source = AssetVoiceSource { assets };
        let silence = [0.0f32; RENDER_QUANTUM_SAMPLES];
        let silence_in: [&[f32]; 2] = [&silence, &silence];

        let mut out_left = Vec::with_capacity(requested_len);
        let mut out_right = Vec::with_capacity(requested_len);
        let mut q_out_l = [0.0f32; RENDER_QUANTUM_SAMPLES];
        let mut q_out_r = [0.0f32; RENDER_QUANTUM_SAMPLES];

        // Snapshot track IDs & cumulative latencies for tap trimming.
        let track_len = graph.track_len as usize;
        let mut track_meta = [(EntityId::NIL, 0u64); daw_model::limits::MAX_TRACKS];
        for (i, trk) in graph.tracks().iter().enumerate() {
            track_meta[i] = (trk.track_id, u64::from(trk.cumulative_latency_samples));
        }

        let mut rendered = 0u64;
        let mut playback_clock: i32 = 0;

        while rendered < total_frames {
            let transport = QuantumTransport {
                transport_sample: (start_sample + rendered) as i64,
                playback_clock,
                loop_enabled: false,
                loop_start: 0,
                loop_end: 0,
                is_playing: true,
                metronome_enabled: false,
                metronome_gain: 0.0,
                armed_track_id: None,
                input_monitoring: false,
            };

            let mut out_slices: [&mut [f32]; 2] = [&mut q_out_l, &mut q_out_r];

            engine.process_quantum_with_tap(
                transport,
                &silence_in,
                &voice_source,
                &mut out_slices,
                |t_idx, trk_l, trk_r| {
                    if let Some(tap) = track_tap.as_deref_mut()
                        && t_idx < track_len
                    {
                        let (track_id, track_lat) = track_meta[t_idx];
                        let win_start = track_lat;
                        let win_end = track_lat + requested_len_u64;
                        let q_start = rendered;
                        let q_end = rendered + (RENDER_QUANTUM_SAMPLES as u64);
                        let ov_start = q_start.max(win_start);
                        let ov_end = q_end.min(win_end);
                        if ov_start < ov_end {
                            let lo = (ov_start - q_start) as usize;
                            let hi = (ov_end - q_start) as usize;
                            tap.on_track_samples(track_id, &trk_l[lo..hi], &trk_r[lo..hi]);
                        }
                    }
                },
            );

            // Trim Master output strictly to [master_pdc .. master_pdc + requested_len).
            let m_start = master_pdc;
            let m_end = master_pdc + requested_len_u64;
            let q_start = rendered;
            let q_end = rendered + (RENDER_QUANTUM_SAMPLES as u64);
            let ov_start = q_start.max(m_start);
            let ov_end = q_end.min(m_end);
            if ov_start < ov_end {
                let lo = (ov_start - q_start) as usize;
                let hi = (ov_end - q_start) as usize;
                out_left.extend_from_slice(&q_out_l[lo..hi]);
                out_right.extend_from_slice(&q_out_r[lo..hi]);
            }

            rendered += RENDER_QUANTUM_SAMPLES as u64;
            playback_clock = playback_clock.wrapping_add(RENDER_QUANTUM_SAMPLES as i32);
        }

        debug_assert_eq!(out_left.len(), requested_len);
        debug_assert_eq!(out_right.len(), requested_len);

        RenderOutput {
            left: out_left,
            right: out_right,
            nan_guard_faults: engine.nan_guard_faults(),
        }
    }
}

#[inline]
pub const fn align_up_128(samples: u64) -> u64 {
    let q = RENDER_QUANTUM_SAMPLES as u64;
    samples.div_ceil(q) * q
}
