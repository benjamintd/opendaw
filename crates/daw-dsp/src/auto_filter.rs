//! Auto-Filter (`daw://builtin/filter`, PRD 0016 §2.1c).
//!
//! A resonant state-variable filter whose cutoff follows a free-running sine LFO and the level of
//! the input. Both move it in octaves. The LFO starts over with every seek so that renders repeat.

use crate::instruments::filter::{Svf, SvfCoefs, cutoff_to_g};
use crate::math::{flush_denormal, linear_to_db, one_pole_coeff};
use crate::node::{DspNode, SmoothedParam, clamp_param, enum_choice};
use core::f32::consts::PI;
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, RENDER_QUANTUM_SAMPLES};
use daw_model::plugins::{
    PluginDescriptor, URI_BUILTIN_FILTER, filter_mode, filter_params, find_builtin,
};

const SAMPLE_RATE: f32 = CANONICAL_SAMPLE_RATE_HZ as f32;
/// Samples between two positions of the cutoff. It moves in a line in between.
const STEP: usize = 16;

/// Swing of the LFO to each side at full depth.
const LFO_OCTAVES: f32 = 3.0;
/// Travel of the envelope from silence to full scale, at full amount.
const ENV_OCTAVES: f32 = 5.0;
/// Level that the envelope starts from.
const ENV_FLOOR_DB: f32 = -48.0;
const ENV_ATTACK_MS: f32 = 3.0;
const ENV_RELEASE_MS: f32 = 150.0;

const MIN_HZ: f32 = 20.0;
const MAX_HZ: f32 = 20_000.0;

/// `1 / Q`: no peak at 0 %, and 22 dB at 100 %.
pub fn filter_damping(resonance_pct: f32) -> f32 {
    const FLAT_Q: f32 = core::f32::consts::FRAC_1_SQRT_2;
    const MAX_Q: f32 = 12.0;
    1.0 / (FLAT_Q * libm::powf(MAX_Q / FLAT_Q, resonance_pct * 0.01))
}

/// Where the LFO (`-1..=1`) and the envelope (`0..=1`) take the cutoff.
pub fn swept_cutoff_hz(cutoff_hz: f32, lfo_octaves: f32, env_octaves: f32) -> f32 {
    (cutoff_hz * libm::exp2f(lfo_octaves + env_octaves)).clamp(MIN_HZ, MAX_HZ)
}

/// Amounts of `[low, band, high]` in the output. The band has unity gain at the cutoff.
fn mode_mix(mode: u32, damping: f32) -> [f32; 3] {
    match mode {
        filter_mode::LOW_PASS => [1.0, 0.0, 0.0],
        filter_mode::BAND_PASS => [0.0, damping, 0.0],
        filter_mode::HIGH_PASS => [0.0, 0.0, 1.0],
        _ => [1.0, 0.0, 1.0],
    }
}

/// A state-variable filter for both channels, with coefficients that can move at every sample.
#[derive(Clone, Debug)]
pub struct FilterNode {
    descriptor: &'static PluginDescriptor,
    mode: u32,
    next_mode: u32,
    cutoff_hz: SmoothedParam,
    resonance_pct: SmoothedParam,
    lfo_rate_hz: SmoothedParam,
    lfo_depth_pct: SmoothedParam,
    env_amount_pct: SmoothedParam,
    mix_pct: SmoothedParam,
    phase: f32,
    envelope: f32,
    /// `None` after a reset: then the filter starts where the parameters put it.
    g: Option<f32>,
    filters: [Svf; 2],
}

impl Default for FilterNode {
    fn default() -> Self {
        Self::new()
    }
}

impl FilterNode {
    pub fn new() -> Self {
        let descriptor = find_builtin(URI_BUILTIN_FILTER).expect("filter descriptor exists");
        let param = |id| SmoothedParam::default_of(descriptor, id);
        let mode = enum_choice(param(filter_params::MODE).target);
        Self {
            descriptor,
            mode,
            next_mode: mode,
            cutoff_hz: param(filter_params::CUTOFF_HZ),
            resonance_pct: param(filter_params::RESONANCE_PCT),
            lfo_rate_hz: param(filter_params::LFO_RATE_HZ),
            lfo_depth_pct: param(filter_params::LFO_DEPTH_PCT),
            env_amount_pct: param(filter_params::ENV_AMOUNT_PCT),
            mix_pct: param(filter_params::MIX_PCT),
            phase: 0.0,
            envelope: 0.0,
            g: None,
            filters: [Svf::default(); 2],
        }
    }

    /// Returns `true` when the filters and the envelope have decayed to exact `0.0`.
    pub fn is_state_zero(&self) -> bool {
        self.envelope == 0.0 && self.filters.iter().all(Svf::is_zero)
    }

    fn apply_param(&mut self, param_id: u32, value: f32, immediate: bool) {
        let Some(value) = clamp_param(self.descriptor, param_id, value) else {
            return;
        };
        let slot = match param_id {
            filter_params::MODE => {
                self.next_mode = enum_choice(value);
                if immediate {
                    self.mode = self.next_mode;
                }
                return;
            }
            filter_params::CUTOFF_HZ => &mut self.cutoff_hz,
            filter_params::RESONANCE_PCT => &mut self.resonance_pct,
            filter_params::LFO_RATE_HZ => &mut self.lfo_rate_hz,
            filter_params::LFO_DEPTH_PCT => &mut self.lfo_depth_pct,
            filter_params::ENV_AMOUNT_PCT => &mut self.env_amount_pct,
            filter_params::MIX_PCT => &mut self.mix_pct,
            _ => return,
        };
        slot.set(value, immediate);
    }

    fn finish_params(&mut self) {
        self.mode = self.next_mode;
        for param in [
            &mut self.cutoff_hz,
            &mut self.resonance_pct,
            &mut self.lfo_rate_hz,
            &mut self.lfo_depth_pct,
            &mut self.env_amount_pct,
            &mut self.mix_pct,
        ] {
            param.finish_block();
        }
    }

    /// Filter coefficient at time `t` (`0..=1`) of the quantum.
    fn g_at(&self, t: f32) -> f32 {
        let at = |p: SmoothedParam| p.current + (p.target - p.current) * t;
        let lfo = libm::sinf(2.0 * PI * self.phase);
        let level = (1.0 - linear_to_db(self.envelope) / ENV_FLOOR_DB).clamp(0.0, 1.0);
        let hz = swept_cutoff_hz(
            at(self.cutoff_hz),
            lfo * at(self.lfo_depth_pct) * (0.01 * LFO_OCTAVES),
            level * at(self.env_amount_pct) * (0.01 * ENV_OCTAVES),
        );
        cutoff_to_g(hz / SAMPLE_RATE)
    }
}

impl DspNode for FilterNode {
    fn descriptor(&self) -> &PluginDescriptor {
        self.descriptor
    }

    fn reset(&mut self) {
        self.phase = 0.0;
        self.envelope = 0.0;
        self.g = None;
        self.filters = [Svf::default(); 2];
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
        const INV_STEP: f32 = 1.0 / STEP as f32;
        const INV_QUANTUM: f32 = 1.0 / RENDER_QUANTUM_SAMPLES as f32;
        let attack = one_pole_coeff(ENV_ATTACK_MS);
        let release = one_pole_coeff(ENV_RELEASE_MS);
        let turns = self.lfo_rate_hz.target * (STEP as f32 / SAMPLE_RATE);

        let mut damping = filter_damping(self.resonance_pct.current);
        let damping_end = filter_damping(self.resonance_pct.target);
        let mut weights = mode_mix(self.mode, damping);
        let weights_end = mode_mix(self.next_mode, damping_end);
        let damping_step = (damping_end - damping) * INV_QUANTUM;
        let weight_steps: [f32; 3] =
            core::array::from_fn(|k| (weights_end[k] - weights[k]) * INV_QUANTUM);
        let mix_step = self.mix_pct.step_per_sample() * 0.01;
        let mut mix = self.mix_pct.current * 0.01;

        let mut g = self.g.unwrap_or_else(|| self.g_at(0.0));
        let mut filters = self.filters;
        let blocks = left
            .chunks_exact_mut(STEP)
            .zip(right.chunks_exact_mut(STEP));
        for (block, (left, right)) in blocks.enumerate() {
            for (l, r) in left.iter().zip(right.iter()) {
                // NaN compares as false, and leaves the envelope alone.
                let peak = if l.abs() > r.abs() { l.abs() } else { r.abs() };
                let coeff = if peak > self.envelope {
                    attack
                } else {
                    release
                };
                self.envelope = flush_denormal(peak + (self.envelope - peak) * coeff);
            }
            self.phase += turns;
            if self.phase >= 1.0 {
                self.phase -= 1.0;
            }
            let g_end = self.g_at((block + 1) as f32 * (STEP as f32 * INV_QUANTUM));
            let g_step = (g_end - g) * INV_STEP;
            for (l, r) in left.iter_mut().zip(right.iter_mut()) {
                g += g_step;
                damping += damping_step;
                mix += mix_step;
                for (w, step) in weights.iter_mut().zip(weight_steps) {
                    *w += step;
                }
                let coefs = SvfCoefs::new(g, damping);
                for (x, filter) in [l, r].into_iter().zip(&mut filters) {
                    let dry = *x;
                    let out = filter.step(dry, coefs);
                    let wet = out.low * weights[0] + out.band * weights[1] + out.high * weights[2];
                    *x = flush_denormal(dry + (wet - dry) * mix);
                }
            }
            g = g_end;
        }
        self.g = Some(g);
        self.filters = filters;
        self.finish_params();
    }
}

const _: () = assert!(core::mem::size_of::<FilterNode>() <= 128, "64 KB for 512");
