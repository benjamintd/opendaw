//! `detect_onsets` as it was before it could stream, with `rustfft`. Do not change: it proves
//! that the streaming form finds the same onsets.

use daw_analysis::{DetectedOnset, ONSET_FFT_SIZE, ONSET_HOP_SIZE, OnsetConfig, SAMPLES_PER_MS};
use rustfft::{FftPlanner, num_complex::Complex};
use std::f64::consts::PI;

const ONSET_SIGNAL_FLOOR: f64 = 1e-5;
const MIN_RAW_FLUX_FLOOR: f64 = 1e-3;

#[inline]
fn sanitize(x: f32) -> f64 {
    if x.is_finite() { f64::from(x) } else { 0.0 }
}

fn median_of_slice(vals: &mut [f64]) -> f64 {
    if vals.is_empty() {
        return 0.0;
    }
    vals.sort_by(|a, b| a.total_cmp(b));
    let mid = vals.len() / 2;
    if vals.len() % 2 == 1 {
        vals[mid]
    } else {
        0.5 * (vals[mid - 1] + vals[mid])
    }
}

/// Refines a coarse STFT frame peak to exact sub-frame sample precision within
/// `[center - 512, center + 512)`.
///
/// Locates the steepest short-window (32-sample = 0.67 ms) positive amplitude jump
/// inside the frame window, then walks to the first sample crossing 25% of that jump
/// above the immediate pre-transient baseline. Lands within 0–20 samples (< 0.5 ms)
/// on impulses and sharp percussive transients, even over sustained backgrounds.
fn refine_onset_sample(signal: &[f32], frame_center: usize) -> usize {
    let len = signal.len();
    if len == 0 {
        return 0;
    }

    let half = ONSET_FFT_SIZE / 2;
    let search_start = frame_center.saturating_sub(half);
    let search_end = (frame_center + half).min(len);
    if search_start >= search_end {
        return frame_center.min(len - 1);
    }

    const MICRO_WIN: usize = 32;
    const STEP: usize = 8;

    let mut best_jump = -1.0_f64;
    let mut best_pos = search_start;
    let mut best_pre_base = 0.0_f64;
    let mut best_post_peak = 0.0_f64;

    let mut pos = search_start;
    while pos < search_end {
        let post_end = (pos + MICRO_WIN).min(search_end);
        let mut post_peak = 0.0_f64;
        for &s in &signal[pos..post_end] {
            let a = sanitize(s).abs();
            if a > post_peak {
                post_peak = a;
            }
        }

        let pre_start = pos.saturating_sub(MICRO_WIN);
        let mut pre_peak = 0.0_f64;
        for &s in &signal[pre_start..pos] {
            let a = sanitize(s).abs();
            if a > pre_peak {
                pre_peak = a;
            }
        }

        let jump = post_peak - pre_peak;
        if jump > best_jump {
            best_jump = jump;
            best_pos = pos;
            best_pre_base = pre_peak;
            best_post_peak = post_peak;
        }
        pos += STEP;
    }

    if best_jump <= ONSET_SIGNAL_FLOOR {
        // Fallback: locate peak sample in the search window.
        let mut max_abs = -1.0_f64;
        let mut max_idx = search_start;
        for (offset, &s) in signal[search_start..search_end].iter().enumerate() {
            let a = sanitize(s).abs();
            if a > max_abs {
                max_abs = a;
                max_idx = search_start + offset;
            }
        }
        return max_idx;
    }

    // Walk forward through the winning jump region to find the exact leading sample.
    let refine_end = (best_pos + MICRO_WIN).min(search_end);
    let trigger = best_pre_base + 0.25 * (best_post_peak - best_pre_base);
    for (offset, &s) in signal[best_pos..refine_end].iter().enumerate() {
        if sanitize(s).abs() >= trigger {
            return best_pos + offset;
        }
    }

    best_pos
}

/// Detects transient onsets in a 48_000 Hz mono (or mixed-down) audio slice using
/// deterministic Hann-windowed STFT (`1_024`-pt FFT, `256`-sample hop) half-wave
/// rectified log spectral flux, adaptive local-median peak picking, refractory
/// debouncing, and sub-frame sample-level attack refinement.
pub fn detect_onsets_before_streaming(mono_or_mix: &[f32], cfg: OnsetConfig) -> Vec<DetectedOnset> {
    let len = mono_or_mix.len();
    if len == 0 {
        return Vec::new();
    }

    // Quick silence gate.
    let mut signal_peak = 0.0_f64;
    for &s in mono_or_mix {
        let a = sanitize(s).abs();
        if a > signal_peak {
            signal_peak = a;
        }
    }
    if signal_peak <= ONSET_SIGNAL_FLOOR {
        return Vec::new();
    }

    let threshold = f64::from(if cfg.threshold.is_finite() {
        cfg.threshold.clamp(0.01, 0.99)
    } else {
        0.15
    });
    let min_interval_ms = f64::from(if cfg.min_interval_ms.is_finite() {
        cfg.min_interval_ms.max(0.0)
    } else {
        30.0
    });
    let min_interval_samples = libm::round(min_interval_ms * (SAMPLES_PER_MS as f64)) as u64;
    let compression = f64::from(
        if cfg.log_compression.is_finite() && cfg.log_compression > 0.0 {
            cfg.log_compression
        } else {
            1_000.0
        },
    );

    // Centered STFT frames: frame `m` is centered at sample `m * ONSET_HOP_SIZE`.
    let num_frames = (len / ONSET_HOP_SIZE) + 1;
    let bins = ONSET_FFT_SIZE / 2 + 1;
    let half = ONSET_FFT_SIZE / 2;

    let mut window = [0.0_f64; ONSET_FFT_SIZE];
    for (n, w) in window.iter_mut().enumerate() {
        *w = 0.5 * (1.0 - libm::cos(2.0 * PI * (n as f64) / (ONSET_FFT_SIZE as f64)));
    }

    let mut planner = FftPlanner::<f64>::new();
    let fft = planner.plan_fft_forward(ONSET_FFT_SIZE);
    let mut fft_buf = vec![Complex::new(0.0_f64, 0.0_f64); ONSET_FFT_SIZE];
    let mut scratch = vec![Complex::new(0.0_f64, 0.0_f64); fft.get_inplace_scratch_len()];

    let mut prev_log_mag = vec![0.0_f64; bins];
    let mut flux = vec![0.0_f64; num_frames];
    let inv_fft_size = 1.0 / (ONSET_FFT_SIZE as f64);
    let mut max_flux = 0.0_f64;

    for (m, flux_slot) in flux.iter_mut().enumerate() {
        let center = (m * ONSET_HOP_SIZE) as isize;
        let frame_start = center - (half as isize);

        for (n, slot) in fft_buf.iter_mut().enumerate() {
            let src_idx = frame_start + (n as isize);
            let sample = if src_idx >= 0 && (src_idx as usize) < len {
                sanitize(mono_or_mix[src_idx as usize])
            } else {
                0.0
            };
            *slot = Complex::new(sample * window[n], 0.0);
        }

        fft.process_with_scratch(&mut fft_buf, &mut scratch);

        let mut frame_flux = 0.0_f64;
        for k in 0..bins {
            let mag = fft_buf[k].norm() * inv_fft_size;
            let log_mag = libm::log(1.0 + compression * mag);
            let diff = log_mag - prev_log_mag[k];
            if diff > 0.0 {
                frame_flux += diff;
            }
            prev_log_mag[k] = log_mag;
        }

        *flux_slot = frame_flux;
        if frame_flux > max_flux {
            max_flux = frame_flux;
        }
    }

    if max_flux <= MIN_RAW_FLUX_FLOOR || !max_flux.is_finite() {
        return Vec::new();
    }

    // Normalize flux into `[0.0, 1.0]` for gain-invariant adaptive peak picking.
    let norm_flux: Vec<f64> = flux.iter().map(|&f| f / max_flux).collect();

    // Adaptive local-median peak picking.
    let med_radius = cfg.median_window_frames;
    let peak_radius = 1usize;
    let mut scratch_med = Vec::with_capacity(med_radius * 2 + 1);
    let mut raw_candidates: Vec<(u64, f32)> = Vec::new();

    for m in 0..num_frames {
        let val = norm_flux[m];
        if val <= 0.0 {
            continue;
        }

        // Strict leading-edge local maximum within `±peak_radius`.
        let mut is_local_max = true;
        let lo_p = m.saturating_sub(peak_radius);
        let hi_p = (m + peak_radius).min(num_frames - 1);
        for (offset, &neighbor) in norm_flux[lo_p..=hi_p].iter().enumerate() {
            let n = lo_p + offset;
            if n < m && neighbor >= val {
                is_local_max = false;
                break;
            }
            if n > m && neighbor > val {
                is_local_max = false;
                break;
            }
        }
        if !is_local_max {
            continue;
        }

        // Local median baseline over `[m - med_radius ..= m + med_radius]`.
        let lo_m = m.saturating_sub(med_radius);
        let hi_m = (m + med_radius).min(num_frames - 1);
        scratch_med.clear();
        scratch_med.extend_from_slice(&norm_flux[lo_m..=hi_m]);
        let local_med = median_of_slice(&mut scratch_med);

        if val >= local_med + threshold {
            let refined = refine_onset_sample(mono_or_mix, m * ONSET_HOP_SIZE) as u64;
            raw_candidates.push((refined, val.clamp(0.0, 1.0) as f32));
        }
    }

    // Sort by sample offset and enforce refractory interval (keeping the stronger peak on conflict).
    raw_candidates.sort_by_key(|&(sample, _)| sample);

    let mut accepted: Vec<DetectedOnset> = Vec::with_capacity(raw_candidates.len());
    for (sample_offset, strength) in raw_candidates {
        if let Some(last) = accepted.last_mut()
            && sample_offset.saturating_sub(last.sample_offset) < min_interval_samples
        {
            if strength > last.strength {
                last.sample_offset = sample_offset;
                last.time_ms = (sample_offset as f64 / SAMPLES_PER_MS as f64) as f32;
                last.strength = strength;
            }
            continue;
        }

        accepted.push(DetectedOnset {
            sample_offset,
            time_ms: (sample_offset as f64 / SAMPLES_PER_MS as f64) as f32,
            strength,
        });
    }

    accepted
}
