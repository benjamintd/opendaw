//! The recorded pads of `daw://builtin/drums` (ADR 0016 §2.2.A): the acoustic kit, and samples
//! that the user put on a pad.
//!
//! Like the sampler, a pad copies what it needs from the [`VoiceSource`] once per quantum,
//! before the tracks are processed. Its settings are applied later, with those of the
//! electronic pads.

use super::sampler::{fall, hermite};
use super::{SAMPLE_RATE, StealKey, semitones_to_ratio};
use crate::engine::VoiceSource;
use daw_model::AssetHash;
use daw_model::drum_kit::{DRUM_PADS, acoustic_kit};
use daw_model::limits::RENDER_QUANTUM_SAMPLES;
use daw_model::packs::SamplePack;
use daw_model::plugins::drum_pad;

/// Positions and steps are 32.32 fixed point, so they never drift.
const ONE: u64 = 1 << 32;
/// Above every tuning: 12 semitones of the pad and 3 of the kit.
const MAX_STEP: u64 = 4 * ONE;
/// Frames for one quantum at `MAX_STEP`, plus one before and two after for interpolation.
const WINDOW_FRAMES: usize = 4 * RENDER_QUANTUM_SAMPLES + 4;
/// A fading voice ends below -80 dB.
const SILENCE: f32 = 1e-4;
/// Fall time of a pad that is hit again while it sounds.
const RESTRIKE_MS: f32 = 80.0;
/// Fall time of a pad that another one of its choke group stops.
const CHOKE_MS: f32 = 40.0;
/// Level of the user's samples, which are often normalized to full scale.
const CUSTOM_GAIN: f32 = 0.7;

/// A sample that the user put on a pad.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct PadSample {
    pub asset: AssetHash,
    pub frames: u32,
    pub channels: u8,
}

#[derive(Copy, Clone, Debug)]
enum Sound {
    Zone(u16),
    Custom(PadSample),
}

#[derive(Copy, Clone, Debug)]
struct Voice {
    sound: Sound,
    position: u64,
    gain: f32,
    envelope: f32,
    /// Multiplier per sample of the envelope once the voice fades.
    fall: Option<f32>,
}

#[derive(Copy, Clone, Debug, Default)]
struct SampledPad {
    note_id: u32,
    /// Hit that starts in the next rendered quantum: offset and velocity.
    hit: Option<(u8, u8)>,
    choke: Option<u8>,
    /// `render` wrote an output that is not used yet.
    rendered: bool,
    voice: Option<Voice>,
    /// The hit before, which fades under the new one.
    ringing: Option<Voice>,
}

impl SampledPad {
    fn active(&self) -> bool {
        self.hit.is_some() || self.voice.is_some() || self.ringing.is_some()
    }
}

#[derive(Clone, Debug)]
pub(super) struct DrumSamples {
    pads: [SampledPad; drum_pad::COUNT],
    custom: [Option<PadSample>; drum_pad::COUNT],
    /// What [`Self::render`] prepared for each pad.
    out: [[[f32; RENDER_QUANTUM_SAMPLES]; 2]; drum_pad::COUNT],
    kit_index: usize,
    kit: &'static SamplePack,
}

/// Everything a voice reads in one quantum.
struct Reader<'a> {
    source: &'a dyn VoiceSource,
    kit_index: usize,
    kit: &'static SamplePack,
}

impl Reader<'_> {
    fn frames(&self, sound: Sound) -> usize {
        match sound {
            Sound::Zone(zone) => self.kit.zones[usize::from(zone)].frames as usize,
            Sound::Custom(sample) => sample.frames as usize,
        }
    }

    /// Reads `[start, start + out.len())` of a recording at full scale `1.0`.
    fn read(&self, sound: Sound, start: usize, out: &mut [[f32; 2]]) -> bool {
        match sound {
            Sound::Zone(zone) => {
                let mut pcm = [[0i16; 2]; WINDOW_FRAMES];
                let pcm = &mut pcm[..out.len()];
                if !self
                    .source
                    .read_pack(self.kit_index, usize::from(zone), start, pcm)
                {
                    return false;
                }
                for (x, y) in out.iter_mut().zip(pcm) {
                    *x = y.map(|v| f32::from(v) * (1.0 / 32_768.0));
                }
            }
            Sound::Custom(sample) => {
                let mut left = [0.0; WINDOW_FRAMES];
                let mut right = [0.0; WINDOW_FRAMES];
                let (left, right) = (&mut left[..out.len()], &mut right[..out.len()]);
                if !self
                    .source
                    .read_asset(sample.asset, sample.channels, start as u64, left, right)
                {
                    return false;
                }
                for (x, (l, r)) in out.iter_mut().zip(left.iter().zip(right.iter())) {
                    *x = [*l, *r];
                }
            }
        }
        true
    }

    /// The recording of a pad of the kit. While the kit is still loading, the nearest layer
    /// that is there plays instead.
    fn zone(&self, pad: usize, velocity: u8) -> Option<u16> {
        let wanted = self.kit.layer(velocity);
        let layers = self.kit.layer_velocities.len();
        for distance in 0..layers {
            for layer in [wanted.checked_sub(distance), wanted.checked_add(distance)] {
                let Some(layer) = layer.filter(|&l| l < layers) else {
                    continue;
                };
                let zone = self.kit.zone_index(DRUM_PADS[pad].acoustic_root, layer);
                if self.source.read_pack(self.kit_index, zone, 0, &mut []) {
                    return Some(zone as u16);
                }
            }
        }
        None
    }

    fn start(&self, pad: usize, velocity: u8, custom: Option<PadSample>) -> Option<Voice> {
        let level = f32::from(velocity) * (1.0 / 127.0);
        let level = level * libm::sqrtf(level);
        let (sound, gain) = match custom {
            Some(sample) => (Sound::Custom(sample), CUSTOM_GAIN),
            None => {
                let zone = self.zone(pad, velocity)?;
                (Sound::Zone(zone), self.kit.zones[usize::from(zone)].gain)
            }
        };
        Some(Voice {
            sound,
            position: 0,
            gain: gain * level,
            envelope: 1.0,
            fall: None,
        })
    }

    fn step(&self, sound: Sound, pad: usize, tune: f32) -> u64 {
        let ratio = match sound {
            Sound::Zone(zone) => {
                let zone = &self.kit.zones[usize::from(zone)];
                semitones_to_ratio(tune + DRUM_PADS[pad].acoustic_tune_st + zone.tune_cents * 0.01)
                    * (zone.sample_rate_hz as f32 / SAMPLE_RATE)
            }
            Sound::Custom(_) => semitones_to_ratio(tune),
        };
        ((f64::from(ratio) * ONE as f64) as u64).min(MAX_STEP)
    }

    /// Adds samples `[from, to)` of the quantum. The voice fades from `fade` on, if it fades.
    /// Returns `false` when it has ended.
    fn render(
        &self,
        voice: &mut Voice,
        step: u64,
        range: core::ops::Range<usize>,
        fade: usize,
        out: &mut [[f32; RENDER_QUANTUM_SAMPLES]; 2],
    ) -> bool {
        let n = range.len();
        if n == 0 {
            return true;
        }
        let frames = self.frames(voice.sound);
        // `window[0]` is the frame before the first one played.
        let first = (voice.position >> 32) as usize;
        let last = ((voice.position + step * (n as u64 - 1)) >> 32) as usize;
        let mut window = [[0.0f32; 2]; WINDOW_FRAMES];
        let lead = usize::from(first == 0);
        let from = first + lead - 1;
        let to = (last + 3).min(frames);
        if from < to && !self.read(voice.sound, from, &mut window[lead..lead + to - from]) {
            return false;
        }
        for i in range {
            if let Some(fall) = voice.fall
                && i >= fade
            {
                voice.envelope *= fall;
            }
            let at = (voice.position >> 32) as usize - first;
            let x = (voice.position as u32) as f32 * (1.0 / 4_294_967_296.0);
            let [a, b, c, d] = [0, 1, 2, 3].map(|j| window[at + j]);
            let gain = voice.gain * voice.envelope;
            for ch in 0..2 {
                out[ch][i] += hermite(a[ch], b[ch], c[ch], d[ch], x) * gain;
            }
            voice.position += step;
        }
        ((voice.position >> 32) as usize) < frames && voice.envelope >= SILENCE
    }
}

impl DrumSamples {
    pub fn new() -> Self {
        let (kit_index, kit) = acoustic_kit();
        Self {
            pads: [SampledPad::default(); drum_pad::COUNT],
            custom: [None; drum_pad::COUNT],
            out: [[[0.0; RENDER_QUANTUM_SAMPLES]; 2]; drum_pad::COUNT],
            kit_index,
            kit,
        }
    }

    pub fn set_custom(&mut self, samples: [Option<PadSample>; drum_pad::COUNT]) {
        self.custom = samples;
    }

    pub fn has_custom(&self, pad: usize) -> bool {
        self.custom[pad].is_some()
    }

    /// Silences every pad.
    pub fn reset(&mut self) {
        self.pads = [SampledPad::default(); drum_pad::COUNT];
    }

    pub fn is_active(&self, pad: usize) -> bool {
        self.pads[pad].active()
    }

    pub fn active_voices(&self) -> usize {
        self.pads.iter().filter(|p| p.active()).count()
    }

    pub fn steal_keys(&self) -> impl Iterator<Item = StealKey> + '_ {
        self.pads
            .iter()
            .filter(|p| p.active())
            .map(|p| (false, p.note_id))
    }

    /// Index of the pad that plays a note.
    pub fn pad_of(&self, note_id: u32) -> Option<usize> {
        self.pads
            .iter()
            .position(|p| p.active() && p.note_id == note_id)
    }

    pub fn stop(&mut self, pad: usize) {
        self.pads[pad] = SampledPad::default();
    }

    pub fn hit(&mut self, pad: usize, offset: u8, note_id: u32, velocity: u8) {
        let pad = &mut self.pads[pad];
        pad.note_id = note_id;
        pad.hit = Some((offset, velocity));
        pad.choke = None;
    }

    pub fn choke(&mut self, pad: usize, offset: u8) {
        let pad = &mut self.pads[pad];
        if pad.active() && pad.choke.is_none() {
            pad.choke = Some(offset);
        }
    }

    /// Whether [`Self::output`] is new.
    pub fn take_rendered(&mut self, pad: usize) -> bool {
        core::mem::take(&mut self.pads[pad].rendered)
    }

    /// What a pad plays in this quantum, before its settings.
    pub fn output(&self, pad: usize) -> &[[f32; RENDER_QUANTUM_SAMPLES]; 2] {
        &self.out[pad]
    }

    /// Renders the next quantum of every pad. `tune` gives the tuning of a pad in semitones.
    pub fn render(&mut self, source: &dyn VoiceSource, tune: impl Fn(usize) -> f32) {
        if self.pads.iter().all(|p| !p.active()) {
            return;
        }
        let reader = Reader {
            source,
            kit_index: self.kit_index,
            kit: self.kit,
        };
        let restrike = fall(RESTRIKE_MS);
        let choke_fall = fall(CHOKE_MS);
        for (index, (pad, out)) in self.pads.iter_mut().zip(&mut self.out).enumerate() {
            if !pad.active() {
                continue;
            }
            *out = [[0.0; RENDER_QUANTUM_SAMPLES]; 2];
            pad.rendered = true;
            let tune = tune(index);
            let step = |voice: &Voice| reader.step(voice.sound, index, tune);

            let hit = pad.hit.take();
            let mut hit_at = 0;
            let mut fade_at = [0; 2];
            if let Some((at, velocity)) = hit {
                hit_at = usize::from(at);
                // Two voices are enough: what still rings of the hit before ends here.
                if let Some(mut oldest) = pad.ringing.take() {
                    let voice_step = step(&oldest);
                    fade_out(&reader, &mut oldest, voice_step, out);
                }
                pad.ringing = pad.voice.take().map(|mut voice| {
                    voice.fall.get_or_insert(restrike);
                    voice
                });
                fade_at[1] = hit_at;
                pad.voice = reader.start(index, velocity, self.custom[index]);
            }
            if let Some(at) = pad.choke.take() {
                for (voice, fade_at) in [&mut pad.voice, &mut pad.ringing]
                    .into_iter()
                    .zip(&mut fade_at)
                {
                    if let Some(voice) = voice {
                        voice.fall = Some(choke_fall);
                        *fade_at = usize::from(at);
                    }
                }
            }
            for ((slot, from), fade_at) in [(&mut pad.voice, hit_at), (&mut pad.ringing, 0)]
                .into_iter()
                .zip(fade_at)
            {
                if let Some(voice) = slot {
                    let voice_step = step(voice);
                    if !reader.render(
                        voice,
                        voice_step,
                        from..RENDER_QUANTUM_SAMPLES,
                        fade_at,
                        out,
                    ) {
                        *slot = None;
                    }
                }
            }
        }
    }
}

/// Renders the last quantum of a voice, down to silence.
fn fade_out(
    reader: &Reader<'_>,
    voice: &mut Voice,
    step: u64,
    out: &mut [[f32; RENDER_QUANTUM_SAMPLES]; 2],
) {
    /// Falls by 60 dB in one quantum.
    const FALL: f32 = 0.947;
    voice.fall = Some(FALL);
    reader.render(voice, step, 0..RENDER_QUANTUM_SAMPLES, 0, out);
}
