//! `daw inspect`: structured views of the local workspace state.

use crate::audio::{song_end, ticks_per_bar};
use crate::diff::Plan;
use crate::error::Result;
use crate::groove;
use crate::output::Output;
use crate::parse::find_track;
use crate::preset;
use crate::project::{self, kind_name, param_key, target_track, unit_label};
use crate::workspace::{Workspace, require_root};
use daw_crdt::{MaterializeDiagnostic, materialize};
use daw_model::catalog::{SYNTH_ENGINES, max_instances, param_help};
use daw_model::drum_kit::DRUM_PADS;
use daw_model::limits::CANONICAL_SAMPLE_RATE_HZ;
use daw_model::plugins::{URI_BUILTIN_DRUMS, URI_BUILTIN_SYNTH, drum_pad, synth_params};
use daw_model::{
    BUILTIN_PLUGINS, ClipKind, EntityId, PluginDescriptor, SongState, factory_presets,
};
use serde_json::{Map, Value, json};
use std::path::Path;

pub enum Topic<'a> {
    Song,
    Track(&'a str),
    Plugins,
    Diagnostics,
}

pub fn inspect(start: &Path, topic: &Topic<'_>) -> Result<Output> {
    if let Topic::Plugins = topic {
        // Descriptors are static; instances are added when there is a workspace.
        let instances = match load(start) {
            Ok((_, plan)) => plugin_instances(&project::view(&plan.desired), None),
            Err(e) if e.code == "not_a_workspace" => Vec::new(),
            Err(e) => return Err(e),
        };
        return Ok(Output::tree(json!({
            "catalog_hash": catalog_hash(),
            "available": descriptors(),
            "instances": instances,
        })));
    }
    let (ws, plan) = load(start)?;
    let view = project::view(&plan.desired);
    Ok(Output::tree(match topic {
        Topic::Song => song(&ws, &plan, &view),
        Topic::Track(name) => track(&view, find_track(name, &view.tracks)?),
        Topic::Diagnostics | Topic::Plugins => diagnostics(&ws, &plan),
    }))
}

fn load(start: &Path) -> Result<(Workspace, Plan)> {
    let root = require_root(start)?;
    let _lock = Workspace::lock(&root, false)?;
    let ws = Workspace::load(&root)?;
    let plan = ws.plan()?;
    Ok((ws, plan))
}

fn song(ws: &Workspace, plan: &Plan, v: &SongState) -> Value {
    let end = song_end(v);
    let mut tracks: Vec<_> = v.tracks.iter().collect();
    tracks.sort_by_key(|(id, t)| (t.rank.clone(), **id));
    let tracks: Vec<Value> = tracks
        .into_iter()
        .map(|(id, t)| {
            json!({
                "id": id,
                "name": t.name,
                "kind": kind_name(t.kind),
                "gain_db": t.gain_db,
                "pan": t.pan,
                "mute": t.mute,
                "solo": t.solo,
                "output_track_id": t.output_track_id,
                "groove": groove::mode_json(t.groove_mode),
                "clips": v.clips.values().filter(|c| c.track_id == *id).count(),
                "plugins": v.plugins.values().filter(|p| p.track_id == *id).count(),
                "file": plan.track_files.get(id),
            })
        })
        .collect();
    let mut tempo: Vec<_> = v.tempo_events.values().collect();
    tempo.sort_by_key(|e| e.tick);
    let mut markers: Vec<_> = v.markers.iter().collect();
    markers.sort_by_key(|(id, m)| (m.tick, **id));
    let (groove_settings, grooves) = groove::pool(v);
    json!({
        "song_id": ws.config.song_id,
        "title": v.meta.title,
        "sample_rate_hz": v.meta.sample_rate_hz,
        "ppq": v.meta.ppq,
        "time_signature": format!("{}/{}", v.meta.time_sig_num, v.meta.time_sig_den),
        "ticks_per_bar": ticks_per_bar(&v.meta),
        "tempo_events": tempo
            .iter()
            .map(|e| json!({ "tick": e.tick, "bpm": f64::from(e.bpm_milli) / 1_000.0 }))
            .collect::<Vec<_>>(),
        "markers": markers
            .iter()
            .map(|(id, m)| json!({
                "id": id,
                "tick": m.tick,
                "name": m.name,
                "color_rgb": format!("#{:06x}", m.color_rgb),
            }))
            .collect::<Vec<_>>(),
        "groove": groove_settings,
        "grooves": grooves,
        "end_sample": end,
        "duration_seconds": end as f64 / f64::from(CANONICAL_SAMPLE_RATE_HZ),
        "last_seen_seq": ws.store.last_seen_seq,
        "uncommitted_writes": plan.writes.len(),
        "tracks": tracks,
    })
}

fn plugin_instances(v: &SongState, track_id: Option<EntityId>) -> Vec<Value> {
    let mut plugins: Vec<_> = v
        .plugins
        .iter()
        .filter(|(_, p)| track_id.is_none_or(|t| t == p.track_id))
        .collect();
    plugins.sort_by_key(|(id, p)| (p.track_id, p.slot_rank.clone(), **id));
    plugins
        .into_iter()
        .map(|(id, p)| {
            let params: Map<String, Value> = v
                .plugin_params
                .range((*id, 0)..=(*id, u32::MAX))
                .map(|((_, param), x)| (param_key(&p.plugin_uri, *param), json!(x)))
                .collect();
            let mut out = json!({
                "id": id,
                "track_id": p.track_id,
                "plugin_uri": p.plugin_uri,
                "sidechain_track_id": p.sidechain_track_id,
                "sidechain_pre_fader": p.sidechain_pre_fader,
                "bypass": p.bypass,
                "params": params,
            });
            let pads: Map<String, Value> = v
                .pad_samples
                .range((*id, 0)..=(*id, u32::MAX))
                .filter_map(|((_, pad), hash)| {
                    Some((DRUM_PADS.get(*pad as usize)?.key.to_string(), json!(hash)))
                })
                .collect();
            if !pads.is_empty() {
                out["pad_samples"] = json!(pads);
            }
            out
        })
        .collect()
}

fn track(v: &SongState, id: EntityId) -> Value {
    let t = &v.tracks[&id];
    let clips: Vec<Value> = v
        .clips
        .iter()
        .filter(|(_, c)| c.track_id == id)
        .map(|(clip_id, c)| {
            let mut out = json!({
                "id": clip_id,
                "name": c.name,
                "start": c.start,
                "mute": c.mute,
            });
            match &c.kind {
                ClipKind::Audio {
                    asset_hash,
                    asset_offset_samples,
                    length_samples,
                    gain_db,
                    fade_in_samples,
                    fade_out_samples,
                } => {
                    out["kind"] = json!("audio");
                    out["asset_hash"] = json!(asset_hash);
                    out["asset_offset_samples"] = json!(asset_offset_samples);
                    out["length_samples"] = json!(length_samples);
                    out["gain_db"] = json!(gain_db);
                    out["fade_in_samples"] = json!(fade_in_samples);
                    out["fade_out_samples"] = json!(fade_out_samples);
                }
                ClipKind::Midi {
                    length_ticks,
                    offset_ticks,
                } => {
                    out["kind"] = json!("midi");
                    out["length_ticks"] = json!(length_ticks);
                    out["offset_ticks"] = json!(offset_ticks);
                    let notes = v.notes.values().filter(|n| n.clip_id == *clip_id);
                    out["note_count"] = json!(notes.count());
                }
            }
            out
        })
        .collect();
    let routes: Vec<Value> = v
        .routes
        .iter()
        .filter(|(_, r)| r.src_track_id == id)
        .map(|(route_id, r)| {
            json!({
                "id": route_id,
                "dst_track_id": r.dst_track_id,
                "gain_db": r.gain_db,
                "pre_fader": r.pre_fader,
                "mute": r.mute,
            })
        })
        .collect();
    let mut points: Vec<_> = v
        .automation_points
        .iter()
        .filter(|(_, a)| target_track(v, &a.target) == Some(id))
        .collect();
    points.sort_by_key(|(point_id, a)| (a.target, a.tick, **point_id));
    let points: Vec<Value> = points
        .into_iter()
        .map(|(point_id, a)| {
            json!({
                "id": point_id,
                "target": a.target,
                "tick": a.tick,
                "value": a.value,
                "curve": a.curve,
            })
        })
        .collect();
    json!({
        "id": id,
        "name": t.name,
        "kind": kind_name(t.kind),
        "rank": t.rank,
        "color_rgb": format!("#{:06x}", t.color_rgb),
        "gain_db": t.gain_db,
        "pan": t.pan,
        "mute": t.mute,
        "solo": t.solo,
        "output_track_id": t.output_track_id,
        "groove": groove::mode_json(t.groove_mode),
        "clips": clips,
        "plugins": plugin_instances(v, Some(id)),
        "routes": routes,
        "automation": points,
    })
}

/// Changes when a built-in plugin or one of its parameters does. The site reports its own, so
/// that an outdated `daw` notices (PRD 0017 §3.7). The texts of `daw_model::catalog` are not in
/// it: they change nothing about what a program can play.
pub fn catalog_hash() -> String {
    let catalog = serde_json::to_vec(BUILTIN_PLUGINS).expect("descriptors always serialize");
    blake3::hash(&catalog).to_hex().to_string()
}

/// The engines of the synth, by the names that `engine` takes.
fn engines(synth: &PluginDescriptor) -> Vec<Value> {
    let engine = synth.param_by_id(synth_params::ENGINE);
    let names = engine.map_or(&[][..], |p| &p.enum_labels);
    names
        .iter()
        .zip(SYNTH_ENGINES)
        .map(|(name, e)| {
            json!({
                "name": name,
                "about": e.about,
                "harmonics_pct": e.harmonics,
                "timbre_pct": e.timbre,
                "morph_pct": e.morph,
            })
        })
        .collect()
}

/// The drums, by the names that `pitch` takes on a track with a drum machine.
fn pads() -> Vec<Value> {
    (drum_pad::FIRST_PITCH..)
        .zip(DRUM_PADS)
        .map(|(pitch, pad)| json!({ "name": pad.key, "pitch": pitch }))
        .collect()
}

fn descriptors() -> Vec<Value> {
    let presets = factory_presets();
    BUILTIN_PLUGINS
        .iter()
        .map(|d| {
            let params: Vec<Value> = d
                .params
                .iter()
                .map(|p| {
                    let mut param = json!({
                        "key": p.key,
                        "param_id": p.param_id,
                        "name": p.name,
                        "unit": unit_label(p.unit),
                        "min": p.min,
                        "max": p.max,
                        "default": p.default,
                    });
                    if !p.enum_labels.is_empty() {
                        param["enum_labels"] = json!(p.enum_labels);
                    }
                    if let Some(help) = param_help(&d.uri, p.param_id) {
                        param["help"] = json!(help);
                    }
                    param
                })
                .collect();
            let presets: Vec<Value> = presets
                .iter()
                .filter(|p| p.plugin_uri == d.uri)
                .map(preset::describe)
                .collect();
            let mut plugin = json!({
                "plugin_uri": d.uri,
                "name": d.name,
                "max_instances": max_instances(&d.uri),
                "params": params,
                "presets": presets,
            });
            if d.uri == URI_BUILTIN_SYNTH {
                plugin["engines"] = json!(engines(d));
            }
            if d.uri == URI_BUILTIN_DRUMS {
                plugin["pads"] = json!(pads());
            }
            plugin
        })
        .collect()
}

fn diagnostics(ws: &Workspace, plan: &Plan) -> Value {
    let (_, found) = materialize(&ws.store.crdt_store);
    let materialize: Vec<Value> = found
        .iter()
        .map(|d| match d {
            MaterializeDiagnostic::IncompleteEntity { .. } => {
                json!({ "code": "incomplete_entity", "message": format!("{d:?}") })
            }
            MaterializeDiagnostic::MissingAsset { .. } => {
                json!({ "code": "missing_asset", "message": format!("{d:?}") })
            }
        })
        .collect();
    json!({
        "compile_diagnostics": plan.diagnostics,
        "crdt_diagnostics": materialize,
    })
}
