//! `daw://builtin/drums`: 16 synthesized pads in the style of an analog drum machine.
//!
//! Kick, snare and hi-hat are adapted from mi-plaits-dsp-rs `src/drums/`, MIT-licensed code
//! (c) 2016 Emilie Gillet, (c) 2022 Oliver Rockstedt. The clap, and the tuning of the other
//! pads, are ours.
//!
//! In the acoustic kit, and on pads that have a sample of the user, `drum_samples` plays
//! recordings instead.
//!
//! Each pad has one voice and plays to its end: note-off does nothing. A new hit continues
//! the state of the pad, like the circuits do, so repeats do not click.

use super::drum_samples::DrumSamples;
pub use super::drum_samples::PadSample;
use super::filter::{MAX_CUTOFF, Svf, SvfCoefs, cutoff_to_g, cutoff_to_g_low};
use super::{Noise, NoteEvent, Residue, SAMPLE_RATE, StealKey, one_pole, semitones_to_ratio};
use crate::engine::VoiceSource;
use crate::math::{constant_power_pan, db_to_linear_unfloored, stereo_balance_pan};
use crate::node::{DspNode, SmoothedParam};
use daw_model::drum_kit::{drum_kit, pad_param, pad_setting};
use daw_model::limits::RENDER_QUANTUM_SAMPLES;
use daw_model::plugins::{
    PluginDescriptor, URI_BUILTIN_DRUMS, drum_pad, drum_params, find_builtin,
};

const PARAM_COUNT: usize = 12 + drum_pad::COUNT * pad_setting::COUNT as usize;
/// A pad ends when it stays below this level (-90 dB) for `QUIET_QUANTA`.
const SILENCE: f32 = 3e-5;
/// 43 ms: longer than half a period of the lowest kick.
const QUIET_QUANTA: u8 = 16;

/// Kick and toms: a resonator hit by a pulse, with a pitch drop.
#[derive(Copy, Clone, Debug, Default)]
struct Kick {
    pulse_left: u16,
    fm_left: u16,
    pulse: f32,
    pulse_height: f32,
    pulse_low: f32,
    fm_low: f32,
    retrigger: f32,
    low: f32,
    tone_low: f32,
    resonator: Svf,
}

#[derive(Copy, Clone, Debug)]
struct KickSettings {
    /// Cycles per sample.
    frequency: f32,
    decay: f32,
    tone: f32,
    /// Depth of the pitch drop.
    drop: f32,
}

#[inline]
fn diode(x: f32) -> f32 {
    if x >= 0.0 {
        x
    } else {
        let x = 2.0 * x;
        0.7 * x / (1.0 + x.abs())
    }
}

const PULSE_SAMPLES: u16 = 48;

/// The 1 ms trigger pulse: level during the pulse, then an exponential fall.
#[inline]
fn trigger_pulse(left: &mut u16, pulse: &mut f32, height: f32, fall: f32) -> f32 {
    if *left > 0 {
        *left -= 1;
        *pulse = if *left > 0 { height } else { height - 1.0 };
    } else {
        one_pole(pulse, 0.0, fall);
    }
    *pulse
}

impl Kick {
    fn trigger(&mut self, accent: f32) {
        self.pulse_left = PULSE_SAMPLES;
        self.fm_left = 6 * PULSE_SAMPLES;
        self.pulse_height = 3.0 + 7.0 * accent;
        self.low = 0.0;
    }

    fn render(&mut self, s: &KickSettings, out: &mut [f32]) {
        let scale = 0.001 / s.frequency;
        let q = 1500.0 * semitones_to_ratio(s.decay * 80.0);
        let tone_coefficient = (4.0 * s.frequency * semitones_to_ratio(s.tone * 108.0)).min(1.0);
        let leak = 0.08 * (s.tone + 0.25);

        for out in out {
            let pulse = trigger_pulse(
                &mut self.pulse_left,
                &mut self.pulse,
                self.pulse_height,
                1.0 / 9.6,
            );
            one_pole(&mut self.pulse_low, pulse, 1.0 / 4.8);
            let pulse = diode(pulse - self.pulse_low + pulse * 0.044);

            let fm = if self.fm_left > 0 {
                self.fm_left -= 1;
                self.retrigger = if self.fm_left > 0 { 0.0 } else { -0.8 };
                1.0
            } else {
                one_pole(&mut self.retrigger, 0.0, 1.0 / 2400.0);
                0.0
            };
            one_pole(&mut self.fm_low, fm, 1.0 / 4.8);

            let punch = 0.7 + diode(10.0 * self.low - 1.0);
            let f = (s.frequency * (1.0 + self.fm_low * 1.7 * s.drop + punch * 0.08 * s.drop))
                .clamp(0.0, 0.4);
            let coefs = SvfCoefs::new(cutoff_to_g_low(f), 1.0 / (1.0 + q * f));
            let body = self
                .resonator
                .step((pulse - self.retrigger * 0.2) * scale, coefs);
            self.low = body.low;
            one_pole(
                &mut self.tone_low,
                pulse * leak + body.band,
                tone_coefficient,
            );
            *out = self.tone_low;
        }
    }
}

/// Snare and rim: two resonators and filtered noise.
#[derive(Copy, Clone, Debug)]
struct Snare {
    pulse_left: u16,
    pulse: f32,
    pulse_height: f32,
    pulse_low: f32,
    noise_level: f32,
    modes: [Svf; 2],
    noise_filter: Svf,
    noise: Noise,
}

#[derive(Copy, Clone, Debug)]
struct SnareSettings {
    frequency: f32,
    tone: f32,
    decay: f32,
    snap: f32,
}

#[inline]
fn soft_clip(x: f32) -> f32 {
    let x = x.clamp(-3.0, 3.0);
    x * (27.0 + x * x) / (27.0 + 9.0 * x * x)
}

impl Snare {
    fn new(seed: u32) -> Self {
        Self {
            pulse_left: 0,
            pulse: 0.0,
            pulse_height: 0.0,
            pulse_low: 0.0,
            noise_level: 0.0,
            modes: [Svf::default(); 2],
            noise_filter: Svf::default(),
            noise: Noise(seed),
        }
    }

    fn trigger(&mut self, accent: f32) {
        self.pulse_left = PULSE_SAMPLES;
        self.pulse_height = 3.0 + 7.0 * accent;
        self.noise_level = 0.6 + 1.4 * accent;
    }

    fn render(&mut self, s: &SnareSettings, out: &mut [f32]) {
        let decay = s.decay * (1.0 + s.decay * (s.decay - 1.0));
        let q = 2000.0 * semitones_to_ratio(decay * 84.0);
        let noise_fall = 0.0017 * semitones_to_ratio(-s.decay * (50.0 + s.snap * 10.0));
        let leak = s.snap * (2.0 - s.snap) * 0.1;
        let snap = (s.snap * 1.1 - 0.05).clamp(0.0, 1.0);
        let coefs = |f: f32, q: f32| SvfCoefs::new(cutoff_to_g(f), 1.0 / (1.0 + f * q));
        let modes = [
            coefs(s.frequency, q),
            coefs((s.frequency * 2.0).min(MAX_CUTOFF), q * 0.25),
        ];
        let gains = [
            1.5 + (1.0 - s.tone) * (1.0 - s.tone) * 4.5,
            2.0 * s.tone + 0.15,
        ];
        let noise_coefs = coefs((s.frequency * 16.0).min(MAX_CUTOFF), 1.5);

        for out in out {
            let pulse = trigger_pulse(
                &mut self.pulse_left,
                &mut self.pulse,
                self.pulse_height,
                0.25,
            );
            one_pole(&mut self.pulse_low, pulse, 0.75);
            let excitations = [pulse - self.pulse_low + 0.006 * pulse, 0.026 * pulse];
            let mut shell = 0.0;
            for i in 0..2 {
                let band = self.modes[i].step(excitations[i], modes[i]).band;
                shell += gains[i] * (band + excitations[i] * leak);
            }
            let noise = (2.0 * self.noise.next() - 1.0).max(0.0);
            one_pole(&mut self.noise_level, 0.0, noise_fall);
            let noise = self
                .noise_filter
                .step(noise * self.noise_level * snap * 2.0, noise_coefs)
                .band;
            *out = noise + soft_clip(shell) * (1.0 - snap);
        }
    }
}

/// Hi-hats and cymbals: six square waves and clocked noise, filtered.
#[derive(Copy, Clone, Debug)]
struct Hat {
    level: f32,
    phases: [u32; 6],
    noise_clock: f32,
    noise_sample: f32,
    color: Svf,
    high_pass: Svf,
    noise: Noise,
}

#[derive(Copy, Clone, Debug)]
struct HatSettings {
    frequency: f32,
    tone: f32,
    decay: f32,
    noisiness: f32,
}

impl Hat {
    fn new(seed: u32) -> Self {
        Self {
            level: 0.0,
            phases: [0; 6],
            noise_clock: 0.0,
            noise_sample: 0.0,
            color: Svf::default(),
            high_pass: Svf::default(),
            noise: Noise(seed),
        }
    }

    fn trigger(&mut self, accent: f32, decay: f32) {
        self.level = (1.5 + 0.5 * (1.0 - decay)) * (0.3 + 0.7 * accent);
    }

    fn render(&mut self, s: &HatSettings, out: &mut [f32]) {
        const RATIOS: [f32; 6] = [1.0, 1.304, 1.466, 1.787, 1.932, 2.536];
        let steps =
            RATIOS.map(|ratio| ((2.0 * s.frequency * ratio).min(0.499) * 4_294_967_296.0) as u32);
        let fall = 0.003 * semitones_to_ratio(-s.decay * 84.0);
        let tail_fall = 0.0025 * semitones_to_ratio(-s.decay * 36.0);
        let cutoff = (150.0 * semitones_to_ratio(s.tone * 72.0)).min(16_000.0) / SAMPLE_RATE;
        let g = cutoff_to_g(cutoff);
        let color = SvfCoefs::new(g, 1.0 / (3.0 + 3.0 * s.tone));
        let high_pass = SvfCoefs::new(g, 2.0);
        let noisiness = s.noisiness * s.noisiness;
        let noise_step = (s.frequency * (16.0 + 16.0 * (1.0 - noisiness))).min(0.5);

        for out in out {
            let mut high = 0;
            for (phase, step) in self.phases.iter_mut().zip(steps) {
                *phase = phase.wrapping_add(step);
                high += *phase >> 31;
            }
            let metal = 0.33 * (high as f32 - 1.0);
            let mut x = self.color.step(metal, color).band;

            self.noise_clock += noise_step;
            if self.noise_clock >= 1.0 {
                self.noise_clock -= 1.0;
                self.noise_sample = self.noise.next() - 0.5;
            }
            x += noisiness * (self.noise_sample - x);

            let rate = if self.level > 0.5 { fall } else { tail_fall };
            one_pole(&mut self.level, 0.0, rate);
            // One-sided distortion of the amplifier.
            x *= if x > 0.0 { 4.0 } else { 0.1 };
            x = (x / (1.0 + x.abs()) + 0.1) * self.level;
            *out = self.high_pass.step(x, high_pass).high;
        }
    }
}

/// Clap: three short bursts and a tail of band-passed noise.
#[derive(Copy, Clone, Debug)]
struct Clap {
    samples: u32,
    burst: f32,
    tail: f32,
    accent: f32,
    filter: Svf,
    noise: Noise,
}

impl Clap {
    fn new(seed: u32) -> Self {
        Self {
            samples: u32::MAX,
            burst: 0.0,
            tail: 0.0,
            accent: 0.0,
            filter: Svf::default(),
            noise: Noise(seed),
        }
    }

    fn render(&mut self, decay: f32, tune: f32, out: &mut [f32]) {
        /// 10 ms between bursts.
        const SPACING: u32 = 480;
        let band = SvfCoefs::new(cutoff_to_g(1100.0 * tune / SAMPLE_RATE), 0.5);
        let tail_fall = 1.0 / (SAMPLE_RATE * (0.02 + 0.08 * decay));
        for out in out {
            if self.samples <= 2 * SPACING && self.samples.is_multiple_of(SPACING) {
                self.burst = self.accent;
                if self.samples == 2 * SPACING {
                    self.tail = 0.6 * self.accent;
                }
            }
            self.samples = self.samples.saturating_add(1);
            one_pole(&mut self.burst, 0.0, 1.0 / 144.0);
            one_pole(&mut self.tail, 0.0, tail_fall);
            let noise = 2.0 * self.noise.next() - 1.0;
            *out = 2.0
                * self
                    .filter
                    .step(noise * (self.burst + self.tail), band)
                    .band;
        }
    }
}

#[derive(Copy, Clone, Debug)]
enum Model {
    Kick(Kick),
    Snare(Snare),
    Clap(Clap),
    Hat(Hat),
}

impl Model {
    fn new(pitch: u8) -> Self {
        // Pads of the same model must not play the same noise.
        let seed = u32::from(pitch).wrapping_mul(0x9E37_79B9);
        match pitch {
            drum_pad::RIM | drum_pad::SNARE | drum_pad::SNARE_2 => Self::Snare(Snare::new(seed)),
            drum_pad::CLAP => Self::Clap(Clap::new(seed)),
            drum_pad::HAT_CLOSED
            | drum_pad::HAT_PEDAL
            | drum_pad::HAT_OPEN
            | drum_pad::CRASH
            | drum_pad::RIDE => Self::Hat(Hat::new(seed)),
            _ => Self::Kick(Kick::default()),
        }
    }
}

/// Level and pan of a pad. At full velocity the kick and the snare peak near -4 dB, and the
/// hi-hats near -13 dB.
fn mix(pitch: u8) -> (f32, f32) {
    match pitch {
        drum_pad::KICK => (2.1, 0.0),
        drum_pad::RIM => (0.6, 0.15),
        drum_pad::SNARE => (0.95, 0.0),
        drum_pad::CLAP => (0.8, -0.1),
        drum_pad::SNARE_2 => (0.7, 0.0),
        drum_pad::HAT_CLOSED | drum_pad::HAT_PEDAL | drum_pad::HAT_OPEN => (0.3, 0.25),
        drum_pad::CRASH => (0.35, -0.35),
        drum_pad::RIDE => (0.25, 0.4),
        // Toms, from low on the right to high on the left.
        _ => (1.5, (47.0 - f32::from(pitch)) * 0.08),
    }
}

#[derive(Copy, Clone, Debug)]
struct Pad {
    model: Model,
    active: bool,
    note_id: u32,
    /// Hit that starts in the next rendered quantum: offset and velocity (`0..=1`).
    hit: Option<(u8, f32)>,
    /// Another pad of the choke group stops this one, from this offset on.
    choke: Option<u8>,
    choke_gain: f32,
    quiet_quanta: u8,
    last: [f32; 2],
}

impl Pad {
    fn new(pitch: u8) -> Self {
        Self {
            model: Model::new(pitch),
            active: false,
            note_id: 0,
            hit: None,
            choke: None,
            choke_gain: 1.0,
            quiet_quanta: 0,
            last: [0.0; 2],
        }
    }
}

#[derive(Clone, Debug)]
pub struct DrumsNode {
    params: [SmoothedParam; PARAM_COUNT],
    pads: [Pad; drum_pad::COUNT],
    samples: DrumSamples,
    residue: Residue,
    descriptor: &'static PluginDescriptor,
}

impl Default for DrumsNode {
    fn default() -> Self {
        Self::new()
    }
}

fn pad_pitch(index: usize) -> u8 {
    drum_pad::FIRST_PITCH + index as u8
}

/// A pan setting moves a pad from where it stands: `-1` and `1` are the far sides.
fn moved(from: f32, pan: f32) -> f32 {
    from + pan * (1.0 + from * -pan.signum())
}

impl DrumsNode {
    pub fn new() -> Self {
        let mut node = Self {
            params: [SmoothedParam::new(0.0); PARAM_COUNT],
            pads: core::array::from_fn(|i| Pad::new(pad_pitch(i))),
            samples: DrumSamples::new(),
            residue: Residue::default(),
            descriptor: descriptor(),
        };
        for p in node.descriptor.params.iter() {
            node.set_param_immediate(p.param_id, p.default);
        }
        node
    }

    /// # Safety
    /// `dst` must be valid for writes and aligned.
    pub(crate) unsafe fn init_in_place(dst: *mut Self) {
        // SAFETY: guaranteed by the caller.
        unsafe { dst.write(Self::new()) }
    }

    fn param(&self, id: u32) -> f32 {
        self.params[id as usize - 1].target
    }

    fn percent(&self, id: u32) -> f32 {
        self.param(id) * 0.01
    }

    pub fn active_voices(&self) -> usize {
        self.pads.iter().filter(|p| p.active).count() + self.samples.active_voices()
    }

    /// The pad to steal first. Pads ignore note-off, so this is the oldest hit.
    pub fn first_to_steal(&self) -> Option<StealKey> {
        self.pads
            .iter()
            .filter(|p| p.active)
            .map(|p| (false, p.note_id))
            .chain(self.samples.steal_keys())
            .min()
    }

    /// Cuts a pad off, with a short fade.
    pub fn kill(&mut self, note_id: u32) {
        let electronic = self
            .pads
            .iter()
            .position(|p| p.active && p.note_id == note_id);
        if let Some(pad) = electronic.or_else(|| self.samples.pad_of(note_id)) {
            self.cut(pad);
        }
    }

    fn cut(&mut self, index: usize) {
        self.residue.add(self.pads[index].last);
        self.pads[index] = Pad::new(pad_pitch(index));
        self.samples.stop(index);
    }

    /// The user's samples by pad, from the compiled graph.
    pub fn set_pad_samples(&mut self, samples: [Option<PadSample>; drum_pad::COUNT]) {
        self.samples.set_custom(samples);
    }

    /// Renders the next quantum of the pads that play recordings.
    pub fn render(&mut self, source: &dyn VoiceSource) {
        let params = &self.params;
        self.samples.render(source, |pad| {
            params[pad_param(pad, pad_setting::TUNE_ST) as usize - 1].target
        });
    }

    /// Frequency ratio of the tuning of a pad.
    fn tune(&self, pitch: u8) -> f32 {
        let pad = usize::from(pitch - drum_pad::FIRST_PITCH);
        semitones_to_ratio(self.param(pad_param(pad, pad_setting::TUNE_ST)))
    }

    fn choke_group(&self, pad: usize) -> f32 {
        self.param(pad_param(pad, pad_setting::CHOKE))
    }

    /// Gain, left and right of a pad before the first sample of the quantum, and their steps.
    fn pad_gains(&self, index: usize, pan: impl Fn(f32) -> (f32, f32)) -> ([f32; 3], [f32; 3]) {
        let gain = &self.params[pad_param(index, pad_setting::GAIN_DB) as usize - 1];
        let side = &self.params[pad_param(index, pad_setting::PAN) as usize - 1];
        let gains = |db: f32, position: f32| {
            let (l, r) = pan(position);
            [db_to_linear_unfloored(db), l, r]
        };
        let from = gains(gain.current, side.current);
        if gain.current == gain.target && side.current == side.target {
            return (from, [0.0; 3]);
        }
        let to = gains(gain.target, side.target);
        let step = |i: usize| (to[i] - from[i]) * (1.0 / RENDER_QUANTUM_SAMPLES as f32);
        (from, [step(0), step(1), step(2)])
    }

    fn kick_settings(&self, pitch: u8) -> KickSettings {
        if pitch == drum_pad::KICK {
            return KickSettings {
                frequency: self.param(drum_params::KICK_HZ) / SAMPLE_RATE,
                decay: self.percent(drum_params::KICK_DECAY_PCT),
                tone: self.percent(drum_params::KICK_TONE_PCT),
                drop: 0.5,
            };
        }
        let hz = match pitch {
            drum_pad::TOM_1 => 82.0,
            drum_pad::TOM_2 => 98.0,
            drum_pad::TOM_3 => 120.0,
            drum_pad::TOM_4 => 147.0,
            drum_pad::TOM_5 => 175.0,
            _ => 220.0,
        };
        KickSettings {
            frequency: hz * semitones_to_ratio(self.param(drum_params::TOM_TUNE_ST)) / SAMPLE_RATE,
            decay: 0.42,
            tone: 0.35,
            drop: 0.25,
        }
    }

    fn snare_settings(&self, pitch: u8) -> SnareSettings {
        let frequency = self.param(drum_params::SNARE_HZ) / SAMPLE_RATE;
        let decay = self.percent(drum_params::SNARE_DECAY_PCT);
        let snap = self.percent(drum_params::SNARE_SNAP_PCT);
        match pitch {
            drum_pad::RIM => SnareSettings {
                frequency: 480.0 / SAMPLE_RATE,
                tone: 0.9,
                decay: 0.15,
                snap: 0.1,
            },
            drum_pad::SNARE_2 => SnareSettings {
                frequency: frequency * 1.25,
                tone: 0.8,
                decay: decay * 0.8,
                snap: (snap + 0.15).min(1.0),
            },
            _ => SnareSettings {
                frequency,
                tone: 0.5,
                decay,
                snap,
            },
        }
    }

    fn hat_settings(&self, pitch: u8) -> HatSettings {
        let frequency = self.param(drum_params::HAT_HZ) / SAMPLE_RATE;
        let decay = self.percent(drum_params::HAT_DECAY_PCT);
        let tone = self.percent(drum_params::HAT_TONE_PCT);
        let (frequency, tone, decay, noisiness) = match pitch {
            drum_pad::HAT_PEDAL => (frequency, tone * 0.95, decay * 0.7, 0.4),
            drum_pad::HAT_OPEN => (frequency, tone, (decay + 0.35).min(1.0), 0.4),
            drum_pad::CRASH => (frequency * 1.35, tone * 0.95, 0.95, 0.75),
            drum_pad::RIDE => (frequency * 1.7, (tone * 1.1).min(1.0), 0.85, 0.15),
            _ => (frequency, tone, decay, 0.4),
        };
        HatSettings {
            frequency,
            tone,
            decay,
            noisiness,
        }
    }

    fn render_model(&self, model: &mut Model, pitch: u8, out: &mut [f32]) {
        if out.is_empty() {
            return;
        }
        let tune = self.tune(pitch);
        match model {
            Model::Kick(m) => {
                let mut s = self.kick_settings(pitch);
                s.frequency *= tune;
                m.render(&s, out);
            }
            Model::Snare(m) => {
                let mut s = self.snare_settings(pitch);
                s.frequency *= tune;
                m.render(&s, out);
            }
            Model::Clap(m) => m.render(self.percent(drum_params::SNARE_DECAY_PCT), tune, out),
            Model::Hat(m) => {
                let mut s = self.hat_settings(pitch);
                s.frequency *= tune;
                m.render(&s, out);
            }
        }
    }
}

fn descriptor() -> &'static PluginDescriptor {
    find_builtin(URI_BUILTIN_DRUMS).expect("drums built-in descriptor exists")
}

impl DspNode for DrumsNode {
    fn descriptor(&self) -> &PluginDescriptor {
        self.descriptor
    }

    fn reset(&mut self) {
        self.pads = core::array::from_fn(|i| Pad::new(pad_pitch(i)));
        self.samples.reset();
        self.residue = Residue::default();
        for p in &mut self.params {
            p.finish_block();
        }
    }

    fn set_param(&mut self, param_id: u32, value: f32) {
        // The ids count from 1 without gaps, and there are too many to search for each.
        let Some(index) = (param_id as usize).checked_sub(1) else {
            return;
        };
        if let Some(p) = self.descriptor.params.get(index)
            && value.is_finite()
        {
            self.params[index].set_target(value.clamp(p.min, p.max));
        }
    }

    fn set_param_immediate(&mut self, param_id: u32, value: f32) {
        self.set_param(param_id, value);
        if let Some(p) = (param_id as usize)
            .checked_sub(1)
            .and_then(|i| self.params.get_mut(i))
        {
            p.finish_block();
        }
    }

    fn note_event(&mut self, offset: u8, event: NoteEvent) {
        let NoteEvent::On {
            note_id,
            pitch,
            velocity,
        } = event
        else {
            return;
        };
        let Some(index) = pitch
            .checked_sub(drum_pad::FIRST_PITCH)
            .map(usize::from)
            .filter(|&i| i < drum_pad::COUNT)
        else {
            return;
        };
        let group = self.choke_group(index);
        if group > 0.0 {
            for i in 0..drum_pad::COUNT {
                if i != index && self.choke_group(i) == group {
                    let pad = &mut self.pads[i];
                    if pad.active && pad.choke.is_none() {
                        pad.choke = Some(offset);
                    }
                    self.samples.choke(i, offset);
                }
            }
        }
        let recorded = self.samples.has_custom(index)
            || self.param(drum_params::KIT) == drum_kit::ACOUSTIC as f32;
        // A pad that changes between the kits lets go of its other sound.
        if recorded && self.pads[index].active || !recorded && self.samples.is_active(index) {
            self.cut(index);
        }
        if recorded {
            self.samples.hit(index, offset, note_id, velocity);
            return;
        }
        let pad = &mut self.pads[index];
        pad.active = true;
        pad.note_id = note_id;
        pad.hit = Some((offset, f32::from(velocity) * (1.0 / 127.0)));
        pad.choke = None;
        pad.quiet_quanta = 0;
    }

    /// Adds the pads to the input.
    fn process_stereo(
        &mut self,
        left: &mut [f32; RENDER_QUANTUM_SAMPLES],
        right: &mut [f32; RENDER_QUANTUM_SAMPLES],
    ) {
        /// A pad that is stopped falls by 60 dB in 15 ms.
        const CHOKE_FALL: f32 = 0.99;

        let mut out_l = [0.0; RENDER_QUANTUM_SAMPLES];
        let mut out_r = [0.0; RENDER_QUANTUM_SAMPLES];
        self.residue.render(&mut out_l, &mut out_r);

        for index in 0..drum_pad::COUNT {
            if self.samples.take_rendered(index) {
                let (from, step) = self.pad_gains(index, stereo_balance_pan);
                let [in_l, in_r] = self.samples.output(index);
                let mut last = [0.0; 2];
                for i in 0..RENDER_QUANTUM_SAMPLES {
                    let [gain, l, r] = core::array::from_fn(|k| from[k] + step[k] * i as f32);
                    last = [in_l[i] * gain * l, in_r[i] * gain * r];
                    out_l[i] += last[0];
                    out_r[i] += last[1];
                }
                self.pads[index].last = last;
            }
            let mut pad = self.pads[index];
            if !pad.active {
                continue;
            }
            let pitch = pad_pitch(index);
            let mut buffer = [0.0; RENDER_QUANTUM_SAMPLES];
            let hit_at = pad
                .hit
                .map_or(RENDER_QUANTUM_SAMPLES, |(at, _)| usize::from(at));
            let (before, after) = buffer.split_at_mut(hit_at);
            self.render_model(&mut pad.model, pitch, before);
            if let Some((_, velocity)) = pad.hit.take() {
                match &mut pad.model {
                    Model::Kick(m) => m.trigger(velocity),
                    Model::Snare(m) => m.trigger(velocity),
                    Model::Clap(m) => {
                        m.samples = 0;
                        m.accent = 0.3 + 0.7 * velocity;
                    }
                    Model::Hat(m) => m.trigger(velocity, self.hat_settings(pitch).decay),
                }
                self.render_model(&mut pad.model, pitch, after);
            }

            let (level, pan) = mix(pitch);
            let (from, step) = self.pad_gains(index, |by| constant_power_pan(moved(pan, by)));
            let gain = level * core::f32::consts::SQRT_2;
            let choke_at = pad.choke.map_or(usize::MAX, usize::from);
            let mut peak = 0.0f32;
            for (i, x) in buffer.iter().enumerate() {
                if i >= choke_at {
                    pad.choke_gain *= CHOKE_FALL;
                } else if i >= hit_at {
                    pad.choke_gain = 1.0;
                }
                let [setting, pan_l, pan_r] =
                    core::array::from_fn(|k| from[k] + step[k] * i as f32);
                let x = x * gain * pad.choke_gain;
                peak = peak.max(x.abs());
                let x = x * setting;
                pad.last = [x * pan_l, x * pan_r];
                out_l[i] += pad.last[0];
                out_r[i] += pad.last[1];
            }
            if pad.choke.is_some() {
                pad.choke = Some(0);
            }
            if peak >= SILENCE {
                pad.quiet_quanta = 0;
            } else {
                pad.quiet_quanta += 1;
                if pad.quiet_quanta >= QUIET_QUANTA {
                    pad = Pad::new(pitch);
                }
            }
            self.pads[index] = pad;
        }

        let level = &mut self.params[drum_params::LEVEL_DB as usize - 1];
        let mut gain = db_to_linear_unfloored(level.current);
        let gain_step =
            (db_to_linear_unfloored(level.target) - gain) / RENDER_QUANTUM_SAMPLES as f32;
        for p in &mut self.params {
            p.finish_block();
        }
        for i in 0..RENDER_QUANTUM_SAMPLES {
            gain += gain_step;
            left[i] += out_l[i] * gain;
            right[i] += out_r[i] * gain;
        }
    }
}
