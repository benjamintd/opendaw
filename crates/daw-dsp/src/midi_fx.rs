//! What the MIDI effects ahead of an instrument share (PRD 0019 §2.2): events, the fixed buffers
//! they travel in, the trait of an effect, and the record of what sounds behind the last one.
//!
//! Nothing here allocates. Whoever sends a note-on keeps room for its note-off, so a full buffer
//! drops new notes and never the end of one that sounds.

use crate::instruments::NoteEvent;
use crate::node::DspNode;
use daw_model::limits::MAX_INSTRUMENT_VOICES;

/// Events of one track in one quantum, between two effects.
pub const MAX_MIDI_EVENTS_PER_QUANTUM: usize = 128;

/// A note-on or note-off on its way through the MIDI effects of a track.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct MidiEvent {
    /// Samples into the quantum.
    pub offset: u8,
    pub kind: NoteEvent,
    /// Played by hand: it ends with its key, not with the song.
    pub live: bool,
}

impl MidiEvent {
    pub const EMPTY: Self = Self {
        offset: 0,
        kind: NoteEvent::Off { note_id: 0 },
        live: false,
    };

    pub fn note_id(&self) -> u32 {
        match self.kind {
            NoteEvent::On { note_id, .. } | NoteEvent::Off { note_id } => note_id,
        }
    }
}

/// Events in the order of their offsets. At one offset, note-offs come before the note-ons of
/// other notes.
#[derive(Clone, Debug)]
pub struct MidiEventBuf {
    events: [MidiEvent; MAX_MIDI_EVENTS_PER_QUANTUM],
    len: usize,
}

impl Default for MidiEventBuf {
    fn default() -> Self {
        Self::new()
    }
}

impl MidiEventBuf {
    pub const fn new() -> Self {
        Self {
            events: [MidiEvent::EMPTY; MAX_MIDI_EVENTS_PER_QUANTUM],
            len: 0,
        }
    }

    pub fn clear(&mut self) {
        self.len = 0;
    }

    pub fn as_slice(&self) -> &[MidiEvent] {
        &self.events[..self.len]
    }

    /// Whether a note-on fits, along with its own note-off and those of `owed` other notes.
    pub fn has_room_for_note(&self, owed: usize) -> bool {
        self.len + owed + 2 <= MAX_MIDI_EVENTS_PER_QUANTUM
    }

    /// Returns `false` and drops the event if the buffer is full.
    pub fn push(&mut self, event: MidiEvent) -> bool {
        if self.len == MAX_MIDI_EVENTS_PER_QUANTUM {
            return false;
        }
        let is_off = matches!(event.kind, NoteEvent::Off { .. });
        let goes_before = |other: &MidiEvent| {
            other.offset > event.offset
                || (other.offset == event.offset
                    && is_off
                    && matches!(other.kind, NoteEvent::On { note_id, .. } if note_id != event.note_id()))
        };
        let mut at = self.len;
        while at > 0 && goes_before(&self.events[at - 1]) {
            self.events[at] = self.events[at - 1];
            at -= 1;
        }
        self.events[at] = event;
        self.len += 1;
        true
    }
}

/// Which notes end at the start of a block, whatever their keys do.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct MidiCut {
    /// Notes of the song: it stopped, jumped or wrapped, or the track was muted.
    pub song: bool,
    /// Notes played by hand.
    pub live: bool,
    /// Notes that an effect holds although their key is up.
    pub latched: bool,
}

/// A stretch of one quantum in which song time does not jump.
#[derive(Copy, Clone, Debug)]
pub struct MidiBlock {
    pub offset: u8,
    /// `1..=128`.
    pub len: u8,
    pub bpm: f32,
    /// Where the block starts in quarter notes, while the song plays.
    pub beat: Option<f64>,
    pub beats_per_bar: f64,
    pub cut: MidiCut,
    /// Differs between plugins, and is the same in every render.
    pub seed: u64,
}

/// A MIDI effect. Its [`DspNode`] half takes the parameters; it never touches audio.
pub trait MidiEffectNode: DspNode {
    /// Turns the notes of one block into others. `out` is empty at the start.
    ///
    /// New notes take their ID from `next_note_id`. Every note-on in `out` must be followed by its
    /// note-off, now or in a later block.
    fn process_midi(
        &mut self,
        block: &MidiBlock,
        input: &[MidiEvent],
        out: &mut MidiEventBuf,
        next_note_id: &mut u32,
    );
}

/// The notes that the MIDI effects of one track have started in its instrument.
#[derive(Copy, Clone, Debug)]
pub struct DownstreamNoteTracker {
    ids: [u32; MAX_INSTRUMENT_VOICES],
    /// One bit per entry of `ids`.
    used: u64,
    live: u64,
}

const _: () = assert!(MAX_INSTRUMENT_VOICES == u64::BITS as usize);

impl DownstreamNoteTracker {
    pub const EMPTY: Self = Self {
        ids: [0; MAX_INSTRUMENT_VOICES],
        used: 0,
        live: 0,
    };

    pub fn len(&self) -> usize {
        self.used.count_ones() as usize
    }

    pub fn is_empty(&self) -> bool {
        self.used == 0
    }

    pub fn is_full(&self) -> bool {
        self.used == u64::MAX
    }

    fn entries(&self) -> impl Iterator<Item = usize> + '_ {
        (0..MAX_INSTRUMENT_VOICES).filter(|i| self.used & (1 << i) != 0)
    }

    /// Records a note that starts. The tracker must not be full.
    pub fn start(&mut self, note_id: u32, live: bool) {
        let free = self.used.trailing_ones() as usize;
        debug_assert!(free < MAX_INSTRUMENT_VOICES);
        if free < MAX_INSTRUMENT_VOICES {
            self.ids[free] = note_id;
            self.used |= 1 << free;
            self.live = (self.live & !(1 << free)) | (u64::from(live) << free);
        }
    }

    /// Whether the note sounded until now.
    pub fn end(&mut self, note_id: u32) -> bool {
        let found = self.entries().find(|&i| self.ids[i] == note_id);
        if let Some(i) = found {
            self.used &= !(1 << i);
        }
        found.is_some()
    }

    /// Takes out one note of those played by hand (`live`) or of the song (`song`).
    pub fn take(&mut self, song: bool, live: bool) -> Option<u32> {
        let wanted =
            self.used & ((if live { self.live } else { 0 }) | (if song { !self.live } else { 0 }));
        if wanted == 0 {
            return None;
        }
        let i = wanted.trailing_zeros() as usize;
        self.used &= !(1 << i);
        Some(self.ids[i])
    }

    pub fn oldest(&self) -> Option<u32> {
        self.entries().map(|i| self.ids[i]).min()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn on(offset: u8, note_id: u32) -> MidiEvent {
        MidiEvent {
            offset,
            kind: NoteEvent::On {
                note_id,
                pitch: 60,
                velocity: 100,
            },
            live: false,
        }
    }

    fn off(offset: u8, note_id: u32) -> MidiEvent {
        MidiEvent {
            offset,
            kind: NoteEvent::Off { note_id },
            live: false,
        }
    }

    #[test]
    fn events_are_ordered_and_a_note_never_ends_before_it_starts() {
        let mut buf = MidiEventBuf::new();
        for event in [on(9, 1), on(3, 2), off(9, 2), on(9, 3), off(9, 1)] {
            assert!(buf.push(event));
        }
        assert_eq!(
            buf.as_slice(),
            [on(3, 2), off(9, 2), on(9, 1), off(9, 1), on(9, 3)]
        );
    }

    #[test]
    fn a_full_buffer_drops_events() {
        let mut buf = MidiEventBuf::new();
        for i in 0..MAX_MIDI_EVENTS_PER_QUANTUM as u32 {
            assert!(buf.push(on(0, i)));
        }
        assert!(!buf.push(on(0, 999)));
        assert!(!buf.has_room_for_note(0));
        assert_eq!(buf.as_slice().len(), MAX_MIDI_EVENTS_PER_QUANTUM);
    }

    #[test]
    fn the_tracker_finds_notes_by_who_plays_them() {
        let mut tracker = DownstreamNoteTracker::EMPTY;
        for i in 0..64 {
            tracker.start(i, i % 2 == 0);
        }
        assert!(tracker.is_full());
        assert_eq!(tracker.oldest(), Some(0));
        assert!(tracker.end(0));
        assert!(!tracker.end(0));
        while let Some(id) = tracker.take(true, false) {
            assert_eq!(id % 2, 1);
        }
        assert_eq!(tracker.len(), 31);
        while tracker.take(false, true).is_some() {}
        assert!(tracker.is_empty());
    }
}
