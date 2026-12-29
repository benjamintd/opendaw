//! Sample-accurate internal metronome phase-locked to `CompiledGraph.tempo_segments`
//! and `time_sig_num / time_sig_den`, including negative `transport_sample` count-in clicks.
//!
//! Synthesis:
//! - Downbeat (beat 0 of bar): `1_000 Hz` sine burst, `15 ms` exponential decay (`libm`)
//! - Other beats: `750 Hz` sine burst, `15 ms` exponential decay (`libm`)
//! - Zero heap allocations, pure-Rust `libm`, zero FMA.

use core::f32::consts::PI;
use daw_model::TempoSegment;
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, DEFAULT_BPM_MILLI, PPQ};

const SAMPLE_RATE: f32 = CANONICAL_SAMPLE_RATE_HZ as f32;
const NUM: u128 = (CANONICAL_SAMPLE_RATE_HZ as u128) * 60_000;
const DOWNBEAT_HZ: f32 = 1_000.0;
const BEAT_HZ: f32 = 750.0;
const DECAY_TIME_SEC: f32 = 0.015;
const DECAY_SAMPLES: f32 = DECAY_TIME_SEC * SAMPLE_RATE; // 720.0 samples
/// Click duration cutoff (~90 ms => exp(-6) ≈ 0.0025; flush cleanly to silent).
const CLICK_MAX_SAMPLES: u32 = 4_320;
const CLICK_AMPLITUDE: f32 = 0.5;

/// Zero-allocation sample-accurate metronome synthesizer.
#[derive(Clone, Debug, Default)]
pub struct Metronome {
    active: bool,
    age_samples: u32,
    freq_hz: f32,
}

impl Metronome {
    pub const fn new() -> Self {
        Self {
            active: false,
            age_samples: 0,
            freq_hz: BEAT_HZ,
        }
    }

    pub fn reset(&mut self) {
        self.active = false;
        self.age_samples = 0;
    }

    /// Mixes metronome clicks for the contiguous playback segment `[start_sample .. start_sample + len)`
    /// into `out_l[offset .. offset + len]` and `out_r[offset .. offset + len]`.
    #[allow(clippy::too_many_arguments)]
    pub fn mix_segment(
        &mut self,
        tempo_segments: &[TempoSegment],
        time_sig_num: u8,
        time_sig_den: u8,
        start_sample: i64,
        offset: usize,
        len: usize,
        gain: f32,
        out_l: &mut [f32],
        out_r: &mut [f32],
    ) {
        if len == 0 {
            return;
        }
        let g = if gain.is_finite() {
            gain.clamp(0.0, 2.0)
        } else {
            0.0
        };

        let trigger = find_beat_trigger(
            tempo_segments,
            time_sig_num,
            time_sig_den,
            start_sample,
            len,
        );

        for k in 0..len {
            if let Some((trig_off, is_downbeat)) = trigger
                && k == trig_off
            {
                self.active = true;
                self.age_samples = 0;
                self.freq_hz = if is_downbeat { DOWNBEAT_HZ } else { BEAT_HZ };
            }

            if self.active {
                let age = self.age_samples as f32;
                let env = libm::expf(-age / DECAY_SAMPLES);
                let osc = libm::sinf(2.0 * PI * self.freq_hz * (age / SAMPLE_RATE));
                let sample = env * osc * CLICK_AMPLITUDE * g;
                out_l[offset + k] += sample;
                out_r[offset + k] += sample;

                self.age_samples += 1;
                if self.age_samples >= CLICK_MAX_SAMPLES {
                    self.active = false;
                }
            }
        }
    }
}

/// Returns `Some((offset_in_segment, is_downbeat))` if a beat boundary falls within
/// `[start_sample .. start_sample + len)`.
///
/// Because even at `MAX_BPM_MILLI = 400_000` and `time_sig_den = 32` one beat is
/// `900` samples (`> 128`), at most one beat can occur inside any segment of length `<= 128`.
fn find_beat_trigger(
    tempo_segments: &[TempoSegment],
    time_sig_num: u8,
    time_sig_den: u8,
    start_sample: i64,
    len: usize,
) -> Option<(usize, bool)> {
    let ts_num = time_sig_num.max(1) as u64;
    let ts_den = match time_sig_den {
        1 | 2 | 4 | 8 | 16 | 32 => time_sig_den as u64,
        _ => 4,
    };
    let beat_ticks: u64 = (PPQ as u64 * 4) / ts_den;
    let end_sample = start_sample + (len as i64);

    // Case 1: segment straddles sample 0 (Bar 1 Beat 1 — always a downbeat!).
    if start_sample <= 0 && end_sample > 0 {
        return Some(((-start_sample) as usize, true));
    }

    // Case 2: strictly negative count-in pre-roll (`end_sample <= 0`).
    if end_sample <= 0 {
        let bpm0 = tempo_segments
            .first()
            .map_or(DEFAULT_BPM_MILLI, |s| s.bpm_milli)
            .max(1);
        let den = (bpm0 as u128) * (PPQ as u128);
        let beat_num = (beat_ticks as u128) * NUM;

        // Beat -k (k >= 1) is located at `-((k * beat_ticks * NUM) / DEN)`.
        // As k increases, sample becomes more negative.
        let abs_end = (-end_sample) as u128; // >= 0
        let k_start = ((abs_end * den) / beat_num).max(1);

        for k in k_start..=k_start + 2 {
            let s = -(((k * beat_num) / den) as i64);
            if s >= start_sample && s < end_sample {
                let beat_idx_signed = -(k as i64);
                let is_downbeat = beat_idx_signed.rem_euclid(ts_num as i64) == 0;
                return Some(((s - start_sample) as usize, is_downbeat));
            }
        }
        return None;
    }

    // Case 3: strictly positive (`start_sample > 0`).
    let s_start = start_sample as u64;
    let s_end = end_sample as u64;
    let tick_lo = sample_to_tick_segs(tempo_segments, s_start);
    let b0 = tick_lo / beat_ticks;

    for b in b0..=b0 + 2 {
        let beat_tick = b.saturating_mul(beat_ticks);
        let beat_s = tick_to_sample_segs(tempo_segments, beat_tick);
        if beat_s >= s_start && beat_s < s_end {
            let is_downbeat = (b % ts_num) == 0;
            return Some(((beat_s - s_start) as usize, is_downbeat));
        }
    }
    None
}

fn tick_to_sample_segs(segs: &[TempoSegment], tick: u64) -> u64 {
    if segs.is_empty() {
        let den = (DEFAULT_BPM_MILLI as u128) * (PPQ as u128);
        return (((tick as u128) * NUM) / den) as u64;
    }
    let idx = match segs.binary_search_by_key(&tick, |s| s.start_tick) {
        Ok(i) => i,
        Err(next) => next.saturating_sub(1),
    };
    let seg = segs[idx];
    let dt = (tick - seg.start_tick) as u128;
    let den = (seg.bpm_milli.max(1) as u128) * (PPQ as u128);
    seg.start_sample.saturating_add(((dt * NUM) / den) as u64)
}

fn sample_to_tick_segs(segs: &[TempoSegment], sample: u64) -> u64 {
    if segs.is_empty() {
        let den = (DEFAULT_BPM_MILLI as u128) * (PPQ as u128);
        return ((((sample as u128) + 1) * den - 1) / NUM) as u64;
    }
    let idx = match segs.binary_search_by_key(&sample, |s| s.start_sample) {
        Ok(i) => i,
        Err(next) => next.saturating_sub(1),
    };
    let seg = segs[idx];
    let ds = (sample - seg.start_sample) as u128;
    let den = (seg.bpm_milli.max(1) as u128) * (PPQ as u128);
    let dt = ((ds + 1) * den - 1) / NUM;
    seg.start_tick.saturating_add(dt as u64)
}
