//! `daw-crdt`: Cell-level LWW-CRDT, Hybrid Logical Clock (HLC), BLAKE3 `AudioAsset`
//! join-semilattice, ingress validation, unified selective undo/revert, deterministic
//! `SongState` materialization, and VOPR-style Deterministic Simulation Testing (DST).
//!
//! Frozen contract: ADR 0002 (v3) & ADR 0006 (v2).

pub mod asset;
pub mod dst;
pub mod hlc;
pub mod materialize;
pub mod store;
pub mod types;
pub mod validate;
pub mod warnings;

pub use asset::{AssetMergeError, compute_asset_hash, merge_asset};
pub use hlc::{ClockError, Hlc, HlcClock};
pub use materialize::{MaterializeDiagnostic, materialize};
pub use store::{BatchApplyResult, BuiltUndoBatch, CrdtStore, UndoCellSnapshot, UndoRecord};
pub use types::{
    ActorKind, BatchAck, BatchWarning, CLIP_KIND_AUDIO_TAG, CLIP_KIND_MIDI_TAG, CellEntry, CellKey,
    CellValue, ChangeBatch, ClipKindTag, CursorPos, Delta, LivePreview, MAX_AGENT_TOKENS_PER_SONG,
    MAX_ASSETS_PER_BATCH, MAX_BATCH_JSON_BYTES, MAX_BATCH_WARNINGS, MAX_BATCHES_PER_GROUP,
    MAX_CHUNK_BYTES, MAX_CLOCK_DRIFT_MS, MAX_CONNECTED_PEERS, MAX_DELTA_CELLS,
    MAX_DELTA_FRAME_BYTES, MAX_EPHEMERAL_FRAME_BYTES, MAX_HISTORY_BATCHES, MAX_PEAKS_BYTES,
    MAX_SAFE_JS_INT, MAX_TOTAL_ASSETS, MAX_TOTAL_CELLS, MAX_WRITES_PER_BATCH, MAX_WRITES_PER_GROUP,
    MAX_WS_FRAME_BYTES, PeerInfo, Presence, PreviewTarget, Role, SyncErrorCode, TableId,
    automation_field, clip_field, groove_field, limits, marker_field, merge_cell, note_field,
    plugin_field, route_field, song_meta_field, tempo_event_field, track_field,
};
pub use validate::{
    BatchValidationError, validate_batch, validate_batch_json, validate_cell_write,
    validate_entity_completeness,
};
pub use warnings::batch_warnings;
