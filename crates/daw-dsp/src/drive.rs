//! Amp & Drive (`daw://builtin/drive`, PRD 0016 §2.1).
//!
//! `drive_db` into a waveshaper that runs 2x oversampled, then DC blocker, tone low-pass and an
//! optional speaker cabinet. Half of the drive is taken back after the shaper, so that turning it
//! up adds more distortion than level.
//!
//! The resampling filters are allpass-based, so there is no latency to report. The dry signal of
//! a partial mix goes through them as well: both halves then have the same phase, and mixing
//! them does not comb.

use crate::eq4::{BiquadCoeffs, BiquadState};
use crate::math::{db_to_linear_unfloored, flush_denormal};
use crate::node::{DspNode, SmoothedParam, clamp_param, enum_choice};
use core::f32::consts::PI;
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, RENDER_QUANTUM_SAMPLES};
use daw_model::plugins::{
    PluginDescriptor, URI_BUILTIN_DRIVE, drive_model, drive_params, find_builtin,
};

const SAMPLE_RATE: f32 = CANONICAL_SAMPLE_RATE_HZ as f32;
const INV_QUANTUM: f32 = 1.0 / RENDER_QUANTUM_SAMPLES as f32;
pub(crate) const OVERSAMPLED: usize = 2 * RENDER_QUANTUM_SAMPLES;
const DC_BLOCK_HZ: f32 = 10.0;

/// Allpass coefficients of an elliptic half-band filter: flat to 20 kHz, and -74 dB from
/// 27.8 kHz, which is what would fold back to below 20.2 kHz.
const HALF_BAND: [[f32; 2]; HALF_BAND_STAGES] = [
    [0.068_204_08, 0.240_270_36],
    [0.448_676_24, 0.641_122_4],
    [0.799_997_6, 0.934_482_2],
];
const HALF_BAND_STAGES: usize = 3;

/// Both allpass branches for both channels: `[left 0, left 1, right 0, right 1]`.
#[derive(Copy, Clone, Debug, Default, PartialEq)]
pub(crate) struct HalfBand {
    /// Previous input of each stage, and the previous output of the last.
    memory: [[f32; 4]; HALF_BAND_STAGES + 1],
}

impl HalfBand {
    #[inline]
    fn run(&mut self, mut x: [f32; 4]) -> [f32; 4] {
        for (stage, c) in HALF_BAND.iter().enumerate() {
            for lane in 0..4 {
                let y = (x[lane] - self.memory[stage + 1][lane]) * c[lane & 1]
                    + self.memory[stage][lane];
                self.memory[stage][lane] = x[lane];
                x[lane] = y;
            }
        }
        self.memory[HALF_BAND_STAGES] = x;
        x
    }

    pub(crate) fn upsample(
        &mut self,
        left: &[f32; RENDER_QUANTUM_SAMPLES],
        right: &[f32; RENDER_QUANTUM_SAMPLES],
        out_l: &mut [f32; OVERSAMPLED],
        out_r: &mut [f32; OVERSAMPLED],
    ) {
        for i in 0..RENDER_QUANTUM_SAMPLES {
            let (l, r) = (flush_denormal(left[i]), flush_denormal(right[i]));
            let y = self.run([l, l, r, r]);
            out_l[2 * i] = y[0];
            out_l[2 * i + 1] = y[1];
            out_r[2 * i] = y[2];
            out_r[2 * i + 1] = y[3];
        }
        self.flush();
    }

    pub(crate) fn downsample(
        &mut self,
        left: &[f32; OVERSAMPLED],
        right: &[f32; OVERSAMPLED],
        out_l: &mut [f32; RENDER_QUANTUM_SAMPLES],
        out_r: &mut [f32; RENDER_QUANTUM_SAMPLES],
    ) {
        for i in 0..RENDER_QUANTUM_SAMPLES {
            let y = self.run([left[2 * i + 1], left[2 * i], right[2 * i + 1], right[2 * i]]);
            out_l[i] = (y[0] + y[1]) * 0.5;
            out_r[i] = (y[2] + y[3]) * 0.5;
        }
        self.flush();
    }

    /// Once per quantum is enough: no stage can decay from here to a subnormal in 128 samples
    /// and stay there.
    fn flush(&mut self) {
        for x in self.memory.as_flattened_mut() {
            *x = flush_denormal(*x);
        }
    }
}

/// `tanh`, within 0.03, and exactly ±1 from ±3 on.
#[inline]
pub(crate) const fn soft(u: f32) -> f32 {
    let u = if u > 3.0 {
        3.0
    } else if u < -3.0 {
        -3.0
    } else {
        u
    };
    let u2 = u * u;
    u * (27.0 + u2) / (27.0 + 9.0 * u2)
}

const TUBE_BIAS: f32 = 0.4;
const TUBE_REST: f32 = soft(TUBE_BIAS);
/// Makes the slope at rest 1, like that of the other soft models.
const TUBE_SCALE: f32 = 1.0 / (1.0 - TUBE_REST * TUBE_REST);

/// Even headroom, up to ±2.
#[inline]
fn clean(u: f32) -> f32 {
    2.0 * soft(u * 0.5)
}

/// Cubic soft clip, at ±1 from ±1.5 on.
#[inline]
fn crunch(u: f32) -> f32 {
    let v = u.clamp(-1.5, 1.5);
    v - v * v * v * (4.0 / 27.0)
}

/// Asymmetric, for even harmonics.
#[inline]
fn tube(u: f32) -> f32 {
    (soft(u + TUBE_BIAS) - TUBE_REST) * TUBE_SCALE
}

/// Asymmetric hard clip.
#[inline]
fn fuzz(u: f32) -> f32 {
    (4.0 * u).clamp(-0.6, 1.0)
}

fn shape(model: u32, buf: &mut [f32; OVERSAMPLED]) {
    match model {
        drive_model::CLEAN => buf.iter_mut().for_each(|s| *s = clean(*s)),
        drive_model::CRUNCH => buf.iter_mut().for_each(|s| *s = crunch(*s)),
        drive_model::TUBE => buf.iter_mut().for_each(|s| *s = tube(*s)),
        _ => buf.iter_mut().for_each(|s| *s = fuzz(*s)),
    }
}

/// Guitar speaker: no lows, a presence peak, and a steep roll-off.
fn cabinet() -> [BiquadCoeffs; CABINET_STAGES] {
    [
        BiquadCoeffs::highpass(80.0),
        BiquadCoeffs::peaking(2_800.0, 5.0, 1.2),
        BiquadCoeffs::lowpass(4_800.0, 0.541_196_1),
        BiquadCoeffs::lowpass(4_800.0, 1.306_563),
    ]
}
const CABINET_STAGES: usize = 4;

#[derive(Clone, Debug)]
pub struct DriveNode {
    descriptor: &'static PluginDescriptor,
    model: u32,
    next_model: u32,
    drive_db: SmoothedParam,
    tone_hz: SmoothedParam,
    /// `0` or `1`, once the ramp is over.
    cab: SmoothedParam,
    output_db: SmoothedParam,
    mix_pct: SmoothedParam,
    up: HalfBand,
    down_wet: HalfBand,
    down_dry: HalfBand,
    dc: [f32; 2],
    tone: [f32; 2],
    cab_coeffs: [BiquadCoeffs; CABINET_STAGES],
    cab_filters: [BiquadState; CABINET_STAGES],
}

impl Default for DriveNode {
    fn default() -> Self {
        Self::new()
    }
}

impl DriveNode {
    pub fn new() -> Self {
        let descriptor = find_builtin(URI_BUILTIN_DRIVE).expect("drive descriptor exists");
        let param = |id| SmoothedParam::default_of(descriptor, id);
        let model = enum_choice(param(drive_params::MODEL).target);
        Self {
            descriptor,
            model,
            next_model: model,
            drive_db: param(drive_params::DRIVE_DB),
            tone_hz: param(drive_params::TONE_HZ),
            cab: param(drive_params::CAB_SIM),
            output_db: param(drive_params::OUTPUT_DB),
            mix_pct: param(drive_params::MIX_PCT),
            up: HalfBand::default(),
            down_wet: HalfBand::default(),
            down_dry: HalfBand::default(),
            dc: [0.0; 2],
            tone: [0.0; 2],
            cab_coeffs: cabinet(),
            cab_filters: [BiquadState::default(); CABINET_STAGES],
        }
    }

    /// Returns `true` when all filters have decayed to exact `0.0`.
    pub fn is_state_zero(&self) -> bool {
        [self.up, self.down_wet, self.down_dry] == [HalfBand::default(); 3]
            && self.dc == [0.0; 2]
            && self.tone == [0.0; 2]
            && self.cab_filters.iter().all(BiquadState::is_zero)
    }

    fn apply_param(&mut self, param_id: u32, value: f32, immediate: bool) {
        let Some(value) = clamp_param(self.descriptor, param_id, value) else {
            return;
        };
        match param_id {
            drive_params::MODEL => {
                self.next_model = enum_choice(value);
                if immediate {
                    self.model = self.next_model;
                }
            }
            drive_params::DRIVE_DB => self.drive_db.set(value, immediate),
            drive_params::TONE_HZ => self.tone_hz.set(value, immediate),
            drive_params::CAB_SIM => {
                self.cab.set(f32::from(u8::from(value >= 0.5)), immediate);
            }
            drive_params::OUTPUT_DB => self.output_db.set(value, immediate),
            drive_params::MIX_PCT => self.mix_pct.set(value, immediate),
            _ => {}
        }
    }

    fn finish_params(&mut self) {
        self.model = self.next_model;
        self.drive_db.finish_block();
        self.tone_hz.finish_block();
        self.cab.finish_block();
        self.output_db.finish_block();
        self.mix_pct.finish_block();
    }

    fn shape_block(&self, buf: &mut [f32; OVERSAMPLED]) {
        if self.model == self.next_model {
            shape(self.model, buf);
            return;
        }
        let mut next = *buf;
        shape(self.model, buf);
        shape(self.next_model, &mut next);
        for (i, (s, n)) in buf.iter_mut().zip(&next).enumerate() {
            *s += (n - *s) * ((i as f32 + 1.0) * (0.5 * INV_QUANTUM));
        }
    }

    fn cabinet_block(
        &mut self,
        left: &mut [f32; RENDER_QUANTUM_SAMPLES],
        right: &mut [f32; RENDER_QUANTUM_SAMPLES],
    ) {
        if self.cab == SmoothedParam::new(0.0) {
            return;
        }
        if self.cab.current == 0.0 {
            self.cab_filters.iter_mut().for_each(BiquadState::reset);
        }
        let (dry_l, dry_r) = (*left, *right);
        // All stages in one pass: the processor then works on them side by side.
        let (coeffs, mut filters) = (self.cab_coeffs, self.cab_filters);
        for (l, r) in left.iter_mut().zip(right.iter_mut()) {
            let mut x = [*l, *r];
            for (c, filter) in coeffs.iter().zip(&mut filters) {
                x = filter.tick(c, x);
            }
            *l = flush_denormal(x[0]);
            *r = flush_denormal(x[1]);
        }
        filters.iter_mut().for_each(BiquadState::settle);
        self.cab_filters = filters;
        if self.cab.is_ramping() {
            let step = self.cab.step_per_sample();
            let mut wet = self.cab.current;
            for i in 0..RENDER_QUANTUM_SAMPLES {
                wet += step;
                left[i] = dry_l[i] + (left[i] - dry_l[i]) * wet;
                right[i] = dry_r[i] + (right[i] - dry_r[i]) * wet;
            }
            if self.cab.target == 0.0 {
                self.cab_filters.iter_mut().for_each(BiquadState::reset);
            }
        }
    }
}

fn one_pole_alpha(freq_hz: f32) -> f32 {
    1.0 - libm::expf(-2.0 * PI * (freq_hz / SAMPLE_RATE))
}

/// The same curve in linear gain, for a ramp from quantum to quantum.
pub(crate) fn linear_gain(db: SmoothedParam, scale: f32) -> SmoothedParam {
    SmoothedParam {
        current: db_to_linear_unfloored(db.current * scale),
        target: db_to_linear_unfloored(db.target * scale),
    }
}

impl DspNode for DriveNode {
    fn descriptor(&self) -> &PluginDescriptor {
        self.descriptor
    }

    fn reset(&mut self) {
        self.up = HalfBand::default();
        self.down_wet = HalfBand::default();
        self.down_dry = HalfBand::default();
        self.dc = [0.0; 2];
        self.tone = [0.0; 2];
        self.cab_filters = [BiquadState::default(); CABINET_STAGES];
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
        let mut wet_l = [0.0f32; OVERSAMPLED];
        let mut wet_r = [0.0f32; OVERSAMPLED];
        self.up.upsample(left, right, &mut wet_l, &mut wet_r);

        let is_all_wet = self.mix_pct == SmoothedParam::new(100.0);
        if is_all_wet {
            self.down_dry = HalfBand::default();
        } else {
            self.down_dry.downsample(&wet_l, &wet_r, left, right);
        }

        let gain = linear_gain(self.drive_db, 1.0);
        let step = gain.step_per_sample() * 0.5;
        let mut g = gain.current;
        for (l, r) in wet_l.iter_mut().zip(&mut wet_r) {
            g += step;
            *l *= g;
            *r *= g;
        }
        self.shape_block(&mut wet_l);
        self.shape_block(&mut wet_r);
        let mut out_l = [0.0f32; RENDER_QUANTUM_SAMPLES];
        let mut out_r = [0.0f32; RENDER_QUANTUM_SAMPLES];
        self.down_wet
            .downsample(&wet_l, &wet_r, &mut out_l, &mut out_r);

        let makeup = linear_gain(self.drive_db, -0.5);
        let makeup_step = makeup.step_per_sample();
        let mut makeup = makeup.current;
        let dc_alpha = one_pole_alpha(DC_BLOCK_HZ);
        let mut tone_alpha = one_pole_alpha(self.tone_hz.current);
        let tone_step = (one_pole_alpha(self.tone_hz.target) - tone_alpha) * INV_QUANTUM;
        let ([mut dc_l, mut dc_r], [mut tone_l, mut tone_r]) = (self.dc, self.tone);
        for (l, r) in out_l.iter_mut().zip(&mut out_r) {
            makeup += makeup_step;
            tone_alpha += tone_step;
            let (x_l, x_r) = (*l * makeup, *r * makeup);
            dc_l = flush_denormal(dc_l + dc_alpha * (x_l - dc_l));
            dc_r = flush_denormal(dc_r + dc_alpha * (x_r - dc_r));
            tone_l = flush_denormal(tone_l + tone_alpha * (x_l - dc_l - tone_l));
            tone_r = flush_denormal(tone_r + tone_alpha * (x_r - dc_r - tone_r));
            *l = tone_l;
            *r = tone_r;
        }
        self.dc = [dc_l, dc_r];
        self.tone = [tone_l, tone_r];
        self.cabinet_block(&mut out_l, &mut out_r);

        let output = linear_gain(self.output_db, 1.0);
        let output_step = output.step_per_sample();
        let mix_step = self.mix_pct.step_per_sample() * 0.01;
        let mut output = output.current;
        let mut mix = self.mix_pct.current * 0.01;
        for i in 0..RENDER_QUANTUM_SAMPLES {
            output += output_step;
            if is_all_wet {
                left[i] = out_l[i] * output;
                right[i] = out_r[i] * output;
            } else {
                mix += mix_step;
                left[i] = (left[i] + (out_l[i] - left[i]) * mix) * output;
                right[i] = (right[i] + (out_r[i] - right[i]) * mix) * output;
            }
        }
        self.finish_params();
    }
}
