//! Deterministic materialization from `CrdtStore` to canonical `daw_model::SongState`
//! (ADR 0002 §2.3).

use crate::store::CrdtStore;
use crate::types::{
    CellKey, CellValue, ClipKindTag, TableId, automation_field, clip_field, groove_field,
    marker_field, note_field, plugin_field, route_field, song_meta_field, tempo_event_field,
    track_field,
};
use daw_model::grooves::FULL_BP;
use daw_model::limits::{CANONICAL_SAMPLE_RATE_HZ, PPQ};
use daw_model::{
    AssetHash, AutomationCurve, AutomationPoint, AutomationTarget, Clip, ClipKind, EntityId,
    FiniteF32, Groove, GrooveMode, Marker, PluginInstance, Rank, Route, SongMeta, SongState,
    TempoEvent, TimelinePos, Track, TrackKind,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Non-fatal diagnostics emitted during deterministic `CrdtStore -> SongState` materialization.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum MaterializeDiagnostic {
    /// An entity was missing one or more required fields (or had a corrupt cell type) and was excluded.
    IncompleteEntity(EntityId),
    /// An active clip references an `AudioAsset` not yet present in `CrdtStore.assets`.
    MissingAsset(EntityId, AssetHash),
}

type FieldMap<'a> = BTreeMap<u32, &'a CellValue>;

fn get_str<'a>(fields: &'a FieldMap<'a>, id: u32) -> Option<&'a str> {
    match fields.get(&id)? {
        CellValue::Str(s) => Some(s.as_str()),
        _ => None,
    }
}

fn get_bool(fields: &FieldMap<'_>, id: u32) -> Option<bool> {
    match fields.get(&id)? {
        CellValue::Bool(v) => Some(*v),
        _ => None,
    }
}

fn get_u8(fields: &FieldMap<'_>, id: u32) -> Option<u8> {
    match fields.get(&id)? {
        CellValue::U8(v) => Some(*v),
        _ => None,
    }
}

fn get_u32(fields: &FieldMap<'_>, id: u32) -> Option<u32> {
    match fields.get(&id)? {
        CellValue::U32(v) => Some(*v),
        _ => None,
    }
}

fn get_u16(fields: &FieldMap<'_>, id: u32) -> Option<u16> {
    get_u32(fields, id)?.try_into().ok()
}

fn get_u64(fields: &FieldMap<'_>, id: u32) -> Option<u64> {
    match fields.get(&id)? {
        CellValue::U64(v) => Some(*v),
        _ => None,
    }
}

fn get_f32(fields: &FieldMap<'_>, id: u32) -> Option<FiniteF32> {
    match fields.get(&id)? {
        CellValue::FiniteF32(v) => Some(*v),
        _ => None,
    }
}

fn get_entity_id(fields: &FieldMap<'_>, id: u32) -> Option<EntityId> {
    match fields.get(&id)? {
        CellValue::EntityId(v) => Some(*v),
        _ => None,
    }
}

fn get_opt_entity_id(fields: &FieldMap<'_>, id: u32) -> Option<Option<EntityId>> {
    match fields.get(&id)? {
        CellValue::OptEntityId(v) => Some(*v),
        _ => None,
    }
}

fn get_asset_hash(fields: &FieldMap<'_>, id: u32) -> Option<AssetHash> {
    match fields.get(&id)? {
        CellValue::AssetHash(v) => Some(*v),
        _ => None,
    }
}

fn get_rank<'a>(fields: &'a FieldMap<'a>, id: u32) -> Option<&'a Rank> {
    match fields.get(&id)? {
        CellValue::Rank(v) => Some(v),
        _ => None,
    }
}

fn get_timeline_pos(fields: &FieldMap<'_>, id: u32) -> Option<TimelinePos> {
    match fields.get(&id)? {
        CellValue::TimelinePos(v) => Some(*v),
        _ => None,
    }
}

fn get_automation_target(fields: &FieldMap<'_>, id: u32) -> Option<AutomationTarget> {
    match fields.get(&id)? {
        CellValue::AutomationTarget(v) => Some(*v),
        _ => None,
    }
}

fn get_enum_tag(fields: &FieldMap<'_>, id: u32) -> Option<u8> {
    match fields.get(&id)? {
        CellValue::EnumTag(v) => Some(*v),
        _ => None,
    }
}

fn group_table<'a>(store: &'a CrdtStore, table: TableId) -> BTreeMap<EntityId, FieldMap<'a>> {
    let start = CellKey::new(table, EntityId::NIL, 0);
    let end = CellKey::new(table, EntityId([0xFF; 16]), u32::MAX);
    let mut grouped: BTreeMap<EntityId, FieldMap<'a>> = BTreeMap::new();
    for (key, entry) in store.cells.range(start..=end) {
        grouped
            .entry(key.entity_id)
            .or_default()
            .insert(key.field_id, &entry.value);
    }
    grouped
}

/// Deterministically materializes a `CrdtStore` into a canonical `daw_model::SongState`
/// and a sorted list of non-fatal `MaterializeDiagnostic`s:
/// - Omits `CellValue::Unset` `PluginParam` and `PadSample` cells (reverting to the defaults).
/// - Excludes incomplete entities and emits `MaterializeDiagnostic::IncompleteEntity(id)`.
/// - Retains active clips whose `AudioAsset` is missing and emits
///   `MaterializeDiagnostic::MissingAsset(clip_id, asset_hash)`; for a pad sample, `plugin_id`.
pub fn materialize(store: &CrdtStore) -> (SongState, Vec<MaterializeDiagnostic>) {
    let mut diagnostics = Vec::new();

    // 1. SongMeta (singleton at EntityId::NIL)
    let meta_groups = group_table(store, TableId::SongMeta);
    let meta = match meta_groups.get(&EntityId::NIL).and_then(|fields| {
        Some(SongMeta {
            title: get_str(fields, song_meta_field::TITLE)?.to_string(),
            sample_rate_hz: get_u32(fields, song_meta_field::SAMPLE_RATE_HZ)?,
            ppq: get_u32(fields, song_meta_field::PPQ)?,
            time_sig_num: get_u8(fields, song_meta_field::TIME_SIG_NUM)?,
            time_sig_den: get_u8(fields, song_meta_field::TIME_SIG_DEN)?,
            master_track_id: get_entity_id(fields, song_meta_field::MASTER_TRACK_ID)?,
            default_groove_id: get_opt_entity_id(fields, song_meta_field::DEFAULT_GROOVE_ID)
                .flatten(),
            groove_amount_bp: get_u16(fields, song_meta_field::GROOVE_AMOUNT_BP).unwrap_or(FULL_BP),
        })
    }) {
        Some(m) => m,
        None => {
            diagnostics.push(MaterializeDiagnostic::IncompleteEntity(EntityId::NIL));
            SongMeta {
                title: String::new(),
                sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
                ppq: PPQ,
                time_sig_num: 4,
                time_sig_den: 4,
                master_track_id: EntityId::NIL,
                default_groove_id: None,
                groove_amount_bp: FULL_BP,
            }
        }
    };

    // 2. TempoEvent
    let mut tempo_events = BTreeMap::new();
    for (entity_id, fields) in group_table(store, TableId::TempoEvent) {
        let ev = (|| {
            Some(TempoEvent {
                tick: get_u64(&fields, tempo_event_field::TICK)?,
                bpm_milli: get_u32(&fields, tempo_event_field::BPM_MILLI)?,
                curve: get_enum_tag(&fields, tempo_event_field::CURVE)
                    .and_then(AutomationCurve::from_u8)
                    .unwrap_or(AutomationCurve::Step),
                deleted: get_bool(&fields, tempo_event_field::DELETED)?,
            })
        })();
        match ev {
            Some(v) => {
                tempo_events.insert(entity_id, v);
            }
            None => diagnostics.push(MaterializeDiagnostic::IncompleteEntity(entity_id)),
        }
    }

    // 3. Track
    let mut tracks = BTreeMap::new();
    for (entity_id, fields) in group_table(store, TableId::Track) {
        let tr = (|| {
            Some(Track {
                name: get_str(&fields, track_field::NAME)?.to_string(),
                kind: TrackKind::from_u8(get_enum_tag(&fields, track_field::KIND)?)?,
                rank: get_rank(&fields, track_field::RANK)?.clone(),
                color_rgb: get_u32(&fields, track_field::COLOR_RGB)?,
                gain_db: get_f32(&fields, track_field::GAIN_DB)?,
                pan: get_f32(&fields, track_field::PAN)?,
                mute: get_bool(&fields, track_field::MUTE)?,
                solo: get_bool(&fields, track_field::SOLO)?,
                output_track_id: get_opt_entity_id(&fields, track_field::OUTPUT_TRACK_ID)?,
                deleted: get_bool(&fields, track_field::DELETED)?,
                groove_mode: match fields.get(&track_field::GROOVE_MODE) {
                    Some(CellValue::GrooveMode(mode)) => *mode,
                    _ => GrooveMode::Inherit,
                },
            })
        })();
        match tr {
            Some(v) => {
                tracks.insert(entity_id, v);
            }
            None => diagnostics.push(MaterializeDiagnostic::IncompleteEntity(entity_id)),
        }
    }

    // 4. AudioAsset
    let audio_assets = store.assets.clone();

    // 5. Clip
    let mut clips = BTreeMap::new();
    for (entity_id, fields) in group_table(store, TableId::Clip) {
        let clip = (|| {
            let kind_tag = ClipKindTag::from_u8(get_enum_tag(&fields, clip_field::KIND_TAG)?)?;
            let kind = match kind_tag {
                ClipKindTag::Audio => ClipKind::Audio {
                    asset_hash: get_asset_hash(&fields, clip_field::ASSET_HASH)?,
                    asset_offset_samples: get_u64(&fields, clip_field::ASSET_OFFSET_SAMPLES)?,
                    length_samples: get_u64(&fields, clip_field::LENGTH_SAMPLES)?,
                    gain_db: get_f32(&fields, clip_field::GAIN_DB)?,
                    fade_in_samples: get_u32(&fields, clip_field::FADE_IN_SAMPLES)?,
                    fade_out_samples: get_u32(&fields, clip_field::FADE_OUT_SAMPLES)?,
                },
                ClipKindTag::Midi => ClipKind::Midi {
                    length_ticks: get_u64(&fields, clip_field::LENGTH_TICKS)?,
                    offset_ticks: get_u64(&fields, clip_field::OFFSET_TICKS)?,
                },
            };
            Some(Clip {
                track_id: get_entity_id(&fields, clip_field::TRACK_ID)?,
                name: get_str(&fields, clip_field::NAME)?.to_string(),
                start: get_timeline_pos(&fields, clip_field::START)?,
                mute: get_bool(&fields, clip_field::MUTE)?,
                kind,
                deleted: get_bool(&fields, clip_field::DELETED)?,
            })
        })();
        match clip {
            Some(v) => {
                if !v.deleted
                    && let ClipKind::Audio { asset_hash, .. } = &v.kind
                    && !audio_assets.contains_key(asset_hash)
                {
                    diagnostics.push(MaterializeDiagnostic::MissingAsset(entity_id, *asset_hash));
                }
                clips.insert(entity_id, v);
            }
            None => diagnostics.push(MaterializeDiagnostic::IncompleteEntity(entity_id)),
        }
    }

    // 6. PluginInstance
    let mut plugins = BTreeMap::new();
    for (entity_id, fields) in group_table(store, TableId::Plugin) {
        let plugin = (|| {
            Some(PluginInstance {
                track_id: get_entity_id(&fields, plugin_field::TRACK_ID)?,
                slot_rank: get_rank(&fields, plugin_field::SLOT_RANK)?.clone(),
                plugin_uri: get_str(&fields, plugin_field::PLUGIN_URI)?.to_string(),
                bypass: get_bool(&fields, plugin_field::BYPASS)?,
                deleted: get_bool(&fields, plugin_field::DELETED)?,
                sidechain_track_id: get_opt_entity_id(&fields, plugin_field::SIDECHAIN_TRACK_ID)
                    .flatten(),
                sidechain_pre_fader: get_bool(&fields, plugin_field::SIDECHAIN_PRE_FADER)
                    .unwrap_or(false),
            })
        })();
        match plugin {
            Some(v) => {
                plugins.insert(entity_id, v);
            }
            None => diagnostics.push(MaterializeDiagnostic::IncompleteEntity(entity_id)),
        }
    }

    // 7. PluginParam (omit CellValue::Unset)
    let mut plugin_params = BTreeMap::new();
    let param_start = CellKey::new(TableId::PluginParam, EntityId::NIL, 0);
    let param_end = CellKey::new(TableId::PluginParam, EntityId([0xFF; 16]), u32::MAX);
    for (key, entry) in store.cells.range(param_start..=param_end) {
        match entry.value {
            CellValue::FiniteF32(v) => {
                plugin_params.insert((key.entity_id, key.field_id), v);
            }
            CellValue::Unset => {}
            _ => {}
        }
    }

    // PadSample, likewise
    let mut pad_samples = BTreeMap::new();
    let pads_start = CellKey::new(TableId::PadSample, EntityId::NIL, 0);
    let pads_end = CellKey::new(TableId::PadSample, EntityId([0xFF; 16]), u32::MAX);
    for (key, entry) in store.cells.range(pads_start..=pads_end) {
        if let CellValue::AssetHash(hash) = entry.value {
            if !audio_assets.contains_key(&hash)
                && plugins
                    .get(&key.entity_id)
                    .is_some_and(|p: &PluginInstance| !p.deleted)
            {
                diagnostics.push(MaterializeDiagnostic::MissingAsset(key.entity_id, hash));
            }
            pad_samples.insert((key.entity_id, key.field_id), hash);
        }
    }

    // 8. AutomationPoint
    let mut automation_points = BTreeMap::new();
    for (entity_id, fields) in group_table(store, TableId::Automation) {
        let point = (|| {
            Some(AutomationPoint {
                target: get_automation_target(&fields, automation_field::TARGET)?,
                tick: get_u64(&fields, automation_field::TICK)?,
                value: get_f32(&fields, automation_field::VALUE)?,
                curve: AutomationCurve::from_u8(get_enum_tag(&fields, automation_field::CURVE)?)?,
                deleted: get_bool(&fields, automation_field::DELETED)?,
            })
        })();
        match point {
            Some(v) => {
                automation_points.insert(entity_id, v);
            }
            None => diagnostics.push(MaterializeDiagnostic::IncompleteEntity(entity_id)),
        }
    }

    // 9. Route
    let mut routes = BTreeMap::new();
    for (entity_id, fields) in group_table(store, TableId::Route) {
        let route = (|| {
            Some(Route {
                src_track_id: get_entity_id(&fields, route_field::SRC_TRACK_ID)?,
                dst_track_id: get_entity_id(&fields, route_field::DST_TRACK_ID)?,
                gain_db: get_f32(&fields, route_field::GAIN_DB)?,
                pre_fader: get_bool(&fields, route_field::PRE_FADER)?,
                mute: get_bool(&fields, route_field::MUTE)?,
                deleted: get_bool(&fields, route_field::DELETED)?,
            })
        })();
        match route {
            Some(v) => {
                routes.insert(entity_id, v);
            }
            None => diagnostics.push(MaterializeDiagnostic::IncompleteEntity(entity_id)),
        }
    }

    // 10. Note (one cell each)
    let mut notes = BTreeMap::new();
    let note_start = CellKey::new(TableId::Note, EntityId::NIL, 0);
    let note_end = CellKey::new(TableId::Note, EntityId([0xFF; 16]), u32::MAX);
    for (key, entry) in store.cells.range(note_start..=note_end) {
        match (key.field_id, &entry.value) {
            (note_field::NOTE, CellValue::Note(note)) => {
                notes.insert(key.entity_id, *note);
            }
            _ => diagnostics.push(MaterializeDiagnostic::IncompleteEntity(key.entity_id)),
        }
    }

    // 11. Marker
    let mut markers = BTreeMap::new();
    for (entity_id, fields) in group_table(store, TableId::Marker) {
        let marker = (|| {
            Some(Marker {
                tick: get_u64(&fields, marker_field::TICK)?,
                name: get_str(&fields, marker_field::NAME)?.to_string(),
                color_rgb: get_u32(&fields, marker_field::COLOR_RGB)?,
                deleted: get_bool(&fields, marker_field::DELETED)?,
            })
        })();
        match marker {
            Some(v) => {
                markers.insert(entity_id, v);
            }
            None => diagnostics.push(MaterializeDiagnostic::IncompleteEntity(entity_id)),
        }
    }

    // 12. Groove
    let mut grooves = BTreeMap::new();
    for (entity_id, fields) in group_table(store, TableId::Groove) {
        let groove = (|| {
            let Some(CellValue::GrooveSteps(steps)) = fields.get(&groove_field::STEPS) else {
                return None;
            };
            let Some(CellValue::I32(velocity_bp)) = fields.get(&groove_field::VELOCITY_BP) else {
                return None;
            };
            Some(Groove {
                name: get_str(&fields, groove_field::NAME)?.to_string(),
                base_ticks: get_u16(&fields, groove_field::BASE_TICKS)?,
                steps: steps.clone(),
                quantize_bp: get_u16(&fields, groove_field::QUANTIZE_BP)?,
                timing_bp: get_u16(&fields, groove_field::TIMING_BP)?,
                random_bp: get_u16(&fields, groove_field::RANDOM_BP)?,
                velocity_bp: (*velocity_bp).try_into().ok()?,
                deleted: get_bool(&fields, groove_field::DELETED)?,
            })
        })();
        match groove {
            Some(v) => {
                grooves.insert(entity_id, v);
            }
            None => diagnostics.push(MaterializeDiagnostic::IncompleteEntity(entity_id)),
        }
    }

    let state = SongState {
        meta,
        tempo_events,
        tracks,
        audio_assets,
        clips,
        plugins,
        plugin_params,
        automation_points,
        routes,
        notes,
        pad_samples,
        markers,
        grooves,
    };

    (state, diagnostics)
}
