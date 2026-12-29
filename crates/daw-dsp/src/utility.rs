//! Utility (`daw://builtin/utility`, PRD 0016 §2.1): polarity, stereo width, mono bass and gain,
//! in this order. With the default settings it passes the signal bit for bit.

use crate::eq4::{BiquadCoeffs, BiquadState};
use crate::math::db_to_linear_unfloored;
use crate::node::{DspNode, SmoothedParam, clamp_param};
use daw_model::limits::RENDER_QUANTUM_SAMPLES;
use daw_model::plugins::{PluginDescriptor, URI_BUILTIN_UTILITY, find_builtin, utility_params};

/// Below this the mono bass is off, and above it the filter is accurate in `f32`.
const MIN_MONO_BELOW_HZ: f32 = 10.0;

#[derive(Clone, Debug)]
pub struct UtilityNode {
    descriptor: &'static PluginDescriptor,
    gain_db: SmoothedParam,
    /// `1` or `-1`, once the ramp is over.
    polarity_l: SmoothedParam,
    polarity_r: SmoothedParam,
    width_pct: SmoothedParam,
    mono_below_hz: SmoothedParam,
    /// High-pass on the side signal, which leaves the bass in the middle.
    coeffs: BiquadCoeffs,
    side_filter: BiquadState,
}

impl Default for UtilityNode {
    fn default() -> Self {
        Self::new()
    }
}

impl UtilityNode {
    pub fn new() -> Self {
        let descriptor = find_builtin(URI_BUILTIN_UTILITY).expect("utility descriptor exists");
        let param = |id| SmoothedParam::default_of(descriptor, id);
        Self {
            descriptor,
            gain_db: param(utility_params::GAIN_DB),
            polarity_l: SmoothedParam::new(1.0),
            polarity_r: SmoothedParam::new(1.0),
            width_pct: param(utility_params::WIDTH_PCT),
            mono_below_hz: param(utility_params::MONO_BELOW_HZ),
            coeffs: BiquadCoeffs::UNITY,
            side_filter: BiquadState::default(),
        }
    }

    pub fn is_state_zero(&self) -> bool {
        self.side_filter.is_zero()
    }

    fn apply_param(&mut self, param_id: u32, value: f32, immediate: bool) {
        let Some(value) = clamp_param(self.descriptor, param_id, value) else {
            return;
        };
        let polarity = if value >= 0.5 { -1.0 } else { 1.0 };
        match param_id {
            utility_params::GAIN_DB => self.gain_db.set(value, immediate),
            utility_params::INVERT_L => self.polarity_l.set(polarity, immediate),
            utility_params::INVERT_R => self.polarity_r.set(polarity, immediate),
            utility_params::WIDTH_PCT => self.width_pct.set(value, immediate),
            utility_params::MONO_BELOW_HZ => self.mono_below_hz.set(value, immediate),
            _ => {}
        }
        if immediate && param_id == utility_params::MONO_BELOW_HZ {
            self.coeffs = side_coeffs(value);
        }
    }

    fn finish_params(&mut self) {
        self.gain_db.finish_block();
        self.polarity_l.finish_block();
        self.polarity_r.finish_block();
        self.width_pct.finish_block();
        self.mono_below_hz.finish_block();
    }
}

fn side_coeffs(mono_below_hz: f32) -> BiquadCoeffs {
    if mono_below_hz < MIN_MONO_BELOW_HZ {
        BiquadCoeffs::UNITY
    } else {
        BiquadCoeffs::highpass(mono_below_hz)
    }
}

impl DspNode for UtilityNode {
    fn descriptor(&self) -> &PluginDescriptor {
        self.descriptor
    }

    fn reset(&mut self) {
        self.side_filter.reset();
        self.finish_params();
        self.coeffs = side_coeffs(self.mono_below_hz.target);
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
        scale(left, self.polarity_l);
        scale(right, self.polarity_r);

        let is_filtering = self.mono_below_hz.current >= MIN_MONO_BELOW_HZ;
        let will_filter = self.mono_below_hz.target >= MIN_MONO_BELOW_HZ;
        if is_filtering || will_filter || self.width_pct != SmoothedParam::new(100.0) {
            let mut mid = [0.0f32; RENDER_QUANTUM_SAMPLES];
            let mut side = [0.0f32; RENDER_QUANTUM_SAMPLES];
            for i in 0..RENDER_QUANTUM_SAMPLES {
                mid[i] = (left[i] + right[i]) * 0.5;
                side[i] = (left[i] - right[i]) * 0.5;
            }
            if is_filtering != will_filter {
                self.switch_filter(&mut side, will_filter);
            } else if will_filter {
                let target = side_coeffs(self.mono_below_hz.target);
                let mut unused = [0.0; RENDER_QUANTUM_SAMPLES];
                self.side_filter
                    .process_block(&mut self.coeffs, &target, &mut side, &mut unused);
                self.side_filter.settle();
            }
            let step = self.width_pct.step_per_sample() * 0.01;
            let mut width = self.width_pct.current * 0.01;
            for i in 0..RENDER_QUANTUM_SAMPLES {
                width += step;
                left[i] = mid[i] + side[i] * width;
                right[i] = mid[i] - side[i] * width;
            }
        }

        let gain = SmoothedParam {
            current: db_to_linear_unfloored(self.gain_db.current),
            target: db_to_linear_unfloored(self.gain_db.target),
        };
        scale(left, gain);
        scale(right, gain);
        self.finish_params();
    }
}

impl UtilityNode {
    /// Fades the filter in or out over one quantum.
    fn switch_filter(&mut self, side: &mut [f32; RENDER_QUANTUM_SAMPLES], on: bool) {
        let hz = if on {
            self.side_filter.reset();
            self.mono_below_hz.target
        } else {
            self.mono_below_hz.current
        };
        let target = side_coeffs(hz);
        self.coeffs = target;
        let mut filtered = *side;
        let mut unused = [0.0; RENDER_QUANTUM_SAMPLES];
        self.side_filter
            .process_block(&mut self.coeffs, &target, &mut filtered, &mut unused);
        for (i, (s, f)) in side.iter_mut().zip(&filtered).enumerate() {
            let t = (i as f32 + 1.0) * (1.0 / RENDER_QUANTUM_SAMPLES as f32);
            *s += (f - *s) * if on { t } else { 1.0 - t };
        }
        if !on {
            self.side_filter.reset();
            self.coeffs = BiquadCoeffs::UNITY;
        }
    }
}

fn scale(buf: &mut [f32; RENDER_QUANTUM_SAMPLES], gain: SmoothedParam) {
    if gain == SmoothedParam::new(1.0) {
        return;
    }
    let step = gain.step_per_sample();
    let mut g = gain.current;
    for s in buf.iter_mut() {
        g += step;
        *s *= g;
    }
}
