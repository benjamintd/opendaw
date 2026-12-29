//! Tape / Lo-Fi (`daw://builtin/tape`, PRD 0016 §2.1c).
//!
//! `drive_db` into a saturation curve that runs 2x oversampled, hiss, the tone low-pass, and a
//! short delay line whose tap wobbles for wow and flutter. Without wow and flutter the tap sits at
//! zero, so there is no latency and a partial mix does not comb.
//!
//! Everything repeats after a reset: the wobble starts over, and the hiss comes from a fixed seed.
//! The tape only hisses while the song plays.

use crate::drive::{HalfBand, OVERSAMPLED, linear_gain, soft};
use crate::instruments::filter::{Svf, SvfCoefs, cutoff_to_g};
use crate::math::flush_denormal;
use crate::node::{DspNode, SmoothedParam, clamp_param};
use core::f32::consts::{PI, SQRT_2};
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, RENDER_QUANTUM_SAMPLES};
use daw_model::plugins::{PluginDescriptor, URI_BUILTIN_TAPE, find_builtin, tape_params};

const SAMPLE_RATE: f32 = CANONICAL_SAMPLE_RATE_HZ as f32;
const INV_QUANTUM: f32 = 1.0 / RENDER_QUANTUM_SAMPLES as f32;
const QUANTUM_SECONDS: f32 = RENDER_QUANTUM_SAMPLES as f32 / SAMPLE_RATE;

/// 21 ms, 8 KB for both channels.
const LINE_LEN: usize = 1024;
const LINE_MASK: usize = LINE_LEN - 1;

/// Slow and fast parts of the wobble: `[Hz, share]`. Two of each, so that it does not sound like
/// a vibrato.
const WOW: [[f32; 2]; 2] = [[0.5, 0.7], [0.83, 0.3]];
const FLUTTER: [[f32; 2]; 2] = [[6.7, 0.6], [10.9, 0.4]];
/// Swing to each side at 100 %, in samples. Wow then bends the pitch by 40 cents, flutter by 20.
const WOW_SWING: f32 = 0.007 * SAMPLE_RATE;
const FLUTTER_SWING: f32 = 0.000_25 * SAMPLE_RATE;
const _: () = assert!((2.0 * (WOW_SWING + FLUTTER_SWING)) as usize + 4 < LINE_LEN);

/// Peak of the hiss at 100 %, -34 dBFS.
const NOISE_PEAK: f32 = 0.02;
const NOISE_SEED: u32 = 0x9E37_79B9;

/// Do not construct on the stack of the audio thread (8 KB): use [`TapeNode::new_boxed`].
#[derive(Clone, Debug)]
pub struct TapeNode {
    descriptor: &'static PluginDescriptor,
    drive_db: SmoothedParam,
    wow_pct: SmoothedParam,
    flutter_pct: SmoothedParam,
    tone_hz: SmoothedParam,
    noise_pct: SmoothedParam,
    mix_pct: SmoothedParam,
    is_playing: bool,
    /// Level of the hiss, `0` or `1` once the ramp is over.
    roll: SmoothedParam,
    noise: u32,
    phases: [f32; 4],
    up: HalfBand,
    down_wet: HalfBand,
    down_dry: HalfBand,
    tone: [Svf; 2],
    /// `None` after a reset: then the tap starts where the parameters put it.
    tap: Option<f32>,
    write_pos: usize,
    line_l: [f32; LINE_LEN],
    line_r: [f32; LINE_LEN],
}

impl Default for TapeNode {
    fn default() -> Self {
        Self::new()
    }
}

impl TapeNode {
    pub fn new() -> Self {
        let descriptor = find_builtin(URI_BUILTIN_TAPE).expect("tape descriptor exists");
        let param = |id| SmoothedParam::default_of(descriptor, id);
        Self {
            descriptor,
            drive_db: param(tape_params::DRIVE_DB),
            wow_pct: param(tape_params::WOW_PCT),
            flutter_pct: param(tape_params::FLUTTER_PCT),
            tone_hz: param(tape_params::TONE_HZ),
            noise_pct: param(tape_params::NOISE_PCT),
            mix_pct: param(tape_params::MIX_PCT),
            is_playing: false,
            roll: SmoothedParam::new(0.0),
            noise: NOISE_SEED,
            phases: [0.0; 4],
            up: HalfBand::default(),
            down_wet: HalfBand::default(),
            down_dry: HalfBand::default(),
            tone: [Svf::default(); 2],
            tap: None,
            write_pos: 0,
            line_l: [0.0; LINE_LEN],
            line_r: [0.0; LINE_LEN],
        }
    }

    pub fn new_boxed() -> Box<Self> {
        Box::new(Self::new())
    }

    /// Returns `true` when the filters and the line have decayed to exact `0.0`.
    pub fn is_state_zero(&self) -> bool {
        [self.up, self.down_wet, self.down_dry] == [HalfBand::default(); 3]
            && self.tone.iter().all(Svf::is_zero)
            && self.line_l.iter().chain(&self.line_r).all(|&s| s == 0.0)
    }

    fn apply_param(&mut self, param_id: u32, value: f32, immediate: bool) {
        let Some(value) = clamp_param(self.descriptor, param_id, value) else {
            return;
        };
        let slot = match param_id {
            tape_params::DRIVE_DB => &mut self.drive_db,
            tape_params::WOW_PCT => &mut self.wow_pct,
            tape_params::FLUTTER_PCT => &mut self.flutter_pct,
            tape_params::TONE_HZ => &mut self.tone_hz,
            tape_params::NOISE_PCT => &mut self.noise_pct,
            tape_params::MIX_PCT => &mut self.mix_pct,
            _ => return,
        };
        slot.set(value, immediate);
    }

    fn finish_params(&mut self) {
        for param in [
            &mut self.drive_db,
            &mut self.wow_pct,
            &mut self.flutter_pct,
            &mut self.tone_hz,
            &mut self.noise_pct,
            &mut self.mix_pct,
            &mut self.roll,
        ] {
            param.finish_block();
        }
    }

    /// Delay of the tap in samples, for the current phases.
    fn tap_at(&self, wow_pct: f32, flutter_pct: f32) -> f32 {
        let wow = wow_pct * (0.01 * WOW_SWING);
        let flutter = flutter_pct * (0.01 * FLUTTER_SWING);
        let mut sway = 0.0;
        for (([_, share], phase), swing) in WOW
            .iter()
            .chain(&FLUTTER)
            .zip(self.phases)
            .zip([wow, wow, flutter, flutter])
        {
            sway += libm::sinf(2.0 * PI * phase) * share * swing;
        }
        let swing = wow + flutter;
        // At least 1 as soon as anything moves, where the good interpolation starts.
        (swing + sway).max(0.0) + (4.0 * swing).min(1.0)
    }

    #[inline]
    fn next_noise(&mut self) -> f32 {
        self.noise ^= self.noise << 13;
        self.noise ^= self.noise >> 17;
        self.noise ^= self.noise << 5;
        self.noise as i32 as f32 * (1.0 / 2_147_483_648.0)
    }
}

/// Reads `delay` samples behind `pos`, which is written already.
#[inline]
fn read(line: &[f32; LINE_LEN], pos: usize, delay: f32) -> f32 {
    let whole = delay as usize;
    let t = delay - whole as f32;
    let at = |back: usize| line[pos.wrapping_sub(back) & LINE_MASK];
    let (b, c) = (at(whole), at(whole + 1));
    if whole == 0 {
        return b + (c - b) * t;
    }
    // Hermite: a straight line would dull the top, more or less as the tap moves.
    let (a, d) = (at(whole - 1), at(whole + 2));
    let slope_b = (c - a) * 0.5;
    let slope_c = (d - b) * 0.5;
    let bend = b - c;
    let p = slope_b + bend;
    let q = p + bend + slope_c;
    b + t * (slope_b + t * (t * q - p - q))
}

impl DspNode for TapeNode {
    fn descriptor(&self) -> &PluginDescriptor {
        self.descriptor
    }

    fn reset(&mut self) {
        self.roll = SmoothedParam::new(0.0);
        self.noise = NOISE_SEED;
        self.phases = [0.0; 4];
        self.up = HalfBand::default();
        self.down_wet = HalfBand::default();
        self.down_dry = HalfBand::default();
        self.tone = [Svf::default(); 2];
        self.tap = None;
        self.write_pos = 0;
        self.line_l.fill(0.0);
        self.line_r.fill(0.0);
        self.finish_params();
    }

    fn set_tempo(&mut self, _bpm: f32, beat: Option<f64>) {
        self.is_playing = beat.is_some();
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
        let mut hot_l = [0.0f32; OVERSAMPLED];
        let mut hot_r = [0.0f32; OVERSAMPLED];
        self.up.upsample(left, right, &mut hot_l, &mut hot_r);
        // The dry signal takes the same way, so that both have the same phase.
        let is_all_wet = self.mix_pct == SmoothedParam::new(100.0);
        if is_all_wet {
            self.down_dry = HalfBand::default();
        } else {
            self.down_dry.downsample(&hot_l, &hot_r, left, right);
        }

        let gain = linear_gain(self.drive_db, 1.0);
        let gain_step = gain.step_per_sample() * 0.5;
        let mut g = gain.current;
        for (l, r) in hot_l.iter_mut().zip(&mut hot_r) {
            g += gain_step;
            *l = soft(*l * g);
            *r = soft(*r * g);
        }
        let mut wet_l = [0.0f32; RENDER_QUANTUM_SAMPLES];
        let mut wet_r = [0.0f32; RENDER_QUANTUM_SAMPLES];
        self.down_wet
            .downsample(&hot_l, &hot_r, &mut wet_l, &mut wet_r);

        self.roll.set_target(f32::from(u8::from(self.is_playing)));
        let noise_start = self.noise_pct.current * self.roll.current * (0.01 * NOISE_PEAK);
        let noise_end = self.noise_pct.target * self.roll.target * (0.01 * NOISE_PEAK);
        let noise_step = (noise_end - noise_start) * INV_QUANTUM;
        let mut noise = noise_start;

        let makeup = linear_gain(self.drive_db, -0.5);
        let makeup_step = makeup.step_per_sample();
        let mut makeup = makeup.current;
        let mut tone_g = cutoff_to_g(self.tone_hz.current / SAMPLE_RATE);
        let tone_step = (cutoff_to_g(self.tone_hz.target / SAMPLE_RATE) - tone_g) * INV_QUANTUM;

        let tap_start = self
            .tap
            .unwrap_or_else(|| self.tap_at(self.wow_pct.current, self.flutter_pct.current));
        for ([hz, _], phase) in WOW.iter().chain(&FLUTTER).zip(&mut self.phases) {
            *phase += hz * QUANTUM_SECONDS;
            if *phase >= 1.0 {
                *phase -= 1.0;
            }
        }
        let tap_end = self.tap_at(self.wow_pct.target, self.flutter_pct.target);
        self.tap = Some(tap_end);

        let mix_step = self.mix_pct.step_per_sample() * 0.01;
        let mut mix = self.mix_pct.current * 0.01;
        let mut tone = self.tone;
        let mut pos = self.write_pos;
        for i in 0..RENDER_QUANTUM_SAMPLES {
            makeup += makeup_step;
            tone_g += tone_step;
            noise += noise_step;
            mix += mix_step;
            let coefs = SvfCoefs::new(tone_g, SQRT_2);
            let hiss = if noise > 0.0 {
                [self.next_noise() * noise, self.next_noise() * noise]
            } else {
                [0.0; 2]
            };
            self.line_l[pos] = flush_denormal(tone[0].step(wet_l[i] * makeup + hiss[0], coefs).low);
            self.line_r[pos] = flush_denormal(tone[1].step(wet_r[i] * makeup + hiss[1], coefs).low);
            let tap = tap_start + (tap_end - tap_start) * ((i as f32 + 1.0) * INV_QUANTUM);
            let l = read(&self.line_l, pos, tap);
            let r = read(&self.line_r, pos, tap);
            pos = (pos + 1) & LINE_MASK;
            if is_all_wet {
                (left[i], right[i]) = (l, r);
            } else {
                left[i] += (l - left[i]) * mix;
                right[i] += (r - right[i]) * mix;
            }
        }
        self.tone = tone;
        self.write_pos = pos;
        self.finish_params();
    }
}
