//! `daw preset`: the factory presets, and loading one into a plugin (PRD 0016 §2.2).

use crate::diff::{Write, new_plugin_writes};
use crate::error::{CliError, Result};
use crate::fsio;
use crate::output::Output;
use crate::parse::{find_track, slot_ranks};
use crate::project;
use crate::sync::{check_label, push_locked};
use crate::workspace::{Workspace, require_root};
use daw_crdt::{CellKey, CellValue, MAX_WRITES_PER_GROUP, TableId, plugin_field};
use daw_model::{
    EntityId, FactoryPreset, FiniteF32, PluginCategory, PluginDescriptor, PluginInstance, Rank,
    TrackKind, factory_presets, find_builtin,
};
use serde_json::{Map, Value, json};
use std::path::Path;
use std::str::FromStr;

/// `Lead / Sync Screamer`, or only the name.
fn title(preset: &FactoryPreset) -> String {
    if preset.category.is_empty() {
        preset.name.to_string()
    } else {
        format!("{} / {}", preset.category, preset.name)
    }
}

/// What `inspect plugins` and `preset list` say about a preset.
pub fn describe(preset: &FactoryPreset) -> Value {
    let params: Map<String, Value> = preset
        .params
        .iter()
        .map(|(key, value)| ((*key).to_string(), json!(value)))
        .collect();
    json!({ "name": preset.name, "category": preset.category, "params": params })
}

/// `synth` and `daw://builtin/synth` name the same plugin.
fn is_plugin(uri: &str, wanted: &str) -> bool {
    uri == wanted || uri.strip_prefix("daw://builtin/") == Some(wanted)
}

fn presets_of(plugin: Option<&str>) -> Result<Vec<FactoryPreset>> {
    let mut presets = factory_presets();
    if let Some(wanted) = plugin {
        presets.retain(|p| is_plugin(p.plugin_uri, wanted));
        if presets.is_empty() {
            return Err(CliError::invalid(
                "plugin_not_found",
                format!("no plugin called {wanted:?} has presets; see `daw preset list`"),
            ));
        }
    }
    Ok(presets)
}

pub fn list(plugin: Option<&str>) -> Result<Output> {
    let presets = presets_of(plugin)?;
    let mut text = String::new();
    let mut last = "";
    for p in &presets {
        if p.plugin_uri != last {
            last = p.plugin_uri;
            text.push_str(&format!("{last}\n"));
        }
        text.push_str(&format!("  {}\n", title(p)));
    }
    let rows: Vec<Value> = presets
        .iter()
        .map(|p| {
            let mut row = describe(p);
            row["plugin_uri"] = json!(p.plugin_uri);
            row
        })
        .collect();
    Ok(Output::new(json!({ "presets": rows }), text))
}

pub struct ApplyArgs<'a> {
    pub name: &'a str,
    pub track: &'a str,
    /// Narrows down presets of the same name.
    pub plugin: Option<&'a str>,
    /// One of several plugins of that kind on the track.
    pub plugin_id: Option<&'a str>,
    /// `Some(label)` pushes right away.
    pub push: Option<&'a str>,
}

fn find_preset(args: &ApplyArgs<'_>) -> Result<FactoryPreset> {
    let mut found = presets_of(args.plugin)?;
    found.retain(|p| p.name.eq_ignore_ascii_case(args.name));
    match found.len() {
        1 => Ok(found.remove(0)),
        0 => Err(CliError::invalid(
            "preset_not_found",
            format!("no preset called {:?}; see `daw preset list`", args.name),
        )),
        _ => {
            let uris: Vec<&str> = found.iter().map(|p| p.plugin_uri).collect();
            Err(CliError::invalid(
                "ambiguous_preset",
                format!(
                    "several plugins have a preset called {:?}; add --plugin: {}",
                    args.name,
                    uris.join(", ")
                ),
            )
            .with_details(json!({ "candidates": uris })))
        }
    }
}

/// Loads a preset into the track's plugin of that kind, or adds one.
pub fn apply(start: &Path, args: &ApplyArgs<'_>) -> Result<Output> {
    if let Some(label) = args.push {
        check_label(label)?;
    }
    let preset = find_preset(args)?;
    let descriptor = find_builtin(preset.plugin_uri)
        .ok_or_else(|| CliError::runtime("preset", "the preset's plugin is missing"))?;
    let root = require_root(start)?;
    let _lock = Workspace::lock(&root, true)?;
    let mut ws = Workspace::load(&root)?;
    let plan = ws.plan()?;
    let view = project::view(&plan.desired);
    let track_id = find_track(args.track, &view.tracks)?;

    let mut chain: Vec<(EntityId, &PluginInstance)> = view
        .plugins
        .iter()
        .filter(|(_, p)| p.track_id == track_id)
        .map(|(id, p)| (*id, p))
        .collect();
    chain.sort_by(|a, b| (&a.1.slot_rank, a.0).cmp(&(&b.1.slot_rank, b.0)));
    let alike: Vec<EntityId> = chain
        .iter()
        .filter(|(_, p)| p.plugin_uri == preset.plugin_uri)
        .map(|(id, _)| *id)
        .collect();

    let mut writes: Vec<Write> = Vec::new();
    let existing = match (args.plugin_id, alike.as_slice()) {
        (Some(id), _) => Some(
            EntityId::from_str(id)
                .ok()
                .filter(|id| alike.contains(id))
                .ok_or_else(|| {
                    CliError::invalid(
                        "plugin_not_found",
                        format!("{id:?} is no {} on this track; a plugin without an id in its file gets one from `daw push`", descriptor.name),
                    )
                })?,
        ),
        (None, []) => None,
        (None, [id]) => Some(*id),
        (None, many) => {
            let ids: Vec<String> = many.iter().map(EntityId::to_string).collect();
            return Err(CliError::invalid(
                "ambiguous_plugin",
                format!(
                    "the track has {} of {}; add --plugin-id: {}",
                    many.len(),
                    descriptor.name,
                    ids.join(", ")
                ),
            )
            .with_details(json!({ "candidates": ids })));
        }
    };
    let plugin_id = match existing {
        Some(id) => id,
        None => {
            let is_midi = view.tracks[&track_id].kind == TrackKind::Midi;
            let needs_midi = matches!(
                descriptor.category,
                PluginCategory::Instrument | PluginCategory::MidiEffect
            );
            if needs_midi && !is_midi {
                return Err(CliError::invalid(
                    "not_a_midi_track",
                    format!("{} needs a track of kind \"midi\"", descriptor.name),
                ));
            }
            add_plugin(&mut writes, descriptor, track_id, &chain)?
        }
    };
    for (param_id, value) in preset.values(descriptor) {
        let value =
            FiniteF32::new(value).map_err(|e| CliError::runtime("preset", e.to_string()))?;
        writes.push((
            CellKey::new(TableId::PluginParam, plugin_id, param_id),
            CellValue::FiniteF32(value),
        ));
    }
    let next = ws.apply_local_edit(&plan, &writes, None, MAX_WRITES_PER_GROUP)?;

    let mut data = json!({
        "preset": preset.name,
        "plugin_uri": preset.plugin_uri,
        "plugin_id": plugin_id,
        "track_id": track_id,
        "added": existing.is_none(),
        "write_count": next.writes.len(),
        "push": null,
    });
    let mut text = format!(
        "{} {} with the preset {}",
        if existing.is_none() { "Added" } else { "Set" },
        descriptor.name,
        preset.name
    );
    if let Some(label) = args.push {
        let pushed = push_locked(&mut ws, label)?;
        text.push_str(&format!("\n{}", pushed.text));
        data["push"] = pushed.data;
    }
    Ok(Output::new(data, text))
}

/// MIDI effects go before the instruments, instruments before the audio effects, and everything
/// else to the end.
fn add_plugin(
    writes: &mut Vec<Write>,
    descriptor: &PluginDescriptor,
    track_id: EntityId,
    chain: &[(EntityId, &PluginInstance)],
) -> Result<EntityId> {
    let zone = |category| match category {
        Some(PluginCategory::MidiEffect) => 0,
        Some(PluginCategory::Instrument) => 1,
        _ => 2,
    };
    let own_zone = zone(Some(descriptor.category));
    let id = fsio::new_id()?;
    let at = chain
        .iter()
        .position(|(_, p)| zone(find_builtin(&p.plugin_uri).map(|d| d.category)) > own_zone)
        .unwrap_or(chain.len());
    let mut slots: Vec<(EntityId, Option<Rank>, bool)> = chain
        .iter()
        .map(|(id, p)| (*id, Some(p.slot_rank.clone()), true))
        .collect();
    slots.insert(at, (id, None, false));
    let ranks =
        slot_ranks(&slots).ok_or_else(|| CliError::runtime("rank", "no room in the chain"))?;
    for ((slot, old, _), rank) in slots.iter().zip(&ranks) {
        if *slot != id && old.as_ref() != Some(rank) {
            writes.push((
                CellKey::new(TableId::Plugin, *slot, plugin_field::SLOT_RANK),
                CellValue::Rank(rank.clone()),
            ));
        }
    }
    let plugin = PluginInstance {
        track_id,
        slot_rank: ranks[at].clone(),
        plugin_uri: descriptor.uri.to_string(),
        bypass: false,
        deleted: false,
        sidechain_track_id: None,
        sidechain_pre_fader: false,
    };
    writes.extend(new_plugin_writes(id, &plugin));
    Ok(id)
}
