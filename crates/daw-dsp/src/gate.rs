//! Noise Gate (`daw://builtin/gate`, PRD 0016 §2.1).
//!
//! Opens when the louder channel goes over `threshold_db`, and closes to `range_db` once it has
//! stayed `HYSTERESIS_DB` below that for `hold_ms`. The hold is at least half a period of the
//! lowest note of a bass (its parameter starts there), so the gate does not follow the waveform.
//! An open gate passes the signal bit for bit.

use crate::detector::{Block, DetectorFilter};
use crate::math::{db_to_linear_unfloored, one_pole_coeff};
use crate::node::{DspNode, SmoothedParam, clamp_param};
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, RENDER_QUANTUM_SAMPLES};
use daw_model::plugins::{PluginDescriptor, URI_BUILTIN_GATE, find_builtin, gate_params};

/// Keeps a level right at the threshold from opening and closing the gate all the time.
const HYSTERESIS_DB: f32 = 3.0;
/// Distance at which the gain has arrived.
const GAIN_EPSILON: f32 = 1e-5;

/// Stereo-linked gate.
#[derive(Clone, Debug)]
pub struct GateNode {
    descriptor: &'static PluginDescriptor,
    threshold_db: SmoothedParam,
    range_db: SmoothedParam,
    attack_ms: SmoothedParam,
    hold_ms: SmoothedParam,
    release_ms: SmoothedParam,
    /// Closed until the first loud sample. `None` after a reset: then it starts closed at the
    /// range that is set by the time audio comes in.
    gain: Option<f32>,
    open: bool,
    hold_left: u32,
    detector: DetectorFilter,
}

impl Default for GateNode {
    fn default() -> Self {
        Self::new()
    }
}

impl GateNode {
    pub fn new() -> Self {
        let descriptor = find_builtin(URI_BUILTIN_GATE).expect("gate descriptor exists");
        let param = |id| SmoothedParam::default_of(descriptor, id);
        Self {
            descriptor,
            threshold_db: param(gate_params::THRESHOLD_DB),
            range_db: param(gate_params::RANGE_DB),
            attack_ms: param(gate_params::ATTACK_MS),
            hold_ms: param(gate_params::HOLD_MS),
            release_ms: param(gate_params::RELEASE_MS),
            gain: None,
            open: false,
            hold_left: 0,
            detector: DetectorFilter::new(),
        }
    }

    pub fn is_open(&self) -> bool {
        self.open
    }

    fn apply_param(&mut self, param_id: u32, value: f32, immediate: bool) {
        let Some(value) = clamp_param(self.descriptor, param_id, value) else {
            return;
        };
        match param_id {
            gate_params::THRESHOLD_DB => self.threshold_db.set(value, immediate),
            gate_params::RANGE_DB => self.range_db.set(value, immediate),
            gate_params::ATTACK_MS => self.attack_ms.set(value, immediate),
            gate_params::HOLD_MS => self.hold_ms.set(value, immediate),
            gate_params::RELEASE_MS => self.release_ms.set(value, immediate),
            gate_params::SC_HPF_HZ => self.detector.low_cut_hz.set(value, immediate),
            gate_params::SC_LPF_HZ => self.detector.high_cut_hz.set(value, immediate),
            _ => {}
        }
    }

    fn finish_params(&mut self) {
        self.threshold_db.finish_block();
        self.range_db.finish_block();
        self.attack_ms.finish_block();
        self.hold_ms.finish_block();
        self.release_ms.finish_block();
    }
}

impl DspNode for GateNode {
    fn descriptor(&self) -> &PluginDescriptor {
        self.descriptor
    }

    fn reset(&mut self) {
        self.detector.reset();
        self.gain = None;
        self.open = false;
        self.hold_left = 0;
        self.finish_params();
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
        self.process_with_key(left, right, None);
    }

    fn process_stereo_sidechain(
        &mut self,
        left: &mut [f32; RENDER_QUANTUM_SAMPLES],
        right: &mut [f32; RENDER_QUANTUM_SAMPLES],
        sc_left: &[f32; RENDER_QUANTUM_SAMPLES],
        sc_right: &[f32; RENDER_QUANTUM_SAMPLES],
    ) {
        self.process_with_key(left, right, Some([sc_left, sc_right]));
    }
}

impl GateNode {
    /// `key` drives the detector instead of the input, if there is one.
    fn process_with_key(&mut self, left: &mut Block, right: &mut Block, key: Option<[&Block; 2]>) {
        let filtered = self.detector.process(key.unwrap_or([&*left, &*right]));
        let key = filtered.as_ref().map(|[l, r]| [l, r]).or(key);
        // Nothing here needs a ramp: the parameters only steer the gain, which is smooth.
        self.finish_params();
        let open_at = db_to_linear_unfloored(self.threshold_db.target);
        let close_at = db_to_linear_unfloored(self.threshold_db.target - HYSTERESIS_DB);
        let closed_gain = db_to_linear_unfloored(self.range_db.target);
        let attack = one_pole_coeff(self.attack_ms.target);
        let release = one_pole_coeff(self.release_ms.target);
        let hold_samples = (self.hold_ms.target * (CANONICAL_SAMPLE_RATE_HZ as f32 * 0.001)) as u32;

        let mut gain = self.gain.unwrap_or(closed_gain);
        for (i, (l, r)) in left.iter_mut().zip(right.iter_mut()).enumerate() {
            let (key_l, key_r) = key.map_or((*l, *r), |[l, r]| (l[i], r[i]));
            // NaN compares as false, and leaves the gate alone.
            let peak = if key_l.abs() > key_r.abs() {
                key_l.abs()
            } else {
                key_r.abs()
            };
            if peak >= if self.open { close_at } else { open_at } {
                self.open = true;
                self.hold_left = hold_samples;
            } else if self.hold_left > 0 {
                self.hold_left -= 1;
            } else {
                self.open = false;
            }

            let target = if self.open { 1.0 } else { closed_gain };
            let coeff = if target > gain { attack } else { release };
            gain = target + (gain - target) * coeff;
            if (gain - target).abs() < GAIN_EPSILON {
                gain = target;
            }
            *l *= gain;
            *r *= gain;
        }
        self.gain = Some(gain);
    }
}
