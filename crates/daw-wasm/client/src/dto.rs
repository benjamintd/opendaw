//! JSON shapes from `web/src/contracts/types.ts` that differ from the Rust model's own serde.

use daw_graph::{CompileDiagnostic, EdgeId};
use daw_model::drum_kit::DRUM_PADS;
use daw_model::{
    AssetHash, AudioAsset, AutomationPoint, BUILTIN_PLUGINS, Clip, ClipKind, EntityId, FiniteF32,
    Groove, Marker, Note, PluginInstance, Route, SongMeta, SongState, TempoEvent, TimelinePos,
    Track,
};
use serde::Serialize;
use std::collections::BTreeMap;

pub fn to_json<T: Serialize>(value: &T) -> String {
    serde_json::to_string(value).expect("DTOs have string keys and finite numbers")
}

pub fn builtin_plugins_json() -> String {
    to_json(&BUILTIN_PLUGINS)
}

/// The DTOs repeat each record's map key as `id`.
#[derive(Serialize)]
struct WithId<'a, T> {
    id: EntityId,
    #[serde(flatten)]
    entity: &'a T,
}

fn with_ids<T>(map: &BTreeMap<EntityId, T>) -> BTreeMap<EntityId, WithId<'_, T>> {
    map.iter()
        .map(|(&id, entity)| (id, WithId { id, entity }))
        .collect()
}

/// `ClipDto` flattens the clip kind into the clip, next to a `kind` that tells them apart.
#[derive(Serialize)]
struct ClipDto<'a> {
    id: EntityId,
    track_id: EntityId,
    name: &'a str,
    start: TimelinePos,
    mute: bool,
    #[serde(flatten)]
    kind: ClipKindDto,
    deleted: bool,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum ClipKindDto {
    Audio {
        asset_hash: AssetHash,
        asset_offset_samples: u64,
        length_samples: u64,
        gain_db: FiniteF32,
        fade_in_samples: u32,
        fade_out_samples: u32,
    },
    Midi {
        length_ticks: u64,
        offset_ticks: u64,
    },
}

impl<'a> ClipDto<'a> {
    fn new(id: EntityId, clip: &'a Clip) -> Self {
        let kind = match clip.kind {
            ClipKind::Audio {
                asset_hash,
                asset_offset_samples,
                length_samples,
                gain_db,
                fade_in_samples,
                fade_out_samples,
            } => ClipKindDto::Audio {
                asset_hash,
                asset_offset_samples,
                length_samples,
                gain_db,
                fade_in_samples,
                fade_out_samples,
            },
            ClipKind::Midi {
                length_ticks,
                offset_ticks,
            } => ClipKindDto::Midi {
                length_ticks,
                offset_ticks,
            },
        };
        Self {
            id,
            track_id: clip.track_id,
            name: &clip.name,
            start: clip.start,
            mute: clip.mute,
            kind,
            deleted: clip.deleted,
        }
    }
}

#[derive(Serialize)]
struct SongStateDto<'a> {
    meta: &'a SongMeta,
    tempo_events: BTreeMap<EntityId, WithId<'a, TempoEvent>>,
    tracks: BTreeMap<EntityId, WithId<'a, Track>>,
    audio_assets: &'a BTreeMap<AssetHash, AudioAsset>,
    clips: BTreeMap<EntityId, ClipDto<'a>>,
    plugins: BTreeMap<EntityId, WithId<'a, PluginInstance>>,
    plugin_params: BTreeMap<String, FiniteF32>,
    pad_samples: BTreeMap<String, AssetHash>,
    automation_points: BTreeMap<EntityId, WithId<'a, AutomationPoint>>,
    routes: BTreeMap<EntityId, WithId<'a, Route>>,
    notes: BTreeMap<EntityId, WithId<'a, Note>>,
    markers: BTreeMap<EntityId, WithId<'a, Marker>>,
    grooves: BTreeMap<EntityId, WithId<'a, Groove>>,
}

pub fn song_state_json(song: &SongState) -> String {
    to_json(&SongStateDto {
        meta: &song.meta,
        tempo_events: with_ids(&song.tempo_events),
        tracks: with_ids(&song.tracks),
        audio_assets: &song.audio_assets,
        clips: song
            .clips
            .iter()
            .map(|(&id, clip)| (id, ClipDto::new(id, clip)))
            .collect(),
        plugins: with_ids(&song.plugins),
        plugin_params: song
            .plugin_params
            .iter()
            .map(|((plugin, param), &value)| (format!("{plugin}:{param}"), value))
            .collect(),
        pad_samples: song
            .pad_samples
            .iter()
            .map(|((plugin, pad), &hash)| (format!("{plugin}:{pad}"), hash))
            .collect(),
        automation_points: with_ids(&song.automation_points),
        routes: with_ids(&song.routes),
        notes: with_ids(&song.notes),
        markers: with_ids(&song.markers),
        grooves: with_ids(&song.grooves),
    })
}

#[derive(Serialize)]
struct CompileDiagnosticDto {
    kind: &'static str,
    #[serde(rename = "entityId", skip_serializing_if = "Option::is_none")]
    entity_id: Option<EntityId>,
    message: String,
}

impl CompileDiagnosticDto {
    fn new(diagnostic: &CompileDiagnostic) -> Self {
        use CompileDiagnostic as D;
        let edge_id = |edge: &EdgeId| match *edge {
            EdgeId::TrackOutput(id) | EdgeId::SendRoute(id) | EdgeId::Sidechain(id) => id,
        };
        let (kind, entity_id, message) = match diagnostic {
            D::FadeClamped(id) => (
                "FadeClamped",
                Some(*id),
                "Fades are longer than the clip and were shortened".to_string(),
            ),
            D::InvalidRouteTarget(EdgeId::Sidechain(id)) => (
                "InvalidRouteTarget",
                Some(*id),
                "Sidechain source is gone; it listens to its own track".to_string(),
            ),
            D::CycleSuppressed(EdgeId::Sidechain(id)) => (
                "CycleSuppressed",
                Some(*id),
                "Sidechain would loop; it listens to its own track".to_string(),
            ),
            D::InvalidRouteTarget(edge) => (
                "InvalidRouteTarget",
                Some(edge_id(edge)),
                "Output or send has no valid destination".to_string(),
            ),
            D::CycleSuppressed(edge) => (
                "CycleSuppressed",
                Some(edge_id(edge)),
                "Routing loop disconnected".to_string(),
            ),
            D::ClipOutOfAssetBounds(id) => (
                "ClipOutOfAssetBounds",
                Some(*id),
                "Clip has no audio to play".to_string(),
            ),
            D::ClipPastSongEnd(id) => (
                "ClipPastSongEnd",
                Some(*id),
                "Clip starts past the maximum song length".to_string(),
            ),
            D::LimitExceeded(limit) => ("LimitExceeded", None, format!("Limit exceeded: {limit}")),
            D::DspPoolExhausted(id) => (
                "DspPoolExhausted",
                Some(*id),
                "Too many delays or reverbs; plugin bypassed".to_string(),
            ),
            D::PdcPoolExhausted(id, _) => (
                "PdcPoolExhausted",
                Some(*id),
                "Too many latency taps; track is not compensated".to_string(),
            ),
            D::UnavailablePlugin {
                plugin_id,
                plugin_uri,
            } => (
                "UnavailablePlugin",
                Some(*plugin_id),
                format!("Unknown plugin {plugin_uri}"),
            ),
            D::UnusedInstrument(id) => (
                "UnusedInstrument",
                Some(*id),
                "Only the first instrument plays".to_string(),
            ),
            D::UnusedMidiEffect(id) => (
                "UnusedMidiEffect",
                Some(*id),
                "MIDI effects work only before an instrument".to_string(),
            ),
            D::MissingInstrument(id) => (
                "MissingInstrument",
                Some(*id),
                "Track has no instrument".to_string(),
            ),
            D::InvalidPadSample(id, pad) => (
                "InvalidPadSample",
                Some(*id),
                format!(
                    "Sample missing: {}",
                    DRUM_PADS.get(*pad as usize).map_or("pad", |p| p.name)
                ),
            ),
        };
        Self {
            kind,
            entity_id,
            message,
        }
    }
}

pub fn diagnostics_json(diagnostics: &[CompileDiagnostic]) -> String {
    let dtos: Vec<_> = diagnostics.iter().map(CompileDiagnosticDto::new).collect();
    to_json(&dtos)
}
