//! Deterministic spectral-flux onset detection and non-destructive slice-quantization
//! planning at 48_000 Hz / 960 PPQ (ADR 0001 §2.2 & ADR 0005 §2.3.C).

use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, MAX_NAME_BYTES, MAX_SONG_SAMPLES, PPQ};
use daw_model::{AudioAsset, Clip, ClipKind, TempoMap, Tick, TimelinePos, quantize_tick};
use rustfft::{FftPlanner, num_complex::Complex};
use std::collections::BTreeMap;
use std::f64::consts::PI;
use std::fmt;

/// STFT FFT length for onset detection (`1_024` samples = 21.33 ms @ 48 kHz).
pub const ONSET_FFT_SIZE: usize = 1_024;

/// STFT hop length for onset detection (`256` samples = 5.33 ms @ 48 kHz).
pub const ONSET_HOP_SIZE: usize = 256;

/// Samples per millisecond at canonical 48_000 Hz (`48`).
pub const SAMPLES_PER_MS: u64 = (CANONICAL_SAMPLE_RATE_HZ / 1_000) as u64;

/// Maximum allowed crossfade duration in milliseconds (`50 ms`, ADR 0005 §2.3.C).
pub const MAX_CROSSFADE_MS: u32 = 50;

/// Maximum cell writes allowed in a single atomic CRDT `ChangeBatch` (ADR 0002 / ADR 0005).
pub const MAX_WRITES_PER_BATCH: usize = 1_024;

/// Conservative CRDT cell writes per newly created audio `Clip` (used for pre-flight batch caps).
pub const CELLS_PER_NEW_CLIP: usize = 12;

/// Minimum raw peak amplitude required to treat a buffer as non-silent (`-100 dBFS`).
const ONSET_SIGNAL_FLOOR: f64 = 1e-5;

/// Minimum unnormalized spectral flux required to prevent noise-floor false positives.
const MIN_RAW_FLUX_FLOOR: f64 = 1e-3;

/// Configuration for deterministic spectral-flux onset detection.
#[derive(Copy, Clone, Debug, PartialEq)]
pub struct OnsetConfig {
    /// Threshold above local median normalized spectral flux in `[0.0, 1.0]` (default `0.15`).
    pub threshold: f32,
    /// Minimum refractory interval between consecutive onsets in milliseconds (default `30.0`).
    pub min_interval_ms: f32,
    /// Half-width in STFT frames for adaptive local median baseline (default `5` frames).
    pub median_window_frames: usize,
    /// Log magnitude compression factor `ln(1 + gamma * |X|)` (default `1000.0`).
    pub log_compression: f32,
}

impl Default for OnsetConfig {
    fn default() -> Self {
        Self {
            threshold: 0.15,
            min_interval_ms: 30.0,
            median_window_frames: 5,
            log_compression: 1_000.0,
        }
    }
}

/// Detected transient onset within a 48_000 Hz audio buffer.
#[derive(Copy, Clone, Debug, PartialEq)]
pub struct DetectedOnset {
    /// Refined sample offset relative to the start of the analyzed buffer.
    pub sample_offset: u64,
    /// Refined onset time in milliseconds (`sample_offset / 48.0`).
    pub time_ms: f32,
    /// Normalized spectral-flux strength in `[0.0, 1.0]`.
    pub strength: f32,
}

/// Grid timing error for a detected onset relative to a musical grid (for `daw detect-onsets`).
#[derive(Copy, Clone, Debug, PartialEq)]
pub struct OnsetGridTiming {
    /// Absolute timeline sample (`clip_start_sample + onset_offset_samples`).
    pub timeline_sample: u64,
    /// Unquantized musical tick resolved via `TempoMap::sample_to_tick`.
    pub timeline_tick: Tick,
    /// Nearest straight musical grid tick.
    pub nearest_grid_tick: Tick,
    /// Signed timing error in samples (`timeline_sample - nearest_grid_sample`; positive = late).
    pub error_samples: i64,
    /// Signed timing error in milliseconds (`error_samples / 48.0`; positive = late).
    pub error_ms: f32,
}

/// Parameters for non-destructive slice-and-crossfade quantization (`daw quantize --mode slice`).
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct SliceQuantizeParams {
    /// Musical grid size in ticks (from [`grid_token_to_ticks`]).
    pub grid_ticks: u64,
    /// Swing in basis points (`5_000..=7_500`; `5_000` = straight).
    pub swing_bp: u16,
    /// Pull strength in basis points (`0..=10_000`; `10_000` = 100% hard snap).
    pub strength_bp: u16,
    /// Equal-power crossfade overlap in milliseconds (`0..=50`).
    pub crossfade_ms: u32,
}

/// Single quantized sub-clip planned by [`plan_quantized_slices`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlannedSlice {
    /// Validated `Clip` ready to be assigned a fresh `EntityId` by the caller.
    pub clip: Clip,
    /// Original onset offset relative to the source clip start (samples).
    pub source_onset_offset_samples: u64,
    /// Original unquantized timeline tick of this onset.
    pub original_tick: Tick,
    /// Final quantized timeline tick (`clip.start == TimelinePos::Ticks(quantized_tick)`).
    pub quantized_tick: Tick,
    /// Final quantized timeline start sample resolved via `TempoMap`.
    pub quantized_start_sample: u64,
}

/// Atomic slice-quantization plan produced by [`plan_quantized_slices`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SliceQuantizePlan {
    /// Original clip must be tombstoned (`deleted = true`) in the same `ChangeBatch`.
    pub tombstone_original: bool,
    /// Ordered quantized sub-clips overlapping adjacent neighbors by `crossfade_samples`.
    pub slices: Vec<PlannedSlice>,
    /// Number of redundant onsets dropped after snapping to the same target tick.
    pub deduplicated_onsets: usize,
    /// Estimated CRDT cell write count (`slices.len() * CELLS_PER_NEW_CLIP + 1`).
    pub estimated_cell_writes: usize,
}

/// Structured fail-closed errors returned by [`plan_quantized_slices`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum QuantizePlanError {
    ClipDeleted,
    NotAudio,
    AssetMismatch,
    EmptyClip,
    InvalidGrid {
        grid_ticks: u64,
    },
    InvalidCrossfadeMs {
        crossfade_ms: u32,
        max_ms: u32,
    },
    NoValidOnsets,
    TimelineOutOfBounds,
    BatchLimitExceeded {
        slice_count: usize,
        estimated_writes: usize,
        max_writes: usize,
    },
}

impl fmt::Display for QuantizePlanError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ClipDeleted => write!(f, "cannot quantize a deleted clip"),
            Self::NotAudio => write!(f, "only audio clips can be sliced"),
            Self::AssetMismatch => write!(f, "clip asset_hash does not match provided AudioAsset"),
            Self::EmptyClip => write!(
                f,
                "clip has zero effective audio samples within asset bounds"
            ),
            Self::InvalidGrid { grid_ticks } => {
                write!(f, "invalid grid_ticks ({grid_ticks}): must be >= 1")
            }
            Self::InvalidCrossfadeMs {
                crossfade_ms,
                max_ms,
            } => write!(
                f,
                "crossfade_ms ({crossfade_ms}) exceeds maximum allowed ({max_ms} ms)"
            ),
            Self::NoValidOnsets => {
                write!(
                    f,
                    "no valid onset offsets fall within the clip's audio range"
                )
            }
            Self::TimelineOutOfBounds => {
                write!(
                    f,
                    "clip or quantized slice falls outside valid song timeline bounds"
                )
            }
            Self::BatchLimitExceeded {
                slice_count,
                estimated_writes,
                max_writes,
            } => write!(
                f,
                "quantizing into {slice_count} slices requires ~{estimated_writes} CRDT writes, exceeding MAX_WRITES_PER_BATCH ({max_writes})"
            ),
        }
    }
}

impl std::error::Error for QuantizePlanError {}

/// Parses canonical musical grid tokens into exact `PPQ = 960` tick intervals.
///
/// Supported tokens: `"1/4"`, `"1/8"`, `"1/16"`, `"1/32"`, `"1/8t"`, `"1/16t"`.
pub fn grid_token_to_ticks(token: &str) -> Option<u64> {
    let ppq = u64::from(PPQ);
    match token.trim() {
        "1/4" => Some(ppq),
        "1/8" => Some(ppq / 2),
        "1/16" => Some(ppq / 4),
        "1/32" => Some(ppq / 8),
        "1/8t" | "1/8T" => Some(ppq / 3),
        "1/16t" | "1/16T" => Some(ppq / 6),
        _ => None,
    }
}

/// Mixes a stereo buffer into a deterministic mono sum `0.5 * (L + R)` for onset analysis.
pub fn mix_stereo_to_mono(left: &[f32], right: &[f32]) -> Vec<f32> {
    let len = left.len().min(right.len());
    let mut mono = Vec::with_capacity(len);
    for i in 0..len {
        let l = if left[i].is_finite() { left[i] } else { 0.0 };
        let r = if right[i].is_finite() { right[i] } else { 0.0 };
        mono.push(0.5 * (l + r));
    }
    mono
}

/// Computes timing error in samples and milliseconds for a detected onset relative to a straight grid.
pub fn compute_onset_grid_timing(
    clip_start_sample: u64,
    onset_offset_samples: u64,
    tempo_map: &TempoMap,
    grid_ticks: u64,
) -> Option<OnsetGridTiming> {
    if grid_ticks == 0 {
        return None;
    }
    let timeline_sample = clip_start_sample.checked_add(onset_offset_samples)?;
    let timeline_tick = tempo_map.sample_to_tick(timeline_sample);
    let nearest_grid_tick = quantize_tick(timeline_tick, grid_ticks, 5_000, 10_000);
    let nearest_grid_sample = tempo_map.tick_to_sample(nearest_grid_tick).ok()?;
    let error_samples = (timeline_sample as i128 - nearest_grid_sample as i128)
        .clamp(i64::MIN as i128, i64::MAX as i128) as i64;
    let error_ms = (error_samples as f64 / SAMPLES_PER_MS as f64) as f32;

    Some(OnsetGridTiming {
        timeline_sample,
        timeline_tick,
        nearest_grid_tick,
        error_samples,
        error_ms,
    })
}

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
pub fn detect_onsets(mono_or_mix: &[f32], cfg: OnsetConfig) -> Vec<DetectedOnset> {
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

/// Builds a valid slice clip name guaranteed to be `<= MAX_NAME_BYTES` with valid UTF-8 and no NULs.
fn build_slice_name(base_name: &str, slice_index_1based: usize) -> String {
    let suffix = format!(" #{slice_index_1based}");
    let clean_base = base_name.replace('\0', "");
    let max_base_bytes = MAX_NAME_BYTES.saturating_sub(suffix.len());

    let mut cut = clean_base.len().min(max_base_bytes);
    while cut > 0 && !clean_base.is_char_boundary(cut) {
        cut -= 1;
    }

    let mut out = String::with_capacity(cut + suffix.len());
    out.push_str(&clean_base[..cut]);
    out.push_str(&suffix);
    out
}

/// Scales `(fade_in, fade_out)` proportionally in `u128` whenever `fade_in + fade_out > length_samples`,
/// matching ADR 0001 §2.5.B and guaranteeing `u64::from(fade_in) + u64::from(fade_out) <= length_samples`.
fn clamp_fades(fade_in: u64, fade_out: u64, length_samples: u64) -> (u32, u32) {
    let fi = fade_in.min(u64::from(u32::MAX)).min(length_samples);
    let fo = fade_out.min(u64::from(u32::MAX)).min(length_samples);
    let sum = fi + fo;
    if sum <= length_samples {
        return (fi as u32, fo as u32);
    }
    let scaled_out = ((u128::from(fo) * u128::from(length_samples)) / u128::from(sum)) as u64;
    let scaled_in = length_samples.saturating_sub(scaled_out);
    (
        scaled_in.min(u64::from(u32::MAX)) as u32,
        scaled_out.min(u64::from(u32::MAX)) as u32,
    )
}

/// Plans non-destructive slice-and-crossfade quantization for an audio clip (ADR 0005 §2.3.C).
///
/// - Snaps each onset's timeline tick via [`daw_model::quantize_tick`].
/// - Deduplicates multiple onsets snapping to the same target tick (keeping the onset closest
///   to the target tick, breaking ties toward the earlier onset).
/// - Trims each slice `i` to overlap slice `i + 1` by `crossfade_samples = crossfade_ms * 48`,
///   clamped to `asset.total_samples` and `MAX_SONG_SAMPLES`, and guarantees
///   `fade_in_samples + fade_out_samples <= length_samples` and `length_samples >= 1`.
/// - Fails closed with [`QuantizePlanError::BatchLimitExceeded`] if the planned CRDT write
///   count (`slices.len() * 12 + 1`) exceeds `MAX_WRITES_PER_BATCH` (`1_024`).
pub fn plan_quantized_slices(
    clip: &Clip,
    asset: &AudioAsset,
    tempo_map: &TempoMap,
    onset_offsets_samples: &[u64],
    params: SliceQuantizeParams,
) -> Result<SliceQuantizePlan, QuantizePlanError> {
    if clip.deleted {
        return Err(QuantizePlanError::ClipDeleted);
    }
    if params.grid_ticks == 0 {
        return Err(QuantizePlanError::InvalidGrid {
            grid_ticks: params.grid_ticks,
        });
    }
    if params.crossfade_ms > MAX_CROSSFADE_MS {
        return Err(QuantizePlanError::InvalidCrossfadeMs {
            crossfade_ms: params.crossfade_ms,
            max_ms: MAX_CROSSFADE_MS,
        });
    }

    let (
        asset_hash,
        clip_asset_offset,
        clip_length_samples,
        clip_gain_db,
        clip_fade_in,
        clip_fade_out,
    ) = match &clip.kind {
        ClipKind::Audio {
            asset_hash,
            asset_offset_samples,
            length_samples,
            gain_db,
            fade_in_samples,
            fade_out_samples,
        } => (
            *asset_hash,
            *asset_offset_samples,
            *length_samples,
            *gain_db,
            *fade_in_samples,
            *fade_out_samples,
        ),
        ClipKind::Midi { .. } => return Err(QuantizePlanError::NotAudio),
    };

    if asset.hash != asset_hash {
        return Err(QuantizePlanError::AssetMismatch);
    }
    if clip_length_samples == 0 || clip_asset_offset >= asset.total_samples {
        return Err(QuantizePlanError::EmptyClip);
    }

    let clip_effective_len =
        clip_length_samples.min(asset.total_samples.saturating_sub(clip_asset_offset));
    if clip_effective_len == 0 {
        return Err(QuantizePlanError::EmptyClip);
    }

    let clip_start_sample = match clip.start {
        TimelinePos::Samples(s) => {
            if s >= MAX_SONG_SAMPLES {
                return Err(QuantizePlanError::TimelineOutOfBounds);
            }
            s
        }
        TimelinePos::Ticks(t) => tempo_map
            .tick_to_sample(t)
            .map_err(|_| QuantizePlanError::TimelineOutOfBounds)?,
    };

    // Filter, sort, and deduplicate input onset offsets within `[0, clip_effective_len)`.
    let mut valid_offsets: Vec<u64> = onset_offsets_samples
        .iter()
        .copied()
        .filter(|&off| off < clip_effective_len)
        .collect();
    valid_offsets.sort_unstable();
    valid_offsets.dedup();

    if valid_offsets.is_empty() {
        return Err(QuantizePlanError::NoValidOnsets);
    }

    // Snap each onset to its target tick and deduplicate collisions by target tick.
    #[derive(Copy, Clone)]
    struct Candidate {
        onset_offset: u64,
        original_tick: Tick,
        quantized_tick: Tick,
        quantized_start_sample: u64,
        snap_distance_ticks: u64,
    }

    let mut by_target_tick: BTreeMap<Tick, Candidate> = BTreeMap::new();
    let mut deduplicated_onsets = 0usize;

    for onset_offset in valid_offsets {
        let orig_sample = clip_start_sample
            .checked_add(onset_offset)
            .ok_or(QuantizePlanError::TimelineOutOfBounds)?;
        let original_tick = tempo_map.sample_to_tick(orig_sample);
        let quantized_tick = quantize_tick(
            original_tick,
            params.grid_ticks,
            params.swing_bp,
            params.strength_bp,
        );
        let quantized_start_sample = tempo_map
            .tick_to_sample(quantized_tick)
            .map_err(|_| QuantizePlanError::TimelineOutOfBounds)?;
        if quantized_start_sample >= MAX_SONG_SAMPLES {
            return Err(QuantizePlanError::TimelineOutOfBounds);
        }

        let cand = Candidate {
            onset_offset,
            original_tick,
            quantized_tick,
            quantized_start_sample,
            snap_distance_ticks: original_tick.abs_diff(quantized_tick),
        };

        match by_target_tick.get(&quantized_tick) {
            Some(existing) => {
                deduplicated_onsets += 1;
                // Keep the onset closest to the quantized grid tick (ties favor earlier onset).
                if cand.snap_distance_ticks < existing.snap_distance_ticks {
                    by_target_tick.insert(quantized_tick, cand);
                }
            }
            None => {
                by_target_tick.insert(quantized_tick, cand);
            }
        }
    }

    let candidates: Vec<Candidate> = by_target_tick.into_values().collect();
    let slice_count = candidates.len();

    // Enforce atomic CRDT ChangeBatch write cap (12 cells per new clip + 1 delete cell).
    let estimated_cell_writes = slice_count
        .saturating_mul(CELLS_PER_NEW_CLIP)
        .saturating_add(1);
    if estimated_cell_writes > MAX_WRITES_PER_BATCH {
        return Err(QuantizePlanError::BatchLimitExceeded {
            slice_count,
            estimated_writes: estimated_cell_writes,
            max_writes: MAX_WRITES_PER_BATCH,
        });
    }

    let crossfade_samples = u64::from(params.crossfade_ms) * SAMPLES_PER_MS;
    let clip_end_in_asset = clip_asset_offset + clip_effective_len;

    // First pass: compute exact clamped lengths for every slice.
    let mut lengths = Vec::with_capacity(slice_count);
    for i in 0..slice_count {
        let cand = candidates[i];
        let slice_asset_offset = clip_asset_offset + cand.onset_offset;
        let max_asset_avail = asset.total_samples.saturating_sub(slice_asset_offset);
        let max_timeline_avail = MAX_SONG_SAMPLES.saturating_sub(cand.quantized_start_sample);

        let desired_len = if i + 1 < slice_count {
            let next_start = candidates[i + 1].quantized_start_sample;
            let gap = next_start.saturating_sub(cand.quantized_start_sample);
            gap.saturating_add(crossfade_samples)
        } else {
            clip_end_in_asset.saturating_sub(slice_asset_offset)
        };

        let clamped_len = desired_len
            .min(max_asset_avail)
            .min(max_timeline_avail)
            .max(1);
        lengths.push(clamped_len);
    }

    // Second pass: compute exact actual overlaps between adjacent slices for equal-power crossfades.
    let mut overlaps = vec![0_u64; slice_count.saturating_sub(1)];
    for i in 0..overlaps.len() {
        let slice_end = candidates[i]
            .quantized_start_sample
            .saturating_add(lengths[i]);
        let next_start = candidates[i + 1].quantized_start_sample;
        overlaps[i] = slice_end.saturating_sub(next_start).min(crossfade_samples);
    }

    let mut slices = Vec::with_capacity(slice_count);
    for i in 0..slice_count {
        let cand = candidates[i];
        let slice_asset_offset = clip_asset_offset + cand.onset_offset;
        let length_samples = lengths[i];

        let desired_fade_in = if i == 0 {
            if cand.onset_offset == 0 {
                u64::from(clip_fade_in)
            } else {
                0
            }
        } else {
            overlaps[i - 1]
        };

        let desired_fade_out = if i + 1 < slice_count {
            overlaps[i]
        } else {
            u64::from(clip_fade_out)
        };

        let (fade_in_samples, fade_out_samples) =
            clamp_fades(desired_fade_in, desired_fade_out, length_samples);

        let new_clip = Clip {
            track_id: clip.track_id,
            name: build_slice_name(&clip.name, i + 1),
            start: TimelinePos::Ticks(cand.quantized_tick),
            mute: clip.mute,
            kind: ClipKind::Audio {
                asset_hash,
                asset_offset_samples: slice_asset_offset,
                length_samples,
                gain_db: clip_gain_db,
                fade_in_samples,
                fade_out_samples,
            },
            deleted: false,
        };

        slices.push(PlannedSlice {
            clip: new_clip,
            source_onset_offset_samples: cand.onset_offset,
            original_tick: cand.original_tick,
            quantized_tick: cand.quantized_tick,
            quantized_start_sample: cand.quantized_start_sample,
        });
    }

    Ok(SliceQuantizePlan {
        tombstone_original: true,
        slices,
        deduplicated_onsets,
        estimated_cell_writes,
    })
}
