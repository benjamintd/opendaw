//! `daw://builtin/sampler`: plays the recordings of a [`SamplePack`] (ADR 0016 §2.2.B).
//!
//! The recordings live outside the engine. Before the tracks are processed, the engine calls
//! [`SamplerNode::render`], which copies the few frames each voice needs from the
//! [`VoiceSource`]. `process_stereo` then adds the result to the track.

use super::{Glide, NoteEvent, Residue, SAMPLE_RATE, StealKey, one_pole, semitones_to_ratio};
use crate::engine::VoiceSource;
use crate::math::db_to_linear_unfloored;
use crate::node::{DspNode, SmoothedParam};
use daw_model::limits::RENDER_QUANTUM_SAMPLES;
use daw_model::packs::SAMPLE_PACKS;
use daw_model::plugins::{PluginDescriptor, URI_BUILTIN_SAMPLER, find_builtin, sampler_params};

const SAMPLER_VOICES: usize = 32;
const PARAM_COUNT: usize = 6;
/// Leaves room for chords: one note at full velocity peaks near -10 dB.
const VOICE_GAIN: f32 = 0.35;
/// A released voice ends when its envelope falls below -80 dB.
const SILENCE: f32 = 1e-4;
/// Fall time of a string that is struck again while it sounds.
const RESTRIKE_MS: f32 = 80.0;
/// Positions and steps are 32.32 fixed point, so they never drift.
const ONE: u64 = 1 << 32;
/// Two octaves up. Only notes far outside a pack's range get there.
const MAX_STEP: u64 = 4 * ONE;
/// Frames for one quantum at `MAX_STEP`, plus one before and two after for interpolation.
const WINDOW_FRAMES: usize = 4 * RENDER_QUANTUM_SAMPLES + 4;

/// Level by velocity, in dB, measured on the peaks of the piano. The gains of the other packs are
/// made to fit it (`tools/packs/build.py`).
fn velocity_db(velocity: f32) -> f32 {
    const CURVE: [(f32, f32); 6] = [
        (1.0, -30.0),
        (40.0, -13.5),
        (60.0, -10.0),
        (92.0, -6.0),
        (124.0, -1.5),
        (127.0, -1.0),
    ];
    let next = CURVE
        .iter()
        .position(|p| velocity < p.0)
        .unwrap_or(CURVE.len() - 1)
        .max(1);
    let ((v0, db0), (v1, db1)) = (CURVE[next - 1], CURVE[next]);
    db0 + (db1 - db0) * (velocity - v0) / (v1 - v0)
}

#[derive(Copy, Clone, Debug)]
struct Voice {
    note_id: u32,
    pitch: u8,
    velocity: u8,
    /// Chosen when the voice first renders, because only then it is known what is loaded.
    zone: Option<u16>,
    /// Index in `SAMPLE_PACKS`. A voice keeps its pack when the parameter changes.
    pack: u8,
    position: u64,
    step: u64,
    gain: f32,
    envelope: f32,
    start: u8,
    /// Offset of the note-off within the next quantum.
    release_at: Option<u8>,
    held: bool,
    released: bool,
    restruck: bool,
    low: [f32; 2],
    last: [f32; 2],
}

#[derive(Clone, Debug)]
pub struct SamplerNode {
    params: [SmoothedParam; PARAM_COUNT],
    voices: [Option<Voice>; SAMPLER_VOICES],
    residue: Residue,
    tone: Glide,
    out: [[f32; RENDER_QUANTUM_SAMPLES]; 2],
}

impl Default for SamplerNode {
    fn default() -> Self {
        Self::new()
    }
}

/// Multiplier per sample that falls by 60 dB in `ms`.
pub(super) fn fall(ms: f32) -> f32 {
    const LN_1000: f32 = 6.907_755;
    libm::expf(-LN_1000 / (ms * 0.001 * SAMPLE_RATE))
}

/// Cubic Hermite interpolation between `b` and `c`.
#[inline]
pub(super) fn hermite(a: f32, b: f32, c: f32, d: f32, x: f32) -> f32 {
    let c1 = 0.5 * (c - a);
    let c2 = a - 2.5 * b + 2.0 * c - 0.5 * d;
    let c3 = 0.5 * (d - a) + 1.5 * (b - c);
    ((c3 * x + c2) * x + c1) * x + b
}

impl SamplerNode {
    pub fn new() -> Self {
        let mut node = Self {
            params: [SmoothedParam::new(0.0); PARAM_COUNT],
            voices: [None; SAMPLER_VOICES],
            residue: Residue::default(),
            tone: Glide(1.0),
            out: [[0.0; RENDER_QUANTUM_SAMPLES]; 2],
        };
        for p in descriptor().params.iter() {
            node.set_param_immediate(p.param_id, p.default);
        }
        node.tone = Glide(node.tone_coefficient());
        node
    }

    /// # Safety
    /// `dst` must be valid for writes and aligned.
    pub(crate) unsafe fn init_in_place(dst: *mut Self) {
        // SAFETY: guaranteed by the caller. The node is about 4 kB, which fits the stack.
        unsafe { dst.write(Self::new()) }
    }

    fn param(&self, id: u32) -> f32 {
        self.params[id as usize - 1].target
    }

    /// Index in `SAMPLE_PACKS` of the pack that new notes play.
    fn pack(&self) -> usize {
        (libm::roundf(self.param(sampler_params::PACK)) as usize).min(SAMPLE_PACKS.len() - 1)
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
        for voice in self.voices.iter_mut().flatten() {
            if voice.pitch == pitch && !voice.restruck {
                voice.restruck = true;
                voice.held = false;
                voice.release_at = Some(start.max(voice.start));
            }
        }
        if self.voices.iter().all(Option::is_some)
            && let Some((_, oldest)) = self.first_to_steal()
        {
            self.kill(oldest);
        }
        if let Some(slot) = self.voices.iter_mut().find(|v| v.is_none()) {
            *slot = Some(Voice {
                note_id,
                pitch,
                velocity: velocity.max(1),
                zone: None,
                pack: 0,
                position: 0,
                step: ONE,
                gain: 0.0,
                envelope: 1.0,
                start,
                release_at: None,
                held: true,
                released: false,
                restruck: false,
                low: [0.0; 2],
                last: [0.0; 2],
            });
        }
    }

    /// One-pole coefficient of the tone control. Fully open lets everything through.
    fn tone_coefficient(&self) -> f32 {
        let hz = self.param(sampler_params::TONE_HZ);
        if hz >= 20_000.0 {
            1.0
        } else {
            1.0 - libm::expf(-core::f32::consts::TAU * hz / SAMPLE_RATE)
        }
    }

    /// Picks the recording for a new voice. While a pack is still loading, the nearest layer
    /// that is there plays instead.
    fn bind(&self, voice: &mut Voice, source: &dyn VoiceSource) -> bool {
        let pack_index = self.pack();
        let pack = &SAMPLE_PACKS[pack_index];
        let wanted = pack.layer(voice.velocity);
        let layers = pack.layer_velocities.len();
        let mut chosen = None;
        for distance in 0..layers {
            for layer in [wanted.checked_sub(distance), wanted.checked_add(distance)] {
                let Some(layer) = layer.filter(|&l| l < layers && chosen.is_none()) else {
                    continue;
                };
                let zone = pack.zone_index(voice.pitch, layer);
                if source.read_pack(pack_index, zone, 0, &mut []) {
                    chosen = Some((zone, layer));
                }
            }
        }
        let Some((index, layer)) = chosen else {
            return false;
        };
        let zone = &pack.zones[index];
        let semitones = f32::from(voice.pitch) - f32::from(zone.root) + zone.tune_cents * 0.01;
        let ratio = semitones_to_ratio(semitones) * zone.sample_rate_hz as f32 / SAMPLE_RATE;
        voice.step = ((f64::from(ratio) * ONE as f64) as u64).min(MAX_STEP);
        voice.zone = Some(index as u16);
        voice.pack = pack_index as u8;

        // The recordings differ in loudness as the piano did. The dynamics control widens or
        // narrows that around a medium touch.
        let played = velocity_db(f32::from(voice.velocity));
        let recorded = velocity_db(f32::from(pack.layer_velocities[layer]));
        let dynamics = self.param(sampler_params::DYNAMICS_PCT) * 0.01 - 1.0;
        let db = played - recorded + dynamics * (played - velocity_db(80.0));
        voice.gain = VOICE_GAIN * zone.gain * db_to_linear_unfloored(db);
        true
    }

    /// Renders the next quantum of every voice.
    pub fn render(&mut self, source: &dyn VoiceSource) {
        self.out = [[0.0; RENDER_QUANTUM_SAMPLES]; 2];
        let mut out = self.out;
        let [out_l, out_r] = &mut out;
        self.residue.render(out_l, out_r);

        let release = fall(self.param(sampler_params::RELEASE_MS));
        let restrike = fall(RESTRIKE_MS);
        let (tone_from, tone_step) = self
            .tone
            .to(self.tone_coefficient(), RENDER_QUANTUM_SAMPLES);
        let width = &self.params[sampler_params::WIDTH_PCT as usize - 1];
        let (width_from, width_step) = (
            width.current * 0.01,
            (width.target - width.current) * (0.01 / RENDER_QUANTUM_SAMPLES as f32),
        );

        for i in 0..SAMPLER_VOICES {
            let Some(mut voice) = self.voices[i] else {
                continue;
            };
            if voice.zone.is_none() && !self.bind(&mut voice, source) {
                // Nothing is loaded for this note, and starting late would be worse than not.
                self.voices[i] = None;
                continue;
            }
            let index = usize::from(voice.zone.unwrap_or(0));
            let pack_index = usize::from(voice.pack);
            let pack = &SAMPLE_PACKS[pack_index];
            let frames = pack.zones[index].frames as usize;
            let start = usize::from(voice.start);
            let n = RENDER_QUANTUM_SAMPLES - start;

            // `window[0]` is the frame before the first one played.
            let first = (voice.position >> 32) as usize;
            let last = ((voice.position + voice.step * (n as u64 - 1)) >> 32) as usize;
            let mut window = [[0i16; 2]; WINDOW_FRAMES];
            let lead = usize::from(first == 0);
            let from = first + lead - 1;
            let to = (last + 3).min(frames);
            if from < to {
                let part = &mut window[lead..lead + to - from];
                if !source.read_pack(pack_index, index, from, part) {
                    self.voices[i] = None;
                    self.residue.add(voice.last);
                    continue;
                }
            }

            let damped = voice.pitch < pack.undamped_from || voice.restruck;
            let fall = if voice.restruck { restrike } else { release };
            let release_at = voice
                .release_at
                .map(|at| usize::from(at).saturating_sub(start));
            for k in 0..n {
                if release_at == Some(k) {
                    voice.released = damped;
                }
                if voice.released {
                    voice.envelope *= fall;
                }
                let at = (voice.position >> 32) as usize - first;
                let x = (voice.position as u32) as f32 * (1.0 / 4_294_967_296.0);
                let [a, b, c, d] = [0, 1, 2, 3].map(|j| window[at + j]);
                let time = (start + k) as f32;
                let tone = tone_from + tone_step * time;
                let gain = voice.gain * voice.envelope * (1.0 / 32_768.0);
                for ch in 0..2 {
                    let sample = hermite(
                        f32::from(a[ch]),
                        f32::from(b[ch]),
                        f32::from(c[ch]),
                        f32::from(d[ch]),
                        x,
                    );
                    one_pole(&mut voice.low[ch], sample * gain, tone);
                }
                let [l, r] = voice.low;
                let mid = 0.5 * (l + r);
                let side = 0.5 * (l - r) * (width_from + width_step * time);
                voice.last = [mid + side, mid - side];
                out_l[start + k] += voice.last[0];
                out_r[start + k] += voice.last[1];
                voice.position += voice.step;
            }

            voice.start = 0;
            voice.release_at = None;
            let ended = (voice.position >> 32) as usize >= frames || voice.envelope < SILENCE;
            self.voices[i] = (!ended).then_some(voice);
        }
        self.out = out;
    }
}

fn descriptor() -> &'static PluginDescriptor {
    find_builtin(URI_BUILTIN_SAMPLER).expect("sampler built-in descriptor exists")
}

impl DspNode for SamplerNode {
    fn descriptor(&self) -> &PluginDescriptor {
        descriptor()
    }

    fn reset(&mut self) {
        self.voices = [None; SAMPLER_VOICES];
        self.residue = Residue::default();
        self.out = [[0.0; RENDER_QUANTUM_SAMPLES]; 2];
        for p in &mut self.params {
            p.finish_block();
        }
        self.tone = Glide(self.tone_coefficient());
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
        if param_id == sampler_params::TONE_HZ {
            self.tone = Glide(self.tone_coefficient());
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

    /// Adds what [`Self::render`] prepared to the input.
    fn process_stereo(
        &mut self,
        left: &mut [f32; RENDER_QUANTUM_SAMPLES],
        right: &mut [f32; RENDER_QUANTUM_SAMPLES],
    ) {
        let level = &self.params[sampler_params::LEVEL_DB as usize - 1];
        let mut gain = db_to_linear_unfloored(level.current);
        let gain_step =
            (db_to_linear_unfloored(level.target) - gain) / RENDER_QUANTUM_SAMPLES as f32;
        for p in &mut self.params {
            p.finish_block();
        }
        for i in 0..RENDER_QUANTUM_SAMPLES {
            gain += gain_step;
            left[i] += self.out[0][i] * gain;
            right[i] += self.out[1][i] * gain;
        }
    }
}
