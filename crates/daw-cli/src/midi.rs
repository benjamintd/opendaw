//! `daw import` of MIDI files, and `daw export-midi`. What a file becomes in a song, and what a
//! song becomes in a file, is up to `daw-midi`, as in the web app.

use crate::audio::bar_start_tick;
use crate::diff::{
    Write, new_clip_writes, new_note_write, new_plugin_writes, new_tempo_writes, new_track_writes,
};
use crate::error::{CliError, Result, truncate_chars};
use crate::fsio;
use crate::import::ImportAt;
use crate::output::{Output, counted, safe};
use crate::parse::{DEFAULT_TRACK_COLOR_RGB, find_track};
use crate::project;
use crate::sync::{check_label, push_locked};
use crate::workspace::{Workspace, require_root};
use daw_crdt::{
    CellKey, CellValue, MAX_WRITES_PER_GROUP, TableId, song_meta_field, tempo_event_field,
};
use daw_midi::{ExportScope, ImportPlan, ImportRequest, Instrument, MAX_FILE_BYTES, MidiError};
use daw_model::plugins::{URI_BUILTIN_DRUMS, URI_BUILTIN_SAMPLER, URI_BUILTIN_SYNTH};
use daw_model::{
    AutomationCurve, Clip, ClipKind, EntityId, FiniteF32, Note, PluginInstance, Rank, SongState,
    TempoEvent, TempoMap, TimelinePos, Track, TrackKind,
};
use serde_json::json;
use std::fs::File;
use std::io::Read;
use std::path::Path;

pub struct MidiImportArgs<'a> {
    pub file: &'a Path,
    /// For a file with one track of notes. New tracks if there is none.
    pub track: Option<&'a str>,
    pub at: ImportAt,
    /// `Some(label)` pushes right away.
    pub push: Option<&'a str>,
}

/// By its name, or else by how it starts.
pub fn is_midi(path: &Path) -> bool {
    let extension = path.extension().map(|e| e.to_ascii_lowercase());
    if extension.is_some_and(|e| e == "mid" || e == "midi") {
        return true;
    }
    let mut start = [0; 4];
    File::open(path).is_ok_and(|mut f| f.read_exact(&mut start).is_ok()) && &start == b"MThd"
}

fn midi_error(e: MidiError) -> CliError {
    CliError::invalid("midi", e.to_string())
}

fn instrument_uri(instrument: Instrument) -> &'static str {
    match instrument {
        Instrument::Synth => URI_BUILTIN_SYNTH,
        Instrument::Piano => URI_BUILTIN_SAMPLER,
        Instrument::Drums => URI_BUILTIN_DRUMS,
    }
}

/// Replaces the tempo of the song. The change at its start stays the same entity.
fn tempo_writes(v: &SongState, tempos: &[(u64, u32)], writes: &mut Vec<Write>) -> Result<()> {
    let first = v.tempo_events.iter().find(|(_, e)| e.tick == 0);
    let first = first.map(|(id, _)| *id);
    for &id in v.tempo_events.keys().filter(|id| Some(**id) != first) {
        let key = CellKey::new(TableId::TempoEvent, id, tempo_event_field::DELETED);
        writes.push((key, CellValue::Bool(true)));
    }
    for &(tick, bpm_milli) in tempos {
        let id = match first.filter(|_| tick == 0) {
            Some(id) => id,
            None => fsio::new_id()?,
        };
        let event = TempoEvent {
            tick,
            bpm_milli,
            curve: AutomationCurve::Step,
            deleted: false,
        };
        writes.extend(new_tempo_writes(id, &event));
    }
    Ok(())
}

/// A clip and its track.
type Placed = (EntityId, EntityId);

/// The writes of an import, and the clip and track of each part.
fn import_writes(v: &SongState, plan: &ImportPlan) -> Result<(Vec<Write>, Vec<Placed>)> {
    let mut writes = Vec::new();
    if let Some(tempos) = &plan.tempos {
        tempo_writes(v, tempos, &mut writes)?;
    }
    if let Some((num, den)) = plan.time_signature {
        let fields = [
            (song_meta_field::TIME_SIG_NUM, num),
            (song_meta_field::TIME_SIG_DEN, den),
        ];
        for (field, value) in fields {
            let key = CellKey::new(TableId::SongMeta, EntityId::NIL, field);
            writes.push((key, CellValue::U8(value)));
        }
    }
    let others = v.tracks.values().filter(|t| t.kind != TrackKind::Master);
    let mut last_rank = others.map(|t| t.rank.clone()).max();
    let mut placed = Vec::new();
    for part in &plan.parts {
        let track_id = match part.track_id {
            Some(id) => id,
            None => {
                let rank = match &last_rank {
                    Some(rank) => rank.after(),
                    None => Some(Rank::first()),
                };
                let rank = rank.ok_or_else(|| CliError::runtime("rank", "no room for a track"))?;
                last_rank = Some(rank.clone());
                let id = fsio::new_id()?;
                let track = Track {
                    name: part.name.clone(),
                    kind: TrackKind::Midi,
                    rank,
                    color_rgb: DEFAULT_TRACK_COLOR_RGB,
                    gain_db: FiniteF32::ZERO,
                    pan: FiniteF32::ZERO,
                    mute: false,
                    solo: false,
                    output_track_id: Some(v.meta.master_track_id),
                    deleted: false,
                    groove_mode: Default::default(),
                };
                writes.extend(new_track_writes(id, &track));
                let plugin = PluginInstance {
                    track_id: id,
                    slot_rank: Rank::first(),
                    plugin_uri: instrument_uri(part.instrument).to_string(),
                    bypass: false,
                    deleted: false,
                    sidechain_track_id: None,
                    sidechain_pre_fader: false,
                };
                writes.extend(new_plugin_writes(fsio::new_id()?, &plugin));
                id
            }
        };
        let clip_id = fsio::new_id()?;
        let clip = Clip {
            track_id,
            name: part.name.clone(),
            start: TimelinePos::Ticks(part.start_tick),
            mute: false,
            kind: ClipKind::Midi {
                length_ticks: part.length_ticks,
                offset_ticks: 0,
            },
            deleted: false,
        };
        writes.extend(new_clip_writes(clip_id, &clip));
        for n in &part.notes {
            let note = Note {
                clip_id,
                start_tick: n.start_tick,
                length_ticks: n.length_ticks,
                pitch: n.pitch,
                velocity: n.velocity,
                deleted: false,
            };
            writes.push(new_note_write(fsio::new_id()?, note));
        }
        placed.push((clip_id, track_id));
    }
    Ok((writes, placed))
}

pub fn import(start: &Path, args: &MidiImportArgs<'_>) -> Result<Output> {
    if let Some(label) = args.push {
        check_label(label)?;
    }
    let root = require_root(start)?;
    let _lock = Workspace::lock(&root, true)?;
    let mut ws = Workspace::load(&root)?;
    let edits = ws.plan()?;
    let view = project::view(&edits.desired);
    let track_id = match args.track {
        Some(name) => Some(find_track(name, &view.tracks)?),
        None => None,
    };
    if track_id.is_some_and(|id| view.tracks[&id].kind != TrackKind::Midi) {
        return Err(CliError::invalid(
            "not_an_instrument_track",
            "notes can only be placed on instrument tracks; leave out --track for a new one",
        ));
    }
    let at_tick = match args.at {
        ImportAt::Ticks(tick) => tick,
        ImportAt::Samples(sample) => {
            TempoMap::from_events(&view.tempo_events).sample_to_tick(sample)
        }
        ImportAt::Bar(bar) => bar_start_tick(&view.meta, bar)?,
        ImportAt::Pad(_) => {
            return Err(CliError::invalid(
                "usage",
                "a pad takes audio, not a MIDI file",
            ));
        }
    };
    let shown = args.file.display();
    let bytes = fsio::read_bounded(args.file, MAX_FILE_BYTES as u64)?;
    let bytes = bytes.ok_or_else(|| CliError::invalid("no_file", format!("no file {shown}")))?;
    let file = daw_midi::parse(&bytes).map_err(midi_error)?;
    let request = ImportRequest {
        track_id,
        at_tick,
        file_name: args
            .file
            .file_stem()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned(),
        take_tempo: true,
    };
    let plan = daw_midi::plan_import(&file, &view, &request).map_err(midi_error)?;
    if track_id.is_some() && plan.parts.len() > 1 {
        return Err(CliError::invalid(
            "several_tracks",
            format!(
                "the file has {} tracks with notes; leave out --track to get a new one for each",
                plan.parts.len()
            ),
        ));
    }
    let (writes, placed) = import_writes(&view, &plan)?;
    ws.apply_local_edit(&edits, &writes, None, MAX_WRITES_PER_GROUP)?;

    let clips: Vec<_> = plan
        .parts
        .iter()
        .zip(&placed)
        .map(|(part, (clip_id, track_id))| {
            json!({
                "clip_id": clip_id,
                "track_id": track_id,
                "new_track": part.track_id.is_none(),
                "name": part.name,
                "instrument": part.track_id.is_none().then_some(part.instrument),
                "notes": part.notes.len(),
            })
        })
        .collect();
    let mut data = json!({
        "clips": clips,
        "start_tick": at_tick,
        "notes": plan.note_count,
        "tempo_changes": plan.tempos.as_ref().map(Vec::len),
        "time_signature": plan.time_signature,
        "skipped_controllers": plan.skipped_controllers,
        "notes_without_pad": plan.notes_without_pad,
        "push": null,
    });
    let mut text = format!(
        "Imported {}: {} in {}",
        truncate_chars(&safe(&shown.to_string()), 200),
        counted(plan.note_count, "note"),
        counted(clips.len(), "clip"),
    );
    for (part, (clip_id, _)) in plan.parts.iter().zip(&placed) {
        let place = if part.track_id.is_none() {
            "new track"
        } else {
            "clip"
        };
        text.push_str(&format!("\n  {place} {:?} (clip {clip_id})", part.name));
    }
    if plan.tempos.is_some() || plan.time_signature.is_some() {
        text.push_str("\nThe song was empty, so it has the tempo and time signature of the file");
    }
    if plan.skipped_controllers {
        text.push_str("\nwarning: controllers and pitch bend are not imported");
    }
    if plan.notes_without_pad > 0 {
        let notes = counted(plan.notes_without_pad, "note");
        text.push_str(&format!(
            "\nwarning: {notes} for drums that the kit doesn't have"
        ));
    }
    if let Some(label) = args.push {
        let pushed = push_locked(&mut ws, label)?;
        text.push_str(&format!("\n{}", pushed.text));
        data["push"] = pushed.data;
    }
    Ok(Output::new(data, text))
}

/// Writes a clip, a track or the song to `out`. `source` is only for the output.
pub fn export(
    state: &SongState,
    track: Option<&str>,
    clip: Option<&str>,
    out: &Path,
    source: &str,
) -> Result<Output> {
    let view = project::view(state);
    let scope = match (track, clip) {
        (Some(name), _) => ExportScope::Track(find_track(name, &view.tracks)?),
        (_, Some(id)) => {
            let known = id.parse().ok().filter(|id| view.clips.contains_key(id));
            let unknown = || CliError::invalid("unknown_clip", format!("there is no clip {id:?}"));
            ExportScope::Clip(known.ok_or_else(unknown)?)
        }
        _ => ExportScope::Song,
    };
    let file = daw_midi::export(&view, scope).map_err(midi_error)?;
    fsio::atomic_write(out, &file.bytes)?;
    let data = json!({
        "source": source,
        "out": out.display().to_string(),
        "tracks": file.tracks,
        "notes": file.notes,
    });
    let text = format!(
        "Wrote {} on {} to {}",
        counted(file.notes, "note"),
        counted(file.tracks, "track"),
        safe(&out.display().to_string()),
    );
    Ok(Output::new(data, text))
}
