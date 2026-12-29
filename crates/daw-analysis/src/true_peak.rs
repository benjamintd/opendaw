//! 4× polyphase windowed-sinc FIR True Peak detector (ITU-R BS.1770-4 Annex 2).
//!
//! Uses a 48-tap (4 phases × 12 taps per phase) Kaiser-windowed sinc interpolation
//! bank normalized for exact unity DC gain per phase. Phase 0 is exact sample
//! pass-through, guaranteeing `true_peak_linear >= sample_peak_linear` on all inputs.

use std::f64::consts::PI;
use std::sync::OnceLock;

/// Oversampling factor for True Peak detection (`4×` = `192_000 Hz` internal rate @ `48_000 Hz`).
pub const TRUE_PEAK_OVERSAMPLE_FACTOR: usize = 4;

/// Number of FIR taps per polyphase branch (`4 * 12 = 48` total prototype taps).
pub const TAPS_PER_PHASE: usize = 12;

/// Center tap index (`k = m - 5`, spanning input offsets `-5..=+6`).
const CENTER_TAP_OFFSET: isize = 5;

/// Half-width radius of the Kaiser window in input samples.
const WINDOW_RADIUS: f64 = 6.0;

/// Kaiser beta parameter (~55 dB stopband attenuation, flat passband well past `fs/4`).
const KAISER_BETA: f64 = 5.5;

/// Polyphase coefficient bank for fractional phases `p = 1, 2, 3` (`0.25, 0.50, 0.75`).
/// Phase `p = 0` is exact unit impulse at offset `0` (`x[n]`).
struct PolyphaseBank {
    /// `phases[0]` = `frac 0.25`, `phases[1]` = `frac 0.50`, `phases[2]` = `frac 0.75`.
    phases: [[f64; TAPS_PER_PHASE]; 3],
}

static POLYPHASE_BANK: OnceLock<PolyphaseBank> = OnceLock::new();

/// Zeroth-order modified Bessel function of the first kind `I_0(x)` via power series.
fn bessel_i0(x: f64) -> f64 {
    let half_x = 0.5 * x;
    let half_x_sq = half_x * half_x;
    let mut sum = 1.0_f64;
    let mut term = 1.0_f64;
    for k in 1..=25 {
        let kf = k as f64;
        term *= half_x_sq / (kf * kf);
        sum += term;
        if term < 1e-16 * sum {
            break;
        }
    }
    sum
}

#[inline]
fn sinc(x: f64) -> f64 {
    if x.abs() < 1e-12 {
        1.0
    } else {
        let px = PI * x;
        libm::sin(px) / px
    }
}

fn build_polyphase_bank() -> PolyphaseBank {
    let denom_i0 = bessel_i0(KAISER_BETA);
    let mut phases = [[0.0_f64; TAPS_PER_PHASE]; 3];

    for (phase_slot, phase_idx) in (1..TRUE_PEAK_OVERSAMPLE_FACTOR).enumerate() {
        let frac = (phase_idx as f64) / (TRUE_PEAK_OVERSAMPLE_FACTOR as f64);
        let mut coeffs = [0.0_f64; TAPS_PER_PHASE];
        let mut sum = 0.0_f64;

        for (m, coeff) in coeffs.iter_mut().enumerate() {
            let k = (m as isize - CENTER_TAP_OFFSET) as f64;
            let t = k - frac;
            let u = t / WINDOW_RADIUS;
            let window = if u.abs() < 1.0 {
                let arg = KAISER_BETA * libm::sqrt(1.0 - u * u);
                bessel_i0(arg) / denom_i0
            } else {
                0.0
            };
            let h = sinc(t) * window;
            *coeff = h;
            sum += h;
        }

        // Normalize for exact unity DC gain on every phase.
        if sum.abs() > 1e-12 {
            for coeff in &mut coeffs {
                *coeff /= sum;
            }
        }
        phases[phase_slot] = coeffs;
    }

    PolyphaseBank { phases }
}

fn polyphase_bank() -> &'static PolyphaseBank {
    POLYPHASE_BANK.get_or_init(build_polyphase_bank)
}

#[inline]
fn sanitize_sample(x: f32) -> f64 {
    if x.is_finite() { f64::from(x) } else { 0.0 }
}

/// Computes the 4× oversampled linear True Peak amplitude of a single channel.
///
/// Non-finite samples are flushed to `0.0`. Returns `0.0` on empty or silent slices.
pub fn true_peak_linear_channel(samples: &[f32]) -> f32 {
    let len = samples.len();
    if len == 0 {
        return 0.0;
    }

    let bank = polyphase_bank();
    let mut peak = 0.0_f64;

    // Fast interior path where all 12 taps `[n - 5 ..= n + 6]` are strictly in-bounds.
    let interior_start = CENTER_TAP_OFFSET as usize;
    let interior_end = len.saturating_sub(TAPS_PER_PHASE - 1 - interior_start);

    for n in 0..len {
        // Phase 0: exact sample value.
        let s0 = sanitize_sample(samples[n]).abs();
        if s0 > peak {
            peak = s0;
        }

        if n >= interior_start && n < interior_end {
            let base = n - interior_start;
            let mut x_win = [0.0_f64; TAPS_PER_PHASE];
            for m in 0..TAPS_PER_PHASE {
                x_win[m] = sanitize_sample(samples[base + m]);
            }
            for coeffs in &bank.phases {
                let mut acc = 0.0_f64;
                for m in 0..TAPS_PER_PHASE {
                    acc += x_win[m] * coeffs[m];
                }
                let mag = acc.abs();
                if mag > peak {
                    peak = mag;
                }
            }
        } else {
            // Boundary path with zero-padding outside `[0, len)`.
            let n_isize = n as isize;
            let mut x_win = [0.0_f64; TAPS_PER_PHASE];
            for (m, slot) in x_win.iter_mut().enumerate() {
                let idx = n_isize + (m as isize - CENTER_TAP_OFFSET);
                if idx >= 0 && (idx as usize) < len {
                    *slot = sanitize_sample(samples[idx as usize]);
                }
            }
            for coeffs in &bank.phases {
                let mut acc = 0.0_f64;
                for m in 0..TAPS_PER_PHASE {
                    acc += x_win[m] * coeffs[m];
                }
                let mag = acc.abs();
                if mag > peak {
                    peak = mag;
                }
            }
        }
    }

    if peak.is_finite() { peak as f32 } else { 0.0 }
}

/// Computes the 4× oversampled linear True Peak amplitude across stereo channels.
///
/// Returns `0.0` on empty or silent inputs.
pub fn true_peak_linear(left: &[f32], right: &[f32]) -> f32 {
    let peak_l = true_peak_linear_channel(left);
    let peak_r = true_peak_linear_channel(right);
    if peak_l >= peak_r { peak_l } else { peak_r }
}

/// Stateful streaming 4× polyphase True Peak meter (`O(1)` 192 B FIR state, PRD 0011 §5).
///
/// Produces bit-exact parity with [`true_peak_linear`] / [`true_peak_dbtp`] across arbitrary chunk sizes.
#[derive(Clone, Debug)]
pub struct TruePeakMeter {
    win_l: [f64; TAPS_PER_PHASE],
    win_r: [f64; TAPS_PER_PHASE],
    total_pushed: usize,
    peak: f64,
    finished: bool,
}

impl TruePeakMeter {
    pub fn new() -> Self {
        Self {
            win_l: [0.0; TAPS_PER_PHASE],
            win_r: [0.0; TAPS_PER_PHASE],
            total_pushed: 0,
            peak: 0.0,
            finished: false,
        }
    }

    #[inline]
    fn eval_window(win: &[f64; TAPS_PER_PHASE], bank: &PolyphaseBank, peak: &mut f64) {
        let s0 = win[CENTER_TAP_OFFSET as usize].abs();
        if s0 > *peak {
            *peak = s0;
        }
        for coeffs in &bank.phases {
            let mut acc = 0.0_f64;
            for m in 0..TAPS_PER_PHASE {
                acc += win[m] * coeffs[m];
            }
            let mag = acc.abs();
            if mag > *peak {
                *peak = mag;
            }
        }
    }

    #[inline]
    fn step_pair(&mut self, l: f64, r: f64, bank: &PolyphaseBank) {
        self.win_l.copy_within(1..TAPS_PER_PHASE, 0);
        self.win_r.copy_within(1..TAPS_PER_PHASE, 0);
        self.win_l[TAPS_PER_PHASE - 1] = l;
        self.win_r[TAPS_PER_PHASE - 1] = r;
        self.total_pushed += 1;
        // The sample at index `n = total_pushed - 1 - 6` sits at CENTER_TAP_OFFSET (5).
        let lookahead = TAPS_PER_PHASE - 1 - (CENTER_TAP_OFFSET as usize); // 6
        if self.total_pushed > lookahead {
            Self::eval_window(&self.win_l, bank, &mut self.peak);
            Self::eval_window(&self.win_r, bank, &mut self.peak);
        }
    }

    /// Feeds planar stereo samples into the streaming True Peak detector.
    pub fn push(&mut self, left: &[f32], right: &[f32]) {
        if self.finished {
            return;
        }
        let bank = polyphase_bank();
        let len = left.len().min(right.len());
        for i in 0..len {
            self.step_pair(sanitize_sample(left[i]), sanitize_sample(right[i]), bank);
        }
    }

    /// Flushes the remaining 6-sample zero-padded FIR tail and returns linear True Peak.
    pub fn finish_linear(&mut self) -> f32 {
        if !self.finished && self.total_pushed > 0 {
            let bank = polyphase_bank();
            let lookahead = TAPS_PER_PHASE - 1 - (CENTER_TAP_OFFSET as usize);
            let flush = self.total_pushed.min(lookahead);
            // If fewer than `lookahead` samples were ever pushed, push extra zeros first so
            // sample 0 reaches `CENTER_TAP_OFFSET`, then evaluate `total_pushed` tail centers.
            let pre_pad = lookahead.saturating_sub(self.total_pushed);
            for _ in 0..pre_pad {
                self.win_l.copy_within(1..TAPS_PER_PHASE, 0);
                self.win_r.copy_within(1..TAPS_PER_PHASE, 0);
                self.win_l[TAPS_PER_PHASE - 1] = 0.0;
                self.win_r[TAPS_PER_PHASE - 1] = 0.0;
            }
            for _ in 0..flush {
                self.win_l.copy_within(1..TAPS_PER_PHASE, 0);
                self.win_r.copy_within(1..TAPS_PER_PHASE, 0);
                self.win_l[TAPS_PER_PHASE - 1] = 0.0;
                self.win_r[TAPS_PER_PHASE - 1] = 0.0;
                Self::eval_window(&self.win_l, bank, &mut self.peak);
                Self::eval_window(&self.win_r, bank, &mut self.peak);
            }
            self.finished = true;
        }
        if self.peak.is_finite() {
            self.peak as f32
        } else {
            0.0
        }
    }

    /// Flushes the FIR tail and returns True Peak in dBTP (`None` on exact silence).
    pub fn finish(&mut self) -> Option<f32> {
        let peak = self.finish_linear();
        if !peak.is_finite() || peak <= 0.0 {
            return None;
        }
        let dbtp = 20.0 * libm::log10(f64::from(peak));
        if dbtp.is_finite() {
            Some(dbtp as f32)
        } else {
            None
        }
    }
}

impl Default for TruePeakMeter {
    fn default() -> Self {
        Self::new()
    }
}

/// Computes the 4× oversampled True Peak level in dBTP (`20 * log10(peak)`).
///
/// Returns `None` on exact silence (`true_peak_linear <= 0.0`), never returning `NaN` or `-inf`.
pub fn true_peak_dbtp(left: &[f32], right: &[f32]) -> Option<f32> {
    let peak = true_peak_linear(left, right);
    if !peak.is_finite() || peak <= 0.0 {
        return None;
    }
    let dbtp = 20.0 * libm::log10(f64::from(peak));
    if dbtp.is_finite() {
        Some(dbtp as f32)
    } else {
        None
    }
}
