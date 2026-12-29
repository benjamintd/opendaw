//! Built-in Stereo-Linked Feed-Forward Compressor (`daw://builtin/comp`, ADR 0004 §2.1.1).
//!
//! Features:
//! - Stereo-linked peak detector (`max(|L|, |R|)`) in log-dB domain
//! - Soft knee (`0..24 dB`)
//! - Independent attack (`0.5..100 ms`) & release (`10..1000 ms`) ballistics
//! - Makeup gain (`-12..+24 dB`) and parallel wet/dry `mix_pct` (`0..100%`)
//! - Pure-Rust `libm`, zero FMA (`mul_add`), explicit `< 1e-20` denormal flushing.

use crate::detector::{Block, DetectorFilter};
use crate::math::{db_to_linear_unfloored, flush_denormal, linear_to_db};
use crate::node::{DspNode, SmoothedParam};
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, RENDER_QUANTUM_SAMPLES};
use daw_model::plugins::{PluginDescriptor, URI_BUILTIN_COMP, comp_params, find_builtin};

const SAMPLE_RATE: f32 = CANONICAL_SAMPLE_RATE_HZ as f32;

/// Stereo-linked feed-forward dynamics compressor (`daw://builtin/comp`).
#[derive(Clone, Debug)]
pub struct CompNode {
    threshold_db: SmoothedParam,
    ratio: SmoothedParam,
    attack_ms: SmoothedParam,
    release_ms: SmoothedParam,
    knee_db: SmoothedParam,
    makeup_db: SmoothedParam,
    mix_pct: SmoothedParam,
    /// Smoothed gain reduction envelope in dB (`>= 0.0`).
    env_gr_db: f32,
    detector: DetectorFilter,
}

impl Default for CompNode {
    fn default() -> Self {
        Self::new()
    }
}

impl CompNode {
    pub fn new() -> Self {
        Self {
            threshold_db: SmoothedParam::new(-18.0),
            ratio: SmoothedParam::new(4.0),
            attack_ms: SmoothedParam::new(10.0),
            release_ms: SmoothedParam::new(100.0),
            knee_db: SmoothedParam::new(6.0),
            makeup_db: SmoothedParam::new(0.0),
            mix_pct: SmoothedParam::new(100.0),
            env_gr_db: 0.0,
            detector: DetectorFilter::new(),
        }
    }

    /// Returns `true` when the internal gain-reduction envelope has decayed to exact `0.0`.
    pub fn is_state_zero(&self) -> bool {
        self.env_gr_db == 0.0 && self.detector.is_zero()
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

        let slot = match param_id {
            comp_params::THRESHOLD_DB => &mut self.threshold_db,
            comp_params::RATIO => &mut self.ratio,
            comp_params::ATTACK_MS => &mut self.attack_ms,
            comp_params::RELEASE_MS => &mut self.release_ms,
            comp_params::KNEE_DB => &mut self.knee_db,
            comp_params::MAKEUP_DB => &mut self.makeup_db,
            comp_params::MIX_PCT => &mut self.mix_pct,
            comp_params::SC_HPF_HZ => &mut self.detector.low_cut_hz,
            comp_params::SC_LPF_HZ => &mut self.detector.high_cut_hz,
            _ => return,
        };

        if immediate {
            slot.set_immediate(clamped);
        } else {
            slot.set_target(clamped);
        }
    }
}

#[inline]
fn time_ms_to_coeff(time_ms: f32) -> f32 {
    let samples = time_ms * 0.001 * SAMPLE_RATE;
    if samples <= 0.0 {
        0.0
    } else {
        libm::expf(-1.0 / samples)
    }
}

impl DspNode for CompNode {
    fn descriptor(&self) -> &PluginDescriptor {
        find_builtin(URI_BUILTIN_COMP).expect("comp built-in descriptor exists")
    }

    fn reset(&mut self) {
        self.detector.reset();
        self.env_gr_db = 0.0;
        self.threshold_db.finish_block();
        self.ratio.finish_block();
        self.attack_ms.finish_block();
        self.release_ms.finish_block();
        self.knee_db.finish_block();
        self.makeup_db.finish_block();
        self.mix_pct.finish_block();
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

impl CompNode {
    /// `key` drives the detector instead of the input, if there is one.
    fn process_with_key(&mut self, left: &mut Block, right: &mut Block, key: Option<[&Block; 2]>) {
        let filtered = self.detector.process(key.unwrap_or([&*left, &*right]));
        let key = filtered.as_ref().map(|[l, r]| [l, r]).or(key);
        let d_thresh = self.threshold_db.step_per_sample();
        let d_ratio = self.ratio.step_per_sample();
        let d_knee = self.knee_db.step_per_sample();
        let d_makeup = self.makeup_db.step_per_sample();
        let d_mix = self.mix_pct.step_per_sample();

        let att_start = time_ms_to_coeff(self.attack_ms.current);
        let att_end = time_ms_to_coeff(self.attack_ms.target);
        let d_att = (att_end - att_start) * (1.0 / RENDER_QUANTUM_SAMPLES as f32);

        let rel_start = time_ms_to_coeff(self.release_ms.current);
        let rel_end = time_ms_to_coeff(self.release_ms.target);
        let d_rel = (rel_end - rel_start) * (1.0 / RENDER_QUANTUM_SAMPLES as f32);

        let mut thresh = self.threshold_db.current;
        let mut ratio = self.ratio.current;
        let mut knee = self.knee_db.current;
        let mut makeup = self.makeup_db.current;
        let mut mix_pct = self.mix_pct.current;
        let mut att_c = att_start;
        let mut rel_c = rel_start;
        let mut env = self.env_gr_db;

        for i in 0..RENDER_QUANTUM_SAMPLES {
            thresh += d_thresh;
            ratio += d_ratio;
            knee += d_knee;
            makeup += d_makeup;
            mix_pct += d_mix;
            att_c += d_att;
            rel_c += d_rel;

            let dry_l = left[i];
            let dry_r = right[i];
            let (key_l, key_r) = key.map_or((dry_l, dry_r), |[l, r]| (l[i], r[i]));
            let abs_l = key_l.abs();
            let abs_r = key_r.abs();
            let peak = if abs_l >= abs_r { abs_l } else { abs_r };
            let in_db = linear_to_db(peak);

            // Soft-knee gain computer
            let diff = in_db - thresh;
            let over_db = if knee > 1e-4 {
                let half_knee = 0.5 * knee;
                if diff <= -half_knee {
                    0.0
                } else if diff < half_knee {
                    let t = diff + half_knee;
                    (t * t) / (2.0 * knee)
                } else {
                    diff
                }
            } else if diff > 0.0 {
                diff
            } else {
                0.0
            };

            let slope = 1.0 - (1.0 / ratio);
            let target_gr_db = over_db * slope;

            // Attack / release ballistics on gain reduction (dB)
            let coeff = if target_gr_db > env { att_c } else { rel_c };
            env = flush_denormal(coeff * env + (1.0 - coeff) * target_gr_db);

            let total_db = makeup - env;
            let wet_gain = db_to_linear_unfloored(total_db);
            let mix = mix_pct * 0.01;
            let eff_gain = (1.0 - mix) + mix * wet_gain;

            left[i] = dry_l * eff_gain;
            right[i] = dry_r * eff_gain;
        }

        self.env_gr_db = env;
        self.threshold_db.finish_block();
        self.ratio.finish_block();
        self.attack_ms.finish_block();
        self.release_ms.finish_block();
        self.knee_db.finish_block();
        self.makeup_db.finish_block();
        self.mix_pct.finish_block();
    }
}
