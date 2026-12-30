//! What goes into an exported file: what the clips play, as audio export and playback have it.
//!
//! - Notes outside the window of their clip are left out, and one that crosses its end is cut.
//! - Muted clips are left out, and so are the takes that are not chosen, which are muted clips.
//! - A song leaves out tracks that mute or solo silences. A track or clip that is asked for by
//!   itself is always there, as with `Selected track` (PRD 0011 §3.2).

use crate::write::{Conductor, Note, Track, write};
use crate::{DRUM_CHANNEL, MidiError};
use daw_graph::{CompileOptions, CompiledGraph, compile_into};
use daw_model::plugins::URI_BUILTIN_DRUMS;
use daw_model::{
    Clip, ClipKind, EntityId, PluginCategory, SongState, TempoMap, TimelinePos, TrackKind,
    find_builtin,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", content = "value", rename_all = "snake_case")]
pub enum ExportScope {
    Song,
    /// From the start of the song.
    Track(EntityId),
    /// From the start of the clip.
    Clip(EntityId),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Exported {
    pub bytes: Vec<u8>,
    pub tracks: usize,
    pub notes: usize,
}

/// Whether the notes of a track go to a drum machine: its first active instrument decides.
pub fn plays_drums(state: &SongState, track_id: EntityId) -> bool {
    let instrument = state
        .plugins
        .iter()
        .filter(|(_, p)| {
            !p.deleted
                && p.track_id == track_id
                && find_builtin(&p.plugin_uri)
                    .is_some_and(|d| d.category == PluginCategory::Instrument)
        })
        .min_by_key(|(id, p)| (p.bypass, &p.slot_rank, **id));
    instrument.is_some_and(|(_, p)| p.plugin_uri == URI_BUILTIN_DRUMS)
}

/// The window of a note clip: where it starts in the song, how long it is, and what it skips.
struct Window {
    start_tick: u64,
    length_ticks: u64,
    offset_ticks: u64,
}

fn window(clip: &Clip, tempo: &TempoMap) -> Option<Window> {
    let ClipKind::Midi {
        length_ticks,
        offset_ticks,
    } = clip.kind
    else {
        return None;
    };
    let start_tick = match clip.start {
        TimelinePos::Ticks(tick) => tick,
        TimelinePos::Samples(sample) => tempo.sample_to_tick(sample),
    };
    Some(Window {
        start_tick,
        length_ticks,
        offset_ticks,
    })
}

/// The tracks that sound in a mix.
fn audible_tracks(state: &SongState) -> BTreeSet<EntityId> {
    let mut graph = CompiledGraph::new_boxed();
    compile_into(state, CompileOptions::default(), &mut graph);
    let tracks = graph.tracks.iter().take(graph.track_len as usize);
    tracks.filter(|t| t.audible).map(|t| t.track_id).collect()
}

pub fn export(state: &SongState, scope: ExportScope) -> Result<Exported, MidiError> {
    let tempo = TempoMap::from_events(&state.tempo_events);
    let is_live = |id: &EntityId| {
        let track = state.tracks.get(id);
        track.is_some_and(|t| !t.deleted && t.kind == TrackKind::Midi)
    };
    let (track_ids, only_clip): (Vec<EntityId>, Option<EntityId>) = match scope {
        ExportScope::Song => {
            let audible = audible_tracks(state);
            let mut ids: Vec<EntityId> = state.tracks.keys().copied().collect();
            ids.retain(|id| is_live(id) && audible.contains(id));
            ids.sort_by_key(|id| (&state.tracks[id].rank, *id));
            (ids, None)
        }
        ExportScope::Track(id) => (vec![id], None),
        ExportScope::Clip(id) => {
            let clip = state.clips.get(&id).filter(|c| !c.deleted);
            (
                vec![clip.ok_or(MidiError::NothingThere)?.track_id],
                Some(id),
            )
        }
    };

    let mut windows: BTreeMap<EntityId, (EntityId, Window)> = BTreeMap::new();
    for (&id, clip) in &state.clips {
        let is_wanted = match only_clip {
            Some(only) => id == only,
            None => !clip.mute,
        };
        if !clip.deleted
            && is_wanted
            && is_live(&clip.track_id)
            && let Some(window) = window(clip, &tempo)
        {
            windows.insert(id, (clip.track_id, window));
        }
    }
    // The tick of the song where the file starts.
    let origin = match only_clip {
        Some(id) => {
            windows
                .get(&id)
                .ok_or(MidiError::NothingThere)?
                .1
                .start_tick
        }
        None => 0,
    };

    let mut notes: BTreeMap<EntityId, Vec<Note>> = BTreeMap::new();
    for note in state.notes.values().filter(|n| !n.deleted) {
        let Some((track_id, window)) = windows.get(&note.clip_id) else {
            continue;
        };
        let into = u64::from(note.start_tick).checked_sub(window.offset_ticks);
        let Some(into) = into.filter(|&into| into < window.length_ticks) else {
            continue;
        };
        let end = (into + u64::from(note.length_ticks)).min(window.length_ticks);
        let start_tick = window.start_tick - origin;
        notes.entry(*track_id).or_default().push(Note {
            start_tick: start_tick + into,
            end_tick: start_tick + end,
            pitch: note.pitch,
            velocity: note.velocity,
        });
    }

    let mut tracks: Vec<Track<'_>> = Vec::new();
    // Every track has its own channel for as long as there are some.
    let mut melodic = (0..16).filter(|&c| c != DRUM_CHANNEL).cycle();
    for id in track_ids {
        let Some(mut notes) = notes.remove(&id) else {
            continue;
        };
        notes.sort_unstable();
        let ends = windows.values().filter(|(track_id, _)| *track_id == id);
        let end_tick = ends.map(|(_, w)| w.start_tick - origin + w.length_ticks);
        tracks.push(Track {
            name: match only_clip {
                Some(clip_id) => &state.clips[&clip_id].name,
                None => &state.tracks[&id].name,
            },
            channel: match plays_drums(state, id) {
                true => DRUM_CHANNEL,
                false => melodic.next().unwrap_or(0),
            },
            end_tick: end_tick.max().unwrap_or(0),
            notes,
        });
    }
    if tracks.is_empty() {
        return Err(MidiError::NothingThere);
    }

    let end_tick = tracks.iter().map(|t| t.end_tick).max().unwrap_or(0);
    // Ramps are written as the short steps that they play as.
    let mut tempos: Vec<(u64, u32)> = Vec::new();
    for segment in tempo.segments() {
        if segment.start_tick <= origin {
            tempos = vec![(0, segment.bpm_milli)];
        } else if segment.start_tick - origin < end_tick || only_clip.is_none() {
            tempos.push((segment.start_tick - origin, segment.bpm_milli));
        }
    }
    let conductor = Conductor {
        title: &state.meta.title,
        end_tick: tempos.last().map_or(end_tick, |t| t.0.max(end_tick)),
        tempos,
        time_signature: (state.meta.time_sig_num, state.meta.time_sig_den),
    };
    Ok(Exported {
        bytes: write(&conductor, &tracks),
        tracks: tracks.len(),
        notes: tracks.iter().map(|t| t.notes.len()).sum(),
    })
}
