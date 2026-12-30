//! `daw patch`: the factory patches, and loading one onto a track (PRD 0024 §3).

use crate::diff::{Write, new_plugin_writes};
use crate::error::{CliError, Result};
use crate::fsio;
use crate::output::Output;
use crate::parse::{find_track, slot_ranks};
use crate::preset;
use crate::project;
use crate::sync::{check_label, push_locked};
use crate::workspace::{Workspace, require_root};
use daw_crdt::{CellKey, CellValue, MAX_WRITES_PER_GROUP, TableId, plugin_field};
use daw_model::patches::PATCH_CATEGORIES;
use daw_model::{
    EntityId, FactoryPatch, FactoryPreset, FiniteF32, PluginInstance, SongState, TrackKind,
    factory_patches, find_builtin,
};
use serde_json::{Value, json};
use std::path::Path;

fn device_name(device: &FactoryPreset) -> &str {
    find_builtin(device.plugin_uri).map_or(device.plugin_uri, |d| d.name.as_ref())
}

fn describe(patch: &FactoryPatch) -> Value {
    let devices: Vec<Value> = patch
        .devices
        .iter()
        .map(|device| {
            let described = preset::describe(device);
            json!({
                "plugin_uri": device.plugin_uri,
                "preset": device.name,
                "params": described["params"],
            })
        })
        .collect();
    json!({ "name": patch.name, "category": patch.category, "devices": devices })
}

pub fn list(category: Option<&str>) -> Result<Output> {
    let mut patches = factory_patches();
    if let Some(wanted) = category {
        patches.retain(|p| p.category.eq_ignore_ascii_case(wanted));
        if patches.is_empty() {
            return Err(CliError::invalid(
                "category_not_found",
                format!(
                    "no category called {wanted:?}; there are: {}",
                    PATCH_CATEGORIES.join(", ")
                ),
            ));
        }
    }
    let mut text = String::new();
    let mut last = "";
    for patch in &patches {
        if patch.category != last {
            last = patch.category;
            text.push_str(&format!("{last}\n"));
        }
        let devices: Vec<&str> = patch.devices.iter().map(device_name).collect();
        text.push_str(&format!("  {} ({})\n", patch.name, devices.join(" > ")));
    }
    let rows: Vec<Value> = patches.iter().map(describe).collect();
    Ok(Output::new(json!({ "patches": rows }), text))
}

pub struct ApplyArgs<'a> {
    pub name: &'a str,
    pub track: &'a str,
    /// `Some(label)` pushes right away.
    pub push: Option<&'a str>,
}

/// Every parameter of a device as `(param_id, value)`.
fn values(device: &FactoryPreset) -> Result<Vec<(u32, FiniteF32)>> {
    let descriptor = find_builtin(device.plugin_uri)
        .ok_or_else(|| CliError::runtime("patch", "a plugin of the patch is missing"))?;
    device
        .values(descriptor)
        .into_iter()
        .map(|(id, value)| {
            let value =
                FiniteF32::new(value).map_err(|e| CliError::runtime("patch", e.to_string()))?;
            Ok((id, value))
        })
        .collect()
}

/// Whether the chain is the patch already, so that loading it again changes nothing.
fn is_loaded(
    song: &SongState,
    chain: &[(EntityId, &PluginInstance)],
    devices: &[(&FactoryPreset, Vec<(u32, FiniteF32)>)],
) -> bool {
    chain.len() == devices.len()
        && chain
            .iter()
            .zip(devices)
            .all(|((id, plugin), (device, values))| {
                let descriptor = find_builtin(device.plugin_uri);
                let default = |param| {
                    let found = descriptor.and_then(|d| d.param_by_id(param));
                    found.map(|p| p.default)
                };
                plugin.plugin_uri == device.plugin_uri
                    && !plugin.bypass
                    && values.iter().all(|(param, value)| {
                        let now = song.plugin_params.get(&(*id, *param)).map(|v| v.get());
                        now.or_else(|| default(*param)) == Some(value.get())
                    })
            })
}

/// Puts the devices of a patch in place of all that the track has.
pub fn apply(start: &Path, args: &ApplyArgs<'_>) -> Result<Output> {
    if let Some(label) = args.push {
        check_label(label)?;
    }
    let patch = factory_patches()
        .into_iter()
        .find(|p| p.name.eq_ignore_ascii_case(args.name))
        .ok_or_else(|| {
            CliError::invalid(
                "patch_not_found",
                format!("no patch called {:?}; see `daw patch list`", args.name),
            )
        })?;
    let root = require_root(start)?;
    let _lock = Workspace::lock(&root, true)?;
    let mut ws = Workspace::load(&root)?;
    let plan = ws.plan()?;
    let view = project::view(&plan.desired);
    let track_id = find_track(args.track, &view.tracks)?;
    let track = &view.tracks[&track_id];
    if track.kind != TrackKind::Midi {
        return Err(CliError::invalid(
            "not_a_midi_track",
            format!("{} needs a track of kind \"midi\"", patch.name),
        ));
    }

    let mut chain: Vec<(EntityId, &PluginInstance)> = view
        .plugins
        .iter()
        .filter(|(_, p)| p.track_id == track_id)
        .map(|(id, p)| (*id, p))
        .collect();
    chain.sort_by(|a, b| (&a.1.slot_rank, a.0).cmp(&(&b.1.slot_rank, b.0)));
    let devices = patch
        .devices
        .iter()
        .map(|device| Ok((device, values(device)?)))
        .collect::<Result<Vec<_>>>()?;

    let mut writes: Vec<Write> = Vec::new();
    let loaded = is_loaded(&view, &chain, &devices);
    let plugin_ids: Vec<EntityId> = if loaded {
        chain.iter().map(|(id, _)| *id).collect()
    } else {
        for (id, _) in &chain {
            let deleted = CellKey::new(TableId::Plugin, *id, plugin_field::DELETED);
            writes.push((deleted, CellValue::Bool(true)));
        }
        let slots = devices
            .iter()
            .map(|_| Ok((fsio::new_id()?, None, false)))
            .collect::<Result<Vec<_>>>()?;
        let ranks =
            slot_ranks(&slots).ok_or_else(|| CliError::runtime("rank", "no room in the chain"))?;
        for (((id, ..), slot_rank), (device, values)) in slots.iter().zip(ranks).zip(&devices) {
            let plugin = PluginInstance {
                track_id,
                slot_rank,
                plugin_uri: device.plugin_uri.to_string(),
                bypass: false,
                deleted: false,
                sidechain_track_id: None,
                sidechain_pre_fader: false,
            };
            writes.extend(new_plugin_writes(*id, &plugin));
            writes.extend(values.iter().map(|(param, value)| {
                let key = CellKey::new(TableId::PluginParam, *id, *param);
                (key, CellValue::FiniteF32(*value))
            }));
        }
        slots.iter().map(|(id, ..)| *id).collect()
    };
    let removed = if loaded { 0 } else { chain.len() };
    let mut text = format!("Loaded {} onto {}", patch.name, track.name);
    if removed > 0 {
        text.push_str(&format!(", in place of {removed} plugins"));
    }
    let next = ws.apply_local_edit(&plan, &writes, None, MAX_WRITES_PER_GROUP)?;

    let mut data = json!({
        "patch": patch.name,
        "category": patch.category,
        "track_id": track_id,
        "plugin_ids": plugin_ids,
        "removed_plugins": removed,
        "write_count": next.writes.len(),
        "push": null,
    });
    if let Some(label) = args.push {
        let pushed = push_locked(&mut ws, label)?;
        text.push_str(&format!("\n{}", pushed.text));
        data["push"] = pushed.data;
    }
    Ok(Output::new(data, text))
}
