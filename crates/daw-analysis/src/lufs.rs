//! ITU-R BS.1770-4 K-weighted loudness measurement at 48_000 Hz (ADR 0005 §2.3.C).
//!
//! Pure-Rust deterministic implementation using exact BS.1770-4 48 kHz biquad
//! coefficients, `f64` internal filter state for numerical stability on the
//! 38 Hz RLB high-pass pole, and `libm::log10` for cross-platform determinism.

use daw_model::limits::CANONICAL_SAMPLE_RATE_HZ;

/// ITU-R BS.1770-4 loudness block length: 400 ms at 48_000 Hz (`19_200` samples).
pub const LUFS_BLOCK_SAMPLES: usize = (CANONICAL_SAMPLE_RATE_HZ as usize * 4) / 10;

/// ITU-R BS.1770-4 loudness block hop (75% overlap): 100 ms at 48_000 Hz (`4_800` samples).
pub const LUFS_HOP_SAMPLES: usize = (CANONICAL_SAMPLE_RATE_HZ as usize) / 10;

/// Number of 100 ms sub-blocks in one 400 ms momentary loudness block.
const SUBBLOCKS_PER_MOMENTARY: usize = 4;

/// True 3.0 s short-term loudness sliding window at 48_000 Hz (`144_000` samples).
pub const SHORT_TERM_WINDOW_SAMPLES: usize = (CANONICAL_SAMPLE_RATE_HZ as usize) * 3;

/// Number of 100 ms sub-blocks in one 3.0 s short-term loudness window.
const SUBBLOCKS_PER_SHORT_TERM: usize = 30;

/// Absolute gating threshold in LKFS (`-70.0 LKFS`).
pub const ABSOLUTE_GATE_LKFS: f64 = -70.0;

/// Relative gating offset in LU (`-10.0 LU` below ungated mean).
pub const RELATIVE_GATE_OFFSET_LU: f64 = -10.0;

/// ITU-R BS.1770-4 loudness offset constant (`-0.691 dB`).
const BS1770_OFFSET_DB: f64 = -0.691;

/// Energy floor below which audio is treated as digital silence (`-200 dB`).
const ENERGY_SILENCE_EPS: f64 = 1e-20;

/// ITU-R BS.1770-4 Stage 1: Acoustic head-model high-shelf pre-filter (+4 dB) @ 48 kHz.
const STAGE1_B0: f64 = 1.53512485958697;
const STAGE1_B1: f64 = -2.69169618940638;
const STAGE1_B2: f64 = 1.19839281085285;
const STAGE1_A1: f64 = -1.69065929318241;
const STAGE1_A2: f64 = 0.73248077421585;

/// ITU-R BS.1770-4 Stage 2: Revised Low-frequency B-curve (RLB) high-pass filter @ 48 kHz.
const STAGE2_B0: f64 = 1.0;
const STAGE2_B1: f64 = -2.0;
const STAGE2_B2: f64 = 1.0;
const STAGE2_A1: f64 = -1.99004745483398;
const STAGE2_A2: f64 = 0.99007225036621;

/// Aggregated single-pass loudness metrics for stereo 48 kHz audio.
#[derive(Clone, Debug, PartialEq)]
pub struct LufsReport {
    /// Gated ITU-R BS.1770-4 integrated loudness in LUFS/LKFS (`None` if `< 400 ms` or silent/gated out).
    pub integrated_lufs: Option<f32>,
    /// Maximum 3.0 s short-term loudness in LUFS (`None` if `< 3.0 s` or silent).
    pub short_term_lufs_max: Option<f32>,
    /// Per-bar K-weighted loudness in LUFS (`None` for silent or empty bar ranges).
    pub bar_lufs: Vec<Option<f32>>,
}

/// Direct Form II Transposed biquad filter in `f64` for numerical accuracy.
#[derive(Copy, Clone, Debug)]
struct BiquadF64 {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    z1: f64,
    z2: f64,
}

impl BiquadF64 {
    const fn new(b0: f64, b1: f64, b2: f64, a1: f64, a2: f64) -> Self {
        Self {
            b0,
            b1,
            b2,
            a1,
            a2,
            z1: 0.0,
            z2: 0.0,
        }
    }

    #[inline]
    fn process(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.z1;
        let next_z1 = self.b1 * x - self.a1 * y + self.z2;
        let next_z2 = self.b2 * x - self.a2 * y;
        self.z1 = if next_z1.abs() < 1e-30 { 0.0 } else { next_z1 };
        self.z2 = if next_z2.abs() < 1e-30 { 0.0 } else { next_z2 };
        y
    }
}

/// Two-stage ITU-R BS.1770-4 K-weighting filter for a single channel at 48_000 Hz.
#[derive(Copy, Clone, Debug)]
pub struct KWeightingFilter {
    stage1: BiquadF64,
    stage2: BiquadF64,
}

impl KWeightingFilter {
    /// Creates a zero-initialized 48 kHz K-weighting biquad cascade.
    pub const fn new_48khz() -> Self {
        Self {
            stage1: BiquadF64::new(STAGE1_B0, STAGE1_B1, STAGE1_B2, STAGE1_A1, STAGE1_A2),
            stage2: BiquadF64::new(STAGE2_B0, STAGE2_B1, STAGE2_B2, STAGE2_A1, STAGE2_A2),
        }
    }

    /// Processes a single sample, flushing non-finite inputs to `0.0`.
    #[inline]
    pub fn process_sample(&mut self, x: f32) -> f64 {
        let clean = if x.is_finite() { f64::from(x) } else { 0.0 };
        let s1 = self.stage1.process(clean);
        self.stage2.process(s1)
    }
}

impl Default for KWeightingFilter {
    fn default() -> Self {
        Self::new_48khz()
    }
}

#[inline]
fn energy_to_lufs(mean_square_sum: f64) -> Option<f32> {
    if !mean_square_sum.is_finite() || mean_square_sum <= ENERGY_SILENCE_EPS {
        return None;
    }
    let val = BS1770_OFFSET_DB + 10.0 * libm::log10(mean_square_sum);
    if val.is_finite() {
        Some(val as f32)
    } else {
        None
    }
}

/// Computes K-weighted stereo squared-sample energies per 100 ms (`4_800`-sample) sub-block.
fn compute_subblock_energies(left: &[f32], right: &[f32]) -> Vec<f64> {
    let len = left.len().min(right.len());
    let num_subblocks = len / LUFS_HOP_SAMPLES;
    if num_subblocks == 0 {
        return Vec::new();
    }

    let mut fl = KWeightingFilter::new_48khz();
    let mut fr = KWeightingFilter::new_48khz();
    let mut sub_energies = Vec::with_capacity(num_subblocks);

    for m in 0..num_subblocks {
        let start = m * LUFS_HOP_SAMPLES;
        let end = start + LUFS_HOP_SAMPLES;
        let mut sum_sq = 0.0_f64;
        for i in start..end {
            let yl = fl.process_sample(left[i]);
            let yr = fr.process_sample(right[i]);
            sum_sq += yl * yl + yr * yr;
        }
        sub_energies.push(sum_sq);
    }

    sub_energies
}

fn integrated_lufs_from_subblocks(sub_energies: &[f64]) -> Option<f32> {
    if sub_energies.len() < SUBBLOCKS_PER_MOMENTARY {
        return None;
    }

    let num_blocks = sub_energies.len() - SUBBLOCKS_PER_MOMENTARY + 1;
    let block_len_f64 = LUFS_BLOCK_SAMPLES as f64;

    let mut block_energies = Vec::with_capacity(num_blocks);
    let mut block_loudness = Vec::with_capacity(num_blocks);

    let mut abs_sum = 0.0_f64;
    let mut abs_count = 0usize;

    for j in 0..num_blocks {
        let sum_sq =
            sub_energies[j] + sub_energies[j + 1] + sub_energies[j + 2] + sub_energies[j + 3];
        let z = sum_sq / block_len_f64;
        let l = if z > ENERGY_SILENCE_EPS {
            BS1770_OFFSET_DB + 10.0 * libm::log10(z)
        } else {
            f64::NEG_INFINITY
        };
        block_energies.push(z);
        block_loudness.push(l);

        if l > ABSOLUTE_GATE_LKFS {
            abs_sum += z;
            abs_count += 1;
        }
    }

    if abs_count == 0 {
        return None;
    }

    let mean_abs_z = abs_sum / (abs_count as f64);
    if !mean_abs_z.is_finite() || mean_abs_z <= ENERGY_SILENCE_EPS {
        return None;
    }

    let relative_gate_lkfs =
        BS1770_OFFSET_DB + 10.0 * libm::log10(mean_abs_z) + RELATIVE_GATE_OFFSET_LU;

    let mut rel_sum = 0.0_f64;
    let mut rel_count = 0usize;
    for j in 0..num_blocks {
        let l = block_loudness[j];
        if l > ABSOLUTE_GATE_LKFS && l > relative_gate_lkfs {
            rel_sum += block_energies[j];
            rel_count += 1;
        }
    }

    if rel_count == 0 {
        return None;
    }

    energy_to_lufs(rel_sum / (rel_count as f64))
}

fn short_term_max_from_subblocks(sub_energies: &[f64]) -> Option<f32> {
    if sub_energies.len() < SUBBLOCKS_PER_SHORT_TERM {
        return None;
    }

    let win_len_f64 = SHORT_TERM_WINDOW_SAMPLES as f64;
    let mut window_sum: f64 = sub_energies[..SUBBLOCKS_PER_SHORT_TERM].iter().sum();
    let mut max_z = window_sum / win_len_f64;

    for end_idx in SUBBLOCKS_PER_SHORT_TERM..sub_energies.len() {
        // Recompute window sum cleanly from slice to avoid floating-point drift on long buffers.
        let start_idx = end_idx + 1 - SUBBLOCKS_PER_SHORT_TERM;
        window_sum = sub_energies[start_idx..=end_idx].iter().sum();
        let z = window_sum / win_len_f64;
        if z > max_z {
            max_z = z;
        }
    }

    energy_to_lufs(max_z)
}

/// Stateful streaming ITU-R BS.1770-4 integrated loudness meter (`~288 KB`/hr RAM, PRD 0011 §5).
///
/// Produces bit-exact parity with [`integrated_lufs`] across arbitrary chunk sizes.
#[derive(Clone, Debug)]
pub struct LufsMeter {
    fl: KWeightingFilter,
    fr: KWeightingFilter,
    sub_energies: Vec<f64>,
    current_sum_sq: f64,
    current_count: usize,
}

impl LufsMeter {
    pub fn new() -> Self {
        Self {
            fl: KWeightingFilter::new_48khz(),
            fr: KWeightingFilter::new_48khz(),
            sub_energies: Vec::new(),
            current_sum_sq: 0.0,
            current_count: 0,
        }
    }

    /// Feeds planar stereo 48 kHz samples into the meter.
    pub fn push(&mut self, left: &[f32], right: &[f32]) {
        let len = left.len().min(right.len());
        for i in 0..len {
            let yl = self.fl.process_sample(left[i]);
            let yr = self.fr.process_sample(right[i]);
            self.current_sum_sq += yl * yl + yr * yr;
            self.current_count += 1;
            if self.current_count == LUFS_HOP_SAMPLES {
                self.sub_energies.push(self.current_sum_sq);
                self.current_sum_sq = 0.0;
                self.current_count = 0;
            }
        }
    }

    /// Finalizes gated integrated loudness in LUFS (`None` if `< 400 ms` or silent/gated out).
    pub fn finish(&self) -> Option<f32> {
        integrated_lufs_from_subblocks(&self.sub_energies)
    }
}

impl Default for LufsMeter {
    fn default() -> Self {
        Self::new()
    }
}

/// Computes ITU-R BS.1770-4 gated integrated loudness (LUFS/LKFS) for stereo 48 kHz audio.
///
/// Uses 400 ms (`19_200`-sample) blocks with 75% overlap (100 ms = `4_800`-sample hop),
/// `-70.0 LKFS` absolute gate, and `-10.0 LU` relative gate.
///
/// Returns `None` if the buffer is shorter than 400 ms, silent, or has no blocks above
/// the gating thresholds (never returns `NaN` or `-inf`).
pub fn integrated_lufs(left: &[f32], right: &[f32]) -> Option<f32> {
    let sub_energies = compute_subblock_energies(left, right);
    integrated_lufs_from_subblocks(&sub_energies)
}

/// Computes the maximum 3.0 s (`144_000`-sample) short-term loudness with 100 ms hop.
///
/// Returns `None` if the buffer is shorter than `144_000` samples or completely silent.
pub fn short_term_lufs_max(left: &[f32], right: &[f32]) -> Option<f32> {
    let sub_energies = compute_subblock_energies(left, right);
    short_term_max_from_subblocks(&sub_energies)
}

/// Computes K-weighted loudness per bar slice `[start_sample, end_sample)` for stereo 48 kHz audio.
///
/// Runs K-weighting continuously across the buffer to avoid filter startup artifacts at bar
/// boundaries, returning `None` for empty, out-of-range, or silent bars.
pub fn bar_lufs(
    left: &[f32],
    right: &[f32],
    bar_boundaries: &[(usize, usize)],
) -> Vec<Option<f32>> {
    let len = left.len().min(right.len());
    if bar_boundaries.is_empty() {
        return Vec::new();
    }
    if len == 0 {
        return vec![None; bar_boundaries.len()];
    }

    let mut fl = KWeightingFilter::new_48khz();
    let mut fr = KWeightingFilter::new_48khz();

    let mut k_sq = Vec::with_capacity(len);
    for i in 0..len {
        let yl = fl.process_sample(left[i]);
        let yr = fr.process_sample(right[i]);
        k_sq.push(yl * yl + yr * yr);
    }

    let mut out = Vec::with_capacity(bar_boundaries.len());
    for &(raw_start, raw_end) in bar_boundaries {
        if raw_start >= raw_end || raw_start >= len {
            out.push(None);
            continue;
        }
        let end = raw_end.min(len);
        let slice_len = end - raw_start;

        // Check raw input energy so completely silent bars after loud bars return None
        // rather than measuring exponentially decaying RLB IIR filter tail.
        let mut raw_energy = 0.0_f64;
        let mut k_energy = 0.0_f64;
        for i in raw_start..end {
            let l = if left[i].is_finite() {
                f64::from(left[i])
            } else {
                0.0
            };
            let r = if right[i].is_finite() {
                f64::from(right[i])
            } else {
                0.0
            };
            raw_energy += l * l + r * r;
            k_energy += k_sq[i];
        }

        if raw_energy <= ENERGY_SILENCE_EPS {
            out.push(None);
        } else {
            out.push(energy_to_lufs(k_energy / (slice_len as f64)));
        }
    }

    out
}

/// Computes integrated LUFS, maximum 3.0 s short-term LUFS, and per-bar LUFS in one K-weighting pass.
pub fn analyze_lufs(left: &[f32], right: &[f32], bar_boundaries: &[(usize, usize)]) -> LufsReport {
    let len = left.len().min(right.len());
    if len == 0 {
        return LufsReport {
            integrated_lufs: None,
            short_term_lufs_max: None,
            bar_lufs: vec![None; bar_boundaries.len()],
        };
    }

    let mut fl = KWeightingFilter::new_48khz();
    let mut fr = KWeightingFilter::new_48khz();

    let num_subblocks = len / LUFS_HOP_SAMPLES;
    let mut sub_energies = vec![0.0_f64; num_subblocks];

    let need_per_sample = !bar_boundaries.is_empty();
    let mut k_sq = if need_per_sample {
        Vec::with_capacity(len)
    } else {
        Vec::new()
    };

    for i in 0..len {
        let yl = fl.process_sample(left[i]);
        let yr = fr.process_sample(right[i]);
        let sq = yl * yl + yr * yr;
        let sb = i / LUFS_HOP_SAMPLES;
        if sb < num_subblocks {
            sub_energies[sb] += sq;
        }
        if need_per_sample {
            k_sq.push(sq);
        }
    }

    let integrated = integrated_lufs_from_subblocks(&sub_energies);
    let short_term = short_term_max_from_subblocks(&sub_energies);

    let mut bars = Vec::with_capacity(bar_boundaries.len());
    for &(raw_start, raw_end) in bar_boundaries {
        if raw_start >= raw_end || raw_start >= len {
            bars.push(None);
            continue;
        }
        let end = raw_end.min(len);
        let slice_len = end - raw_start;
        let mut raw_energy = 0.0_f64;
        let mut k_energy = 0.0_f64;
        for i in raw_start..end {
            let l = if left[i].is_finite() {
                f64::from(left[i])
            } else {
                0.0
            };
            let r = if right[i].is_finite() {
                f64::from(right[i])
            } else {
                0.0
            };
            raw_energy += l * l + r * r;
            k_energy += k_sq[i];
        }
        if raw_energy <= ENERGY_SILENCE_EPS {
            bars.push(None);
        } else {
            bars.push(energy_to_lufs(k_energy / (slice_len as f64)));
        }
    }

    LufsReport {
        integrated_lufs: integrated,
        short_term_lufs_max: short_term,
        bar_lufs: bars,
    }
}
