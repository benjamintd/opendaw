//! Chord (`daw://builtin/chord`, PRD 0019 §2.3): adds up to five notes to each played one.

use crate::instruments::NoteEvent;
use crate::midi_fx::{MidiBlock, MidiCut, MidiEffectNode, MidiEvent, MidiEventBuf};
use crate::node::{DspNode, clamp_param, whole};
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, MAX_MIDI_VALUE, RENDER_QUANTUM_SAMPLES};
use daw_model::plugins::{
    CHORD_VOICES, PluginDescriptor, URI_BUILTIN_CHORD, chord_params, find_builtin,
};

/// As many as an instrument can play. When there are more, the oldest ends.
const MAX_VOICES: usize = 64;

/// A note of a chord, from its key press until it ends.
#[derive(Copy, Clone, Debug, Default)]
struct Voice {
    id: u32,
    /// The played note it belongs to.
    key_id: u32,
    /// Samples from the start of the block to its note-on.
    starts_in: u16,
    started: bool,
    live: bool,
    pitch: u8,
    velocity: u8,
}

/// `daw://builtin/chord`
#[derive(Clone, Debug)]
pub struct ChordNode {
    descriptor: &'static PluginDescriptor,
    shifts: [i32; CHORD_VOICES],
    vel_scale_pct: u32,
    strum_samples: u16,

    /// The oldest first.
    voices: [Voice; MAX_VOICES],
    voice_len: usize,
}

impl Default for ChordNode {
    fn default() -> Self {
        Self::new()
    }
}

impl ChordNode {
    pub fn new() -> Self {
        let descriptor = find_builtin(URI_BUILTIN_CHORD).expect("chord descriptor exists");
        let mut node = Self {
            descriptor,
            shifts: [0; CHORD_VOICES],
            vel_scale_pct: 100,
            strum_samples: 0,
            voices: [Voice::default(); MAX_VOICES],
            voice_len: 0,
        };
        for param in descriptor.params.iter() {
            node.set_param(param.param_id, param.default);
        }
        node
    }

    /// Takes a voice out, and ends it if it has started.
    fn end_voice(&mut self, i: usize, offset: u8, out: &mut MidiEventBuf) {
        let voice = self.voices[i];
        self.voices.copy_within(i + 1..self.voice_len, i);
        self.voice_len -= 1;
        if voice.started {
            let sent = out.push(MidiEvent {
                offset,
                kind: NoteEvent::Off { note_id: voice.id },
                live: voice.live,
            });
            debug_assert!(sent, "every note-on keeps room for its note-off");
        }
    }

    fn end_voices(&mut self, offset: u8, out: &mut MidiEventBuf, which: impl Fn(&Voice) -> bool) {
        for i in (0..self.voice_len).rev() {
            if which(&self.voices[i]) {
                self.end_voice(i, offset, out);
            }
        }
    }

    /// The played note comes first and on time; the others follow in the order of their shifts.
    fn press(&mut self, key: Voice, out: &mut MidiEventBuf, offset: u8, next_note_id: &mut u32) {
        let mut pitches = [0; 1 + CHORD_VOICES];
        let mut n = 0;
        for shift in core::iter::once(0).chain(self.shifts.into_iter().filter(|s| *s != 0)) {
            let pitch = i32::from(key.pitch) + shift;
            // Two equal shifts are one note.
            if (0..=i32::from(MAX_MIDI_VALUE)).contains(&pitch) && !pitches[..n].contains(&pitch) {
                pitches[n] = pitch;
                n += 1;
            }
        }
        for (i, pitch) in pitches[..n].iter().enumerate() {
            if self.voice_len == MAX_VOICES {
                self.end_voice(0, offset, out);
            }
            let scaled = (u32::from(key.velocity) * self.vel_scale_pct + 50) / 100;
            let velocity = if i == 0 {
                key.velocity.max(1)
            } else {
                scaled.clamp(1, u32::from(MAX_MIDI_VALUE)) as u8
            };
            self.voices[self.voice_len] = Voice {
                id: *next_note_id,
                starts_in: key.starts_in + i as u16 * self.strum_samples,
                pitch: *pitch as u8,
                velocity,
                ..key
            };
            *next_note_id = next_note_id.wrapping_add(1);
            self.voice_len += 1;
        }
    }

    /// Starts the voices that are due before `end`, in samples from the start of the block.
    fn start_due(&mut self, end: u16, block_offset: u8, out: &mut MidiEventBuf) {
        let mut i = 0;
        while i < self.voice_len {
            let voice = self.voices[i];
            if voice.started || voice.starts_in >= end {
                i += 1;
                continue;
            }
            let started = self.voices[..self.voice_len].iter().filter(|v| v.started);
            if !out.has_room_for_note(started.count()) {
                self.end_voice(i, block_offset, out);
                continue;
            }
            self.voices[i].started = true;
            out.push(MidiEvent {
                offset: block_offset + voice.starts_in as u8,
                kind: NoteEvent::On {
                    note_id: voice.id,
                    pitch: voice.pitch,
                    velocity: voice.velocity,
                },
                live: voice.live,
            });
            i += 1;
        }
    }
}

impl DspNode for ChordNode {
    fn descriptor(&self) -> &PluginDescriptor {
        self.descriptor
    }

    fn reset(&mut self) {
        self.voice_len = 0;
    }

    fn set_param(&mut self, param_id: u32, value: f32) {
        let Some(value) = clamp_param(self.descriptor, param_id, value) else {
            return;
        };
        match param_id {
            chord_params::SHIFT_1..=chord_params::SHIFT_5 => {
                self.shifts[(param_id - chord_params::SHIFT_1) as usize] = whole(value);
            }
            chord_params::VEL_SCALE_PCT => self.vel_scale_pct = whole(value) as u32,
            chord_params::STRUM_MS => {
                let samples = value * (CANONICAL_SAMPLE_RATE_HZ as f32 / 1_000.0);
                self.strum_samples = whole(samples) as u16;
            }
            _ => {}
        }
    }

    fn set_param_immediate(&mut self, param_id: u32, value: f32) {
        self.set_param(param_id, value);
    }

    fn process_stereo(
        &mut self,
        _left: &mut [f32; RENDER_QUANTUM_SAMPLES],
        _right: &mut [f32; RENDER_QUANTUM_SAMPLES],
    ) {
    }
}

impl MidiEffectNode for ChordNode {
    fn process_midi(
        &mut self,
        block: &MidiBlock,
        input: &[MidiEvent],
        out: &mut MidiEventBuf,
        next_note_id: &mut u32,
    ) {
        let MidiCut { song, live, .. } = block.cut;
        self.end_voices(block.offset, out, |v| if v.live { live } else { song });

        for event in input {
            let at = u16::from(event.offset - block.offset);
            // At one sample a key goes up before a voice of it could start.
            self.start_due(at, block.offset, out);
            match event.kind {
                NoteEvent::On {
                    note_id,
                    pitch,
                    velocity,
                } => {
                    let key = Voice {
                        id: 0,
                        key_id: note_id,
                        starts_in: at,
                        started: false,
                        live: event.live,
                        pitch,
                        velocity,
                    };
                    self.press(key, out, event.offset, next_note_id);
                    self.start_due(at + 1, block.offset, out);
                }
                NoteEvent::Off { note_id } => {
                    self.end_voices(event.offset, out, |v| v.key_id == note_id);
                }
            }
        }
        self.start_due(u16::from(block.len), block.offset, out);
        for voice in self.voices[..self.voice_len]
            .iter_mut()
            .filter(|v| !v.started)
        {
            voice.starts_in -= u16::from(block.len);
        }
    }
}
