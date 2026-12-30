//! Deterministic `OfflineRenderer` and incremental streaming `OfflineSession`
//! with exact PDC alignment and single-pass PDC-trimmed `TrackTap`
//! (ADR 0003 §2.6, ADR 0005 §2.3, ADR 0006 Pillar 3, PRD 0011 §5).

use crate::engine::{AudioEngine, EngineConfig, QuantumTransport, VoiceSource};
use crate::math::canonical_f32;
use daw_graph::{CompiledClip, CompiledGraph};
use daw_model::limits::{MASTER_SAFETY_CEILING_LINEAR, MAX_TRACKS, RENDER_QUANTUM_SAMPLES};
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

/// Progress snapshot returned by [`OfflineSession::step`].
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct StepResult {
    pub done: bool,
    pub frames_emitted: u64,
    pub total_requested: u64,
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

    fn read_asset(
        &self,
        asset: AssetHash,
        channels: u8,
        start: u64,
        left: &mut [f32],
        right: &mut [f32],
    ) -> bool {
        let read = self.assets.read_samples(asset, start, left, right);
        if channels == 1 {
            right[..read].copy_from_slice(&left[..read]);
        }
        left[read..].fill(0.0);
        right[read..].fill(0.0);
        read > 0
    }
}

/// Incremental, bounded-memory, cancellable offline render session (PRD 0011 §5).
///
/// Renders up to `max_quanta` per [`Self::step`] call, keeping RAM `O(1)` regardless of song length.
pub struct OfflineSession {
    engine: Box<AudioEngine>,
    start_sample: u64,
    requested_len: u64,
    master_pdc: u64,
    total_frames: u64,
    rendered: u64,
    frames_emitted: u64,
    playback_clock: i32,
    track_len: usize,
    track_meta: [(EntityId, u64); MAX_TRACKS],
    tap_nan_faults: u32,
}

impl OfflineSession {
    pub fn new(
        graph: &CompiledGraph,
        start_sample: u64,
        end_sample: u64,
        config: EngineConfig,
    ) -> Self {
        let requested_len = end_sample.saturating_sub(start_sample);
        let master_pdc = u64::from(graph.pdc_master_latency);
        let max_track_pdc = graph
            .tracks()
            .iter()
            .map(|t| u64::from(t.cumulative_latency_samples))
            .max()
            .unwrap_or(0)
            .max(master_pdc);
        let total_frames = if requested_len == 0 {
            0
        } else {
            align_up_128(requested_len.saturating_add(max_track_pdc))
        };

        let mut engine = AudioEngine::new(config);
        engine.hydrate_graph_immediate(graph, start_sample);

        let track_len = graph.track_len as usize;
        let mut track_meta = [(EntityId::NIL, 0u64); MAX_TRACKS];
        for (i, trk) in graph.tracks().iter().enumerate() {
            track_meta[i] = (trk.track_id, u64::from(trk.cumulative_latency_samples));
        }

        Self {
            engine,
            start_sample,
            requested_len,
            master_pdc,
            total_frames,
            rendered: 0,
            frames_emitted: 0,
            playback_clock: 0,
            track_len,
            track_meta,
            tap_nan_faults: 0,
        }
    }

    pub const fn total_requested(&self) -> u64 {
        self.requested_len
    }

    pub const fn is_done(&self) -> bool {
        self.rendered >= self.total_frames
    }

    pub fn nan_guard_faults(&self) -> u32 {
        self.engine
            .nan_guard_faults()
            .saturating_add(self.tap_nan_faults)
    }

    /// Advances the render by at most `max_quanta` quanta, invoking `master_sink` with
    /// PDC-trimmed Master stereo slices and `track_tap` with PDC-trimmed, NaN/Inf-sanitized
    /// per-track stereo slices.
    pub fn step<M>(
        &mut self,
        max_quanta: usize,
        assets: &dyn AssetReader,
        master_sink: &mut M,
        mut track_tap: Option<&mut dyn TrackTap>,
    ) -> StepResult
    where
        M: FnMut(&[f32], &[f32]),
    {
        let voice_source = AssetVoiceSource { assets };
        let silence = [0.0f32; RENDER_QUANTUM_SAMPLES];
        let silence_in: [&[f32]; 2] = [&silence, &silence];
        let mut q_out_l = [0.0f32; RENDER_QUANTUM_SAMPLES];
        let mut q_out_r = [0.0f32; RENDER_QUANTUM_SAMPLES];
        let mut tap_clean_l = [0.0f32; RENDER_QUANTUM_SAMPLES];
        let mut tap_clean_r = [0.0f32; RENDER_QUANTUM_SAMPLES];

        let mut quanta = 0usize;
        while self.rendered < self.total_frames && quanta < max_quanta {
            let transport = QuantumTransport {
                transport_sample: (self.start_sample + self.rendered) as i64,
                playback_clock: self.playback_clock,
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
            let rendered_now = self.rendered;
            let requested_len = self.requested_len;
            let track_len = self.track_len;
            let track_meta = &self.track_meta;
            let tap_faults = &mut self.tap_nan_faults;

            self.engine.process_quantum_with_tap(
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
                        let win_end = track_lat + requested_len;
                        let q_start = rendered_now;
                        let q_end = rendered_now + (RENDER_QUANTUM_SAMPLES as u64);
                        let ov_start = q_start.max(win_start);
                        let ov_end = q_end.min(win_end);
                        if ov_start < ov_end {
                            let lo = (ov_start - q_start) as usize;
                            let hi = (ov_end - q_start) as usize;
                            let n = hi - lo;
                            for i in 0..n {
                                tap_clean_l[i] = sanitize_tap_sample(trk_l[lo + i], tap_faults);
                                tap_clean_r[i] = sanitize_tap_sample(trk_r[lo + i], tap_faults);
                            }
                            tap.on_track_samples(track_id, &tap_clean_l[..n], &tap_clean_r[..n]);
                        }
                    }
                },
            );

            // Trim Master output strictly to [master_pdc .. master_pdc + requested_len).
            let m_start = self.master_pdc;
            let m_end = self.master_pdc + self.requested_len;
            let q_start = self.rendered;
            let q_end = self.rendered + (RENDER_QUANTUM_SAMPLES as u64);
            let ov_start = q_start.max(m_start);
            let ov_end = q_end.min(m_end);
            if ov_start < ov_end {
                let lo = (ov_start - q_start) as usize;
                let hi = (ov_end - q_start) as usize;
                master_sink(&q_out_l[lo..hi], &q_out_r[lo..hi]);
                self.frames_emitted += (hi - lo) as u64;
            }

            self.rendered += RENDER_QUANTUM_SAMPLES as u64;
            self.playback_clock = self
                .playback_clock
                .wrapping_add(RENDER_QUANTUM_SAMPLES as i32);
            quanta += 1;
        }

        StepResult {
            done: self.rendered >= self.total_frames,
            frames_emitted: self.frames_emitted,
            total_requested: self.requested_len,
            nan_guard_faults: self.nan_guard_faults(),
        }
    }
}

#[inline]
fn sanitize_tap_sample(s: f32, faults: &mut u32) -> f32 {
    if !s.is_finite() {
        *faults = faults.saturating_add(1);
        return 0.0;
    }
    canonical_f32(s.clamp(-MASTER_SAFETY_CEILING_LINEAR, MASTER_SAFETY_CEILING_LINEAR))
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
        track_tap: Option<&mut dyn TrackTap>,
        config: EngineConfig,
    ) -> RenderOutput {
        if end_sample <= start_sample {
            return RenderOutput {
                left: Vec::new(),
                right: Vec::new(),
                nan_guard_faults: 0,
            };
        }

        let requested_len = (end_sample - start_sample) as usize;
        let mut out_left = Vec::with_capacity(requested_len);
        let mut out_right = Vec::with_capacity(requested_len);

        let mut session = OfflineSession::new(graph, start_sample, end_sample, config);
        let mut sink = |l: &[f32], r: &[f32]| {
            out_left.extend_from_slice(l);
            out_right.extend_from_slice(r);
        };
        session.step(usize::MAX, assets, &mut sink, track_tap);
        debug_assert!(session.is_done());

        debug_assert_eq!(out_left.len(), requested_len);
        debug_assert_eq!(out_right.len(), requested_len);

        RenderOutput {
            left: out_left,
            right: out_right,
            nan_guard_faults: session.nan_guard_faults(),
        }
    }
}

#[inline]
pub const fn align_up_128(samples: u64) -> u64 {
    let q = RENDER_QUANTUM_SAMPLES as u64;
    samples.div_ceil(q) * q
}
