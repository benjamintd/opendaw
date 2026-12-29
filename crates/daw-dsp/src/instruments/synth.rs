//! `daw://builtin/synth`: 16 voices of one sound source, a low-pass filter and an envelope.

use super::filter::{Svf, SvfCoefs, cutoff_to_g};
use super::oscillators::{Source, Tone};
use super::{Glide, NoteEvent, Residue, SAMPLE_RATE, StealKey, semitones_to_ratio};
use crate::math::{constant_power_pan, db_to_linear_unfloored};
use crate::node::{DspNode, SmoothedParam};
use daw_model::limits::RENDER_QUANTUM_SAMPLES;
use daw_model::plugins::{
    PluginDescriptor, URI_BUILTIN_SYNTH, find_builtin, synth_engine, synth_params,
};

/// Voices of one synth.
pub const SYNTH_VOICES: usize = 16;

const PARAM_COUNT: usize = 13;
/// Four voices at full velocity reach about full scale.
const VOICE_GAIN: f32 = 0.35;
/// A released voice ends here (-80 dB).
const SILENCE: f32 = 1e-4;
/// Range of the filter envelope at 100 %, in semitones.
const FILTER_ENV_SEMITONES: f32 = 60.0;

#[derive(Copy, Clone, Debug, Default, PartialEq)]
enum Stage {
    #[default]
    Attack,
    Decay,
    Release,
}

/// Linear attack, then exponential decay and release.
#[derive(Copy, Clone, Debug, Default)]
struct Envelope {
    level: f32,
    stage: Stage,
}

/// Per-sample coefficients of the envelope, shared by all voices.
#[derive(Copy, Clone, Debug)]
struct EnvelopeRates {
    attack_step: f32,
    decay: f32,
    sustain: f32,
    release: f32,
}

/// Coefficient that falls by 60 dB in `ms`.
fn fall(ms: f32) -> f32 {
    const LN_1000: f32 = 6.907_755_4;
    libm::expf(-LN_1000 / (ms * 0.001 * SAMPLE_RATE))
}

impl Envelope {
    #[inline]
    fn step(&mut self, rates: &EnvelopeRates) -> f32 {
        match self.stage {
            Stage::Attack => {
                self.level += rates.attack_step;
                if self.level >= 1.0 {
                    self.level = 1.0;
                    self.stage = Stage::Decay;
                }
            }
            Stage::Decay => {
                self.level = rates.sustain + (self.level - rates.sustain) * rates.decay;
            }
            Stage::Release => self.level *= rates.release,
        }
        self.level
    }
}

#[derive(Copy, Clone, Debug)]
struct Voice {
    note_id: u32,
    pitch: f32,
    velocity_gain: f32,
    source: Source,
    envelope: Envelope,
    filter: Svf,
    cutoff_g: Glide,
    damping: Glide,
    pan: [Glide; 2],
    /// Where the note starts in the next rendered quantum. 0 from then on.
    start: u8,
    /// Where the release starts in the next rendered quantum.
    release_at: Option<u8>,
    held: bool,
    /// Last output, faded out if the voice is cut off.
    last: [f32; 2],
}

#[derive(Clone, Debug)]
pub struct SynthNode {
    params: [SmoothedParam; PARAM_COUNT],
    voices: [Option<Voice>; SYNTH_VOICES],
    residue: Residue,
    ensemble: Ensemble,
}

impl Default for SynthNode {
    fn default() -> Self {
        Self::new()
    }
}

impl SynthNode {
    pub fn new() -> Self {
        let mut node = Self {
            params: [SmoothedParam::new(0.0); PARAM_COUNT],
            voices: [None; SYNTH_VOICES],
            residue: Residue::default(),
            ensemble: Ensemble::new(),
        };
        for p in descriptor().params.iter() {
            node.set_param_immediate(p.param_id, p.default);
        }
        node
    }

    /// Initializes a node directly on the heap.
    ///
    /// # Safety
    /// `dst` must be valid for writes and aligned.
    pub(crate) unsafe fn init_in_place(dst: *mut Self) {
        // SAFETY: guaranteed by the caller. The node is about 16 kB, which fits the stack.
        unsafe { dst.write(Self::new()) }
    }

    fn param(&self, id: u32) -> f32 {
        self.params[id as usize - 1].target
    }

    fn percent(&self, id: u32) -> f32 {
        self.param(id) * 0.01
    }

    fn tone(&self) -> Tone {
        Tone {
            harmonics: self.percent(synth_params::HARMONICS_PCT),
            timbre: self.percent(synth_params::TIMBRE_PCT),
            morph: self.percent(synth_params::MORPH_PCT),
        }
    }

    /// Voices that sound, released ones included.
    pub fn active_voices(&self) -> usize {
        self.voices.iter().flatten().count()
    }

    /// The voice to steal first.
    pub fn first_to_steal(&self) -> Option<StealKey> {
        self.voices
            .iter()
            .flatten()
            .map(|v| (v.held, v.note_id))
            .min()
    }

    /// Cuts a voice off, with a short fade.
    pub fn kill(&mut self, note_id: u32) {
        for slot in &mut self.voices {
            if slot.is_some_and(|v| v.note_id == note_id)
                && let Some(voice) = slot.take()
            {
                self.residue.add(voice.last);
            }
        }
    }

    fn note_on(&mut self, start: u8, note_id: u32, pitch: u8, velocity: u8) {
        if self.voices.iter().all(Option::is_some)
            && let Some((_, oldest)) = self.first_to_steal()
        {
            self.kill(oldest);
        }
        let Some(slot) = self.voices.iter().position(Option::is_none) else {
            return;
        };
        let pitch = f32::from(pitch);
        let velocity = f32::from(velocity) * (1.0 / 127.0);
        let engine = self.param(synth_params::ENGINE) as u32;
        self.voices[slot] = Some(Voice {
            note_id,
            pitch,
            velocity_gain: velocity * velocity * VOICE_GAIN,
            source: Source::new(engine, pitch, self.tone()),
            envelope: Envelope::default(),
            filter: Svf::default(),
            cutoff_g: Glide(self.cutoff_g(0.0)),
            damping: Glide(self.damping()),
            pan: self.pan(pitch).map(Glide),
            start,
            release_at: None,
            held: true,
            last: [0.0; 2],
        });
    }

    fn cutoff_g(&self, envelope: f32) -> f32 {
        let semitones = self.percent(synth_params::FILTER_ENV_PCT) * FILTER_ENV_SEMITONES;
        let hz = self.param(synth_params::CUTOFF_HZ) * semitones_to_ratio(semitones * envelope);
        cutoff_to_g(hz * (1.0 / SAMPLE_RATE))
    }

    /// 1 / Q, from 0.71 to about 20.
    fn damping(&self) -> f32 {
        let resonance = self.percent(synth_params::RESONANCE_PCT);
        core::f32::consts::SQRT_2 * libm::powf(0.035, resonance)
    }

    /// Low notes to the left, high notes to the right.
    fn pan(&self, pitch: f32) -> [f32; 2] {
        let position = ((pitch - 60.0) * (1.0 / 36.0)).clamp(-1.0, 1.0);
        let (l, r) = constant_power_pan(position * self.percent(synth_params::SPREAD_PCT));
        [l, r].map(|gain| gain * core::f32::consts::SQRT_2)
    }

    fn envelope_rates(&self) -> EnvelopeRates {
        let attack_samples = self.param(synth_params::ATTACK_MS) * 0.001 * SAMPLE_RATE;
        EnvelopeRates {
            attack_step: 1.0 / attack_samples.max(1.0),
            decay: fall(self.param(synth_params::DECAY_MS)),
            sustain: self.percent(synth_params::SUSTAIN_PCT),
            release: fall(self.param(synth_params::RELEASE_MS)),
        }
    }
}

fn descriptor() -> &'static PluginDescriptor {
    find_builtin(URI_BUILTIN_SYNTH).expect("synth built-in descriptor exists")
}

impl DspNode for SynthNode {
    fn descriptor(&self) -> &PluginDescriptor {
        descriptor()
    }

    fn reset(&mut self) {
        self.voices = [None; SYNTH_VOICES];
        self.residue = Residue::default();
        self.ensemble.reset();
        for p in &mut self.params {
            p.finish_block();
        }
    }

    fn set_param(&mut self, param_id: u32, value: f32) {
        if let Some(p) = self.descriptor().param_by_id(param_id)
            && value.is_finite()
        {
            self.params[param_id as usize - 1].set_target(value.clamp(p.min, p.max));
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
        match event {
            NoteEvent::On {
                note_id,
                pitch,
                velocity,
            } => self.note_on(offset, note_id, pitch, velocity),
            NoteEvent::Off { note_id } => {
                if let Some(voice) = self
                    .voices
                    .iter_mut()
                    .flatten()
                    .find(|v| v.note_id == note_id && v.held)
                {
                    voice.held = false;
                    voice.release_at = Some(offset.max(voice.start));
                }
            }
        }
    }

    /// Adds the voices to the input.
    fn process_stereo(
        &mut self,
        left: &mut [f32; RENDER_QUANTUM_SAMPLES],
        right: &mut [f32; RENDER_QUANTUM_SAMPLES],
    ) {
        let mut out_l = [0.0; RENDER_QUANTUM_SAMPLES];
        let mut out_r = [0.0; RENDER_QUANTUM_SAMPLES];
        self.residue.render(&mut out_l, &mut out_r);

        let tone = self.tone();
        let rates = self.envelope_rates();
        let damping = self.damping();
        for i in 0..SYNTH_VOICES {
            let Some(mut voice) = self.voices[i] else {
                continue;
            };
            let start = usize::from(voice.start);
            let n = RENDER_QUANTUM_SAMPLES - start;
            let mut buffer = [0.0; RENDER_QUANTUM_SAMPLES];
            let buffer = &mut buffer[start..];
            voice.source.render_add(voice.pitch, tone, buffer);

            // The envelope goes first: its end sets the filter's cutoff.
            let mut gains = [0.0; RENDER_QUANTUM_SAMPLES];
            let gains = &mut gains[start..];
            let release_at = voice.release_at.map(|at| usize::from(at) - start);
            for (k, gain) in gains.iter_mut().enumerate() {
                if release_at == Some(k) {
                    voice.envelope.stage = Stage::Release;
                }
                *gain = voice.envelope.step(&rates) * voice.velocity_gain;
            }

            let (mut g, g_step) = voice.cutoff_g.to(self.cutoff_g(voice.envelope.level), n);
            let (mut r, r_step) = voice.damping.to(damping, n);
            let [target_l, target_r] = self.pan(voice.pitch);
            let (mut pan_l, pan_l_step) = voice.pan[0].to(target_l, n);
            let (mut pan_r, pan_r_step) = voice.pan[1].to(target_r, n);
            for (k, (sample, gain)) in buffer.iter().zip(gains.iter()).enumerate() {
                g += g_step;
                r += r_step;
                pan_l += pan_l_step;
                pan_r += pan_r_step;
                let low = voice.filter.step(*sample, SvfCoefs::new(g, r)).low * gain;
                voice.last = [low * pan_l, low * pan_r];
                out_l[start + k] += voice.last[0];
                out_r[start + k] += voice.last[1];
            }

            voice.start = 0;
            voice.release_at = None;
            let ended = voice.envelope.stage == Stage::Release && voice.envelope.level < SILENCE;
            self.voices[i] = (!ended).then_some(voice);
        }

        let strings = self.param(synth_params::ENGINE) as u32 == synth_engine::STRINGS;
        self.ensemble.process(strings, &mut out_l, &mut out_r);

        let level = &mut self.params[synth_params::LEVEL_DB as usize - 1];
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

const ENSEMBLE_LEN: usize = 1024;

/// Chorus of the string machine: each side mixes the voices with three moving delays.
#[derive(Clone, Debug)]
struct Ensemble {
    line: [f32; ENSEMBLE_LEN],
    write: usize,
    phase: f32,
    /// 0 = off, 1 = on. Glides over a quantum.
    amount: Glide,
    /// Samples written since the last audible input.
    quiet: usize,
}

impl Ensemble {
    fn new() -> Self {
        Self {
            line: [0.0; ENSEMBLE_LEN],
            write: 0,
            phase: 0.0,
            amount: Glide(0.0),
            quiet: ENSEMBLE_LEN,
        }
    }

    fn reset(&mut self) {
        self.line.fill(0.0);
        self.write = 0;
        self.phase = 0.0;
        self.amount = Glide(0.0);
        self.quiet = ENSEMBLE_LEN;
    }

    fn process(
        &mut self,
        on: bool,
        left: &mut [f32; RENDER_QUANTUM_SAMPLES],
        right: &mut [f32; RENDER_QUANTUM_SAMPLES],
    ) {
        /// Center and depth of the delays in samples (6 ms and 2 ms).
        const CENTER: f32 = 288.0;
        const DEPTH: f32 = 96.0;
        const RATE_HZ: f32 = 0.7;

        let (mut amount, amount_step) = self.amount.to(f32::from(u8::from(on)), left.len());
        if amount == 0.0 && amount_step == 0.0 {
            return;
        }
        let silent = left.iter().chain(right.iter()).all(|x| *x == 0.0);
        self.quiet = if silent {
            self.quiet.saturating_add(left.len()).min(ENSEMBLE_LEN)
        } else {
            0
        };

        // The delays move in straight lines within a quantum.
        let delays = |phase: f32| {
            [0.0f32, 1.0, 2.0].map(|k| {
                let angle = core::f32::consts::TAU * (phase + k * (1.0 / 3.0));
                CENTER + DEPTH * libm::sinf(angle)
            })
        };
        let from = delays(self.phase);
        self.phase += RATE_HZ * left.len() as f32 / SAMPLE_RATE;
        if self.phase >= 1.0 {
            self.phase -= 1.0;
        }
        if self.quiet >= ENSEMBLE_LEN {
            return;
        }
        let to = delays(self.phase);
        let step = 1.0 / left.len() as f32;

        for (i, (l, r)) in left.iter_mut().zip(right.iter_mut()).enumerate() {
            amount += amount_step;
            self.line[self.write] = 0.5 * (*l + *r);
            let x = (i + 1) as f32 * step;
            let taps: [f32; 3] = core::array::from_fn(|k| {
                let delay = from[k] + (to[k] - from[k]) * x;
                let whole = delay as usize;
                let fraction = delay - whole as f32;
                let at = |d: usize| self.line[(self.write + ENSEMBLE_LEN - d) % ENSEMBLE_LEN];
                at(whole) + (at(whole + 1) - at(whole)) * fraction
            });
            let wet_l = 0.5 * *l + 0.6 * taps[0] + 0.35 * taps[1];
            let wet_r = 0.5 * *r + 0.6 * taps[2] + 0.35 * taps[1];
            *l += (wet_l - *l) * amount;
            *r += (wet_r - *r) * amount;
            self.write = (self.write + 1) % ENSEMBLE_LEN;
        }
    }
}
