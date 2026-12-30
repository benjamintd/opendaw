//! Workspace-wide minimal cell diff against the base `CrdtStore` (ADR 0005 §2.2.3).

use crate::audio::{self, DiagnosticView};
use crate::error::{CliError, Result};
use crate::fsio;
use crate::output::safe;
use crate::parse::{Parsed, parse_workspace};
use crate::project::{self, Files};
use daw_crdt::{
    CLIP_KIND_AUDIO_TAG, CLIP_KIND_MIDI_TAG, CellEntry, CellKey, CellValue, CrdtStore, Hlc,
    MAX_SAFE_JS_INT, TableId, automation_field as af, clip_field as cf, groove_field as gf, marker_field as mkf,
    materialize, note_field, plugin_field as pf, route_field as rf, song_meta_field as mf,
    tempo_event_field as ef, track_field as tf,
};
use daw_model::drum_kit::{
    DRUM_PADS, MAX_PAD_SAMPLE_FRAMES, MAX_PAD_SAMPLES_BYTES, pad_sample_bytes,
};
use daw_model::limits::{
    MAX_AUTOMATION_POINTS, MAX_CLIPS, MAX_GROOVES, MAX_MARKERS, MAX_NOTES, MAX_NOTES_PER_CLIP, MAX_PAN,
    MAX_PARAMS_PER_PLUGIN, MAX_PLUGINS_PER_TRACK, MAX_ROUTE_GAIN_DB, MAX_ROUTES, MAX_TEMPO_EVENTS,
    MAX_TRACK_GAIN_DB, MAX_TRACKS, MIN_PAN, MIN_ROUTE_GAIN_DB, MIN_TRACK_GAIN_DB,
};
use daw_model::plugins::URI_BUILTIN_DRUMS;
use daw_model::{
    ActorId, AssetHash, AudioAsset, AutomationPoint, AutomationTarget, Clip, ClipKind, EntityId,
    Groove, Marker, Note, PluginInstance, Route, SongMeta, SongState, TempoEvent, Track, TrackKind,
    ValidationError, find_builtin, validate_automation_point, validate_clip, validate_groove, validate_marker,
    validate_note, validate_plugin_instance, validate_route, validate_song_meta,
    validate_tempo_event, validate_track,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub type Write = (CellKey, CellValue);

pub const PAD_SAMPLE_TOO_LONG: &str = "a sample on a pad can be 4 seconds at most";

/// At most this many validation problems are listed in one error.
const MAX_REPORTED: usize = 20;

// Every `*_fields` list is ordered by field id and complete, so a new entity can write it whole.
// Ids are the positions in the list, except for clips, whose fields depend on the kind.

fn meta_fields(m: &SongMeta) -> Vec<CellValue> {
    vec![
        CellValue::Str(m.title.clone()),
        CellValue::U32(m.sample_rate_hz),
        CellValue::U32(m.ppq),
        CellValue::U8(m.time_sig_num),
        CellValue::U8(m.time_sig_den),
        CellValue::EntityId(m.master_track_id),
        CellValue::OptEntityId(m.default_groove_id),
        CellValue::U32(m.groove_amount_bp.into()),
    ]
}

fn tempo_fields(e: &TempoEvent) -> Vec<CellValue> {
    vec![
        CellValue::U64(e.tick),
        CellValue::U32(e.bpm_milli),
        CellValue::Bool(e.deleted),
        CellValue::EnumTag(e.curve as u8),
    ]
}

fn marker_fields(m: &Marker) -> Vec<CellValue> {
    vec![
        CellValue::U64(m.tick),
        CellValue::Str(m.name.clone()),
        CellValue::U32(m.color_rgb),
        CellValue::Bool(m.deleted),
    ]
}

fn groove_fields(g: &Groove) -> Vec<CellValue> {
    vec![
        CellValue::Str(g.name.clone()),
        CellValue::U32(g.base_ticks.into()),
        CellValue::GrooveSteps(g.steps.clone()),
        CellValue::U32(g.quantize_bp.into()),
        CellValue::U32(g.timing_bp.into()),
        CellValue::U32(g.random_bp.into()),
        CellValue::I32(g.velocity_bp.into()),
        CellValue::Bool(g.deleted),
    ]
}

fn track_fields(t: &Track) -> Vec<CellValue> {
    vec![
        CellValue::Str(t.name.clone()),
        CellValue::EnumTag(t.kind as u8),
        CellValue::Rank(t.rank.clone()),
        CellValue::U32(t.color_rgb),
        CellValue::FiniteF32(t.gain_db),
        CellValue::FiniteF32(t.pan),
        CellValue::Bool(t.mute),
        CellValue::Bool(t.solo),
        CellValue::OptEntityId(t.output_track_id),
        CellValue::Bool(t.deleted),
        CellValue::GrooveMode(t.groove_mode),
    ]
}

fn clip_fields(c: &Clip) -> Vec<(u32, CellValue)> {
    let kind_tag = match c.kind {
        ClipKind::Audio { .. } => CLIP_KIND_AUDIO_TAG,
        ClipKind::Midi { .. } => CLIP_KIND_MIDI_TAG,
    };
    let mut fields = vec![
        (cf::TRACK_ID, CellValue::EntityId(c.track_id)),
        (cf::NAME, CellValue::Str(c.name.clone())),
        (cf::START, CellValue::TimelinePos(c.start)),
        (cf::MUTE, CellValue::Bool(c.mute)),
        (cf::KIND_TAG, CellValue::EnumTag(kind_tag)),
    ];
    match &c.kind {
        ClipKind::Audio {
            asset_hash,
            asset_offset_samples,
            length_samples,
            gain_db,
            fade_in_samples,
            fade_out_samples,
        } => fields.extend([
            (cf::ASSET_HASH, CellValue::AssetHash(*asset_hash)),
            (
                cf::ASSET_OFFSET_SAMPLES,
                CellValue::U64(*asset_offset_samples),
            ),
            (cf::LENGTH_SAMPLES, CellValue::U64(*length_samples)),
            (cf::GAIN_DB, CellValue::FiniteF32(*gain_db)),
            (cf::FADE_IN_SAMPLES, CellValue::U32(*fade_in_samples)),
            (cf::FADE_OUT_SAMPLES, CellValue::U32(*fade_out_samples)),
            (cf::DELETED, CellValue::Bool(c.deleted)),
        ]),
        ClipKind::Midi {
            length_ticks,
            offset_ticks,
        } => fields.extend([
            (cf::DELETED, CellValue::Bool(c.deleted)),
            (cf::LENGTH_TICKS, CellValue::U64(*length_ticks)),
            (cf::OFFSET_TICKS, CellValue::U64(*offset_ticks)),
        ]),
    }
    fields
}

fn numbered<T>(fields: impl Fn(&T) -> Vec<CellValue>) -> impl Fn(&T) -> Vec<(u32, CellValue)> {
    move |entity| (0..).zip(fields(entity)).collect()
}

fn plugin_fields(p: &PluginInstance) -> Vec<CellValue> {
    vec![
        CellValue::EntityId(p.track_id),
        CellValue::Rank(p.slot_rank.clone()),
        CellValue::Str(p.plugin_uri.clone()),
        CellValue::Bool(p.bypass),
        CellValue::Bool(p.deleted),
        CellValue::OptEntityId(p.sidechain_track_id),
        CellValue::Bool(p.sidechain_pre_fader),
    ]
}

fn automation_fields(a: &AutomationPoint) -> Vec<CellValue> {
    vec![
        CellValue::AutomationTarget(a.target),
        CellValue::U64(a.tick),
        CellValue::FiniteF32(a.value),
        CellValue::EnumTag(a.curve as u8),
        CellValue::Bool(a.deleted),
    ]
}

fn route_fields(r: &Route) -> Vec<CellValue> {
    vec![
        CellValue::EntityId(r.src_track_id),
        CellValue::EntityId(r.dst_track_id),
        CellValue::FiniteF32(r.gain_db),
        CellValue::Bool(r.pre_fader),
        CellValue::Bool(r.mute),
        CellValue::Bool(r.deleted),
    ]
}

/// All cells of a brand-new track.
pub fn new_track_writes(id: EntityId, track: &Track) -> Vec<Write> {
    numbered(track_fields)(track)
        .into_iter()
        .map(|(field, value)| (CellKey::new(TableId::Track, id, field), value))
        .collect()
}

/// All cells of a tempo change, new or not.
pub fn new_tempo_writes(id: EntityId, event: &TempoEvent) -> Vec<Write> {
    numbered(tempo_fields)(event)
        .into_iter()
        .map(|(field, value)| (CellKey::new(TableId::TempoEvent, id, field), value))
        .collect()
}

/// All cells of a brand-new clip.
pub fn new_clip_writes(id: EntityId, clip: &Clip) -> Vec<Write> {
    clip_fields(clip)
        .into_iter()
        .map(|(field, value)| (CellKey::new(TableId::Clip, id, field), value))
        .collect()
}

/// All cells of a brand-new plugin.
pub fn new_plugin_writes(id: EntityId, plugin: &PluginInstance) -> Vec<Write> {
    (0..)
        .zip(plugin_fields(plugin))
        .map(|(field, value)| (CellKey::new(TableId::Plugin, id, field), value))
        .collect()
}

/// All cells of a brand-new groove.
pub fn new_groove_writes(id: EntityId, groove: &Groove) -> Vec<Write> {
    (0..)
        .zip(groove_fields(groove))
        .map(|(field, value)| (CellKey::new(TableId::Groove, id, field), value))
        .collect()
}

/// The cell of a note, new or not.
pub fn new_note_write(id: EntityId, note: Note) -> Write {
    let key = CellKey::new(TableId::Note, id, note_field::NOTE);
    (key, CellValue::Note(note))
}

/// All cells of a brand-new automation point.
pub fn new_point_writes(id: EntityId, point: &AutomationPoint) -> Vec<Write> {
    (0..)
        .zip(automation_fields(point))
        .map(|(field, value)| (CellKey::new(TableId::Automation, id, field), value))
        .collect()
}

fn diff_table<T>(
    writes: &mut Vec<Write>,
    table: TableId,
    base_all: &BTreeMap<EntityId, T>,
    base_view: &BTreeMap<EntityId, T>,
    wanted: &BTreeMap<EntityId, T>,
    fields: impl Fn(&T) -> Vec<(u32, CellValue)>,
) {
    for (&id, entity) in wanted {
        let old = base_all.get(&id).map(&fields);
        for field in fields(entity) {
            if old.as_ref().is_none_or(|old| !old.contains(&field)) {
                writes.push((CellKey::new(table, id, field.0), field.1));
            }
        }
    }
    let deleted = table.deleted_field_id();
    for id in base_view.keys().filter(|id| !wanted.contains_key(id)) {
        if let Some(field) = deleted {
            writes.push((CellKey::new(table, *id, field), CellValue::Bool(true)));
        }
    }
}

/// Minimal cell writes turning `base` into `wanted`. `base_view` is `project::view(base)`.
pub fn diff(base: &SongState, base_view: &SongState, wanted: &SongState) -> Vec<Write> {
    let mut w = Vec::new();
    let new_meta = meta_fields(&wanted.meta);
    for (i, old) in meta_fields(&base.meta).into_iter().enumerate() {
        if old != new_meta[i] {
            let key = CellKey::new(TableId::SongMeta, EntityId::NIL, i as u32);
            w.push((key, new_meta[i].clone()));
        }
    }
    diff_table(
        &mut w,
        TableId::TempoEvent,
        &base.tempo_events,
        &base_view.tempo_events,
        &wanted.tempo_events,
        numbered(tempo_fields),
    );
    diff_table(
        &mut w,
        TableId::Marker,
        &base.markers,
        &base_view.markers,
        &wanted.markers,
        numbered(marker_fields),
    );
    diff_table(
        &mut w,
        TableId::Groove,
        &base.grooves,
        &base_view.grooves,
        &wanted.grooves,
        numbered(groove_fields),
    );
    diff_table(
        &mut w,
        TableId::Track,
        &base.tracks,
        &base_view.tracks,
        &wanted.tracks,
        numbered(track_fields),
    );
    diff_table(
        &mut w,
        TableId::Clip,
        &base.clips,
        &base_view.clips,
        &wanted.clips,
        clip_fields,
    );
    for (&id, note) in &wanted.notes {
        if base.notes.get(&id) != Some(note) {
            w.push(new_note_write(id, *note));
        }
    }
    for (&id, note) in &base_view.notes {
        // The notes of a deleted clip go with it, without a write each.
        let clip_stays = wanted
            .clips
            .get(&note.clip_id)
            .is_some_and(|c| matches!(c.kind, ClipKind::Midi { .. }));
        if clip_stays && !wanted.notes.contains_key(&id) {
            w.push(new_note_write(
                id,
                Note {
                    deleted: true,
                    ..*note
                },
            ));
        }
    }
    diff_table(
        &mut w,
        TableId::Plugin,
        &base.plugins,
        &base_view.plugins,
        &wanted.plugins,
        numbered(plugin_fields),
    );
    // A new plugin without a sidechain and a new track that inherits its groove leave those fields
    // out, as do all clients.
    w.retain(|(key, value)| {
        let id = &key.entity_id;
        let is_new = match key.table {
            TableId::Plugin => !base.plugins.contains_key(id),
            TableId::Track => !base.tracks.contains_key(id),
            _ => false,
        };
        !is_new || key.table.optional_default(key.field_id).as_ref() != Some(value)
    });
    for (&(plugin, param), &value) in &wanted.plugin_params {
        if base.plugin_params.get(&(plugin, param)) != Some(&value) {
            let key = CellKey::new(TableId::PluginParam, plugin, param);
            w.push((key, CellValue::FiniteF32(value)));
        }
    }
    for &(plugin, param) in base.plugin_params.keys() {
        if wanted.plugins.contains_key(&plugin)
            && !wanted.plugin_params.contains_key(&(plugin, param))
        {
            let key = CellKey::new(TableId::PluginParam, plugin, param);
            w.push((key, CellValue::Unset));
        }
    }
    let pad_cell = |(plugin, pad)| CellKey::new(TableId::PadSample, plugin, pad);
    for (&at, hash) in &wanted.pad_samples {
        if base.pad_samples.get(&at) != Some(hash) {
            w.push((pad_cell(at), CellValue::AssetHash(*hash)));
        }
    }
    for &at in base.pad_samples.keys() {
        if wanted.plugins.contains_key(&at.0) && !wanted.pad_samples.contains_key(&at) {
            w.push((pad_cell(at), CellValue::Unset));
        }
    }
    diff_table(
        &mut w,
        TableId::Automation,
        &base.automation_points,
        &base_view.automation_points,
        &wanted.automation_points,
        numbered(automation_fields),
    );
    diff_table(
        &mut w,
        TableId::Route,
        &base.routes,
        &base_view.routes,
        &wanted.routes,
        numbered(route_fields),
    );
    w
}

/// Overwrites cells unconditionally: speculative local edits always win over the base.
pub fn apply_speculative(store: &mut CrdtStore, writes: &[Write]) {
    let hlc = Hlc::new(MAX_SAFE_JS_INT, u16::MAX, ActorId([0xff; 16]));
    for (key, value) in writes {
        let entry = CellEntry {
            key: *key,
            value: value.clone(),
            hlc,
        };
        store.cells.insert(*key, entry);
    }
}

fn describe(e: &ValidationError) -> String {
    use ValidationError as V;
    match e {
        V::OutOfRangeF32 {
            field,
            value_bits,
            min_bits,
            max_bits,
        } => format!(
            "{field} = {} is outside {}..={}",
            f32::from_bits(*value_bits),
            f32::from_bits(*min_bits),
            f32::from_bits(*max_bits)
        ),
        V::OutOfRangeU64 {
            field,
            value,
            min,
            max,
        } => format!("{field} = {value} is outside {min}..={max}"),
        V::OutOfRangeU32 {
            field,
            value,
            min,
            max,
        } => format!("{field} = {value} is outside {min}..={max}"),
        V::OutOfRangeU8 {
            field,
            value,
            min,
            max,
        } => format!("{field} = {value} is outside {min}..={max}"),
        V::OutOfRangeI32 {
            field,
            value,
            min,
            max,
        } => format!("{field} = {value} is outside {min}..={max}"),
        V::StringTooLong { field, len, max } => {
            format!("{field} is {len} bytes long, at most {max} allowed")
        }
        V::StringEmpty { field } => format!("{field} must not be empty"),
        V::StringContainsNul { field } => format!("{field} must not contain NUL"),
        V::FadeSumExceedsClipLength {
            fade_sum,
            length_samples,
        } => format!(
            "fade_in_samples + fade_out_samples = {fade_sum} exceeds length_samples = {length_samples}"
        ),
        V::InvalidTimeSigDen { value } => {
            format!("time_sig_den = {value} must be 1, 2, 4, 8, 16 or 32")
        }
        V::MidiClipNotInTicks => "a clip with notes needs start_ticks, not start_samples".into(),
        other => other.to_string(),
    }
}

/// `(entity label, problem)` pairs; the label carries no mutable text.
type Problems = BTreeSet<(String, String)>;

fn range_problem(what: &str, value: f32, min: f32, max: f32) -> Option<String> {
    (!(min..=max).contains(&value)).then(|| format!("{what} = {value} is outside {min}..={max}"))
}

fn param_problem(uri: &str, param_id: u32, value: f32) -> Option<String> {
    let p = find_builtin(uri)?.param_by_id(param_id)?;
    range_problem(&p.key, value, p.min, p.max)
}

/// Everything wrong with a projected view. Edits are rejected only for problems the base
/// state does not already have, so concurrent CRDT anomalies never brick unrelated work.
fn problems(v: &SongState, assets: &BTreeMap<AssetHash, AudioAsset>) -> Problems {
    let mut out = Problems::new();
    let mut add = |label: String, problem: String| {
        out.insert((label, problem));
    };
    let is_bus = |id: &EntityId| {
        v.tracks
            .get(id)
            .is_some_and(|t| matches!(t.kind, TrackKind::Bus | TrackKind::Master))
    };
    if let Err(e) = validate_song_meta(&v.meta) {
        add("song.toml".into(), describe(&e));
    }
    for (id, e) in &v.tempo_events {
        if let Err(e) = validate_tempo_event(e) {
            add(format!("tempo event {id}"), describe(&e));
        }
    }
    for (id, m) in &v.markers {
        if let Err(e) = validate_marker(m) {
            add(format!("marker {id}"), describe(&e));
        }
    }
    for (id, g) in &v.grooves {
        if let Err(e) = validate_groove(g) {
            add(format!("groove {id}"), describe(&e));
        }
    }
    let master = v.meta.master_track_id;
    for (id, t) in &v.tracks {
        let label = || format!("track {id}");
        if let Err(e) = validate_track(t) {
            add(label(), describe(&e));
        }
        if t.kind == TrackKind::Master && *id != master {
            add(
                label(),
                "only the song's master track may be a master".into(),
            );
        }
        match t.output_track_id {
            Some(_) if *id == master => {
                add(label(), "the master track cannot have an output".into())
            }
            Some(dst) if !is_bus(&dst) => add(
                label(),
                format!("output_track_id {dst} is not an active bus or master"),
            ),
            _ => {}
        }
    }
    for (id, c) in &v.clips {
        let label = || format!("clip {id}");
        if let Err(e) = validate_clip(c) {
            add(label(), describe(&e));
        }
        let (track_kind, article) = match c.kind {
            ClipKind::Audio { .. } => (TrackKind::Audio, "an"),
            ClipKind::Midi { .. } => (TrackKind::Midi, "a"),
        };
        if v.tracks
            .get(&c.track_id)
            .is_none_or(|t| t.kind != track_kind)
        {
            add(
                label(),
                format!(
                    "track {} is not {article} {} track",
                    c.track_id,
                    project::kind_name(track_kind)
                ),
            );
        }
        let ClipKind::Audio {
            asset_hash,
            asset_offset_samples,
            length_samples,
            ..
        } = &c.kind
        else {
            continue;
        };
        match assets.get(asset_hash) {
            None => add(
                label(),
                format!("asset_hash {asset_hash} is unknown; add audio with `daw import`"),
            ),
            Some(a) => {
                let end = asset_offset_samples.checked_add(*length_samples);
                if end.is_none_or(|end| end > a.total_samples) {
                    add(
                        label(),
                        format!(
                            "asset_offset_samples {asset_offset_samples} + length_samples {length_samples} exceeds the asset's {} samples",
                            a.total_samples
                        ),
                    );
                }
            }
        }
    }
    for (id, n) in &v.notes {
        if let Err(e) = validate_note(n) {
            add(format!("note {id}"), describe(&e));
        }
    }
    for (id, p) in &v.plugins {
        if let Err(e) = validate_plugin_instance(p) {
            add(format!("plugin {id}"), describe(&e));
        }
    }
    for (&(id, param_id), value) in &v.plugin_params {
        let uri = v.plugins.get(&id).map_or("", |p| &p.plugin_uri);
        if let Some(problem) = param_problem(uri, param_id, value.get()) {
            add(format!("plugin {id}"), problem);
        }
    }
    let mut on_pads = BTreeMap::new();
    for (&(id, pad), hash) in &v.pad_samples {
        let label = || format!("plugin {id}");
        let key = DRUM_PADS.get(pad as usize).map_or("?", |p| p.key);
        if v.plugins.get(&id).map(|p| p.plugin_uri.as_str()) != Some(URI_BUILTIN_DRUMS) {
            add(label(), "only a drum machine has pad_samples".to_string());
        }
        let Some(a) = assets.get(hash) else {
            add(
                label(),
                format!("pad_samples.{key}: {hash} is unknown; add it with `daw import --pad`"),
            );
            continue;
        };
        if a.total_samples > MAX_PAD_SAMPLE_FRAMES {
            add(label(), format!("pad_samples.{key}: {PAD_SAMPLE_TOO_LONG}"));
        }
        on_pads.insert(hash, pad_sample_bytes(a.total_samples, a.channels));
    }
    if on_pads.values().sum::<u64>() > MAX_PAD_SAMPLES_BYTES {
        add(
            "drum pads".to_string(),
            format!(
                "the samples of the song take more than {} MiB together",
                MAX_PAD_SAMPLES_BYTES >> 20
            ),
        );
    }
    for (id, a) in &v.automation_points {
        let label = || format!("automation point {id}");
        if let Err(e) = validate_automation_point(a) {
            add(label(), describe(&e));
        }
        let x = a.value.get();
        let problem = match a.target {
            AutomationTarget::TrackGain(_) => {
                range_problem("track_gain", x, MIN_TRACK_GAIN_DB, MAX_TRACK_GAIN_DB)
            }
            AutomationTarget::TrackPan(_) => range_problem("track_pan", x, MIN_PAN, MAX_PAN),
            AutomationTarget::RouteGain(_) => {
                range_problem("route gain", x, MIN_ROUTE_GAIN_DB, MAX_ROUTE_GAIN_DB)
            }
            AutomationTarget::PluginParam {
                plugin_id,
                param_id,
            } => v
                .plugins
                .get(&plugin_id)
                .and_then(|p| param_problem(&p.plugin_uri, param_id, x)),
        };
        if let Some(problem) = problem {
            add(label(), problem);
        }
    }
    for (id, r) in &v.routes {
        let label = || format!("route {id}");
        if let Err(e) = validate_route(r) {
            add(label(), describe(&e));
        }
        if r.src_track_id == master {
            add(
                label(),
                "the master track cannot send to another track".into(),
            );
        }
        if !is_bus(&r.dst_track_id) {
            add(
                label(),
                format!(
                    "dst_track_id {} is not an active bus or master",
                    r.dst_track_id
                ),
            );
        }
    }
    out
}

/// Table sizes that would exceed a static limit, unless the base was already that large.
fn cap_problems(base: &SongState, wanted: &SongState) -> Problems {
    let mut out = Problems::new();
    let mut check = |label: String, before: usize, after: usize, max: usize| {
        if after > max && after > before {
            out.insert((label, format!("{after} entries exceed the limit of {max}")));
        }
    };
    type Count = fn(&SongState) -> usize;
    let tables: [(&str, Count, usize); 8] = [
        ("tempo events", |s| s.tempo_events.len(), MAX_TEMPO_EVENTS),
        ("markers", |s| s.markers.len(), MAX_MARKERS),
        ("grooves", |s| s.grooves.len(), MAX_GROOVES),
        ("tracks", |s| s.tracks.len(), MAX_TRACKS),
        ("clips", |s| s.clips.len(), MAX_CLIPS),
        ("notes", |s| s.notes.len(), MAX_NOTES),
        ("routes", |s| s.routes.len(), MAX_ROUTES),
        (
            "automation points",
            |s| s.automation_points.len(),
            MAX_AUTOMATION_POINTS,
        ),
    ];
    for (name, count, max) in tables {
        check(name.to_string(), count(base), count(wanted), max);
    }
    let per_track = |s: &SongState| {
        let mut n: BTreeMap<EntityId, usize> = BTreeMap::new();
        for p in s.plugins.values() {
            *n.entry(p.track_id).or_default() += 1;
        }
        n
    };
    let before = per_track(base);
    for (id, after) in per_track(wanted) {
        let before = before.get(&id).copied().unwrap_or(0);
        check(
            format!("plugins on track {id}"),
            before,
            after,
            MAX_PLUGINS_PER_TRACK,
        );
    }
    let per_clip = |s: &SongState| {
        let mut n: BTreeMap<EntityId, usize> = BTreeMap::new();
        for note in s.notes.values() {
            *n.entry(note.clip_id).or_default() += 1;
        }
        n
    };
    let before = per_clip(base);
    for (id, after) in per_clip(wanted) {
        let before = before.get(&id).copied().unwrap_or(0);
        check(
            format!("notes in clip {id}"),
            before,
            after,
            MAX_NOTES_PER_CLIP,
        );
    }
    let per_plugin = |s: &SongState| {
        let mut n: BTreeMap<EntityId, usize> = BTreeMap::new();
        for (id, _) in s.plugin_params.keys() {
            *n.entry(*id).or_default() += 1;
        }
        n
    };
    let before = per_plugin(base);
    for (id, after) in per_plugin(wanted) {
        let before = before.get(&id).copied().unwrap_or(0);
        check(
            format!("params of plugin {id}"),
            before,
            after,
            MAX_PARAMS_PER_PLUGIN,
        );
    }
    out
}

/// Local edits relative to the synced base, validated and ready to render or push.
#[derive(Clone, Debug)]
pub struct Plan {
    pub base: SongState,
    pub writes: Vec<Write>,
    /// Staged assets that a clip or drum pad uses and the server does not have yet.
    pub assets: Vec<AudioAsset>,
    /// Base plus local edits, tombstones and orphans included.
    pub desired_store: CrdtStore,
    pub desired: SongState,
    pub minted: usize,
    pub track_files: BTreeMap<EntityId, String>,
    pub diagnostics: Vec<DiagnosticView>,
}

impl Plan {
    pub fn is_empty(&self) -> bool {
        self.writes.is_empty()
    }
}

/// Parses `files`, validates the edit and computes its minimal writes.
pub fn plan(base_store: &CrdtStore, staged: &[AudioAsset], files: &Files) -> Result<Plan> {
    let (base, _) = materialize(base_store);
    let base_view = project::view(&base);
    let mut assets = base.audio_assets.clone();
    for a in staged {
        assets.entry(a.hash).or_insert_with(|| a.clone());
    }
    let Parsed {
        view: wanted,
        minted,
        track_files,
    } = parse_workspace(files, &base, &assets, &mut fsio::new_id)?;

    for (field, same) in [
        (
            "sample_rate_hz",
            wanted.meta.sample_rate_hz == base.meta.sample_rate_hz,
        ),
        ("ppq", wanted.meta.ppq == base.meta.ppq),
        (
            "master_track_id",
            wanted.meta.master_track_id == base.meta.master_track_id,
        ),
    ] {
        if !same {
            return Err(CliError::invalid(
                "immutable_field",
                format!("song.toml: {field} cannot be changed"),
            ));
        }
    }

    let known = problems(&base_view, &base.audio_assets);
    let mut new: Vec<(String, String)> = problems(&wanted, &assets)
        .into_iter()
        .filter(|p| !known.contains(p))
        .collect();
    new.extend(cap_problems(&base_view, &wanted));
    new.extend(crate::warn::duplicate_tempo_ticks(&base_view, &wanted));
    if !new.is_empty() {
        let lines: Vec<String> = new
            .iter()
            .take(MAX_REPORTED)
            .map(|(label, problem)| format!("{label}: {problem}"))
            .collect();
        return Err(
            CliError::invalid("invalid_workspace", safe(&lines.join("; ")))
                .with_details(json!({ "problems": lines, "problem_count": new.len() })),
        );
    }

    let writes = diff(&base, &base_view, &wanted);
    let used = project::used_assets(&wanted);
    let mut push_assets: BTreeMap<AssetHash, AudioAsset> = BTreeMap::new();
    for a in staged {
        if used.contains(&a.hash) && !base.audio_assets.contains_key(&a.hash) {
            push_assets.insert(a.hash, a.clone());
        }
    }
    let push_assets: Vec<AudioAsset> = push_assets.into_values().collect();

    let mut desired_store = base_store.clone();
    apply_speculative(&mut desired_store, &writes);
    for a in &push_assets {
        desired_store.assets.insert(a.hash, a.clone());
    }
    let (desired, _) = materialize(&desired_store);
    let diagnostics = audio::diagnostics(&desired, Some(&base));
    Ok(Plan {
        base,
        writes,
        assets: push_assets,
        desired_store,
        desired,
        minted,
        track_files,
        diagnostics,
    })
}

pub fn table_name(table: TableId) -> &'static str {
    match table {
        TableId::SongMeta => "song",
        TableId::TempoEvent => "tempo_event",
        TableId::Track => "track",
        TableId::Clip => "clip",
        TableId::Plugin => "plugin",
        TableId::PluginParam => "plugin_param",
        TableId::Automation => "automation_point",
        TableId::Route => "route",
        TableId::Note => "note",
        TableId::Marker => "marker",
        TableId::PadSample => "pad_sample",
        TableId::Groove => "groove",
    }
}

/// TOML-facing field name of a cell.
pub fn field_name(key: &CellKey, state: &SongState) -> String {
    let name = match (key.table, key.field_id) {
        (TableId::PluginParam, id) => {
            let uri = state
                .plugins
                .get(&key.entity_id)
                .map_or("", |p| &p.plugin_uri);
            return project::param_key(uri, id);
        }
        (TableId::PadSample, pad) if (pad as usize) < DRUM_PADS.len() => {
            DRUM_PADS[pad as usize].key
        }
        (TableId::SongMeta, mf::TITLE) => "title",
        (TableId::SongMeta, mf::SAMPLE_RATE_HZ) => "sample_rate_hz",
        (TableId::SongMeta, mf::PPQ) => "ppq",
        (TableId::SongMeta, mf::TIME_SIG_NUM) => "time_sig_num",
        (TableId::SongMeta, mf::TIME_SIG_DEN) => "time_sig_den",
        (TableId::SongMeta, mf::MASTER_TRACK_ID) => "master_track_id",
        (TableId::SongMeta, mf::DEFAULT_GROOVE_ID) => "groove",
        (TableId::SongMeta, mf::GROOVE_AMOUNT_BP) => "groove_amount_bp",
        (TableId::Track, tf::GROOVE_MODE) => "groove",
        (TableId::Groove, gf::NAME) => "name",
        (TableId::Groove, gf::BASE_TICKS) => "base",
        (TableId::Groove, gf::STEPS) => "steps",
        (TableId::Groove, gf::QUANTIZE_BP) => "quantize_bp",
        (TableId::Groove, gf::TIMING_BP) => "timing_bp",
        (TableId::Groove, gf::RANDOM_BP) => "random_bp",
        (TableId::Groove, gf::VELOCITY_BP) => "velocity_bp",
        (TableId::TempoEvent, ef::TICK)
        | (TableId::Automation, af::TICK)
        | (TableId::Marker, mkf::TICK) => "tick",
        (TableId::TempoEvent, ef::BPM_MILLI) => "bpm_milli",
        (TableId::Track, tf::NAME) | (TableId::Clip, cf::NAME) | (TableId::Marker, mkf::NAME) => {
            "name"
        }
        (TableId::Track, tf::KIND) | (TableId::Clip, cf::KIND_TAG) => "kind",
        (TableId::Track, tf::RANK) => "rank",
        (TableId::Track, tf::COLOR_RGB) | (TableId::Marker, mkf::COLOR_RGB) => "color_rgb",
        (TableId::Track, tf::GAIN_DB)
        | (TableId::Clip, cf::GAIN_DB)
        | (TableId::Route, rf::GAIN_DB) => "gain_db",
        (TableId::Track, tf::PAN) => "pan",
        (TableId::Track, tf::MUTE) | (TableId::Clip, cf::MUTE) | (TableId::Route, rf::MUTE) => {
            "mute"
        }
        (TableId::Track, tf::SOLO) => "solo",
        (TableId::Track, tf::OUTPUT_TRACK_ID) => "output_track_id",
        (TableId::Clip, cf::TRACK_ID) | (TableId::Plugin, pf::TRACK_ID) => "track_id",
        (TableId::Clip, cf::START) => "start",
        (TableId::Clip, cf::ASSET_HASH) => "asset_hash",
        (TableId::Clip, cf::ASSET_OFFSET_SAMPLES) => "asset_offset_samples",
        (TableId::Clip, cf::LENGTH_SAMPLES) => "length_samples",
        (TableId::Clip, cf::LENGTH_TICKS) => "length_ticks",
        (TableId::Clip, cf::OFFSET_TICKS) => "offset_ticks",
        (TableId::Note, note_field::NOTE) => "note",
        (TableId::Clip, cf::FADE_IN_SAMPLES) => "fade_in_samples",
        (TableId::Clip, cf::FADE_OUT_SAMPLES) => "fade_out_samples",
        (TableId::Plugin, pf::SLOT_RANK) => "slot_rank",
        (TableId::Plugin, pf::PLUGIN_URI) => "plugin_uri",
        (TableId::Plugin, pf::BYPASS) => "bypass",
        (TableId::Plugin, pf::SIDECHAIN_TRACK_ID) => "sidechain",
        (TableId::Plugin, pf::SIDECHAIN_PRE_FADER) => "sidechain_pre_fader",
        (TableId::Automation, af::TARGET) => "target",
        (TableId::Automation, af::VALUE) => "value",
        (TableId::TempoEvent, ef::CURVE) | (TableId::Automation, af::CURVE) => "curve",
        (TableId::Route, rf::SRC_TRACK_ID) => "src_track_id",
        (TableId::Route, rf::DST_TRACK_ID) => "dst_track_id",
        (TableId::Route, rf::PRE_FADER) => "pre_fader",
        (table, id) if table.deleted_field_id() == Some(id) => "deleted",
        (_, id) => return format!("field_{id}"),
    };
    name.to_string()
}

/// Plain JSON value of a cell (`null` for unset or absent).
pub fn plain_value(key: &CellKey, value: Option<&CellValue>) -> Value {
    match value {
        None | Some(CellValue::Unset) => Value::Null,
        Some(CellValue::U32(c)) if matches!(key.table, TableId::Track | TableId::Marker) => {
            json!(format!("#{c:06x}"))
        }
        Some(CellValue::EnumTag(tag)) => match key.table {
            TableId::Track => TrackKind::from_u8(*tag).map_or(json!(tag), |k| json!(k)),
            TableId::Automation | TableId::TempoEvent => {
                daw_model::AutomationCurve::from_u8(*tag).map_or(json!(tag), |c| json!(c))
            }
            _ => json!(if *tag == CLIP_KIND_MIDI_TAG {
                "midi"
            } else {
                "audio"
            }),
        },
        Some(CellValue::GrooveMode(mode)) => crate::groove::mode_json(*mode),
        Some(CellValue::TimelinePos(pos)) => json!(pos),
        Some(CellValue::AutomationTarget(target)) => json!(target),
        Some(other) => serde_json::to_value(other)
            .ok()
            .and_then(|v| v.get("value").cloned())
            .unwrap_or(Value::Null),
    }
}

/// Display name of an entity, or an empty string.
pub fn entity_name(key: &CellKey, states: [&SongState; 2]) -> String {
    for s in states {
        let id = &key.entity_id;
        let name = match key.table {
            TableId::Track => s.tracks.get(id).map(|t| t.name.clone()),
            TableId::Clip => s.clips.get(id).map(|c| c.name.clone()),
            TableId::Marker => s.markers.get(id).map(|m| m.name.clone()),
            TableId::Groove => s.grooves.get(id).map(|g| g.name.clone()),
            TableId::Plugin | TableId::PluginParam | TableId::PadSample => {
                s.plugins.get(id).map(|p| p.plugin_uri.clone())
            }
            _ => None,
        };
        if let Some(name) = name {
            return name;
        }
    }
    String::new()
}

/// One write as shown by `daw diff`.
pub fn describe_write(plan: &Plan, base_store: &CrdtStore, write: &Write) -> Value {
    let (key, value) = write;
    json!({
        "table": table_name(key.table),
        "entity_id": key.entity_id,
        "entity_name": entity_name(key, [&plan.desired, &plan.base]),
        "field": field_name(key, &plan.desired),
        "before": plain_value(key, base_store.cells.get(key).map(|c| &c.value)),
        "after": plain_value(key, Some(value)),
        "new_entity": !matches!(key.table, TableId::PluginParam | TableId::PadSample)
            && !base_store.entity_exists(key.table, key.entity_id),
    })
}
