//! True-Peak Limiter (`daw://builtin/limiter`, PRD 0016 §2.1).
//!
//! The audio is only delayed by the lookahead of 64 samples and multiplied by a gain. The gain
//! comes from a stereo-linked detector that looks at the signal 4x oversampled:
//!
//! 1. the peak around each sample gives the gain reduction it needs;
//! 2. the largest reduction of the last `HOLD_SAMPLES` is kept, and then released slowly;
//! 3. the mean of the last `ATTACK_SAMPLES` of that makes the attack smooth.
//!
//! The windows are such that when a peak leaves the delay line, the full reduction it needs has
//! been reached, and it stays until the whole interpolation kernel has passed.

use crate::math::{db_to_linear_unfloored, one_pole_coeff};
use crate::node::{DspNode, SmoothedParam, clamp_param};
use core::f64::consts::PI;
use daw_model::limits::RENDER_QUANTUM_SAMPLES;
use daw_model::plugins::{
    LIMITER_LATENCY_SAMPLES, PluginDescriptor, URI_BUILTIN_LIMITER, find_builtin, limiter_params,
};

const LOOKAHEAD: usize = LIMITER_LATENCY_SAMPLES as usize;

/// Interpolation taps. With the parabola through the highest points, this finds the peaks of
/// anything up to 20 kHz within 0.07 dB. The usual 12 taps without one are up to 0.8 dB off.
const TAPS: usize = 16;
const HALF_TAPS: usize = TAPS / 2;
/// The detector sees the peak between two samples once it has this many after the first.
const DETECTOR_DELAY: usize = HALF_TAPS;
const KAISER_BETA: f64 = 4.0;

/// Until the first sample that shares an interpolation kernel with the peak leaves.
const ATTACK_SAMPLES: usize = LOOKAHEAD - DETECTOR_DELAY - HALF_TAPS + 2;
/// Until the last sample that shares an interpolation kernel with the peak has left.
const HOLD_SAMPLES: usize = LOOKAHEAD - DETECTOR_DELAY + HALF_TAPS + 1;
const HOLD_RING: usize = 128;
const _: () = assert!(HOLD_SAMPLES < HOLD_RING);

/// Room for what the detector does not see, and for the gain that moves within a kernel.
const SAFETY_DB: f32 = 0.1;
/// Louder input than +60 dBFS is not audio, and would cost the gain its precision.
const MAX_INPUT_LINEAR: f32 = 1000.0;
/// The attack mean sums integers, so that it cannot drift.
const GAIN_ONE: f32 = (1u32 << 30) as f32;
const MEAN_SCALE: f64 = ATTACK_SAMPLES as f64 * (1u32 << 30) as f64;
/// Reduction (-0.00001 dB) from which on the limiter is transparent again.
const MIN_REDUCTION: f32 = 1e-6;

/// Stereo-linked lookahead limiter with a true-peak detector.
#[derive(Clone, Debug)]
pub struct LimiterNode {
    descriptor: &'static PluginDescriptor,
    ceiling_db: SmoothedParam,
    gain_db: SmoothedParam,
    release_ms: SmoothedParam,
    kernels: Kernels,
    /// The oversampled signal just before this quantum, for each channel.
    last_point: [f32; 2],
    delay_l: [f32; LOOKAHEAD],
    delay_r: [f32; LOOKAHEAD],
    /// Falling reductions with their times: the first is the largest in the hold window.
    hold: [(u32, f32); HOLD_RING],
    hold_first: usize,
    hold_len: usize,
    clock: u32,
    reduction: f32,
    mean: [u32; ATTACK_SAMPLES],
    mean_pos: usize,
    mean_sum: u64,
}

impl Default for LimiterNode {
    fn default() -> Self {
        Self::new()
    }
}

impl LimiterNode {
    pub fn new() -> Self {
        let descriptor = find_builtin(URI_BUILTIN_LIMITER).expect("limiter descriptor exists");
        let param = |id| SmoothedParam::default_of(descriptor, id);
        Self {
            descriptor,
            ceiling_db: param(limiter_params::CEILING_DB),
            gain_db: param(limiter_params::GAIN_DB),
            release_ms: param(limiter_params::RELEASE_MS),
            kernels: Kernels::new(),
            last_point: [0.0; 2],
            delay_l: [0.0; LOOKAHEAD],
            delay_r: [0.0; LOOKAHEAD],
            hold: [(0, 0.0); HOLD_RING],
            hold_first: 0,
            hold_len: 0,
            clock: 0,
            reduction: 0.0,
            mean: [GAIN_ONE as u32; ATTACK_SAMPLES],
            mean_pos: 0,
            mean_sum: ATTACK_SAMPLES as u64 * GAIN_ONE as u64,
        }
    }

    /// Returns `true` when nothing is delayed and the gain is back at 1.
    pub fn is_state_zero(&self) -> bool {
        self.delay_l == [0.0; LOOKAHEAD]
            && self.delay_r == [0.0; LOOKAHEAD]
            && self.mean == [GAIN_ONE as u32; ATTACK_SAMPLES]
    }

    fn apply_param(&mut self, param_id: u32, value: f32, immediate: bool) {
        let Some(value) = clamp_param(self.descriptor, param_id, value) else {
            return;
        };
        match param_id {
            limiter_params::CEILING_DB => self.ceiling_db.set(value, immediate),
            limiter_params::GAIN_DB => self.gain_db.set(value, immediate),
            limiter_params::RELEASE_MS => self.release_ms.set(value, immediate),
            _ => {}
        }
    }

    /// Largest reduction of the last `HOLD_SAMPLES`, this one included.
    #[inline]
    fn hold_max(&mut self, reduction: f32) -> f32 {
        const MASK: usize = HOLD_RING - 1;
        self.clock = self.clock.wrapping_add(1);
        while self.hold_len > 0
            && self.hold[(self.hold_first + self.hold_len - 1) & MASK].1 <= reduction
        {
            self.hold_len -= 1;
        }
        self.hold[(self.hold_first + self.hold_len) & MASK] = (self.clock, reduction);
        self.hold_len += 1;
        // Times are unique, so at most one leaves the window per sample.
        if self.clock.wrapping_sub(self.hold[self.hold_first].0) >= HOLD_SAMPLES as u32 {
            self.hold_first = (self.hold_first + 1) & MASK;
            self.hold_len -= 1;
        }
        self.hold[self.hold_first].1
    }
}

/// Interpolation at 1/4, 1/2 and 3/4 of the way between two samples. The kernels for 1/4 and 3/4
/// mirror each other, so they are the sum and difference of a symmetric and an antisymmetric
/// half; the one for 1/2 is symmetric itself. That halves the multiplications.
#[derive(Clone, Debug)]
struct Kernels {
    even: [f32; HALF_TAPS],
    odd: [f32; HALF_TAPS],
    middle: [f32; HALF_TAPS],
}

impl Kernels {
    fn new() -> Self {
        let (quarter, middle) = (kernel(0.25), kernel(0.5));
        let half = |f: &dyn Fn(usize) -> f32| std::array::from_fn(f);
        Self {
            even: half(&|i| (quarter[i] + quarter[TAPS - 1 - i]) * 0.5),
            odd: half(&|i| (quarter[i] - quarter[TAPS - 1 - i]) * 0.5),
            middle: half(&|i| middle[i]),
        }
    }

    /// The three points after tap `HALF_TAPS - 1`.
    #[inline]
    fn interpolate(&self, taps: &[f32; TAPS]) -> [f32; 3] {
        let (mut even, mut odd, mut middle) = (0.0, 0.0, 0.0);
        for i in 0..HALF_TAPS {
            let sum = taps[i] + taps[TAPS - 1 - i];
            let difference = taps[i] - taps[TAPS - 1 - i];
            even += sum * self.even[i];
            odd += difference * self.odd[i];
            middle += sum * self.middle[i];
        }
        [even + odd, middle, even - odd]
    }
}

/// Kaiser-windowed sinc that reads the signal `frac` after tap `HALF_TAPS - 1`.
fn kernel(frac: f64) -> [f32; TAPS] {
    let mut taps = [0.0f64; TAPS];
    let mut sum = 0.0;
    for (i, tap) in taps.iter_mut().enumerate() {
        let t = i as f64 - (HALF_TAPS - 1) as f64 - frac;
        let u = t / HALF_TAPS as f64;
        let window = bessel_i0(KAISER_BETA * libm::sqrt((1.0 - u * u).max(0.0)));
        *tap = libm::sin(PI * t) / (PI * t) * window;
        sum += *tap;
    }
    taps.map(|tap| (tap / sum) as f32)
}

fn bessel_i0(x: f64) -> f64 {
    let quarter_x2 = 0.25 * x * x;
    let (mut sum, mut term) = (1.0, 1.0);
    for k in 1..=25 {
        term *= quarter_x2 / f64::from(k * k);
        sum += term;
    }
    sum
}

/// The delay line, then this quantum with the input gain.
fn extend(
    delay: &mut [f32; LOOKAHEAD],
    input: &[f32; RENDER_QUANTUM_SAMPLES],
    gain: SmoothedParam,
) -> [f32; LOOKAHEAD + RENDER_QUANTUM_SAMPLES] {
    let mut line = [0.0; LOOKAHEAD + RENDER_QUANTUM_SAMPLES];
    line[..LOOKAHEAD].copy_from_slice(delay);
    let step = gain.step_per_sample();
    let mut g = gain.current;
    for (out, &x) in line[LOOKAHEAD..].iter_mut().zip(input) {
        g += step;
        let y = x * g;
        *out = if y.is_finite() {
            y.clamp(-MAX_INPUT_LINEAR, MAX_INPUT_LINEAR)
        } else {
            0.0
        };
    }
    delay.copy_from_slice(&line[RENDER_QUANTUM_SAMPLES..]);
    line
}

/// `f32::max` is a function call in WASM.
#[inline]
fn larger(a: f32, b: f32) -> f32 {
    if a > b { a } else { b }
}

/// Raises `peaks` to the peak around each sample, on it and up to the next.
fn detect(
    line: &[f32; LOOKAHEAD + RENDER_QUANTUM_SAMPLES],
    kernels: &Kernels,
    last_point: &mut f32,
    peaks: &mut [f32; RENDER_QUANTUM_SAMPLES],
) {
    let mut before = *last_point;
    for (i, peak) in peaks.iter_mut().enumerate() {
        let taps: &[f32; TAPS] = line[LOOKAHEAD + i + 1 - TAPS..=LOOKAHEAD + i]
            .try_into()
            .expect("as long as the kernel");
        let [a, b, c] = kernels.interpolate(taps);
        let (first, next) = (taps[HALF_TAPS - 1], taps[HALF_TAPS]);
        let mut max = larger(*peak, vertex(before, first, a));
        max = larger(max, vertex(first, a, b));
        max = larger(max, vertex(a, b, c));
        max = larger(max, vertex(b, c, next));
        *peak = max;
        before = c;
    }
    *last_point = before;
}

/// Height of the parabola through three points if the middle one is the highest, or of that one.
#[inline]
fn vertex(a: f32, b: f32, c: f32) -> f32 {
    let height = b.abs();
    if height < a.abs() || height < c.abs() {
        return height;
    }
    let bend = a - 2.0 * b + c;
    if bend == 0.0 {
        return height;
    }
    (b - (c - a) * (c - a) / (8.0 * bend)).abs()
}

impl DspNode for LimiterNode {
    fn descriptor(&self) -> &PluginDescriptor {
        self.descriptor
    }

    fn reset(&mut self) {
        self.ceiling_db.finish_block();
        self.gain_db.finish_block();
        self.release_ms.finish_block();
        self.last_point = [0.0; 2];
        self.delay_l.fill(0.0);
        self.delay_r.fill(0.0);
        self.hold_first = 0;
        self.hold_len = 0;
        self.clock = 0;
        self.reduction = 0.0;
        self.mean.fill(GAIN_ONE as u32);
        self.mean_pos = 0;
        self.mean_sum = ATTACK_SAMPLES as u64 * GAIN_ONE as u64;
    }

    fn set_param(&mut self, param_id: u32, value: f32) {
        self.apply_param(param_id, value, false);
    }

    fn set_param_immediate(&mut self, param_id: u32, value: f32) {
        self.apply_param(param_id, value, true);
    }

    fn process_stereo(
        &mut self,
        left: &mut [f32; RENDER_QUANTUM_SAMPLES],
        right: &mut [f32; RENDER_QUANTUM_SAMPLES],
    ) {
        let gain = SmoothedParam {
            current: db_to_linear_unfloored(self.gain_db.current),
            target: db_to_linear_unfloored(self.gain_db.target),
        };
        let ceiling = SmoothedParam {
            current: db_to_linear_unfloored(self.ceiling_db.current - SAFETY_DB),
            target: db_to_linear_unfloored(self.ceiling_db.target - SAFETY_DB),
        };
        let release = one_pole_coeff(self.release_ms.target);

        let line_l = extend(&mut self.delay_l, left, gain);
        let line_r = extend(&mut self.delay_r, right, gain);
        let mut peaks = [0.0f32; RENDER_QUANTUM_SAMPLES];
        detect(&line_l, &self.kernels, &mut self.last_point[0], &mut peaks);
        detect(&line_r, &self.kernels, &mut self.last_point[1], &mut peaks);

        let ceiling_step = ceiling.step_per_sample();
        let mut limit = ceiling.current;
        for i in 0..RENDER_QUANTUM_SAMPLES {
            limit += ceiling_step;
            let needed = if peaks[i] > limit {
                1.0 - limit / peaks[i]
            } else {
                0.0
            };
            let released = self.reduction * release;
            let released = if released < MIN_REDUCTION {
                0.0
            } else {
                released
            };
            self.reduction = larger(self.hold_max(needed), released);

            let quantized = ((1.0 - self.reduction) * GAIN_ONE) as u32;
            self.mean_sum += u64::from(quantized);
            self.mean_sum -= u64::from(self.mean[self.mean_pos]);
            self.mean[self.mean_pos] = quantized;
            self.mean_pos = (self.mean_pos + 1) % ATTACK_SAMPLES;
            let gain = (self.mean_sum as f64 / MEAN_SCALE) as f32;

            left[i] = line_l[i] * gain;
            right[i] = line_r[i] * gain;
        }

        self.ceiling_db.finish_block();
        self.gain_db.finish_block();
        self.release_ms.finish_block();
    }
}
