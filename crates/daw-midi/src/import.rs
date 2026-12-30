//! Fits a parsed file into a song: which tracks and clips it becomes. Changes nothing itself.

use crate::read::{FileNote, FileTempo, MidiFile};
use crate::{DRUM_CHANNEL, MidiError};
use daw_model::limits::{
    MAX_BPM_MILLI, MAX_CLIPS, MAX_NAME_BYTES, MAX_NOTES, MAX_NOTES_PER_CLIP, MAX_SAMPLER_INSTANCES,
    MAX_SONG_SAMPLES, MAX_SONG_TICKS, MAX_SYNTH_INSTANCES, MAX_TEMPO_EVENTS, MAX_TIME_SIG_NUM,
    MAX_TRACKS, MIN_BPM_MILLI, MIN_TIME_SIG_NUM, PPQ, VALID_TIME_SIG_DENS,
};
use daw_model::plugins::{URI_BUILTIN_SAMPLER, URI_BUILTIN_SYNTH, drum_pad};
use daw_model::{AutomationCurve, EntityId, SongState, TempoEvent, TempoMap, TrackKind};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

const DEFAULT_BPM_MILLI: u32 = 120_000;

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct ImportRequest {
    /// Gets the notes, if it is a MIDI track and the file has only one with notes.
    pub track_id: Option<EntityId>,
    /// Where the start of the file goes.
    pub at_tick: u64,
    /// Without its extension; for what has no name in the file.
    pub file_name: String,
    /// Takes tempo and time signature from the file, if the song has no clips.
    pub take_tempo: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ImportPlan {
    /// Tick and tempo of every change, which replace those of the song. The first is at 0.
    pub tempos: Option<Vec<(u64, u32)>>,
    pub time_signature: Option<(u8, u8)>,
    pub parts: Vec<ImportPart>,
    pub note_count: usize,
    /// The file has controllers, pitch bend or pressure, which are left out.
    pub skipped_controllers: bool,
    /// Notes for drum sounds that the drum machine does not have. They are silent.
    pub notes_without_pad: usize,
}

/// A clip, and the track it goes on.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ImportPart {
    /// `None` for a new track with an `instrument`.
    pub track_id: Option<EntityId>,
    pub instrument: Instrument,
    pub name: String,
    pub start_tick: u64,
    pub length_ticks: u64,
    pub notes: Vec<PlannedNote>,
}

#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Instrument {
    Synth,
    Piano,
    Drums,
}

/// In ticks from the start of the clip.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PlannedNote {
    pub start_tick: u32,
    pub length_ticks: u32,
    pub pitch: u8,
    pub velocity: u8,
}

/// Notes of the file that go on one track.
struct Group {
    name: String,
    is_drums: bool,
    end_tick: u64,
    notes: Vec<FileNote>,
}

/// One group per track with notes. A format 0 file has everything on one track, so there it is one
/// per channel. Drums are always apart.
fn groups(file: &MidiFile, file_name: &str) -> Vec<Group> {
    let mut groups = Vec::new();
    let with_notes = file.tracks.iter().filter(|t| !t.notes.is_empty()).count();
    let mut number = 0;
    for track in file.tracks.iter().filter(|t| !t.notes.is_empty()) {
        number += 1;
        let mut parts: BTreeMap<Option<u8>, Vec<FileNote>> = BTreeMap::new();
        for note in &track.notes {
            let is_apart = file.format == 0 || note.channel == DRUM_CHANNEL;
            let key = is_apart.then_some(note.channel);
            parts.entry(key).or_default().push(*note);
        }
        let base = match &track.name {
            Some(name) => name.clone(),
            None if with_notes > 1 => format!("{file_name} {number}"),
            None => file_name.to_string(),
        };
        let is_split = parts.len() > 1;
        for (channel, notes) in parts {
            let is_drums = channel == Some(DRUM_CHANNEL);
            let suffix = match channel {
                _ if !is_split => String::new(),
                Some(DRUM_CHANNEL) => " drums".to_string(),
                Some(channel) => format!(" ch {}", channel + 1),
                None => String::new(),
            };
            groups.push(Group {
                name: named(&base, &suffix),
                is_drums,
                end_tick: track.end_tick,
                notes,
            });
        }
    }
    groups
}

/// `base` cut so that all of `suffix` fits the limit of a name.
fn named(base: &str, suffix: &str) -> String {
    let clean: String = base.chars().filter(|c| !c.is_control()).collect();
    let clean = clean.trim();
    let clean = if clean.is_empty() { "MIDI" } else { clean };
    let room = MAX_NAME_BYTES - suffix.len();
    let end = (0..=room.min(clean.len()))
        .rev()
        .find(|&i| clean.is_char_boundary(i))
        .unwrap_or(0);
    format!("{}{suffix}", clean[..end].trim_end())
}

/// The tempo changes of a file that starts at `at_tick`, ready for the song.
fn tempos(file: &[FileTempo], at_tick: u64) -> Option<Vec<(u64, u32)>> {
    if file.is_empty() {
        return None;
    }
    // Before its first tempo, a file plays at 120.
    let mut by_tick = BTreeMap::from([(0, DEFAULT_BPM_MILLI)]);
    for t in file {
        let us = u64::from(t.us_per_quarter.max(1));
        let bpm_milli = (60_000_000_000 + us / 2) / us;
        let bpm_milli = bpm_milli.clamp(MIN_BPM_MILLI.into(), MAX_BPM_MILLI.into()) as u32;
        // What is before the file plays at its first tempo.
        let tick = match t.tick {
            0 => 0,
            tick => tick.saturating_add(at_tick),
        };
        if tick <= MAX_SONG_TICKS {
            by_tick.insert(tick, bpm_milli);
        }
    }
    let mut changes: Vec<(u64, u32)> = by_tick.into_iter().collect();
    changes.dedup_by_key(|(_, bpm_milli)| *bpm_milli);
    changes.truncate(MAX_TEMPO_EVENTS);
    Some(changes)
}

fn tempo_map(changes: &[(u64, u32)]) -> TempoMap {
    let event = |(i, &(tick, bpm_milli)): (usize, &(u64, u32))| {
        let mut id = [0; 16];
        id[8..].copy_from_slice(&(i as u64 + 1).to_be_bytes());
        let event = TempoEvent {
            tick,
            bpm_milli,
            curve: AutomationCurve::Step,
            deleted: false,
        };
        (EntityId(id), event)
    };
    TempoMap::from_events(&changes.iter().enumerate().map(event).collect())
}

pub fn plan_import(
    file: &MidiFile,
    song: &SongState,
    request: &ImportRequest,
) -> Result<ImportPlan, MidiError> {
    let groups = groups(file, &request.file_name);
    if groups.is_empty() {
        return Err(MidiError::NoNotes);
    }
    let is_live = |id: &EntityId| song.tracks.get(id).is_some_and(|t| !t.deleted);
    let clips: BTreeSet<EntityId> = song
        .clips
        .iter()
        .filter(|(_, c)| !c.deleted && is_live(&c.track_id))
        .map(|(id, _)| *id)
        .collect();

    let onto = request
        .track_id
        .filter(|id| groups.len() == 1 && is_live(id) && song.tracks[id].kind == TrackKind::Midi);
    let track_count = song.tracks.values().filter(|t| !t.deleted).count();
    if onto.is_none() && track_count + groups.len() > MAX_TRACKS {
        return Err(MidiError::TooManyTracks);
    }
    if clips.len() + groups.len() > MAX_CLIPS {
        return Err(MidiError::TooManyClips);
    }
    if groups.iter().any(|g| g.notes.len() > MAX_NOTES_PER_CLIP) {
        return Err(MidiError::TooManyNotesInClip);
    }
    let note_count = groups.iter().map(|g| g.notes.len()).sum::<usize>();
    let live_notes = song.notes.values();
    let live_notes = live_notes.filter(|n| !n.deleted && clips.contains(&n.clip_id));
    if live_notes.count() + note_count > MAX_NOTES {
        return Err(MidiError::TooManyNotes);
    }

    let takes_tempo = request.take_tempo && clips.is_empty();
    let tempos = takes_tempo
        .then(|| tempos(&file.tempos, request.at_tick))
        .flatten();
    let time_signature = file
        .time_signatures
        .first()
        .filter(|_| takes_tempo)
        .and_then(|t| Some((t.num, t.den?)))
        .filter(|(num, den)| {
            (MIN_TIME_SIG_NUM..=MAX_TIME_SIG_NUM).contains(num) && VALID_TIME_SIG_DENS.contains(den)
        });

    // A clip ends where its track in the file does, on a beat.
    let (_, den) = time_signature.unwrap_or((0, song.meta.time_sig_den));
    let beat = u64::from(PPQ) * 4 / u64::from(den.max(1));
    let room = MAX_SONG_TICKS.saturating_sub(request.at_tick);
    let map = match &tempos {
        Some(changes) => tempo_map(changes),
        None => TempoMap::from_events(&song.tempo_events),
    };
    let active = |uri: &str| {
        let plugins = song.plugins.values();
        plugins
            .filter(|p| !p.deleted && !p.bypass && p.plugin_uri == uri && is_live(&p.track_id))
            .count()
    };
    let mut synths_left = MAX_SYNTH_INSTANCES.saturating_sub(active(URI_BUILTIN_SYNTH));
    let mut pianos_left = MAX_SAMPLER_INSTANCES.saturating_sub(active(URI_BUILTIN_SAMPLER));
    let pads = drum_pad::FIRST_PITCH..drum_pad::FIRST_PITCH + drum_pad::COUNT as u8;
    let mut notes_without_pad = 0;
    let mut parts = Vec::with_capacity(groups.len());
    for group in groups {
        let notes_end = group.notes.iter().map(|n| n.end_tick).max().unwrap_or(0);
        let past_end = |tick| {
            let sample = map.tick_to_sample(tick);
            !sample.is_ok_and(|s| s <= MAX_SONG_SAMPLES)
        };
        if notes_end > room || past_end(request.at_tick + notes_end) {
            return Err(MidiError::TooLong);
        }
        let mut end = group.end_tick.max(notes_end).div_ceil(beat) * beat;
        if end > room || past_end(request.at_tick + end) {
            end = notes_end;
        }
        let instrument = if group.is_drums {
            Instrument::Drums
        } else if synths_left > 0 || pianos_left == 0 {
            synths_left = synths_left.saturating_sub(1);
            Instrument::Synth
        } else {
            pianos_left -= 1;
            Instrument::Piano
        };
        if onto.is_none() && group.is_drums {
            let without = group.notes.iter().filter(|n| !pads.contains(&n.pitch));
            notes_without_pad += without.count();
        }
        // Ticks fit in 32 bits, as they are within `MAX_SONG_TICKS`.
        let notes = group.notes.iter().map(|n| PlannedNote {
            start_tick: n.start_tick as u32,
            length_ticks: (n.end_tick - n.start_tick) as u32,
            pitch: n.pitch,
            velocity: n.velocity,
        });
        parts.push(ImportPart {
            track_id: onto,
            instrument,
            name: group.name,
            start_tick: request.at_tick,
            length_ticks: end,
            notes: notes.collect(),
        });
    }
    Ok(ImportPlan {
        tempos,
        time_signature,
        parts,
        note_count,
        skipped_controllers: file.has_controllers,
        notes_without_pad,
    })
}
