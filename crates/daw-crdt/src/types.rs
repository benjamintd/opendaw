//! Core CRDT wire types, sync limits, canonical `TableId` / `FieldId` registries,
//! `CellKey`, `CellValue`, `CellEntry`, `ChangeBatch`, `Delta`, `BatchAck`, and
//! LWW cell merge (ADR 0002 §2.1, §2.3, §2.5.B, §2.7).

use crate::hlc::Hlc;
use daw_model::grooves::FULL_BP;
use daw_model::{
    ActorId, AssetHash, AudioAsset, AutomationCurve, AutomationTarget, EntityId, FiniteF32,
    GrooveMode, GrooveStep, Note, Rank, TimelinePos,
};
use serde::{Deserialize, Deserializer, Serialize, Serializer, de};
use std::fmt;

/// Sync protocol & storage hard limits (ADR 0002 §2.7).
pub mod limits {
    /// Maximum tolerated forward clock drift between client HLC and server wall clock (60 s).
    pub const MAX_CLOCK_DRIFT_MS: u64 = 60_000;

    /// Maximum cell writes per atomic `ChangeBatch` (strictly `< MAX_DELTA_CELLS`).
    pub const MAX_WRITES_PER_BATCH: usize = 1_024;

    /// Maximum batches that share a `group_id` (PRD 0017 §3.4).
    pub const MAX_BATCHES_PER_GROUP: usize = 32;

    /// Maximum cell writes of one push, over all of its batches.
    pub const MAX_WRITES_PER_GROUP: usize = MAX_BATCHES_PER_GROUP * MAX_WRITES_PER_BATCH;

    /// Maximum `warnings` in one `BatchAck`.
    pub const MAX_BATCH_WARNINGS: usize = 32;

    /// Maximum `AudioAsset` descriptors per `ChangeBatch`.
    pub const MAX_ASSETS_PER_BATCH: usize = 4;

    /// Maximum UTF-8 JSON byte length of a single `ChangeBatch` (512 KiB).
    pub const MAX_BATCH_JSON_BYTES: usize = 524_288;

    /// Maximum cells per paginated `Delta` frame.
    pub const MAX_DELTA_CELLS: usize = 2_048;

    /// Maximum serialized JSON byte size of a `Delta` frame (768 KiB).
    pub const MAX_DELTA_FRAME_BYTES: usize = 786_432;

    /// Hard DO WebSocket frame byte cap (1 MiB).
    pub const MAX_WS_FRAME_BYTES: usize = 1_048_576;

    /// Hard byte cap for ephemeral `Presence` / `LivePreview` frames.
    pub const MAX_EPHEMERAL_FRAME_BYTES: usize = 512;

    /// Maximum R2 audio chunk byte length (`96_000 * 2 * 4` = 768 KiB).
    pub const MAX_CHUNK_BYTES: usize = 786_432;

    /// Maximum R2 waveform peaks blob byte length (6 MiB).
    pub const MAX_PEAKS_BYTES: usize = 6_291_456;

    /// Rolling `batch_history` window in DO SQLite.
    pub const MAX_HISTORY_BATCHES: usize = 500;

    /// Maximum simultaneously connected WebSocket peers per song DO.
    pub const MAX_CONNECTED_PEERS: usize = 32;

    /// Maximum total CRDT cells per song DO (including tombstoned entities).
    pub const MAX_TOTAL_CELLS: usize = 500_000;

    /// Maximum total `AudioAsset` descriptors per song DO.
    pub const MAX_TOTAL_ASSETS: usize = 4_096;

    /// Maximum total (active + revoked) agent tokens per song DO.
    pub const MAX_AGENT_TOKENS_PER_SONG: usize = 32;

    /// Maximum lossless IEEE-754 double / JS `Number.MAX_SAFE_INTEGER` (`2^53 - 1`).
    pub const MAX_SAFE_JS_INT: u64 = 9_007_199_254_740_991;
}

pub use limits::{
    MAX_AGENT_TOKENS_PER_SONG, MAX_ASSETS_PER_BATCH, MAX_BATCH_JSON_BYTES, MAX_BATCH_WARNINGS,
    MAX_BATCHES_PER_GROUP, MAX_CHUNK_BYTES, MAX_CLOCK_DRIFT_MS, MAX_CONNECTED_PEERS,
    MAX_DELTA_CELLS, MAX_DELTA_FRAME_BYTES, MAX_EPHEMERAL_FRAME_BYTES, MAX_HISTORY_BATCHES,
    MAX_PEAKS_BYTES, MAX_SAFE_JS_INT, MAX_TOTAL_ASSETS, MAX_TOTAL_CELLS, MAX_WRITES_PER_BATCH,
    MAX_WRITES_PER_GROUP, MAX_WS_FRAME_BYTES,
};

/// Frozen `#[repr(u8)]` CRDT table discriminants (ADR 0002 §2.1).
/// Serializes on the wire as a numeric `u8`. 10 and 11 are reserved.
#[derive(Copy, Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[repr(u8)]
pub enum TableId {
    SongMeta = 0,
    TempoEvent = 1,
    Track = 2,
    Clip = 3,
    Plugin = 4,
    PluginParam = 5,
    Automation = 6,
    Route = 7,
    /// One cell per note, tombstone included (ADR 0009 §2.1).
    Note = 8,
    /// Arrangement markers / section dividers (PRD 0013 §2.4).
    Marker = 9,
    /// Samples on the pads of a drum machine: the entity is the plugin and the field the index of
    /// the pad (ADR 0016 §2.2.A).
    PadSample = 12,
    /// The song's groove pool (PRD 0020 §2.4).
    Groove = 13,
}

impl TableId {
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::SongMeta),
            1 => Some(Self::TempoEvent),
            2 => Some(Self::Track),
            3 => Some(Self::Clip),
            4 => Some(Self::Plugin),
            5 => Some(Self::PluginParam),
            6 => Some(Self::Automation),
            7 => Some(Self::Route),
            8 => Some(Self::Note),
            9 => Some(Self::Marker),
            12 => Some(Self::PadSample),
            13 => Some(Self::Groove),
            _ => None,
        }
    }

    /// Returns the canonical `Deleted` field ID if this table has a separate tombstone cell.
    /// A `Note` carries its tombstone inside its only cell instead.
    pub const fn deleted_field_id(self) -> Option<u32> {
        match self {
            Self::SongMeta | Self::PluginParam | Self::Note | Self::PadSample => None,
            Self::TempoEvent => Some(tempo_event_field::DELETED),
            Self::Track => Some(track_field::DELETED),
            Self::Clip => Some(clip_field::DELETED),
            Self::Plugin => Some(plugin_field::DELETED),
            Self::Automation => Some(automation_field::DELETED),
            Self::Route => Some(route_field::DELETED),
            Self::Marker => Some(marker_field::DELETED),
            Self::Groove => Some(groove_field::DELETED),
        }
    }

    /// Returns the fixed number of required fields for complete entity creation, or `None` for
    /// open-keyed `PluginParam` and `PadSample`, and for `Clip`, where it depends on the `ClipKindTag`.
    pub const fn required_field_count(self) -> Option<usize> {
        match self {
            Self::SongMeta => Some(song_meta_field::COUNT),
            Self::TempoEvent => Some(tempo_event_field::COUNT),
            Self::Track => Some(track_field::COUNT),
            Self::Plugin => Some(plugin_field::COUNT),
            Self::PluginParam | Self::PadSample | Self::Clip => None,
            Self::Automation => Some(automation_field::COUNT),
            Self::Route => Some(route_field::COUNT),
            Self::Note => Some(note_field::COUNT),
            Self::Marker => Some(marker_field::COUNT),
            Self::Groove => Some(groove_field::COUNT),
        }
    }

    /// What an optional field means where a song has no cell for it, or `None` for a required
    /// field. Undoing the first write of an optional field writes this.
    pub const fn optional_default(self, field_id: u32) -> Option<CellValue> {
        Some(match (self, field_id) {
            (Self::SongMeta, song_meta_field::DEFAULT_GROOVE_ID) => CellValue::OptEntityId(None),
            (Self::SongMeta, song_meta_field::GROOVE_AMOUNT_BP) => CellValue::U32(FULL_BP as u32),
            (Self::TempoEvent, tempo_event_field::CURVE) => {
                CellValue::EnumTag(AutomationCurve::Step as u8)
            }
            (Self::Track, track_field::GROOVE_MODE) => CellValue::GrooveMode(GrooveMode::Inherit),
            (Self::Plugin, plugin_field::SIDECHAIN_TRACK_ID) => CellValue::OptEntityId(None),
            (Self::Plugin, plugin_field::SIDECHAIN_PRE_FADER) => CellValue::Bool(false),
            _ => return None,
        })
    }
}

impl Serialize for TableId {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_u8(*self as u8)
    }
}

impl<'de> Deserialize<'de> for TableId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = u8::deserialize(deserializer)?;
        Self::from_u8(raw).ok_or_else(|| de::Error::custom(format!("unknown TableId {raw}")))
    }
}

/// Canonical `FieldId` constants for `TableId::SongMeta`.
pub mod song_meta_field {
    pub const TITLE: u32 = 0;
    pub const SAMPLE_RATE_HZ: u32 = 1;
    pub const PPQ: u32 = 2;
    pub const TIME_SIG_NUM: u32 = 3;
    pub const TIME_SIG_DEN: u32 = 4;
    pub const MASTER_TRACK_ID: u32 = 5;
    /// Optional, no groove if absent: songs from before it have no such cell. Not in `COUNT`.
    pub const DEFAULT_GROOVE_ID: u32 = 6;
    /// Optional, 100% if absent. Not in `COUNT`.
    pub const GROOVE_AMOUNT_BP: u32 = 7;
    pub const COUNT: usize = 6;
}

/// Canonical `FieldId` constants for `TableId::TempoEvent`.
pub mod tempo_event_field {
    pub const TICK: u32 = 0;
    pub const BPM_MILLI: u32 = 1;
    pub const DELETED: u32 = 2;
    /// Optional, `Step` if absent: songs from before it have no such cell. Not in `COUNT`.
    pub const CURVE: u32 = 3;
    pub const COUNT: usize = 3;
}

/// Canonical `FieldId` constants for `TableId::Track`.
pub mod track_field {
    pub const NAME: u32 = 0;
    pub const KIND: u32 = 1;
    pub const RANK: u32 = 2;
    pub const COLOR_RGB: u32 = 3;
    pub const GAIN_DB: u32 = 4;
    pub const PAN: u32 = 5;
    pub const MUTE: u32 = 6;
    pub const SOLO: u32 = 7;
    pub const OUTPUT_TRACK_ID: u32 = 8;
    pub const DELETED: u32 = 9;
    /// Optional, `Inherit` if absent: songs from before it have no such cell. Not in `COUNT`.
    pub const GROOVE_MODE: u32 = 10;
    pub const COUNT: usize = 10;
}

/// Canonical `FieldId` constants for `TableId::Clip`, with every `ClipKind` flattened.
/// `ClipKindTag::required_fields` lists those that a clip of each kind has.
pub mod clip_field {
    pub const TRACK_ID: u32 = 0;
    pub const NAME: u32 = 1;
    pub const START: u32 = 2;
    pub const MUTE: u32 = 3;
    pub const KIND_TAG: u32 = 4;
    pub const ASSET_HASH: u32 = 5;
    pub const ASSET_OFFSET_SAMPLES: u32 = 6;
    pub const LENGTH_SAMPLES: u32 = 7;
    pub const GAIN_DB: u32 = 8;
    pub const FADE_IN_SAMPLES: u32 = 9;
    pub const FADE_OUT_SAMPLES: u32 = 10;
    pub const DELETED: u32 = 11;
    pub const LENGTH_TICKS: u32 = 12;
    pub const OFFSET_TICKS: u32 = 13;
}

/// Canonical `FieldId` constants for `TableId::Plugin`.
pub mod plugin_field {
    pub const TRACK_ID: u32 = 0;
    pub const SLOT_RANK: u32 = 1;
    pub const PLUGIN_URI: u32 = 2;
    pub const BYPASS: u32 = 3;
    pub const DELETED: u32 = 4;
    /// Optional, no sidechain if absent: songs from before it have no such cell. Not in `COUNT`.
    pub const SIDECHAIN_TRACK_ID: u32 = 5;
    /// Optional, `false` if absent. Not in `COUNT`.
    pub const SIDECHAIN_PRE_FADER: u32 = 6;
    pub const COUNT: usize = 5;
}

/// Canonical `FieldId` constants for `TableId::Automation`.
pub mod automation_field {
    pub const TARGET: u32 = 0;
    pub const TICK: u32 = 1;
    pub const VALUE: u32 = 2;
    pub const CURVE: u32 = 3;
    pub const DELETED: u32 = 4;
    pub const COUNT: usize = 5;
}

/// Canonical `FieldId` constants for `TableId::Route`.
pub mod route_field {
    pub const SRC_TRACK_ID: u32 = 0;
    pub const DST_TRACK_ID: u32 = 1;
    pub const GAIN_DB: u32 = 2;
    pub const PRE_FADER: u32 = 3;
    pub const MUTE: u32 = 4;
    pub const DELETED: u32 = 5;
    pub const COUNT: usize = 6;
}

/// Canonical `FieldId` constants for `TableId::Note`.
pub mod note_field {
    pub const NOTE: u32 = 0;
    pub const COUNT: usize = 1;
}

/// Canonical `FieldId` constants for `TableId::Marker` (PRD 0013 §2.4).
pub mod marker_field {
    pub const TICK: u32 = 0;
    pub const NAME: u32 = 1;
    pub const COLOR_RGB: u32 = 2;
    pub const DELETED: u32 = 3;
    pub const COUNT: usize = 4;
}

/// Canonical `FieldId` constants for `TableId::Groove` (PRD 0020 §2.4).
pub mod groove_field {
    pub const NAME: u32 = 0;
    pub const BASE_TICKS: u32 = 1;
    /// All steps in one cell, so that concurrent edits never mix two patterns.
    pub const STEPS: u32 = 2;
    pub const QUANTIZE_BP: u32 = 3;
    pub const TIMING_BP: u32 = 4;
    pub const RANDOM_BP: u32 = 5;
    pub const VELOCITY_BP: u32 = 6;
    pub const DELETED: u32 = 7;
    pub const COUNT: usize = 8;
}

/// Frozen `#[repr(u8)]` wire tag for `ClipField::KIND_TAG`.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum ClipKindTag {
    Audio = 0,
    Midi = 1,
}

/// Wire discriminant value for `ClipKind::Audio`.
pub const CLIP_KIND_AUDIO_TAG: u8 = ClipKindTag::Audio as u8;

/// Wire discriminant value for `ClipKind::Midi`.
pub const CLIP_KIND_MIDI_TAG: u8 = ClipKindTag::Midi as u8;

impl ClipKindTag {
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Audio),
            1 => Some(Self::Midi),
            _ => None,
        }
    }

    /// Fields that a new clip of this kind must write.
    pub const fn required_fields(self) -> &'static [u32] {
        match self {
            Self::Audio => &[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
            Self::Midi => &[
                clip_field::TRACK_ID,
                clip_field::NAME,
                clip_field::START,
                clip_field::MUTE,
                clip_field::KIND_TAG,
                clip_field::DELETED,
                clip_field::LENGTH_TICKS,
                clip_field::OFFSET_TICKS,
            ],
        }
    }
}

/// Composite primary key for a cell-level LWW register (ADR 0002 §2.1).
#[derive(Copy, Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct CellKey {
    pub table: TableId,
    pub entity_id: EntityId,
    pub field_id: u32,
}

impl CellKey {
    pub const fn new(table: TableId, entity_id: EntityId, field_id: u32) -> Self {
        Self {
            table,
            entity_id,
            field_id,
        }
    }
}

/// Typed cell value carried in LWW registers and `ChangeBatch`es (ADR 0002 §2.1).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", content = "value", rename_all = "snake_case")]
pub enum CellValue {
    Unset,
    Bool(bool),
    U8(u8),
    U32(u32),
    U64(u64),
    FiniteF32(FiniteF32),
    EntityId(EntityId),
    OptEntityId(Option<EntityId>),
    AssetHash(AssetHash),
    Rank(Rank),
    TimelinePos(TimelinePos),
    AutomationTarget(AutomationTarget),
    EnumTag(u8),
    Str(String),
    Note(Note),
    I32(i32),
    GrooveSteps(Vec<GrooveStep>),
    GrooveMode(GrooveMode),
}

/// Single LWW register entry with its winning HLC timestamp.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CellEntry {
    pub key: CellKey,
    pub value: CellValue,
    pub hlc: Hlc,
}

/// Commutative, associative, idempotent LWW register merge (ADR 0002 §2.1).
/// Returns `true` iff `incoming` strictly superseded `current`.
pub fn merge_cell(current: &mut CellEntry, incoming: CellEntry) -> bool {
    debug_assert_eq!(current.key, incoming.key);
    if incoming.hlc > current.hlc {
        *current = incoming;
        true
    } else {
        debug_assert!(incoming.hlc < current.hlc || incoming.value == current.value);
        false
    }
}

/// Atomic multi-cell mutation batch with hoisted HLC (ADR 0002 §2.3).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChangeBatch {
    pub batch_id: EntityId,
    /// Batches of one edit that is too big for one batch share it: one row in the history, and
    /// one revert for all of them (PRD 0017 §3.4). Older peers ignore it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_id: Option<EntityId>,
    pub hlc: Hlc,
    pub label: String,
    pub assets: Vec<AudioAsset>,
    pub writes: Vec<(CellKey, CellValue)>,
}

/// Paginated or live CRDT delta from the Durable Object hub (ADR 0002 §2.5.B).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Delta {
    pub from_seq: u64,
    pub to_seq: u64,
    pub has_more: bool,
    pub assets: Vec<AudioAsset>,
    pub cells: Vec<CellEntry>,
}

/// Acknowledgement returned to the submitting client on `ApplyBatch` / `RevertBatch`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BatchAck {
    pub batch_id: EntityId,
    pub server_seq: u64,
    pub applied_count: u32,
    pub superseded_cells: Vec<CellEntry>,
    pub skipped_conflicts: u32,
    /// Missing on servers from before PRD 0017 §3.6.
    #[serde(default)]
    pub warnings: Vec<BatchWarning>,
}

/// Something in an applied batch that will not sound as written (PRD 0017 §3.6).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BatchWarning {
    /// A string and not an enum, so that a client accepts the codes of a newer server.
    pub code: String,
    /// What it is about, such as `plugins/<id>/params/cutoff_hz`.
    pub path: String,
    pub message: String,
}

/// Protocol error codes shared across Rust & TypeScript (ADR 0002 §2.5.B).
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncErrorCode {
    InvalidBatch,
    ClockSkewExceeded,
    Forbidden,
    BatchNotFound,
    LimitExceeded,
    FrameTooLarge,
    UnsupportedProtocol,
    InvalidCursor,
}

impl fmt::Display for SyncErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let s = match self {
            Self::InvalidBatch => "invalid_batch",
            Self::ClockSkewExceeded => "clock_skew_exceeded",
            Self::Forbidden => "forbidden",
            Self::BatchNotFound => "batch_not_found",
            Self::LimitExceeded => "limit_exceeded",
            Self::FrameTooLarge => "frame_too_large",
            Self::UnsupportedProtocol => "unsupported_protocol",
            Self::InvalidCursor => "invalid_cursor",
        };
        f.write_str(s)
    }
}

/// Actor kind (human collaborator vs. AI agent).
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActorKind {
    Human,
    Agent,
}

/// Authorization role bound to a peer or agent token.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Editor,
    Viewer,
}

/// Connected peer descriptor sent in `Welcome.peers`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerInfo {
    pub actor_id: ActorId,
    pub actor_kind: ActorKind,
    pub display_name: String,
    pub role: Role,
}

/// Ephemeral UI cursor coordinate.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CursorPos {
    pub track_id: Option<EntityId>,
    pub sample: i64,
}

/// Ephemeral high-frequency fader/knob drag target (ADR 0002 §2.5.B).
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "type", content = "value", rename_all = "snake_case")]
pub enum PreviewTarget {
    TrackGain { track_id: EntityId },
    TrackPan { track_id: EntityId },
    RouteGain { route_id: EntityId },
    PluginParam { plugin_id: EntityId, param_id: u32 },
}

/// Ephemeral collaborator presence state (never persisted).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Presence {
    pub playhead_sample: i64,
    pub is_playing: bool,
    pub is_recording: bool,
    pub armed_track_id: Option<EntityId>,
    pub recording_range: Option<(i64, i64)>,
    pub cursor: Option<CursorPos>,
}

/// Ephemeral collaborator live parameter preview (never persisted).
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LivePreview {
    pub target: PreviewTarget,
    pub value: FiniteF32,
}
