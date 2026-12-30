//! Warnings about a batch that was applied (PRD 0017 §3.6): a concurrent edit may still make it
//! right, and the compiler copes, so none of them is an error.
//!
//! `workers/sync-server/src/warnings.ts` is the same for the server. Both must give the texts in
//! `tests/vectors/batch_warnings_v1.json`.

use crate::store::CrdtStore;
use crate::types::{
    BatchWarning, CellKey, CellValue, MAX_BATCH_WARNINGS, TableId, automation_field, clip_field,
    note_field, plugin_field, route_field, tempo_event_field, track_field,
};
use daw_model::limits::{
    MAX_PAN, MAX_ROUTE_GAIN_DB, MAX_TRACK_GAIN_DB, MIN_PAN, MIN_ROUTE_GAIN_DB, MIN_TRACK_GAIN_DB,
    max_plugin_instances,
};
use daw_model::{AutomationTarget, EntityId, PluginCategory, Rank, TrackKind, find_builtin};
use std::collections::{BTreeMap, BTreeSet};

/// Looks at the entities behind `keys` as they are now in `store`, in that order. At most
/// `MAX_BATCH_WARNINGS`, and one per missing parent.
pub fn batch_warnings<'a>(
    store: &CrdtStore,
    keys: impl IntoIterator<Item = &'a CellKey>,
) -> Vec<BatchWarning> {
    let mut check = Check {
        store,
        missing: BTreeSet::new(),
        limits: BTreeSet::new(),
        tempo: None,
        active: None,
        out: Vec::new(),
    };
    let mut seen = BTreeSet::new();
    for key in keys {
        if check.out.len() >= MAX_BATCH_WARNINGS {
            break;
        }
        let id = key.entity_id;
        match key.table {
            TableId::SongMeta => {}
            TableId::PluginParam => check.param(key),
            TableId::PadSample => {
                if let Some(CellValue::AssetHash(_)) = check.value(key.table, id, key.field_id) {
                    let path = format!("plugins/{id}/pad_samples/{}", key.field_id);
                    check.parent(path, TableId::Plugin, id);
                }
            }
            table if seen.insert((table, id)) && check.is_live(table, id) => {
                check.entity(table, id)
            }
            _ => {}
        }
    }
    check.out.truncate(MAX_BATCH_WARNINGS);
    check.out
}

struct TempoTick {
    id: EntityId,
    tick: u64,
    bpm_milli: u32,
}

struct Check<'a> {
    store: &'a CrdtStore,
    missing: BTreeSet<(TableId, EntityId)>,
    limits: BTreeSet<String>,
    /// Live tempo events by id, read when first needed.
    tempo: Option<Vec<TempoTick>>,
    /// Plugins that take one of the limited instances, by URI, read when first needed.
    active: Option<BTreeMap<String, BTreeSet<EntityId>>>,
    out: Vec<BatchWarning>,
}

impl Check<'_> {
    fn warn(&mut self, code: &str, path: String, message: String) {
        self.out.push(BatchWarning {
            code: code.to_string(),
            path,
            message,
        });
    }

    fn value(&self, table: TableId, id: EntityId, field: u32) -> Option<&CellValue> {
        let cell = self.store.cells.get(&CellKey::new(table, id, field))?;
        Some(&cell.value)
    }

    fn id_of(&self, table: TableId, id: EntityId, field: u32) -> Option<EntityId> {
        match self.value(table, id, field)? {
            CellValue::EntityId(id) => Some(*id),
            CellValue::OptEntityId(id) => *id,
            _ => None,
        }
    }

    fn uri(&self, plugin: EntityId) -> Option<&str> {
        match self.value(TableId::Plugin, plugin, plugin_field::PLUGIN_URI)? {
            CellValue::Str(uri) => Some(uri),
            _ => None,
        }
    }

    fn is_live(&self, table: TableId, id: EntityId) -> bool {
        match table.deleted_field_id() {
            Some(field) => self.value(table, id, field) == Some(&CellValue::Bool(false)),
            None => matches!(
                self.value(table, id, note_field::NOTE),
                Some(CellValue::Note(note)) if !note.deleted
            ),
        }
    }

    /// Whether the parent is there. One warning is enough for all the notes of a missing clip.
    fn parent(&mut self, path: String, table: TableId, id: EntityId) -> bool {
        if self.is_live(table, id) {
            return true;
        }
        if self.missing.insert((table, id)) {
            let what = match table {
                TableId::Clip => "clip",
                TableId::Plugin => "plugin",
                TableId::Route => "route",
                _ => "track",
            };
            let message = format!("there is no {what} {id}, or it was deleted");
            self.warn("missing_parent", path, message);
        }
        false
    }

    fn entity(&mut self, table: TableId, id: EntityId) {
        let mut track = |path: String, field: u32| {
            if let Some(track) = self.id_of(table, id, field) {
                self.parent(path, TableId::Track, track);
            }
        };
        match table {
            TableId::Track => track(
                format!("tracks/{id}/output_track_id"),
                track_field::OUTPUT_TRACK_ID,
            ),
            TableId::Clip => track(format!("clips/{id}/track_id"), clip_field::TRACK_ID),
            TableId::Route => {
                track(
                    format!("routes/{id}/src_track_id"),
                    route_field::SRC_TRACK_ID,
                );
                track(
                    format!("routes/{id}/dst_track_id"),
                    route_field::DST_TRACK_ID,
                );
            }
            TableId::Plugin => {
                track(format!("plugins/{id}/track_id"), plugin_field::TRACK_ID);
                track(
                    format!("plugins/{id}/sidechain_track_id"),
                    plugin_field::SIDECHAIN_TRACK_ID,
                );
                self.plugin(id);
            }
            TableId::Note => {
                if let Some(CellValue::Note(note)) = self.value(table, id, note_field::NOTE) {
                    let clip = note.clip_id;
                    self.parent(format!("notes/{id}/clip_id"), TableId::Clip, clip);
                }
            }
            TableId::Automation => self.automation(id),
            TableId::TempoEvent => self.tempo_event(id),
            // A groove that is gone means straight timing, which needs no warning.
            TableId::SongMeta
            | TableId::PluginParam
            | TableId::PadSample
            | TableId::Marker
            | TableId::Groove => {}
        }
    }

    fn param(&mut self, key: &CellKey) {
        let (id, param_id) = (key.entity_id, key.field_id);
        if let Some(CellValue::FiniteF32(value)) = self.value(key.table, id, param_id) {
            let value = value.get();
            self.param_value(&format!("plugins/{id}/params"), None, id, param_id, value);
        }
    }

    /// `path` is that of the value, or without one the parameter's name is added to `params`.
    fn param_value(
        &mut self,
        params: &str,
        path: Option<&str>,
        plugin: EntityId,
        param_id: u32,
        value: f32,
    ) {
        let at = |name: &str| path.map_or_else(|| format!("{params}/{name}"), str::to_string);
        if !self.parent(at(&param_id.to_string()), TableId::Plugin, plugin) {
            return;
        }
        let Some(plugin) = self.uri(plugin).and_then(find_builtin) else {
            return;
        };
        match plugin.param_by_id(param_id) {
            None => {
                let message = format!("{} has no parameter {param_id}", plugin.name);
                self.warn("unknown_param", at(&param_id.to_string()), message);
            }
            Some(p) => self.range(at(&p.key), &p.key, value, p.min, p.max),
        }
    }

    fn range(&mut self, path: String, name: &str, value: f32, min: f32, max: f32) {
        if !(min..=max).contains(&value) {
            let used = if value < min { min } else { max };
            let message =
                format!("{name} = {value} is outside {min} to {max}, so it is clamped to {used}");
            self.warn("param_out_of_range", path, message);
        }
    }

    fn automation(&mut self, id: EntityId) {
        let target = match self.value(TableId::Automation, id, automation_field::TARGET) {
            Some(CellValue::AutomationTarget(target)) => *target,
            _ => return,
        };
        let value = match self.value(TableId::Automation, id, automation_field::VALUE) {
            Some(CellValue::FiniteF32(value)) => value.get(),
            _ => return,
        };
        let path = format!("automation/{id}/target");
        let at = format!("automation/{id}/value");
        match target {
            AutomationTarget::TrackGain(track) => {
                if self.parent(path, TableId::Track, track) {
                    self.range(
                        at,
                        "track_gain",
                        value,
                        MIN_TRACK_GAIN_DB,
                        MAX_TRACK_GAIN_DB,
                    );
                }
            }
            AutomationTarget::TrackPan(track) => {
                if self.parent(path, TableId::Track, track) {
                    self.range(at, "track_pan", value, MIN_PAN, MAX_PAN);
                }
            }
            AutomationTarget::RouteGain(route) => {
                if self.parent(path, TableId::Route, route) {
                    self.range(
                        at,
                        "route_gain",
                        value,
                        MIN_ROUTE_GAIN_DB,
                        MAX_ROUTE_GAIN_DB,
                    );
                }
            }
            AutomationTarget::PluginParam {
                plugin_id,
                param_id,
            } => self.param_value("", Some(&at), plugin_id, param_id, value),
        }
    }

    fn tempo_event(&mut self, id: EntityId) {
        let events = self.tempo.take().unwrap_or_else(|| self.tempo_events());
        if let Some(own) = events.iter().find(|e| e.id == id)
            && let Some(other) = events.iter().find(|e| e.id != id && e.tick == own.tick)
        {
            let message = format!(
                "tick {} already has tempo event {} with {} BPM",
                own.tick,
                other.id,
                f64::from(other.bpm_milli) / 1_000.0
            );
            self.warn(
                "duplicate_tempo_tick",
                format!("tempo_events/{id}"),
                message,
            );
        }
        self.tempo = Some(events);
    }

    fn live(&self, table: TableId) -> impl Iterator<Item = EntityId> + '_ {
        let deleted = table.deleted_field_id();
        let first = CellKey::new(table, EntityId([0; 16]), 0);
        let last = CellKey::new(table, EntityId([0xff; 16]), u32::MAX);
        self.store
            .cells
            .range(first..=last)
            .filter(move |(key, cell)| {
                Some(key.field_id) == deleted && cell.value == CellValue::Bool(false)
            })
            .map(|(key, _)| key.entity_id)
    }

    fn tempo_events(&self) -> Vec<TempoTick> {
        use tempo_event_field::{BPM_MILLI, TICK};
        self.live(TableId::TempoEvent)
            .filter_map(|id| {
                match (
                    self.value(TableId::TempoEvent, id, TICK)?,
                    self.value(TableId::TempoEvent, id, BPM_MILLI)?,
                ) {
                    (CellValue::U64(tick), CellValue::U32(bpm_milli)) => Some(TempoTick {
                        id,
                        tick: *tick,
                        bpm_milli: *bpm_milli,
                    }),
                    _ => None,
                }
            })
            .collect()
    }

    fn plugin(&mut self, id: EntityId) {
        let Some(uri) = self.uri(id).map(str::to_string) else {
            return;
        };
        let Some(plugin) = find_builtin(&uri) else {
            let message = format!("there is no plugin {uri}, so it is bypassed");
            self.warn(
                "unknown_plugin",
                format!("plugins/{id}/plugin_uri"),
                message,
            );
            return;
        };
        let Some(max) = max_plugin_instances(&uri) else {
            return;
        };
        let active = self.active.take().unwrap_or_else(|| self.active_plugins());
        let of_uri = active.get(&uri);
        let count = of_uri.map_or(0, BTreeSet::len);
        if count > max && of_uri.is_some_and(|ids| ids.contains(&id)) && self.limits.insert(uri) {
            let message = format!(
                "the song has {count} active {} plugins and {max} can play, so the others are bypassed",
                plugin.name
            );
            self.warn("instance_limit", format!("plugins/{id}"), message);
        }
        self.active = Some(active);
    }

    /// Only the first active instrument of a MIDI track plays, so only that one counts.
    fn active_plugins(&self) -> BTreeMap<String, BTreeSet<EntityId>> {
        let mut out: BTreeMap<String, BTreeSet<EntityId>> = BTreeMap::new();
        let mut instruments: BTreeMap<EntityId, (Rank, EntityId, String)> = BTreeMap::new();
        let midi = CellValue::EnumTag(TrackKind::Midi as u8);
        for id in self.live(TableId::Plugin) {
            let bypass = self.value(TableId::Plugin, id, plugin_field::BYPASS);
            let (Some(track), Some(uri), Some(CellValue::Bool(false))) = (
                self.id_of(TableId::Plugin, id, plugin_field::TRACK_ID),
                self.uri(id),
                bypass,
            ) else {
                continue;
            };
            let Some(plugin) = find_builtin(uri).filter(|_| self.is_live(TableId::Track, track))
            else {
                continue;
            };
            if plugin.category != PluginCategory::Instrument {
                out.entry(uri.to_string()).or_default().insert(id);
            } else if self.value(TableId::Track, track, track_field::KIND) == Some(&midi)
                && let Some(CellValue::Rank(rank)) =
                    self.value(TableId::Plugin, id, plugin_field::SLOT_RANK)
            {
                let next = (rank.clone(), id, uri.to_string());
                match instruments.get(&track) {
                    Some(first) if (&first.0, first.1) < (&next.0, next.1) => {}
                    _ => {
                        instruments.insert(track, next);
                    }
                }
            }
        }
        for (_, id, uri) in instruments.into_values() {
            out.entry(uri).or_default().insert(id);
        }
        out
    }
}
