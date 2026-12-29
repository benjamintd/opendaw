//! Built-in instruments (ADR 0009 §2.2): `daw://builtin/synth`,
//! `daw://builtin/drums` and `daw://builtin/sampler`.
//!
//! The sound models are adapted from mi-plaits-dsp-rs `df29b66`; `THIRD_PARTY_NOTICES.md`
//! has the notices. Ours differ in these points: per-voice noise instead of a global
//! generator, no boxed buffers, `libm` only, and guarded recursive state.
//!
//! A voice renders once per quantum. It remembers the offset of its note-on and note-off,
//! so notes are sample-accurate without splitting the block.

mod drum_samples;
pub mod drums;
pub(crate) mod filter;
mod oscillators;
pub mod sampler;
pub mod synth;
mod tables;

use crate::math::flush_denormal;
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, RENDER_QUANTUM_SAMPLES};

const SAMPLE_RATE: f32 = CANONICAL_SAMPLE_RATE_HZ as f32;

/// What the engine tells an instrument.
///
/// `note_id` is chosen by the engine, increases with every note-on and is never reused while
/// the note sounds. It pairs on with off exactly, and orders voices by age.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum NoteEvent {
    On {
        note_id: u32,
        pitch: u8,
        velocity: u8,
    },
    Off {
        note_id: u32,
    },
}

/// Order in which voices are stolen: released voices first, then the oldest.
pub type StealKey = (bool, u32);

/// Frequency of a MIDI pitch, in cycles per sample.
#[inline]
fn pitch_to_frequency(pitch: f32) -> f32 {
    440.0 / SAMPLE_RATE * semitones_to_ratio(pitch - 69.0)
}

#[inline]
fn semitones_to_ratio(semitones: f32) -> f32 {
    libm::exp2f(semitones * (1.0 / 12.0))
}

#[inline]
fn one_pole(state: &mut f32, input: f32, coefficient: f32) {
    *state = flush_denormal(*state + coefficient * (input - *state));
}

/// A parameter that moves linearly to its target over one render call.
#[derive(Copy, Clone, Debug, Default)]
struct Glide(f32);

impl Glide {
    /// Returns the value before the first sample and the step per sample.
    #[inline]
    fn to(&mut self, target: f32, len: usize) -> (f32, f32) {
        let start = self.0;
        self.0 = target;
        (start, (target - start) / len.max(1) as f32)
    }
}

/// Deterministic noise (a linear congruential generator), one per voice.
#[derive(Copy, Clone, Debug)]
struct Noise(u32);

impl Noise {
    /// Uniform in `0..1`.
    #[inline]
    fn next(&mut self) -> f32 {
        self.0 = self.0.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (self.0 >> 8) as f32 * (1.0 / 16_777_216.0)
    }
}

/// Fades out the last output sample of a voice that was cut off, so the cut does not click.
#[derive(Copy, Clone, Debug, Default)]
struct Residue([f32; 2]);

impl Residue {
    fn add(&mut self, last: [f32; 2]) {
        self.0[0] += last[0];
        self.0[1] += last[1];
    }

    #[inline]
    fn render(
        &mut self,
        left: &mut [f32; RENDER_QUANTUM_SAMPLES],
        right: &mut [f32; RENDER_QUANTUM_SAMPLES],
    ) {
        /// Falls by 60 dB in about 7 ms.
        const DECAY: f32 = 0.98;
        if self.0 == [0.0, 0.0] {
            return;
        }
        for (l, r) in left.iter_mut().zip(right.iter_mut()) {
            *l += self.0[0];
            *r += self.0[1];
            self.0 = self.0.map(|x| x * DECAY);
        }
        self.0 = self.0.map(|x| {
            if x.abs() < 1e-6 {
                0.0
            } else {
                flush_denormal(x)
            }
        });
    }
}
