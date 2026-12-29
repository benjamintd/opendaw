//! Built-in 4-Band Studio EQ (`daw://builtin/eq4`, ADR 0004 §2.1.1 & §2.2).
//!
//! Topology:
//! 1. 12 dB/oct Butterworth HPF (`hpf_enabled`, `hpf_hz`) with 128-sample crossfade
//!    and filter state reset on `false -> true`.
//! 2. Low Shelf (`low_freq_hz`, `low_gain_db`)
//! 3. Mid Bell / Peaking (`mid_freq_hz`, `mid_gain_db`, `mid_q`)
//! 4. High Shelf (`high_freq_hz`, `high_gain_db`)
//!
//! All stages use Transposed Direct Form II (TDF-II) biquads, pure-Rust `libm` trig,
//! zero hardware FMA (`mul_add`), and explicit `< 1e-20` denormal flushing.

use crate::math::flush_denormal;
use crate::node::DspNode;
use core::f32::consts::{FRAC_1_SQRT_2, PI};
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, RENDER_QUANTUM_SAMPLES};
use daw_model::plugins::{PluginDescriptor, URI_BUILTIN_EQ4, eq4_params, find_builtin};

const SAMPLE_RATE: f32 = CANONICAL_SAMPLE_RATE_HZ as f32;
const INV_QUANTUM: f32 = 1.0 / RENDER_QUANTUM_SAMPLES as f32;

#[derive(Copy, Clone, Debug, PartialEq)]
pub(crate) struct BiquadCoeffs {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
}

impl BiquadCoeffs {
    pub(crate) const UNITY: Self = Self {
        b0: 1.0,
        b1: 0.0,
        b2: 0.0,
        a1: 0.0,
        a2: 0.0,
    };

    pub(crate) fn highpass(freq_hz: f32) -> Self {
        let w0 = 2.0 * PI * (freq_hz / SAMPLE_RATE);
        let cos_w0 = libm::cosf(w0);
        let sin_w0 = libm::sinf(w0);
        let alpha = sin_w0 / (2.0 * FRAC_1_SQRT_2);

        let a0 = 1.0 + alpha;
        let inv_a0 = 1.0 / a0;
        let one_plus_cos = 1.0 + cos_w0;

        Self {
            b0: (one_plus_cos * 0.5) * inv_a0,
            b1: (-one_plus_cos) * inv_a0,
            b2: (one_plus_cos * 0.5) * inv_a0,
            a1: (-2.0 * cos_w0) * inv_a0,
            a2: (1.0 - alpha) * inv_a0,
        }
    }

    pub(crate) fn lowpass(freq_hz: f32, q: f32) -> Self {
        let w0 = 2.0 * PI * (freq_hz / SAMPLE_RATE);
        let cos_w0 = libm::cosf(w0);
        let alpha = libm::sinf(w0) / (2.0 * q);
        let inv_a0 = 1.0 / (1.0 + alpha);
        let b1 = (1.0 - cos_w0) * inv_a0;
        Self {
            b0: b1 * 0.5,
            b1,
            b2: b1 * 0.5,
            a1: (-2.0 * cos_w0) * inv_a0,
            a2: (1.0 - alpha) * inv_a0,
        }
    }

    fn low_shelf(freq_hz: f32, gain_db: f32) -> Self {
        if gain_db.abs() < 1e-5 {
            return Self::UNITY;
        }
        let a = libm::powf(10.0, gain_db * 0.025); // 10^(dB/40)
        let w0 = 2.0 * PI * (freq_hz / SAMPLE_RATE);
        let cos_w0 = libm::cosf(w0);
        let sin_w0 = libm::sinf(w0);
        let alpha = sin_w0 * FRAC_1_SQRT_2; // S = 1.0 => sqrt((A + 1/A)*(1/S - 1) + 2) = sqrt(2)
        let two_sqrt_a_alpha = 2.0 * libm::sqrtf(a) * alpha;

        let a_plus_1 = a + 1.0;
        let a_minus_1 = a - 1.0;

        let b0 = a * (a_plus_1 - a_minus_1 * cos_w0 + two_sqrt_a_alpha);
        let b1 = 2.0 * a * (a_minus_1 - a_plus_1 * cos_w0);
        let b2 = a * (a_plus_1 - a_minus_1 * cos_w0 - two_sqrt_a_alpha);
        let a0 = a_plus_1 + a_minus_1 * cos_w0 + two_sqrt_a_alpha;
        let a1 = -2.0 * (a_minus_1 + a_plus_1 * cos_w0);
        let a2 = a_plus_1 + a_minus_1 * cos_w0 - two_sqrt_a_alpha;

        let inv_a0 = 1.0 / a0;
        Self {
            b0: b0 * inv_a0,
            b1: b1 * inv_a0,
            b2: b2 * inv_a0,
            a1: a1 * inv_a0,
            a2: a2 * inv_a0,
        }
    }

    fn high_shelf(freq_hz: f32, gain_db: f32) -> Self {
        if gain_db.abs() < 1e-5 {
            return Self::UNITY;
        }
        let a = libm::powf(10.0, gain_db * 0.025);
        let w0 = 2.0 * PI * (freq_hz / SAMPLE_RATE);
        let cos_w0 = libm::cosf(w0);
        let sin_w0 = libm::sinf(w0);
        let alpha = sin_w0 * FRAC_1_SQRT_2;
        let two_sqrt_a_alpha = 2.0 * libm::sqrtf(a) * alpha;

        let a_plus_1 = a + 1.0;
        let a_minus_1 = a - 1.0;

        let b0 = a * (a_plus_1 + a_minus_1 * cos_w0 + two_sqrt_a_alpha);
        let b1 = -2.0 * a * (a_minus_1 + a_plus_1 * cos_w0);
        let b2 = a * (a_plus_1 + a_minus_1 * cos_w0 - two_sqrt_a_alpha);
        let a0 = a_plus_1 - a_minus_1 * cos_w0 + two_sqrt_a_alpha;
        let a1 = 2.0 * (a_minus_1 - a_plus_1 * cos_w0);
        let a2 = a_plus_1 - a_minus_1 * cos_w0 - two_sqrt_a_alpha;

        let inv_a0 = 1.0 / a0;
        Self {
            b0: b0 * inv_a0,
            b1: b1 * inv_a0,
            b2: b2 * inv_a0,
            a1: a1 * inv_a0,
            a2: a2 * inv_a0,
        }
    }

    pub(crate) fn peaking(freq_hz: f32, gain_db: f32, q: f32) -> Self {
        if gain_db.abs() < 1e-5 {
            return Self::UNITY;
        }
        let a = libm::powf(10.0, gain_db * 0.025);
        let w0 = 2.0 * PI * (freq_hz / SAMPLE_RATE);
        let cos_w0 = libm::cosf(w0);
        let sin_w0 = libm::sinf(w0);
        let alpha = sin_w0 / (2.0 * q);

        let b0 = 1.0 + alpha * a;
        let b1 = -2.0 * cos_w0;
        let b2 = 1.0 - alpha * a;
        let a0 = 1.0 + alpha / a;
        let a1 = -2.0 * cos_w0;
        let a2 = 1.0 - alpha / a;

        let inv_a0 = 1.0 / a0;
        Self {
            b0: b0 * inv_a0,
            b1: b1 * inv_a0,
            b2: b2 * inv_a0,
            a1: a1 * inv_a0,
            a2: a2 * inv_a0,
        }
    }
}

#[derive(Copy, Clone, Debug, Default)]
pub(crate) struct BiquadState {
    z1_l: f32,
    z2_l: f32,
    z1_r: f32,
    z2_r: f32,
}

impl BiquadState {
    pub(crate) fn reset(&mut self) {
        self.z1_l = 0.0;
        self.z2_l = 0.0;
        self.z1_r = 0.0;
        self.z2_r = 0.0;
    }

    pub(crate) fn is_zero(&self) -> bool {
        [self.z1_l, self.z2_l, self.z1_r, self.z2_r] == [0.0; 4]
    }

    /// Ends a tail that is at -300 dB. A low filter can otherwise keep circling around the level
    /// at which `flush_denormal` rounds to zero, and never arrive.
    pub(crate) fn settle(&mut self) {
        let memory = [self.z1_l, self.z2_l, self.z1_r, self.z2_r];
        if memory.iter().all(|z| z.abs() < 1e-15) || !memory.iter().all(|z| z.is_finite()) {
            self.reset();
        }
    }

    /// One stereo sample, for a caller that runs [`Self::settle`] after every quantum.
    #[inline]
    pub(crate) fn tick(&mut self, c: &BiquadCoeffs, x: [f32; 2]) -> [f32; 2] {
        let y = [c.b0 * x[0] + self.z1_l, c.b0 * x[1] + self.z1_r];
        self.z1_l = c.b1 * x[0] - c.a1 * y[0] + self.z2_l;
        self.z1_r = c.b1 * x[1] - c.a1 * y[1] + self.z2_r;
        self.z2_l = c.b2 * x[0] - c.a2 * y[0];
        self.z2_r = c.b2 * x[1] - c.a2 * y[1];
        y
    }

    #[inline]
    fn process_sample_pair(&mut self, c: &BiquadCoeffs, x_l: f32, x_r: f32) -> (f32, f32) {
        let y_l = c.b0 * x_l + self.z1_l;
        let z1_l = c.b1 * x_l - c.a1 * y_l + self.z2_l;
        let z2_l = c.b2 * x_l - c.a2 * y_l;
        self.z1_l = flush_denormal(z1_l);
        self.z2_l = flush_denormal(z2_l);

        let y_r = c.b0 * x_r + self.z1_r;
        let z1_r = c.b1 * x_r - c.a1 * y_r + self.z2_r;
        let z2_r = c.b2 * x_r - c.a2 * y_r;
        self.z1_r = flush_denormal(z1_r);
        self.z2_r = flush_denormal(z2_r);

        (y_l, y_r)
    }

    pub(crate) fn process_block(
        &mut self,
        cur: &mut BiquadCoeffs,
        target: &BiquadCoeffs,
        left: &mut [f32; RENDER_QUANTUM_SAMPLES],
        right: &mut [f32; RENDER_QUANTUM_SAMPLES],
    ) {
        if *cur == *target {
            if *cur == BiquadCoeffs::UNITY {
                return;
            }
            let c = *cur;
            for i in 0..RENDER_QUANTUM_SAMPLES {
                let (yl, yr) = self.process_sample_pair(&c, left[i], right[i]);
                left[i] = yl;
                right[i] = yr;
            }
            return;
        }

        let db0 = (target.b0 - cur.b0) * INV_QUANTUM;
        let db1 = (target.b1 - cur.b1) * INV_QUANTUM;
        let db2 = (target.b2 - cur.b2) * INV_QUANTUM;
        let da1 = (target.a1 - cur.a1) * INV_QUANTUM;
        let da2 = (target.a2 - cur.a2) * INV_QUANTUM;

        let mut c = *cur;
        for i in 0..RENDER_QUANTUM_SAMPLES {
            c.b0 += db0;
            c.b1 += db1;
            c.b2 += db2;
            c.a1 += da1;
            c.a2 += da2;
            let (yl, yr) = self.process_sample_pair(&c, left[i], right[i]);
            left[i] = yl;
            right[i] = yr;
        }
        *cur = *target;
    }
}

/// 4-Band Studio EQ (`daw://builtin/eq4`).
#[derive(Clone, Debug)]
pub struct Eq4Node {
    // Parameter targets
    hpf_enabled_target: f32,
    hpf_enabled_cur: f32,
    hpf_hz: f32,
    low_freq_hz: f32,
    low_gain_db: f32,
    mid_freq_hz: f32,
    mid_gain_db: f32,
    mid_q: f32,
    high_freq_hz: f32,
    high_gain_db: f32,

    // Biquad coefficients (current vs target for smooth 128-sample interpolation)
    hpf_cur: BiquadCoeffs,
    hpf_target: BiquadCoeffs,
    low_cur: BiquadCoeffs,
    low_target: BiquadCoeffs,
    mid_cur: BiquadCoeffs,
    mid_target: BiquadCoeffs,
    high_cur: BiquadCoeffs,
    high_target: BiquadCoeffs,

    // TDF-II filter states
    hpf_state: BiquadState,
    low_state: BiquadState,
    mid_state: BiquadState,
    high_state: BiquadState,
}

impl Default for Eq4Node {
    fn default() -> Self {
        Self::new()
    }
}

impl Eq4Node {
    pub fn new() -> Self {
        let hpf_c = BiquadCoeffs::highpass(80.0);
        Self {
            hpf_enabled_target: 0.0,
            hpf_enabled_cur: 0.0,
            hpf_hz: 80.0,
            low_freq_hz: 100.0,
            low_gain_db: 0.0,
            mid_freq_hz: 1000.0,
            mid_gain_db: 0.0,
            mid_q: 1.0,
            high_freq_hz: 8000.0,
            high_gain_db: 0.0,
            hpf_cur: hpf_c,
            hpf_target: hpf_c,
            low_cur: BiquadCoeffs::UNITY,
            low_target: BiquadCoeffs::UNITY,
            mid_cur: BiquadCoeffs::UNITY,
            mid_target: BiquadCoeffs::UNITY,
            high_cur: BiquadCoeffs::UNITY,
            high_target: BiquadCoeffs::UNITY,
            hpf_state: BiquadState::default(),
            low_state: BiquadState::default(),
            mid_state: BiquadState::default(),
            high_state: BiquadState::default(),
        }
    }

    /// Exposes internal state energy check for subnormal decay verification tests.
    pub fn is_state_zero(&self) -> bool {
        let states = [
            &self.hpf_state,
            &self.low_state,
            &self.mid_state,
            &self.high_state,
        ];
        states
            .iter()
            .all(|s| s.z1_l == 0.0 && s.z2_l == 0.0 && s.z1_r == 0.0 && s.z2_r == 0.0)
    }

    fn apply_param(&mut self, param_id: u32, value: f32, immediate: bool) {
        if !value.is_finite() {
            return;
        }
        let desc = self.descriptor();
        let Some(pd) = desc.param_by_id(param_id) else {
            return;
        };
        let clamped = value.clamp(pd.min, pd.max);

        match param_id {
            eq4_params::HPF_ENABLED => {
                let enabled_f = if clamped >= 0.5 { 1.0 } else { 0.0 };
                if !immediate && enabled_f == self.hpf_enabled_target {
                    return;
                }
                let was_off = self.hpf_enabled_target < 0.5;
                let now_on = enabled_f >= 0.5;
                if was_off && now_on {
                    // Reset HPF filter history on false -> true transition (ADR 0004 §2.2).
                    self.hpf_state.reset();
                    self.hpf_cur = self.hpf_target;
                }
                self.hpf_enabled_target = enabled_f;
                if immediate {
                    self.hpf_enabled_cur = enabled_f;
                }
            }
            eq4_params::HPF_HZ => {
                if !immediate && clamped == self.hpf_hz {
                    return;
                }
                self.hpf_hz = clamped;
                self.hpf_target = BiquadCoeffs::highpass(self.hpf_hz);
                if immediate {
                    self.hpf_cur = self.hpf_target;
                }
            }
            eq4_params::LOW_FREQ_HZ => {
                if !immediate && clamped == self.low_freq_hz {
                    return;
                }
                self.low_freq_hz = clamped;
                self.low_target = BiquadCoeffs::low_shelf(self.low_freq_hz, self.low_gain_db);
                if immediate {
                    self.low_cur = self.low_target;
                }
            }
            eq4_params::LOW_GAIN_DB => {
                if !immediate && clamped == self.low_gain_db {
                    return;
                }
                self.low_gain_db = clamped;
                self.low_target = BiquadCoeffs::low_shelf(self.low_freq_hz, self.low_gain_db);
                if immediate {
                    self.low_cur = self.low_target;
                }
            }
            eq4_params::MID_FREQ_HZ => {
                if !immediate && clamped == self.mid_freq_hz {
                    return;
                }
                self.mid_freq_hz = clamped;
                self.mid_target =
                    BiquadCoeffs::peaking(self.mid_freq_hz, self.mid_gain_db, self.mid_q);
                if immediate {
                    self.mid_cur = self.mid_target;
                }
            }
            eq4_params::MID_GAIN_DB => {
                if !immediate && clamped == self.mid_gain_db {
                    return;
                }
                self.mid_gain_db = clamped;
                self.mid_target =
                    BiquadCoeffs::peaking(self.mid_freq_hz, self.mid_gain_db, self.mid_q);
                if immediate {
                    self.mid_cur = self.mid_target;
                }
            }
            eq4_params::MID_Q => {
                if !immediate && clamped == self.mid_q {
                    return;
                }
                self.mid_q = clamped;
                self.mid_target =
                    BiquadCoeffs::peaking(self.mid_freq_hz, self.mid_gain_db, self.mid_q);
                if immediate {
                    self.mid_cur = self.mid_target;
                }
            }
            eq4_params::HIGH_FREQ_HZ => {
                if !immediate && clamped == self.high_freq_hz {
                    return;
                }
                self.high_freq_hz = clamped;
                self.high_target = BiquadCoeffs::high_shelf(self.high_freq_hz, self.high_gain_db);
                if immediate {
                    self.high_cur = self.high_target;
                }
            }
            eq4_params::HIGH_GAIN_DB => {
                if !immediate && clamped == self.high_gain_db {
                    return;
                }
                self.high_gain_db = clamped;
                self.high_target = BiquadCoeffs::high_shelf(self.high_freq_hz, self.high_gain_db);
                if immediate {
                    self.high_cur = self.high_target;
                }
            }
            _ => {}
        }
    }
}

impl DspNode for Eq4Node {
    fn descriptor(&self) -> &PluginDescriptor {
        find_builtin(URI_BUILTIN_EQ4).expect("eq4 built-in descriptor exists")
    }

    fn reset(&mut self) {
        self.hpf_state.reset();
        self.low_state.reset();
        self.mid_state.reset();
        self.high_state.reset();
        // Preserve parameter targets while snapping active coefficients/crossfade to targets
        // so post-reset playback starts cleanly without an initial ramp chirp.
        self.hpf_enabled_cur = self.hpf_enabled_target;
        self.hpf_cur = self.hpf_target;
        self.low_cur = self.low_target;
        self.mid_cur = self.mid_target;
        self.high_cur = self.high_target;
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
        // Stage 1: 12 dB/oct HPF with 128-sample crossfade on enable/disable transition.
        if self.hpf_enabled_cur == 1.0 && self.hpf_enabled_target == 1.0 {
            self.hpf_state
                .process_block(&mut self.hpf_cur, &self.hpf_target, left, right);
        } else if self.hpf_enabled_cur != self.hpf_enabled_target {
            let mix_step = (self.hpf_enabled_target - self.hpf_enabled_cur) * INV_QUANTUM;
            let mut mix = self.hpf_enabled_cur;

            let db0 = (self.hpf_target.b0 - self.hpf_cur.b0) * INV_QUANTUM;
            let db1 = (self.hpf_target.b1 - self.hpf_cur.b1) * INV_QUANTUM;
            let db2 = (self.hpf_target.b2 - self.hpf_cur.b2) * INV_QUANTUM;
            let da1 = (self.hpf_target.a1 - self.hpf_cur.a1) * INV_QUANTUM;
            let da2 = (self.hpf_target.a2 - self.hpf_cur.a2) * INV_QUANTUM;
            let mut c = self.hpf_cur;

            for i in 0..RENDER_QUANTUM_SAMPLES {
                mix += mix_step;
                c.b0 += db0;
                c.b1 += db1;
                c.b2 += db2;
                c.a1 += da1;
                c.a2 += da2;
                let dry_l = left[i];
                let dry_r = right[i];
                let (wet_l, wet_r) = self.hpf_state.process_sample_pair(&c, dry_l, dry_r);
                let dry_mix = 1.0 - mix;
                left[i] = dry_l * dry_mix + wet_l * mix;
                right[i] = dry_r * dry_mix + wet_r * mix;
            }
            self.hpf_cur = self.hpf_target;
            self.hpf_enabled_cur = self.hpf_enabled_target;
        } else {
            // HPF steadily off: keep coefficients synced with target without touching signal.
            self.hpf_cur = self.hpf_target;
        }

        // Stages 2–4: Low Shelf, Mid Bell, High Shelf.
        self.low_state
            .process_block(&mut self.low_cur, &self.low_target, left, right);
        self.mid_state
            .process_block(&mut self.mid_cur, &self.mid_target, left, right);
        self.high_state
            .process_block(&mut self.high_cur, &self.high_target, left, right);
    }
}
