//! Note Length (`daw://builtin/note_length`, PRD 0019 §2.3): gives every note the same length.

use crate::instruments::NoteEvent;
use crate::midi_fx::{
    MidiBlock, MidiCut, MidiEffectNode, MidiEvent, MidiEventBuf, SAMPLES_PER_MINUTE,
};
use crate::node::{DspNode, clamp_param, enum_choice};
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, RENDER_QUANTUM_SAMPLES};
use daw_model::plugins::{
    NOTE_LENGTH_BEATS, PluginDescriptor, URI_BUILTIN_NOTE_LENGTH, find_builtin, note_length_params,
    note_trigger,
};

/// As many as an instrument can play. When there are more, the oldest ends.
const MAX_NOTES: usize = 64;

/// In samples. The part of a sample from where an end moves to the next one. An uncommon number,
/// so that rounding errors, far below it, do not tell two renders of a note apart.
const ROUNDING: f64 = 0.3137;

#[derive(Copy, Clone, Debug, Default, PartialEq)]
enum State {
    /// It plays when its key goes up.
    #[default]
    Waiting,
    /// This much is left of it at the start of the block.
    Beats(f64),
    Samples(f64),
}

#[derive(Copy, Clone, Debug, Default)]
struct Note {
    id: u32,
    key_id: u32,
    pitch: u8,
    velocity: u8,
    live: bool,
    /// The key is down.
    held: bool,
    state: State,
}

/// `daw://builtin/note_length`
#[derive(Clone, Debug)]
pub struct NoteLengthNode {
    descriptor: &'static PluginDescriptor,
    sync: bool,
    length_beats: f64,
    length_ms: f32,
    gate_pct: f32,
    trigger: u32,

    /// The oldest first.
    notes: [Note; MAX_NOTES],
    note_len: usize,
}

impl Default for NoteLengthNode {
    fn default() -> Self {
        Self::new()
    }
}

/// Samples from the start of the block to the end of a note, which may be in a later block.
fn end_of(state: State, samples_per_beat: f64) -> Option<u32> {
    let samples = match state {
        State::Waiting => return None,
        State::Beats(beats) => beats * samples_per_beat,
        State::Samples(samples) => samples,
    };
    Some(libm::ceil(samples - ROUNDING).max(0.0) as u32)
}

impl NoteLengthNode {
    pub fn new() -> Self {
        let descriptor =
            find_builtin(URI_BUILTIN_NOTE_LENGTH).expect("note length descriptor exists");
        let mut node = Self {
            descriptor,
            sync: true,
            length_beats: 1.0,
            length_ms: 0.0,
            gate_pct: 100.0,
            trigger: note_trigger::NOTE_ON,
            notes: [Note::default(); MAX_NOTES],
            note_len: 0,
        };
        for param in descriptor.params.iter() {
            node.set_param(param.param_id, param.default);
        }
        node
    }

    /// Takes a note out, and ends it if it sounds.
    fn end_note(&mut self, i: usize, offset: u8, out: &mut MidiEventBuf) {
        let note = self.notes[i];
        self.notes.copy_within(i + 1..self.note_len, i);
        self.note_len -= 1;
        if note.state != State::Waiting {
            let sent = out.push(MidiEvent {
                offset,
                kind: NoteEvent::Off { note_id: note.id },
                live: note.live,
            });
            debug_assert!(sent, "every note-on keeps room for its note-off");
        }
    }

    /// Ends the notes that are over at or before `until`, in samples from the start of the block.
    fn end_due(&mut self, until: u32, block: &MidiBlock, out: &mut MidiEventBuf) {
        let samples_per_beat = SAMPLES_PER_MINUTE / f64::from(block.bpm);
        for i in (0..self.note_len).rev() {
            if let Some(end) = end_of(self.notes[i].state, samples_per_beat)
                && end <= until
            {
                self.end_note(i, block.offset + end as u8, out);
            }
        }
    }

    /// Starts `note` at `offset`, and keeps it if there is room.
    fn start(
        &mut self,
        mut note: Note,
        offset: u8,
        block: &MidiBlock,
        out: &mut MidiEventBuf,
        next_note_id: &mut u32,
    ) {
        let sounding = self.notes[..self.note_len]
            .iter()
            .filter(|n| n.state != State::Waiting);
        if !out.has_room_for_note(sounding.count()) {
            return;
        }
        // Counted from the start of the block, like those that started before it.
        let into_block = f64::from(offset - block.offset);
        let gate = f64::from(self.gate_pct) * 0.01;
        note.state = if self.sync {
            let samples_per_beat = SAMPLES_PER_MINUTE / f64::from(block.bpm);
            State::Beats(self.length_beats * gate + into_block / samples_per_beat)
        } else {
            let samples_per_ms = f64::from(CANONICAL_SAMPLE_RATE_HZ) / 1_000.0;
            State::Samples(f64::from(self.length_ms) * gate * samples_per_ms + into_block)
        };
        note.id = *next_note_id;
        *next_note_id = next_note_id.wrapping_add(1);
        out.push(MidiEvent {
            offset,
            kind: NoteEvent::On {
                note_id: note.id,
                pitch: note.pitch,
                velocity: note.velocity.max(1),
            },
            live: note.live,
        });
        self.keep(note, offset, out);
    }

    fn keep(&mut self, note: Note, offset: u8, out: &mut MidiEventBuf) {
        if self.note_len == MAX_NOTES {
            self.end_note(0, offset, out);
        }
        self.notes[self.note_len] = note;
        self.note_len += 1;
    }
}

impl DspNode for NoteLengthNode {
    fn descriptor(&self) -> &PluginDescriptor {
        self.descriptor
    }

    fn reset(&mut self) {
        self.note_len = 0;
    }

    fn set_param(&mut self, param_id: u32, value: f32) {
        let Some(value) = clamp_param(self.descriptor, param_id, value) else {
            return;
        };
        match param_id {
            note_length_params::SYNC => self.sync = value >= 0.5,
            note_length_params::LENGTH_SYNC => {
                let choice = (enum_choice(value) as usize).min(NOTE_LENGTH_BEATS.len() - 1);
                self.length_beats = NOTE_LENGTH_BEATS[choice];
            }
            note_length_params::LENGTH_MS => self.length_ms = value,
            note_length_params::GATE_PCT => self.gate_pct = value,
            note_length_params::TRIGGER => self.trigger = enum_choice(value),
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

impl MidiEffectNode for NoteLengthNode {
    fn process_midi(
        &mut self,
        block: &MidiBlock,
        input: &[MidiEvent],
        out: &mut MidiEventBuf,
        next_note_id: &mut u32,
    ) {
        let MidiCut {
            song,
            live,
            latched,
        } = block.cut;
        for i in (0..self.note_len).rev() {
            let note = self.notes[i];
            // A note that outlives its key ends at Stop, as a latched one does.
            if (if note.live { live } else { song }) || (latched && !note.held) {
                self.end_note(i, block.offset, out);
            }
        }

        for event in input {
            self.end_due(u32::from(event.offset - block.offset), block, out);
            match event.kind {
                NoteEvent::On {
                    note_id,
                    pitch,
                    velocity,
                } => {
                    let note = Note {
                        id: 0,
                        key_id: note_id,
                        pitch,
                        velocity,
                        live: event.live,
                        held: true,
                        state: State::Waiting,
                    };
                    if self.trigger == note_trigger::NOTE_OFF {
                        self.keep(note, event.offset, out);
                    } else {
                        self.start(note, event.offset, block, out, next_note_id);
                    }
                }
                NoteEvent::Off { note_id } => {
                    let Some(i) = self.notes[..self.note_len]
                        .iter()
                        .position(|n| n.held && n.key_id == note_id)
                    else {
                        continue;
                    };
                    self.notes[i].held = false;
                    if latched {
                        // An effect before this one may have ended its notes just now.
                        self.end_note(i, event.offset, out);
                    } else if self.notes[i].state == State::Waiting {
                        let note = self.notes[i];
                        self.end_note(i, event.offset, out);
                        self.start(note, event.offset, block, out, next_note_id);
                    }
                }
            }
        }
        let len = u32::from(block.len);
        self.end_due(len - 1, block, out);

        let samples_per_beat = SAMPLES_PER_MINUTE / f64::from(block.bpm);
        for note in &mut self.notes[..self.note_len] {
            match &mut note.state {
                State::Waiting => {}
                State::Beats(beats) => *beats -= f64::from(len) / samples_per_beat,
                State::Samples(samples) => *samples -= f64::from(len),
            }
        }
    }
}
