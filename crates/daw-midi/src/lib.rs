//! Standard MIDI Files in and out (ADR 0009 §2.10), shared by `daw` and the web app.
//!
//! [`parse`] reads untrusted bytes, [`plan_import`] fits what it found into a song without
//! changing it, and [`export`] writes a clip, a track or the whole song.

mod export;
mod import;
mod read;
mod write;

pub use export::{ExportScope, Exported, export, plays_drums};
pub use import::{ImportPart, ImportPlan, ImportRequest, Instrument, PlannedNote, plan_import};
pub use read::{FileNote, FileTempo, FileTimeSignature, FileTrack, MidiFile, parse};

use daw_model::limits::{MAX_CLIPS, MAX_NOTES, MAX_NOTES_PER_CLIP, MAX_TRACKS};
use std::fmt;

/// Largest file that is read. A song full of notes takes far less; the rest is controllers.
pub const MAX_FILE_BYTES: usize = 4 * 1024 * 1024;

/// The channel that General MIDI keeps for drums: 10, counted from 0.
pub const DRUM_CHANNEL: u8 = 9;

/// Shown to users as it is, so every message is short.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum MidiError {
    TooLarge,
    NotMidi,
    /// Says what is wrong.
    Damaged(&'static str),
    SmpteDivision,
    Format(u16),
    NoNotes,
    TooManyNotes,
    TooManyNotesInClip,
    TooManyTracks,
    TooManyClips,
    TooLong,
    /// The clip or track to export is gone, or holds something else than notes.
    NothingThere,
}

impl fmt::Display for MidiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooLarge => write!(f, "MIDI file is over {} MB", MAX_FILE_BYTES >> 20),
            Self::NotMidi => write!(f, "Not a MIDI file"),
            Self::Damaged(what) => write!(f, "Damaged MIDI file: {what}"),
            Self::SmpteDivision => write!(f, "MIDI files in SMPTE time aren't supported"),
            Self::Format(n) => write!(f, "MIDI file format {n} isn't supported"),
            Self::NoNotes => write!(f, "No notes in it"),
            Self::TooManyNotes => write!(f, "Too many notes: {MAX_NOTES} per song"),
            Self::TooManyNotesInClip => write!(f, "Too many notes: {MAX_NOTES_PER_CLIP} per clip"),
            Self::TooManyTracks => write!(f, "Too many tracks: {MAX_TRACKS} per song"),
            Self::TooManyClips => write!(f, "Too many clips: {MAX_CLIPS} per song"),
            Self::TooLong => write!(f, "MIDI file goes past the longest song"),
            Self::NothingThere => write!(f, "No notes to export there"),
        }
    }
}

impl std::error::Error for MidiError {}
