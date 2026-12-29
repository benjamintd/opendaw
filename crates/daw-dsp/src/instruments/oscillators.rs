//! Band-limited oscillators of the synth voices.
//!
//! Adapted from mi-plaits-dsp-rs `src/{oscillator,engine}/`, MIT-licensed code
//! (c) 2016 Emilie Gillet, (c) 2022 Oliver Rockstedt.
//!
//! Frequencies are in cycles per sample. Controls are `0..=1` and glide over each call.

use super::tables::{FM_RATIO, FOLD, WAVESHAPES};
use super::{Glide, one_pole, pitch_to_frequency, semitones_to_ratio};

const MAX_FREQUENCY: f32 = 0.25;
const NOTCH_DEPTH: f32 = 0.2;

// Polynomial band-limited steps. `t` is the position of the edge within the sample.

#[inline]
fn blep_this(t: f32) -> f32 {
    0.5 * t * t
}

#[inline]
fn blep_next(t: f32) -> f32 {
    let t = 1.0 - t;
    -0.5 * t * t
}

#[inline]
fn ramp_blep_next(t: f32) -> f32 {
    let t1 = 0.5 * t;
    let t2 = t1 * t1;
    0.1875 - t1 + 1.5 * t2 - t2 * t2
}

#[inline]
fn ramp_blep_this(t: f32) -> f32 {
    ramp_blep_next(1.0 - t)
}

/// Position of an edge. Also turns `0 / 0` into 0, so no NaN can enter a phase or a filter.
#[inline]
#[allow(clippy::manual_clamp)] // `clamp` keeps NaN
fn edge(numerator: f32, denominator: f32) -> f32 {
    (numerator / denominator).max(0.0).min(1.0)
}

/// Keeps both parts of a waveform at least two samples long.
#[inline]
fn clamp_width(width: f32, frequency: f32) -> f32 {
    if frequency >= 0.25 {
        0.5
    } else {
        width.clamp(frequency * 2.0, 1.0 - 2.0 * frequency)
    }
}

/// `sin(2 pi phase)` for phases in 1/2^32 turns. The error is below 1e-5.
#[inline]
fn sines(phases: [u32; FM_OVERSAMPLING]) -> [f32; FM_OVERSAMPLING] {
    let mut x = [0.0f32; FM_OVERSAMPLING];
    for (x, phase) in x.iter_mut().zip(phases) {
        let p = (phase.wrapping_add(1 << 30) >> 8) as i32 as f32 * (1.0 / 16_777_216.0);
        *x = 0.25 - (p - 0.5).abs();
    }
    let mut out = [0.0f32; FM_OVERSAMPLING];
    for (out, x) in out.iter_mut().zip(x) {
        let x2 = x * x;
        let high = 81.601_5 + x2 * (-76.574_9 + x2 * 39.711);
        *out = x * (core::f32::consts::TAU + x2 * (-41.341_7 + x2 * high));
    }
    out
}

/// Phase offset for a modulation in turns, `|turns| < 4`.
#[inline]
fn phase_offset(turns: f32) -> u32 {
    ((turns * 536_870_912.0) as i32 as u32) << 3
}

/// Pulse with variable width, hard-synced to a lower frequency.
#[derive(Copy, Clone, Debug, Default)]
struct SyncedPulse {
    master_phase: f32,
    phase: f32,
    next_sample: f32,
    previous_width: f32,
    high: bool,
    master_frequency: Glide,
    frequency: Glide,
    width: Glide,
}

impl SyncedPulse {
    fn new(master_frequency: f32, frequency: f32, width: f32) -> Self {
        let frequency = frequency.min(MAX_FREQUENCY);
        let width = clamp_width(width, frequency);
        Self {
            previous_width: width,
            master_frequency: Glide(master_frequency.min(MAX_FREQUENCY)),
            frequency: Glide(frequency),
            width: Glide(width),
            ..Self::default()
        }
    }

    /// Adds the pulse, scaled by the gliding `gain`, to `out`.
    fn render_add(
        &mut self,
        master_frequency: f32,
        frequency: f32,
        width: f32,
        (mut gain, gain_step): (f32, f32),
        out: &mut [f32],
    ) {
        let n = out.len();
        let frequency = frequency.min(MAX_FREQUENCY);
        let (mut master_f, master_step) = self
            .master_frequency
            .to(master_frequency.min(MAX_FREQUENCY), n);
        let (mut f, f_step) = self.frequency.to(frequency, n);
        let (mut w, w_step) = self.width.to(clamp_width(width, frequency), n);

        for out in out {
            master_f += master_step;
            f += f_step;
            w += w_step;
            gain += gain_step;
            let mut this = self.next_sample;
            let mut next = 0.0;

            let mut reset_at = None;
            let mut edge_before_reset = false;
            self.master_phase += master_f;
            if self.master_phase >= 1.0 {
                self.master_phase -= 1.0;
                let t = edge(self.master_phase, master_f);
                let mut phase_at_reset = self.phase + (1.0 - t) * f;
                if phase_at_reset >= 1.0 {
                    phase_at_reset -= 1.0;
                    edge_before_reset = true;
                }
                if !self.high && phase_at_reset >= w {
                    edge_before_reset = true;
                }
                let value = if phase_at_reset < w { 0.0 } else { 1.0 };
                this -= value * blep_this(t);
                next -= value * blep_next(t);
                reset_at = Some(t);
            }

            self.phase += f;
            if edge_before_reset || reset_at.is_none() {
                // At most one rising and one falling edge fit, since `f <= 0.25`.
                if !self.high && self.phase >= w {
                    let t = edge(self.phase - w, self.previous_width - w + f);
                    this += blep_this(t);
                    next += blep_next(t);
                    self.high = true;
                }
                if self.high && self.phase >= 1.0 {
                    self.phase -= 1.0;
                    let t = edge(self.phase, f);
                    this -= blep_this(t);
                    next -= blep_next(t);
                    self.high = false;
                }
            }
            if let Some(t) = reset_at {
                self.phase = t * f;
                self.high = false;
            }

            next += if self.phase < w { 0.0 } else { 1.0 };
            self.previous_width = w;
            self.next_sample = next;
            *out += gain * (2.0 * this - 1.0);
        }
    }
}

/// Triangle to saw to a saw with a widening notch.
#[derive(Copy, Clone, Debug, Default)]
struct NotchedSaw {
    phase: f32,
    next_sample: f32,
    previous_width: f32,
    high: bool,
    frequency: Glide,
    width: Glide,
    triangle: Glide,
}

impl NotchedSaw {
    fn new(frequency: f32, width: f32, triangle: f32) -> Self {
        let frequency = frequency.min(MAX_FREQUENCY);
        let width = clamp_width(width, frequency);
        Self {
            previous_width: width,
            frequency: Glide(frequency),
            width: Glide(width),
            triangle: Glide(triangle),
            ..Self::default()
        }
    }

    fn render_add(
        &mut self,
        frequency: f32,
        width: f32,
        triangle: f32,
        (mut gain, gain_step): (f32, f32),
        out: &mut [f32],
    ) {
        let n = out.len();
        let frequency = frequency.min(MAX_FREQUENCY);
        let (mut f, f_step) = self.frequency.to(frequency, n);
        let (mut w, w_step) = self.width.to(clamp_width(width, frequency), n);
        let (mut tri, tri_step) = self.triangle.to(triangle, n);

        for out in out {
            f += f_step;
            w += w_step;
            tri += tri_step;
            gain += gain_step;
            let mut this = self.next_sample;
            let mut next = 0.0;
            let notch = 1.0 - tri;
            let slope_up = 1.0 / w;
            let slope_down = 1.0 / (1.0 - w);
            let corner = (slope_up + slope_down) * f * tri;

            self.phase += f;
            if !self.high && self.phase >= w {
                let step = (NOTCH_DEPTH + 1.0 - w) * notch;
                let t = edge(self.phase - w, self.previous_width - w + f);
                this += step * blep_this(t) - corner * ramp_blep_this(t);
                next += step * blep_next(t) - corner * ramp_blep_next(t);
                self.high = true;
            } else if self.phase >= 1.0 {
                self.phase -= 1.0;
                let step = (NOTCH_DEPTH + 1.0) * notch;
                let t = edge(self.phase, f);
                this += corner * ramp_blep_this(t) - step * blep_this(t);
                next += corner * ramp_blep_next(t) - step * blep_next(t);
                self.high = false;
            }

            next += if self.phase < w {
                self.phase * (notch + slope_up * tri)
            } else {
                (1.0 + NOTCH_DEPTH) * notch + (1.0 - (self.phase - w) * slope_down) * tri
            };
            self.previous_width = w;
            self.next_sample = next;
            *out += gain * (2.0 * this - 1.0) * (1.0 / (1.0 + NOTCH_DEPTH));
        }
    }
}

/// Triangle with variable slopes.
#[derive(Copy, Clone, Debug, Default)]
struct Slope {
    phase: f32,
    next_sample: f32,
    falling: bool,
    frequency: Glide,
    width: Glide,
}

impl Slope {
    #[inline]
    fn step(&mut self, f: f32, w: f32) -> f32 {
        let mut this = self.next_sample;
        let mut next = 0.0;
        let slope_up = 1.0 / w;
        let slope_down = 1.0 / (1.0 - w);
        let corner = (slope_up + slope_down) * f;

        self.phase += f;
        if self.falling != (self.phase >= w) {
            let t = edge(self.phase - w, f);
            this -= ramp_blep_this(t) * corner;
            next -= ramp_blep_next(t) * corner;
            self.falling = self.phase >= w;
        }
        if self.phase >= 1.0 {
            self.phase -= 1.0;
            let t = edge(self.phase, f);
            this += ramp_blep_this(t) * corner;
            next += ramp_blep_next(t) * corner;
            self.falling = false;
        }
        next += if self.falling {
            1.0 - (self.phase - w) * slope_down
        } else {
            self.phase * slope_up
        };
        self.next_sample = next;
        2.0 * this - 1.0
    }
}

/// The three tone controls of a voice, `0..=1`.
#[derive(Copy, Clone, Debug, PartialEq)]
pub(super) struct Tone {
    pub harmonics: f32,
    pub timbre: f32,
    pub morph: f32,
}

/// Sound source of a voice. Each source starts with phase 0, and its controls at their
/// targets, so equal notes sound equal.
#[derive(Copy, Clone, Debug)]
pub(super) enum Source {
    Analog(Analog),
    Fm(Fm),
    Shaper(Shaper),
    Strings(Strings),
}

impl Source {
    pub fn new(engine: u32, pitch: f32, tone: Tone) -> Self {
        use daw_model::plugins::synth_engine;
        match engine {
            synth_engine::FM => Self::Fm(Fm::new(pitch, tone)),
            synth_engine::WAVESHAPER => Self::Shaper(Shaper::new(pitch, tone)),
            synth_engine::STRINGS => Self::Strings(Strings::new(pitch, tone)),
            _ => Self::Analog(Analog::new(pitch, tone)),
        }
    }

    /// Adds the sound to `out`.
    pub fn render_add(&mut self, pitch: f32, tone: Tone, out: &mut [f32]) {
        match self {
            Self::Analog(s) => s.render_add(pitch, tone, out),
            Self::Fm(s) => s.render_add(pitch, tone, out),
            Self::Shaper(s) => s.render_add(pitch, tone, out),
            Self::Strings(s) => s.render_add(pitch, tone, out),
        }
    }
}

/// A synced pulse and a saw. Harmonics detunes them, timbre shapes the pulse, morph the saw.
#[derive(Copy, Clone, Debug)]
pub(super) struct Analog {
    pulse: SyncedPulse,
    saw: NotchedSaw,
    pulse_gain: Glide,
    saw_gain: Glide,
}

struct AnalogTargets {
    frequency: f32,
    sync_frequency: f32,
    saw_frequency: f32,
    pulse_width: f32,
    saw_width: f32,
    saw_triangle: f32,
    pulse_gain: f32,
    saw_gain: f32,
}

impl AnalogTargets {
    fn new(pitch: f32, tone: Tone) -> Self {
        let Tone {
            harmonics,
            timbre,
            morph,
        } = tone;
        let frequency = pitch_to_frequency(pitch);
        let over = (timbre - 0.5).max(0.0);
        let sync_semitones = over * over * 192.0;
        let saw_width = if morph < 0.5 {
            morph + 0.5
        } else {
            2.0 - 2.0 * morph
        };
        let pulse_gain = (timbre * 8.0).min(1.0);
        let saw_gain = (8.0 * (1.0 - morph)).clamp(0.02, 1.0);
        let norm = 1.0 / pulse_gain.max(saw_gain);
        Self {
            frequency,
            sync_frequency: frequency * semitones_to_ratio(sync_semitones),
            saw_frequency: pitch_to_frequency(pitch + detune_semitones(harmonics)),
            pulse_width: (1.3 * timbre - 0.15).clamp(0.005, 0.5),
            saw_width: (saw_width * 1.1).clamp(0.005, 1.0),
            saw_triangle: (10.0 - 21.0 * morph).clamp(0.0, 1.0),
            pulse_gain: pulse_gain * 0.3 * norm,
            saw_gain: saw_gain * 0.5 * norm,
        }
    }
}

/// Unison in the middle, then fine detuning, with flat spots at fifths and octaves.
fn detune_semitones(harmonics: f32) -> f32 {
    const INTERVALS: [f32; 5] = [0.0, 7.01, 12.01, 19.01, 24.01];
    let squash = |x: f32| x * x * (3.0 - 2.0 * x);
    let detune = (2.05 * harmonics - 1.025).clamp(-1.0, 1.0);
    let position = detune.abs() * 3.9999;
    let i = (position as usize).min(3);
    let fraction = squash(squash(position - i as f32));
    let interval = INTERVALS[i] + (INTERVALS[i + 1] - INTERVALS[i]) * fraction;
    if detune < 0.0 { -interval } else { interval }
}

impl Analog {
    fn new(pitch: f32, tone: Tone) -> Self {
        let t = AnalogTargets::new(pitch, tone);
        Self {
            pulse: SyncedPulse::new(t.frequency, t.sync_frequency, t.pulse_width),
            saw: NotchedSaw::new(t.saw_frequency, t.saw_width, t.saw_triangle),
            pulse_gain: Glide(t.pulse_gain),
            saw_gain: Glide(t.saw_gain),
        }
    }

    fn render_add(&mut self, pitch: f32, tone: Tone, out: &mut [f32]) {
        let t = AnalogTargets::new(pitch, tone);
        let pulse_gain = self.pulse_gain.to(t.pulse_gain, out.len());
        let saw_gain = self.saw_gain.to(t.saw_gain, out.len());
        self.pulse.render_add(
            t.frequency,
            t.sync_frequency,
            t.pulse_width,
            pulse_gain,
            out,
        );
        self.saw
            .render_add(t.saw_frequency, t.saw_width, t.saw_triangle, saw_gain, out);
    }
}

/// Two sine operators. Harmonics sets the ratio, timbre the depth, morph the feedback.
#[derive(Copy, Clone, Debug)]
pub(super) struct Fm {
    carrier_phase: u32,
    modulator_phase: u32,
    carrier_frequency: Glide,
    modulator_frequency: Glide,
    amount: Glide,
    feedback: Glide,
    previous_sample: f32,
    delayed: [f32; FM_FEEDBACK_DELAY],
    decimator: f32,
}

const FM_OVERSAMPLING: usize = 4;
/// The feedback reads the output this many samples late. A sample then does not wait for the
/// one before it, so the processor can overlap them.
const FM_FEEDBACK_DELAY: usize = 4;
const TURN: f32 = 4_294_967_296.0;

impl Fm {
    /// Carrier frequency, modulator frequency (both at the oversampled rate), depth, feedback.
    fn targets(pitch: f32, tone: Tone) -> [f32; 4] {
        let position = tone.harmonics.clamp(0.0, 1.0) * 128.0;
        let i = (position as usize).min(128);
        let ratio = FM_RATIO[i] + (FM_RATIO[i + 1] - FM_RATIO[i]) * (position - i as f32);
        let modulator_pitch = pitch + ratio;
        // Less depth for high notes, against aliasing.
        let taming = (1.0 - (modulator_pitch - 96.0) * 0.025).clamp(0.0, 1.0);
        let scale = 1.0 / FM_OVERSAMPLING as f32;
        [
            (pitch_to_frequency(pitch) * scale).min(0.5),
            (pitch_to_frequency(modulator_pitch) * scale).min(0.5),
            2.0 * tone.timbre * tone.timbre * taming * taming,
            2.0 * tone.morph - 1.0,
        ]
    }

    fn new(pitch: f32, tone: Tone) -> Self {
        let [carrier, modulator, amount, feedback] = Self::targets(pitch, tone);
        Self {
            carrier_phase: 0,
            modulator_phase: 0,
            carrier_frequency: Glide(carrier),
            modulator_frequency: Glide(modulator),
            amount: Glide(amount),
            feedback: Glide(feedback),
            previous_sample: 0.0,
            delayed: [0.0; FM_FEEDBACK_DELAY],
            decimator: 0.0,
        }
    }

    fn render_add(&mut self, pitch: f32, tone: Tone, out: &mut [f32]) {
        const FIR: [f32; FM_OVERSAMPLING] =
            [0.024_424_15, 0.092_973_15, 0.167_129_38, 0.215_473_32];
        let n = out.len();
        let targets = Self::targets(pitch, tone);
        let (mut carrier_f, carrier_step) = self.carrier_frequency.to(targets[0], n);
        let (mut modulator_f, modulator_step) = self.modulator_frequency.to(targets[1], n);
        let (mut amount, amount_step) = self.amount.to(targets[2], n);
        let (mut feedback, feedback_step) = self.feedback.to(targets[3], n);
        let mut head = self.decimator;
        let mut delayed = self.delayed;

        for out in out {
            carrier_f += carrier_step;
            modulator_f += modulator_step;
            amount += amount_step;
            feedback += feedback_step;
            let squared = feedback * feedback;
            let [heard, rest @ ..] = delayed;
            // Left of the middle the output bends the modulator's pitch, right of it its phase.
            let (pitch_feedback, phase_feedback) = if feedback < 0.0 {
                (0.5 * squared, 0.0)
            } else {
                (0.0, 0.25 * squared)
            };
            let carrier_increment = (TURN * carrier_f) as u32;
            let modulator_increment = (TURN * modulator_f * (1.0 + heard * pitch_feedback)) as u32;
            let feedback_offset = phase_offset(phase_feedback * heard);

            // The feedback moves once per output sample, so the oversampled
            // steps do not depend on each other and can run in parallel.
            let phases = |start: u32, step: u32| {
                [1u32, 2, 3, 4].map(|j| start.wrapping_add(step.wrapping_mul(j)))
            };
            let modulators = sines(phases(
                self.modulator_phase.wrapping_add(feedback_offset),
                modulator_increment,
            ));
            let mut carrier_phases = phases(self.carrier_phase, carrier_increment);
            for (phase, modulator) in carrier_phases.iter_mut().zip(modulators) {
                *phase = phase.wrapping_add(phase_offset(amount * modulator));
            }
            let carriers = sines(carrier_phases);
            self.modulator_phase = self
                .modulator_phase
                .wrapping_add(modulator_increment.wrapping_mul(FM_OVERSAMPLING as u32));
            self.carrier_phase = self
                .carrier_phase
                .wrapping_add(carrier_increment.wrapping_mul(FM_OVERSAMPLING as u32));

            let mut tail = 0.0;
            let mut sum = 0.0;
            for (j, carrier) in carriers.iter().enumerate() {
                head += carrier * FIR[FM_OVERSAMPLING - 1 - j];
                tail += carrier * FIR[j];
                sum += carrier;
            }
            one_pole(
                &mut self.previous_sample,
                sum * (1.0 / FM_OVERSAMPLING as f32),
                0.185,
            );
            delayed = [rest[0], rest[1], rest[2], self.previous_sample];
            *out += 0.8 * head;
            head = tail;
        }
        self.decimator = head;
        self.delayed = delayed;
    }
}

/// Asymmetric triangle through a waveshaper and a wavefolder. Harmonics picks the shape,
/// timbre the folding, morph the asymmetry.
#[derive(Copy, Clone, Debug)]
pub(super) struct Shaper {
    slope: Slope,
    shape: Glide,
    fold: Glide,
}

impl Shaper {
    /// Frequency, width, shape, fold gain.
    fn targets(pitch: f32, tone: Tone) -> [f32; 4] {
        /// Reduces a control when the harmonics it adds would alias.
        fn tame(f: f32, harmonics: f32, order: f32) -> f32 {
            let max = 0.5 / order;
            let x = (1.0 - (f * harmonics - max) / (0.5 - max)).clamp(0.0, 1.0);
            x * x * x
        }
        let f = pitch_to_frequency(pitch).min(MAX_FREQUENCY);
        let richness = 3.0 + (tone.morph - 0.5).abs() * 5.0;
        let shape_amount = (tone.harmonics - 0.5).abs() * 2.0;
        let shape_taming = tame(f, richness, 16.0);
        let fold_taming = tame(
            f,
            richness * (3.0 + shape_amount * shape_taming * 5.0),
            12.0,
        );
        [
            f,
            clamp_width(tone.morph * 0.45 + 0.5, f),
            0.5 + (tone.harmonics - 0.5) * shape_taming,
            0.03 + 0.46 * tone.timbre * fold_taming,
        ]
    }

    fn new(pitch: f32, tone: Tone) -> Self {
        let [f, width, shape, fold] = Self::targets(pitch, tone);
        Self {
            slope: Slope {
                frequency: Glide(f),
                width: Glide(width),
                ..Slope::default()
            },
            shape: Glide(shape),
            fold: Glide(fold),
        }
    }

    fn render_add(&mut self, pitch: f32, tone: Tone, out: &mut [f32]) {
        let n = out.len();
        let targets = Self::targets(pitch, tone);
        let (mut f, f_step) = self.slope.frequency.to(targets[0], n);
        let (mut w, w_step) = self.slope.width.to(targets[1], n);
        let (mut shape, shape_step) = self.shape.to(targets[2], n);
        let (mut fold, fold_step) = self.fold.to(targets[3], n);

        for out in out {
            f += f_step;
            w += w_step;
            shape += shape_step;
            fold += fold_step;
            let position = (shape * 3.9999).max(0.0);
            let bank = (position as usize).min(4);
            let index = (127.0 * self.slope.step(f, w) + 128.0).clamp(0.0, 255.0);
            let i = index as usize;
            let read = |table: &[i16; 257]| {
                let [a, b] = [table[i], table[i + 1]].map(f32::from);
                (a + (b - a) * (index - i as f32)) * (1.0 / 32_768.0)
            };
            let (a, b) = (read(WAVESHAPES[bank]), read(WAVESHAPES[bank + 1]));
            let shaped = a + (b - a) * (position - bank as f32);
            *out += 0.8 * folded(shaped * fold + 0.5);
        }
    }
}

/// Reads the wavefolder curve at `0..=1` with cubic interpolation.
#[inline]
fn folded(index: f32) -> f32 {
    let index = index.clamp(0.0, 1.0) * 512.0;
    let i = index as usize;
    let f = index - i as f32;
    let [xm1, x0, x1, x2] = [FOLD[i], FOLD[i + 1], FOLD[i + 2], FOLD[i + 3]];
    let c = (x1 - xm1) * 0.5;
    let v = x0 - x1;
    let w = c + v;
    let a = w + v + (x2 - x0) * 0.5;
    ((a * f - (w + a)) * f + c) * f + x0
}

/// Divide-down string machine: saws at 8', 4', 2' and 1' from one phase, and squares made
/// from pairs of them. Harmonics detunes a second oscillator, timbre adds the upper octaves,
/// morph goes from saw to square.
#[derive(Copy, Clone, Debug)]
pub(super) struct Strings {
    oscillators: [DivideDown; 2],
}

#[derive(Copy, Clone, Debug, Default)]
struct DivideDown {
    phase: f32,
    next_sample: f32,
    segment: u32,
    frequency: Glide,
    gains: [Glide; 4],
}

impl Strings {
    fn frequencies(pitch: f32, tone: Tone) -> [f32; 2] {
        /// Largest detuning of the pair, in semitones.
        const MAX_DETUNE: f32 = 0.35;
        let half = tone.harmonics * tone.harmonics * MAX_DETUNE * 0.5;
        [pitch - half, pitch + half].map(pitch_to_frequency)
    }

    /// The second oscillator fades in with the detuning: at the same pitch, the two would
    /// cancel some harmonics.
    fn levels(tone: Tone) -> [f32; 2] {
        [1.0, (4.0 * tone.harmonics).min(0.8)]
    }

    /// Gains of the 8', 4', 2' and 1' saws.
    fn gains(tone: Tone) -> [f32; 4] {
        let upper = (2.0 * tone.timbre - 1.0).max(0.0);
        let octaves = [1.0, tone.timbre, 0.7 * upper];
        let top = 0.3 * upper;
        let norm = 0.7 / (octaves[0] + octaves[1] + octaves[2] + top);
        let saws = octaves.map(|g| g * (1.0 - tone.morph) * norm);
        let squares = octaves.map(|g| g * tone.morph * norm);
        // square = 2 * saw - saw one octave higher
        [
            saws[0] + 2.0 * squares[0],
            saws[1] + 2.0 * squares[1] - squares[0],
            saws[2] + 2.0 * squares[2] - squares[1],
            top * norm - squares[2],
        ]
    }

    fn new(pitch: f32, tone: Tone) -> Self {
        let gains = Self::gains(tone);
        let frequencies = Self::frequencies(pitch, tone);
        // Apart, or two saws would start as one loud saw.
        let phases = [0.0, 2.5];
        let levels = Self::levels(tone);
        Self {
            oscillators: [0, 1].map(|i| {
                let (step, gains) =
                    DivideDown::targets(frequencies[i], gains.map(|g| g * levels[i]));
                DivideDown {
                    phase: phases[i],
                    segment: phases[i] as u32,
                    next_sample: 0.0,
                    frequency: Glide(step),
                    gains: gains.map(Glide),
                }
            }),
        }
    }

    fn render_add(&mut self, pitch: f32, tone: Tone, out: &mut [f32]) {
        let gains = Self::gains(tone);
        let frequencies = Self::frequencies(pitch, tone);
        let levels = Self::levels(tone);
        for (i, oscillator) in self.oscillators.iter_mut().enumerate() {
            oscillator.render_add(frequencies[i], gains.map(|g| g * levels[i]), out);
        }
    }
}

impl DivideDown {
    /// Phase step and gains. The phase counts eighths of the 8' period, and at most one edge
    /// fits in a sample. High notes therefore run an octave lower with every saw moved up one.
    fn targets(mut frequency: f32, mut gains: [f32; 4]) -> (f32, [f32; 4]) {
        while frequency * 8.0 > 0.5 {
            frequency *= 0.5;
            gains = [0.0, gains[0], gains[1], gains[2]];
        }
        // The octaves above half the sample rate fade out.
        let mut octave = 1.0;
        for gain in &mut gains {
            *gain *= (4.0 - frequency * octave * 8.0).clamp(0.0, 1.0);
            octave *= 2.0;
        }
        (frequency * 8.0, gains)
    }

    fn render_add(&mut self, frequency: f32, gains: [f32; 4], out: &mut [f32]) {
        let n = out.len();
        let (step, targets) = Self::targets(frequency, gains);
        let (mut f, f_step) = self.frequency.to(step, n);
        let ramps: [(f32, f32); 4] = core::array::from_fn(|i| self.gains[i].to(targets[i], n));
        let mut g = ramps.map(|r| r.0);

        for out in out {
            f += f_step;
            for (g, ramp) in g.iter_mut().zip(ramps) {
                *g += ramp.1;
            }
            let mut this = self.next_sample;
            let mut next = 0.0;

            self.phase += f;
            let mut segment = self.phase as u32;
            if segment != self.segment {
                let mut jump = g[3];
                if segment >= 8 {
                    self.phase -= 8.0;
                    segment = 0;
                    jump += g[0];
                }
                if segment & 3 == 0 {
                    jump += g[1];
                }
                if segment & 1 == 0 {
                    jump += g[2];
                }
                let t = edge(self.phase - segment as f32, f);
                this -= blep_this(t) * jump;
                next -= blep_next(t) * jump;
            }
            self.segment = segment;

            next += (self.phase - 4.0) * g[0] * 0.125;
            next += (self.phase - (segment & 4) as f32 - 2.0) * g[1] * 0.25;
            next += (self.phase - (segment & 6) as f32 - 1.0) * g[2] * 0.5;
            next += (self.phase - segment as f32 - 0.5) * g[3];
            self.next_sample = next;
            *out += 2.0 * this;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sine_is_accurate() {
        for i in 0..4096u32 {
            let phase = i << 20;
            let exact = libm::sin(core::f64::consts::TAU * f64::from(i) / 4096.0) as f32;
            assert!(
                (sines([phase; FM_OVERSAMPLING])[3] - exact).abs() < 1e-5,
                "{i}"
            );
        }
        assert_eq!(phase_offset(-0.25), 3 << 30);
        assert_eq!(phase_offset(1.5), 1 << 31);
    }

    #[test]
    fn sources_stay_finite_and_bounded_for_all_controls_and_pitches() {
        let steps = [0.0, 0.3, 0.5, 0.77, 1.0];
        for engine in 0..4 {
            for pitch in [0.0, 21.0, 60.0, 96.0, 127.0] {
                for harmonics in steps {
                    for timbre in steps {
                        for morph in steps {
                            let tone = Tone {
                                harmonics,
                                timbre,
                                morph,
                            };
                            let mut source = Source::new(engine, pitch, tone);
                            let mut out = [0.0f32; 512];
                            for block in out.chunks_mut(128) {
                                source.render_add(pitch, tone, block);
                            }
                            let peak = out.iter().fold(0.0f32, |m, x| m.max(x.abs()));
                            assert!(
                                out.iter().all(|x| x.is_finite()) && peak < 1.6,
                                "engine {engine} pitch {pitch} {tone:?}: {peak}"
                            );
                        }
                    }
                }
            }
        }
    }
}
