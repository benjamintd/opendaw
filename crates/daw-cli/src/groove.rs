//! `daw groove`, and how the TOML files write grooves (PRD 0020 §2.8).

use crate::diff::{Write, new_groove_writes, new_note_write};
use crate::error::{CliError, Result};
use crate::fsio;
use crate::output::{Output, counted, safe};
use crate::parse::find_track;
use crate::project;
use crate::sync::{check_label, push_locked};
use crate::workspace::{Workspace, require_root};
use daw_crdt::{CellKey, CellValue, MAX_WRITES_PER_GROUP, TableId, song_meta_field, track_field};
use daw_model::{
    ClipKind, ClipWindow, EntityId, Groove, GrooveMode, GrooveStep, Note, SongState, TempoMap,
    TimelinePos, TrackKind, effective_groove, factory_groove, factory_grooves, groove_clip_note,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::str::FromStr;

pub const INHERIT: &str = "inherit";
pub const NONE: &str = "none";

/// Grid divisions by their names in the TOML files.
const BASES: [(&str, u16); 6] = [
    ("1/32", 120),
    ("1/16t", 160),
    ("1/16", 240),
    ("1/8t", 320),
    ("1/8", 480),
    ("1/4", 960),
];

pub fn base_name(ticks: u16) -> &'static str {
    BASES
        .iter()
        .find(|(_, t)| *t == ticks)
        .map_or("?", |(name, _)| name)
}

pub fn parse_base(name: &str) -> Option<u16> {
    BASES
        .iter()
        .find(|(known, _)| known.eq_ignore_ascii_case(name))
        .map(|(_, ticks)| *ticks)
}

pub fn base_names() -> String {
    BASES.map(|(name, _)| format!("{name:?}")).join(", ")
}

/// Basis points as a percentage without needless zeros: `2_550` is `25.5`.
pub fn percent(bp: i32) -> String {
    let sign = if bp < 0 { "-" } else { "" };
    let (whole, part) = (bp.unsigned_abs() / 100, bp.unsigned_abs() % 100);
    let text = format!("{sign}{whole}.{part:02}");
    text.trim_end_matches('0').trim_end_matches('.').to_string()
}

/// The inverse of [`percent`], or `None` if the value has more than two decimals.
pub fn parse_percent(value: &toml::Value) -> Option<i32> {
    let bp = match value {
        toml::Value::Integer(i) => return i32::try_from(i.checked_mul(100)?).ok(),
        toml::Value::Float(f) => f * 100.0,
        _ => return None,
    };
    let rounded = bp.round();
    ((bp - rounded).abs() < 1e-6 && rounded.abs() < 1e9).then_some(rounded as i32)
}

pub fn parse_steps(value: &toml::Value) -> Option<Vec<GrooveStep>> {
    let step = |v: &toml::Value| match v.as_array()?.as_slice() {
        [tick, velocity] => Some(GrooveStep {
            tick_offset: tick.as_integer()?.try_into().ok()?,
            velocity_delta: velocity.as_integer()?.try_into().ok()?,
        }),
        _ => None,
    };
    value.as_array()?.iter().map(step).collect()
}

pub fn steps_toml(steps: &[GrooveStep]) -> String {
    let steps: Vec<String> = steps
        .iter()
        .map(|s| format!("[{}, {}]", s.tick_offset, s.velocity_delta))
        .collect();
    format!("[{}]", steps.join(", "))
}

/// How a file refers to a groove: by name if that finds it again, else by id.
pub fn reference(id: EntityId, grooves: &BTreeMap<EntityId, Groove>) -> String {
    let Some(groove) = grooves.get(&id) else {
        return format!("\"{id}\" # missing groove");
    };
    let name = project::toml_string(&groove.name);
    let is_word = groove.name == INHERIT || groove.name == NONE;
    let is_id = EntityId::from_str(&groove.name).is_ok();
    let alike = grooves.values().filter(|g| g.name == groove.name).count();
    if is_word || is_id || alike > 1 {
        format!("\"{id}\" # {name}")
    } else {
        name
    }
}

/// Finds a groove of the pool by UUID or unambiguous exact name.
pub fn find_groove(name_or_id: &str, grooves: &BTreeMap<EntityId, Groove>) -> Result<EntityId> {
    if let Ok(id) = EntityId::from_str(name_or_id)
        && grooves.contains_key(&id)
    {
        return Ok(id);
    }
    let matches: Vec<EntityId> = grooves
        .iter()
        .filter(|(_, g)| g.name == name_or_id)
        .map(|(id, _)| *id)
        .collect();
    match matches.as_slice() {
        [id] => Ok(*id),
        [] => {
            let hint = match factory_groove(name_or_id) {
                Some(f) => format!(
                    "; `daw groove apply {:?}` adds that factory groove",
                    f.groove.name
                ),
                None => String::new(),
            };
            Err(CliError::invalid(
                "groove_not_found",
                format!("no groove of the song is named or identified by {name_or_id:?}{hint}"),
            ))
        }
        many => {
            let ids: Vec<String> = many.iter().take(10).map(EntityId::to_string).collect();
            Err(CliError::invalid(
                "ambiguous_groove",
                format!(
                    "{} grooves are named {name_or_id:?}; use an id: {}",
                    many.len(),
                    ids.join(", ")
                ),
            )
            .with_details(json!({ "candidates": ids })))
        }
    }
}

/// A groove in the words of the TOML files.
pub fn describe(groove: &Groove) -> Value {
    let pct = |bp: i32| json!(f64::from(bp) / 100.0);
    let steps: Vec<_> = groove
        .steps
        .iter()
        .map(|s| json!([s.tick_offset, s.velocity_delta]))
        .collect();
    json!({
        "name": groove.name,
        "base": base_name(groove.base_ticks),
        "quantize_pct": pct(groove.quantize_bp.into()),
        "timing_pct": pct(groove.timing_bp.into()),
        "random_pct": pct(groove.random_bp.into()),
        "velocity_pct": pct(groove.velocity_bp.into()),
        "steps": steps,
    })
}

/// `inherit`, `none` or an id.
pub fn mode_json(mode: GrooveMode) -> Value {
    match mode {
        GrooveMode::Inherit => json!(INHERIT),
        GrooveMode::None => json!(NONE),
        GrooveMode::Custom(id) => json!(id),
    }
}

/// The song's groove settings and pool.
pub fn pool(song: &SongState) -> (Value, Vec<Value>) {
    let settings = json!({
        "default_groove_id": song.meta.default_groove_id,
        "amount_pct": f64::from(song.meta.groove_amount_bp) / 100.0,
    });
    let grooves = song.grooves.iter().map(|(id, groove)| {
        let mut row = describe(groove);
        row["id"] = json!(id);
        row
    });
    (settings, grooves.collect())
}

/// The factory grooves, and the song's pool if this is a workspace.
pub fn list(start: &Path) -> Result<Output> {
    let song = match require_root(start) {
        Ok(root) => {
            let _lock = Workspace::lock(&root, false)?;
            let ws = Workspace::load(&root)?;
            Some(project::view(&ws.plan()?.desired))
        }
        Err(e) if e.code == "not_a_workspace" => None,
        Err(e) => return Err(e),
    };
    let mut text = String::new();
    let mut data = json!({ "song": null });
    if let Some(song) = &song {
        let (settings, grooves) = pool(song);
        text.push_str(&format!(
            "This song, at {}%\n",
            percent(song.meta.groove_amount_bp.into())
        ));
        if song.grooves.is_empty() {
            text.push_str("  no grooves\n");
        }
        for (id, groove) in &song.grooves {
            let default = if song.meta.default_groove_id == Some(*id) {
                " (default)"
            } else {
                ""
            };
            text.push_str(&format!("  {}{default}  {id}\n", safe(&groove.name)));
        }
        data["song"] = json!({ "settings": settings, "grooves": grooves });
    }
    let mut last = "";
    let factory = factory_grooves();
    for f in &factory {
        if f.category != last {
            last = f.category;
            text.push_str(&format!("{last}\n"));
        }
        text.push_str(&format!("  {}\n", f.groove.name));
    }
    let rows: Vec<Value> = factory
        .iter()
        .map(|f| {
            let mut row = describe(&f.groove);
            row["category"] = json!(f.category);
            row
        })
        .collect();
    data["factory"] = json!(rows);
    Ok(Output::new(data, text))
}

/// Applies `writes` to the files, and pushes them if there is a label.
fn finish(
    ws: &mut Workspace,
    plan: &crate::diff::Plan,
    writes: &[Write],
    push: Option<&str>,
    mut data: Value,
    mut text: String,
) -> Result<Output> {
    let next = ws.apply_local_edit(plan, writes, None, MAX_WRITES_PER_GROUP)?;
    data["write_count"] = json!(next.writes.len());
    data["push"] = Value::Null;
    if let Some(label) = push {
        let pushed = push_locked(ws, label)?;
        text.push_str(&format!("\n{}", pushed.text));
        data["push"] = pushed.data;
    }
    Ok(Output::new(data, text))
}

fn midi_track(name: &str, song: &SongState) -> Result<EntityId> {
    let id = find_track(name, &song.tracks)?;
    if song.tracks[&id].kind != TrackKind::Midi {
        return Err(CliError::invalid(
            "not_a_midi_track",
            "only tracks of kind \"midi\" have a groove",
        ));
    }
    Ok(id)
}

fn mode_write(track_id: EntityId, mode: GrooveMode) -> Write {
    (
        CellKey::new(TableId::Track, track_id, track_field::GROOVE_MODE),
        CellValue::GrooveMode(mode),
    )
}

/// Chooses the groove of a track, or of the song without one. Copies a factory groove into the
/// song's pool unless the pool has a groove of that name.
pub fn apply(start: &Path, name: &str, track: Option<&str>, push: Option<&str>) -> Result<Output> {
    if let Some(label) = push {
        check_label(label)?;
    }
    let root = require_root(start)?;
    let _lock = Workspace::lock(&root, true)?;
    let mut ws = Workspace::load(&root)?;
    let plan = ws.plan()?;
    let song = project::view(&plan.desired);
    let track_id = track.map(|t| midi_track(t, &song)).transpose()?;

    let mut writes: Vec<Write> = Vec::new();
    let mut added = false;
    let mode = match name {
        NONE => GrooveMode::None,
        INHERIT if track_id.is_some() => GrooveMode::Inherit,
        INHERIT => {
            return Err(CliError::invalid(
                "usage",
                "only a track can inherit; use \"none\" for the project",
            ));
        }
        _ => GrooveMode::Custom(match find_groove(name, &song.grooves) {
            Ok(id) => id,
            Err(e) if e.code != "groove_not_found" => return Err(e),
            Err(_) => {
                let Some(factory) = factory_groove(name) else {
                    return Err(CliError::invalid(
                        "groove_not_found",
                        format!("no groove called {name:?}; see `daw groove list`"),
                    ));
                };
                // The name of the factory groove, whatever the case of the argument.
                match find_groove(&factory.groove.name, &song.grooves) {
                    Ok(id) => id,
                    Err(e) if e.code != "groove_not_found" => return Err(e),
                    Err(_) => {
                        let id = fsio::new_id()?;
                        writes.extend(new_groove_writes(id, &factory.groove));
                        added = true;
                        id
                    }
                }
            }
        }),
    };
    let groove_id = match mode {
        GrooveMode::Custom(id) => Some(id),
        _ => None,
    };
    let target = match track_id {
        Some(id) => {
            writes.push(mode_write(id, mode));
            safe(&song.tracks[&id].name)
        }
        None => {
            let field = song_meta_field::DEFAULT_GROOVE_ID;
            writes.push((
                CellKey::new(TableId::SongMeta, EntityId::NIL, field),
                CellValue::OptEntityId(groove_id),
            ));
            "the project".to_string()
        }
    };
    let data = json!({
        "groove": name,
        "groove_id": groove_id,
        "track_id": track_id,
        "added": added,
    });
    let text = format!("Set the groove of {target} to {}", safe(name));
    finish(&mut ws, &plan, &writes, push, data, text)
}

/// What `commit` writes: the notes of the track as they play, and no groove.
pub fn commit_writes(song: &SongState, track_id: EntityId) -> Option<Vec<Write>> {
    let track = song.tracks.get(&track_id)?;
    let groove = effective_groove(song, track)?;
    let tempo = TempoMap::from_events(&song.tempo_events);
    let mut writes = Vec::new();
    for (&note_id, note) in song.notes.iter().filter(|(_, n)| !n.deleted) {
        let Some(clip) = song.clips.get(&note.clip_id) else {
            continue;
        };
        let ClipKind::Midi {
            length_ticks,
            offset_ticks,
        } = clip.kind
        else {
            continue;
        };
        if clip.track_id != track_id || clip.deleted {
            continue;
        }
        let window = ClipWindow {
            start_tick: match clip.start {
                TimelinePos::Ticks(tick) => tick,
                TimelinePos::Samples(sample) => tempo.sample_to_tick(sample),
            },
            offset_ticks,
            length_ticks,
        };
        let amount = song.meta.groove_amount_bp;
        let Some((start_tick, velocity)) = groove_clip_note(groove, amount, note_id, note, window)
        else {
            continue;
        };
        let played = Note {
            start_tick,
            velocity,
            ..*note
        };
        if played != *note {
            writes.push(new_note_write(note_id, played));
        }
    }
    writes.push(mode_write(track_id, GrooveMode::None));
    Some(writes)
}

/// Writes the groove of a track into its notes, which then play the same without it.
pub fn commit(start: &Path, track: &str, push: Option<&str>) -> Result<Output> {
    if let Some(label) = push {
        check_label(label)?;
    }
    let root = require_root(start)?;
    let _lock = Workspace::lock(&root, true)?;
    let mut ws = Workspace::load(&root)?;
    let plan = ws.plan()?;
    let song = project::view(&plan.desired);
    let track_id = midi_track(track, &song)?;
    let name = safe(&song.tracks[&track_id].name);
    let Some(writes) = commit_writes(&song, track_id) else {
        return Err(CliError::invalid(
            "no_groove",
            format!("{name} has no groove to commit"),
        ));
    };
    let notes = writes.len() - 1;
    let data = json!({ "track_id": track_id, "notes_changed": notes });
    let text = format!(
        "Committed the groove of {name}: {} changed",
        counted(notes, "note")
    );
    finish(&mut ws, &plan, &writes, push, data, text)
}
