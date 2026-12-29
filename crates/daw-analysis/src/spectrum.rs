//! Core deterministic audio telemetry, stereo field metrics, and 7-band Welch FFT spectrum
//! at 48_000 Hz (ADR 0005 §2.3.C).
//!
//! Designed for zero `NaN` / `±Inf` outputs on silence, zero-length, or short buffers.

use daw_model::limits::CANONICAL_SAMPLE_RATE_HZ;
use rustfft::{FftPlanner, num_complex::Complex};
use std::f64::consts::PI;

/// FFT length for 7-band perceptual spectrum analysis (`4_096` samples = 85.33 ms @ 48 kHz).
pub const SPECTRUM_FFT_SIZE: usize = 4_096;

/// 50% overlap hop length for Welch spectrum estimation (`2_048` samples).
pub const SPECTRUM_HOP_SIZE: usize = SPECTRUM_FFT_SIZE / 2;

/// Energy floor below which signals are treated as digital silence (`-200 dB`).
const ENERGY_SILENCE_EPS: f64 = 1e-20;

/// Magnitude floor below which spectral centroid returns `None`.
const MAGNITUDE_SILENCE_EPS: f64 = 1e-10;

/// Seven perceptual frequency bands in dBFS (one-sided Parseval-normalized Welch PSD).
///
/// Any band with zero / sub-floor energy is `None` (serializing as JSON `null`, never `-inf`).
#[derive(Copy, Clone, Debug, Default, PartialEq)]
pub struct SpectrumBands {
    /// Sub-bass: `20 Hz .. 60 Hz`.
    pub sub_20_60hz: Option<f32>,
    /// Bass: `60 Hz .. 250 Hz`.
    pub bass_60_250hz: Option<f32>,
    /// Low-mid: `250 Hz .. 500 Hz`.
    pub low_mid_250_500hz: Option<f32>,
    /// Midrange: `500 Hz .. 2_000 Hz`.
    pub mid_500_2khz: Option<f32>,
    /// Upper-mid: `2_000 Hz .. 4_000 Hz`.
    pub upper_mid_2k_4khz: Option<f32>,
    /// Presence: `4_000 Hz .. 8_000 Hz`.
    pub presence_4k_8khz: Option<f32>,
    /// Air / brilliance: `8_000 Hz ..= 20_000 Hz`.
    pub air_8k_20khz: Option<f32>,
}

/// Core deterministic stereo audio telemetry returned by [`analyze_core`].
#[derive(Copy, Clone, Debug, PartialEq)]
pub struct CoreAudioMetrics {
    /// Maximum sample peak across L/R in dBFS (`None` on silence).
    pub sample_peak_dbfs: Option<f32>,
    /// Overall stereo RMS level in dBFS (`None` on silence).
    pub rms_dbfs: Option<f32>,
    /// Crest factor (`sample_peak_dbfs - rms_dbfs`) in dB (`0.0` on silence).
    pub crest_factor_db: f32,
    /// Total number of channel samples with `|x| >= 1.0`.
    pub clipped_samples: u64,
    /// Dominant signed DC offset across L/R (`0.0` on empty/silent buffers).
    pub dc_offset: f32,
    /// Right-minus-left RMS balance in dB (`None` if either channel is silent).
    pub lr_balance_db: Option<f32>,
    /// Stereo Pearson phase correlation in `[-1.0, +1.0]` (`0.0` on silence or mono-silent side).
    pub correlation: f32,
    /// Side-to-Mid energy ratio in dB (`None` on silence, pure mono, or pure out-of-phase).
    pub side_to_mid_db: Option<f32>,
    /// Seven-band perceptual spectrum levels in dBFS.
    pub spectrum_db: SpectrumBands,
    /// Magnitude-weighted spectral centroid in Hz (`None` on silence).
    pub spectral_centroid_hz: Option<f32>,
}

impl Default for CoreAudioMetrics {
    fn default() -> Self {
        Self {
            sample_peak_dbfs: None,
            rms_dbfs: None,
            crest_factor_db: 0.0,
            clipped_samples: 0,
            dc_offset: 0.0,
            lr_balance_db: None,
            correlation: 0.0,
            side_to_mid_db: None,
            spectrum_db: SpectrumBands::default(),
            spectral_centroid_hz: None,
        }
    }
}

#[inline]
fn sanitize(x: f32) -> f64 {
    if x.is_finite() { f64::from(x) } else { 0.0 }
}

#[inline]
fn power_to_db(power: f64) -> Option<f32> {
    if !power.is_finite() || power <= ENERGY_SILENCE_EPS {
        return None;
    }
    let db = 10.0 * libm::log10(power);
    if db.is_finite() {
        Some(db as f32)
    } else {
        None
    }
}

/// Computes the 7-band Welch PSD spectrum and spectral centroid for a stereo 48 kHz buffer.
///
/// Uses a deterministic 4,096-pt Hann-windowed `rustfft` with 50% overlap (zero-padded
/// cleanly when `len < 4_096`). Averages left and right power spectra (`0.5 * (|XL|^2 + |XR|^2)`)
/// so anti-phase stereo signals do not cancel to silence.
pub fn analyze_spectrum(left: &[f32], right: &[f32]) -> (SpectrumBands, Option<f32>) {
    let len = left.len().min(right.len());
    if len == 0 {
        return (SpectrumBands::default(), None);
    }

    let mut planner = FftPlanner::<f64>::new();
    let fft = planner.plan_fft_forward(SPECTRUM_FFT_SIZE);

    let bins = SPECTRUM_FFT_SIZE / 2 + 1;
    let mut avg_power = vec![0.0_f64; bins];
    let mut buf_l = vec![Complex::new(0.0_f64, 0.0_f64); SPECTRUM_FFT_SIZE];
    let mut buf_r = vec![Complex::new(0.0_f64, 0.0_f64); SPECTRUM_FFT_SIZE];
    let mut scratch = vec![Complex::new(0.0_f64, 0.0_f64); fft.get_inplace_scratch_len()];

    if len < SPECTRUM_FFT_SIZE {
        // Short buffer: apply a length-matched Hann window (or unity for 1 sample) and zero-pad.
        let mut win_sq_sum = 0.0_f64;
        for i in 0..len {
            let w = if len == 1 {
                1.0
            } else {
                0.5 * (1.0 - libm::cos(2.0 * PI * (i as f64) / (len as f64)))
            };
            win_sq_sum += w * w;
            buf_l[i] = Complex::new(sanitize(left[i]) * w, 0.0);
            buf_r[i] = Complex::new(sanitize(right[i]) * w, 0.0);
        }
        // Remaining indices `len..SPECTRUM_FFT_SIZE` are already zero.
        fft.process_with_scratch(&mut buf_l, &mut scratch);
        fft.process_with_scratch(&mut buf_r, &mut scratch);

        let scale = 1.0 / ((SPECTRUM_FFT_SIZE as f64) * win_sq_sum.max(1e-12));
        for k in 0..bins {
            let p_l = buf_l[k].norm_sqr();
            let p_r = buf_r[k].norm_sqr();
            let one_sided = if k == 0 || k == SPECTRUM_FFT_SIZE / 2 {
                1.0
            } else {
                2.0
            };
            avg_power[k] = 0.5 * (p_l + p_r) * one_sided * scale;
        }
    } else {
        // Precompute periodic 4,096-pt Hann window.
        let mut window = vec![0.0_f64; SPECTRUM_FFT_SIZE];
        let mut win_sq_sum = 0.0_f64;
        for (n, w) in window.iter_mut().enumerate() {
            let val = 0.5 * (1.0 - libm::cos(2.0 * PI * (n as f64) / (SPECTRUM_FFT_SIZE as f64)));
            *w = val;
            win_sq_sum += val * val;
        }

        let scale = 1.0 / ((SPECTRUM_FFT_SIZE as f64) * win_sq_sum);
        let mut frame_count = 0usize;
        let mut start = 0usize;

        while start + SPECTRUM_FFT_SIZE <= len {
            for n in 0..SPECTRUM_FFT_SIZE {
                let w = window[n];
                buf_l[n] = Complex::new(sanitize(left[start + n]) * w, 0.0);
                buf_r[n] = Complex::new(sanitize(right[start + n]) * w, 0.0);
            }
            fft.process_with_scratch(&mut buf_l, &mut scratch);
            fft.process_with_scratch(&mut buf_r, &mut scratch);

            for k in 0..bins {
                let p_l = buf_l[k].norm_sqr();
                let p_r = buf_r[k].norm_sqr();
                let one_sided = if k == 0 || k == SPECTRUM_FFT_SIZE / 2 {
                    1.0
                } else {
                    2.0
                };
                avg_power[k] += 0.5 * (p_l + p_r) * one_sided * scale;
            }

            frame_count += 1;
            start += SPECTRUM_HOP_SIZE;
        }

        if frame_count > 0 {
            let inv_frames = 1.0 / (frame_count as f64);
            for p in &mut avg_power {
                *p *= inv_frames;
            }
        }
    }

    let bin_hz = (CANONICAL_SAMPLE_RATE_HZ as f64) / (SPECTRUM_FFT_SIZE as f64);

    let mut p_sub = 0.0_f64;
    let mut p_bass = 0.0_f64;
    let mut p_low_mid = 0.0_f64;
    let mut p_mid = 0.0_f64;
    let mut p_upper_mid = 0.0_f64;
    let mut p_presence = 0.0_f64;
    let mut p_air = 0.0_f64;

    let mut total_mag = 0.0_f64;
    let mut weighted_freq = 0.0_f64;

    for (k, &power) in avg_power.iter().enumerate().skip(1) {
        let freq_hz = (k as f64) * bin_hz;
        let mag = libm::sqrt(power.max(0.0));
        total_mag += mag;
        weighted_freq += freq_hz * mag;

        if (20.0..60.0).contains(&freq_hz) {
            p_sub += power;
        } else if (60.0..250.0).contains(&freq_hz) {
            p_bass += power;
        } else if (250.0..500.0).contains(&freq_hz) {
            p_low_mid += power;
        } else if (500.0..2_000.0).contains(&freq_hz) {
            p_mid += power;
        } else if (2_000.0..4_000.0).contains(&freq_hz) {
            p_upper_mid += power;
        } else if (4_000.0..8_000.0).contains(&freq_hz) {
            p_presence += power;
        } else if (8_000.0..=20_000.0).contains(&freq_hz) {
            p_air += power;
        }
    }

    let bands = SpectrumBands {
        sub_20_60hz: power_to_db(p_sub),
        bass_60_250hz: power_to_db(p_bass),
        low_mid_250_500hz: power_to_db(p_low_mid),
        mid_500_2khz: power_to_db(p_mid),
        upper_mid_2k_4khz: power_to_db(p_upper_mid),
        presence_4k_8khz: power_to_db(p_presence),
        air_8k_20khz: power_to_db(p_air),
    };

    let centroid = if total_mag > MAGNITUDE_SILENCE_EPS {
        let c = weighted_freq / total_mag;
        if c.is_finite() { Some(c as f32) } else { None }
    } else {
        None
    };

    (bands, centroid)
}

/// Computes core deterministic time-domain, stereo-field, and spectral metrics for stereo 48 kHz audio.
///
/// Guarantees zero `NaN` or `±Inf` values on silence, empty, or short buffers.
pub fn analyze_core(left: &[f32], right: &[f32]) -> CoreAudioMetrics {
    let len = left.len().min(right.len());
    if len == 0 {
        return CoreAudioMetrics::default();
    }

    let mut peak_lin = 0.0_f64;
    let mut sum_l = 0.0_f64;
    let mut sum_r = 0.0_f64;
    let mut sum_l_sq = 0.0_f64;
    let mut sum_r_sq = 0.0_f64;
    let mut dot_lr = 0.0_f64;
    let mut sum_mid_sq = 0.0_f64;
    let mut sum_side_sq = 0.0_f64;
    let mut clipped_samples = 0_u64;

    for i in 0..len {
        let l = sanitize(left[i]);
        let r = sanitize(right[i]);

        let abs_l = l.abs();
        let abs_r = r.abs();
        if abs_l > peak_lin {
            peak_lin = abs_l;
        }
        if abs_r > peak_lin {
            peak_lin = abs_r;
        }
        if abs_l >= 1.0 {
            clipped_samples += 1;
        }
        if abs_r >= 1.0 {
            clipped_samples += 1;
        }

        sum_l += l;
        sum_r += r;
        sum_l_sq += l * l;
        sum_r_sq += r * r;
        dot_lr += l * r;

        let mid = 0.5 * (l + r);
        let side = 0.5 * (l - r);
        sum_mid_sq += mid * mid;
        sum_side_sq += side * side;
    }

    let len_f64 = len as f64;
    let sample_peak_dbfs = if peak_lin > 0.0 && peak_lin.is_finite() {
        let db = 20.0 * libm::log10(peak_lin);
        if db.is_finite() {
            Some(db as f32)
        } else {
            None
        }
    } else {
        None
    };

    let mean_sq_stereo = (sum_l_sq + sum_r_sq) / (2.0 * len_f64);
    let rms_dbfs = power_to_db(mean_sq_stereo);

    let crest_factor_db = match (sample_peak_dbfs, rms_dbfs) {
        (Some(peak_db), Some(rms_db)) => (peak_db - rms_db).max(0.0),
        _ => 0.0,
    };

    let dc_l = sum_l / len_f64;
    let dc_r = sum_r / len_f64;
    let dc_dom = if dc_l.abs() >= dc_r.abs() { dc_l } else { dc_r };
    let dc_offset = if dc_dom.is_finite() {
        let v = dc_dom as f32;
        if v == 0.0 { 0.0 } else { v }
    } else {
        0.0
    };

    let rms_l_sq = sum_l_sq / len_f64;
    let rms_r_sq = sum_r_sq / len_f64;
    let lr_balance_db = if rms_l_sq > ENERGY_SILENCE_EPS && rms_r_sq > ENERGY_SILENCE_EPS {
        let bal = 10.0 * libm::log10(rms_r_sq / rms_l_sq);
        if bal.is_finite() {
            Some(bal as f32)
        } else {
            None
        }
    } else {
        None
    };

    let corr_denom = libm::sqrt(sum_l_sq * sum_r_sq);
    let correlation = if corr_denom > ENERGY_SILENCE_EPS && corr_denom.is_finite() {
        let c = (dot_lr / corr_denom).clamp(-1.0, 1.0);
        if c.is_finite() { c as f32 } else { 0.0 }
    } else {
        0.0
    };

    let side_to_mid_db = if sum_mid_sq > ENERGY_SILENCE_EPS && sum_side_sq > ENERGY_SILENCE_EPS {
        let s2m = 10.0 * libm::log10(sum_side_sq / sum_mid_sq);
        if s2m.is_finite() {
            Some(s2m as f32)
        } else {
            None
        }
    } else {
        None
    };

    let (spectrum_db, spectral_centroid_hz) = analyze_spectrum(left, right);

    CoreAudioMetrics {
        sample_peak_dbfs,
        rms_dbfs,
        crest_factor_db,
        clipped_samples,
        dc_offset,
        lr_balance_db,
        correlation,
        side_to_mid_db,
        spectrum_db,
        spectral_centroid_hz,
    }
}
