//! Cell-level LWW-CRDT store, song seeding, atomic batch application, delta
//! merging, and unified two-mode selective undo / server revert (ADR 0002 §2.1, §2.3, §2.6).

use crate::asset::{AssetMergeError, compute_asset_hash, hashed_fields_equal, merge_asset};
use crate::hlc::{ClockError, Hlc, HlcClock};
use crate::types::{
    CellEntry, CellKey, CellValue, ChangeBatch, Delta, TableId, merge_cell, plugin_field,
    song_meta_field, tempo_event_field, track_field,
};
use daw_model::limits::{
    CANONICAL_SAMPLE_RATE_HZ, DEFAULT_BPM_MILLI, MASTER_DEFAULT_COLOR_RGB, MAX_STRING_BYTES, PPQ,
};
use daw_model::{
    ActorId, AssetHash, AudioAsset, AutomationCurve, EntityId, FiniteF32, Note, Rank, TrackKind,
};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::collections::{BTreeMap, BTreeSet};

/// Snapshot of a single cell's prior state captured atomically when a batch applies.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct UndoCellSnapshot {
    pub key: CellKey,
    pub prev_value: Option<CellValue>,
    pub prev_hlc: Option<Hlc>,
}

/// Durable undo payload captured atomically when a `ChangeBatch` applies.
/// Used identically by Mode 1 (local selective undo) and Mode 2 (DO `RevertBatch`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct UndoRecord {
    pub batch_id: EntityId,
    pub hlc: Hlc,
    pub label: String,
    pub cells: Vec<UndoCellSnapshot>,
}

/// Result of applying a `ChangeBatch` to a `CrdtStore`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BatchApplyResult {
    /// Total winning mutations (winning cell updates + new/peaks-advanced assets).
    pub applied_count: u32,
    /// Cells that strictly won LWW merge.
    pub winning_cells: Vec<CellEntry>,
    /// Assets that were newly inserted or whose `peaks_hash` strictly increased.
    pub winning_assets: Vec<AudioAsset>,
    /// Existing higher-or-equal HLC cells that superseded writes in this batch.
    pub superseded_cells: Vec<CellEntry>,
    /// Atomic undo record covering only the winning cell writes.
    pub undo_record: UndoRecord,
}

/// Result of building a Mode 1 selective undo or Mode 2 server revert batch.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BuiltUndoBatch {
    pub batch: ChangeBatch,
    pub skipped_conflicts: u32,
}

#[derive(Serialize, Deserialize)]
struct StoreSnapshot {
    cells: Vec<CellEntry>,
    assets: Vec<AudioAsset>,
}

/// Canonical deterministic CRDT state container (`BTreeMap`-backed across native & `wasm32`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CrdtStore {
    pub cells: BTreeMap<CellKey, CellEntry>,
    pub assets: BTreeMap<AssetHash, AudioAsset>,
}

impl Serialize for CrdtStore {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let snap = StoreSnapshot {
            cells: self.cells.values().cloned().collect(),
            assets: self.assets.values().cloned().collect(),
        };
        snap.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for CrdtStore {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let snap = StoreSnapshot::deserialize(deserializer)?;
        let mut cells = BTreeMap::new();
        for entry in snap.cells {
            cells.insert(entry.key, entry);
        }
        let mut assets = BTreeMap::new();
        for asset in snap.assets {
            assets.insert(asset.hash, asset);
        }
        Ok(Self { cells, assets })
    }
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

impl CrdtStore {
    /// Creates an empty, unseeded `CrdtStore`.
    pub fn new() -> Self {
        Self::default()
    }

    /// Creates a canonically seeded `CrdtStore` at `Hlc(0, 0, server_actor_id)`
    /// (ADR 0002 §2.3 & §2.4):
    /// - `SongMeta` (`48_000 Hz`, `960 PPQ`, `4/4`, `master_track_id`)
    /// - Singleton `Master` track (`color_rgb = MASTER_DEFAULT_COLOR_RGB`, `0x007B_8794`)
    /// - Initial `TempoEvent` at `tick = 0`, `bpm_milli = 120_000`
    pub fn new_seeded(
        server_actor_id: ActorId,
        master_track_id: EntityId,
        initial_tempo_event_id: EntityId,
    ) -> Self {
        let mut store = Self::new();
        let seed_hlc = Hlc::seed(server_actor_id);

        let mut put = |table: TableId, entity_id: EntityId, field_id: u32, value: CellValue| {
            let key = CellKey::new(table, entity_id, field_id);
            store.cells.insert(
                key,
                CellEntry {
                    key,
                    value,
                    hlc: seed_hlc,
                },
            );
        };

        // SongMeta (EntityId::NIL)
        put(
            TableId::SongMeta,
            EntityId::NIL,
            song_meta_field::TITLE,
            CellValue::Str("Untitled Song".to_string()),
        );
        put(
            TableId::SongMeta,
            EntityId::NIL,
            song_meta_field::SAMPLE_RATE_HZ,
            CellValue::U32(CANONICAL_SAMPLE_RATE_HZ),
        );
        put(
            TableId::SongMeta,
            EntityId::NIL,
            song_meta_field::PPQ,
            CellValue::U32(PPQ),
        );
        put(
            TableId::SongMeta,
            EntityId::NIL,
            song_meta_field::TIME_SIG_NUM,
            CellValue::U8(4),
        );
        put(
            TableId::SongMeta,
            EntityId::NIL,
            song_meta_field::TIME_SIG_DEN,
            CellValue::U8(4),
        );
        put(
            TableId::SongMeta,
            EntityId::NIL,
            song_meta_field::MASTER_TRACK_ID,
            CellValue::EntityId(master_track_id),
        );

        // Singleton Master track (Slate 0x7B8794 per ADR 0008 §2.3.D)
        put(
            TableId::Track,
            master_track_id,
            track_field::NAME,
            CellValue::Str("Master".to_string()),
        );
        put(
            TableId::Track,
            master_track_id,
            track_field::KIND,
            CellValue::EnumTag(TrackKind::Master as u8),
        );
        put(
            TableId::Track,
            master_track_id,
            track_field::RANK,
            CellValue::Rank(Rank::first()),
        );
        put(
            TableId::Track,
            master_track_id,
            track_field::COLOR_RGB,
            CellValue::U32(MASTER_DEFAULT_COLOR_RGB),
        );
        put(
            TableId::Track,
            master_track_id,
            track_field::GAIN_DB,
            CellValue::FiniteF32(FiniteF32::ZERO),
        );
        put(
            TableId::Track,
            master_track_id,
            track_field::PAN,
            CellValue::FiniteF32(FiniteF32::ZERO),
        );
        put(
            TableId::Track,
            master_track_id,
            track_field::MUTE,
            CellValue::Bool(false),
        );
        put(
            TableId::Track,
            master_track_id,
            track_field::SOLO,
            CellValue::Bool(false),
        );
        put(
            TableId::Track,
            master_track_id,
            track_field::OUTPUT_TRACK_ID,
            CellValue::OptEntityId(None),
        );
        put(
            TableId::Track,
            master_track_id,
            track_field::DELETED,
            CellValue::Bool(false),
        );

        // Initial tick=0, 120.000 BPM TempoEvent
        put(
            TableId::TempoEvent,
            initial_tempo_event_id,
            tempo_event_field::TICK,
            CellValue::U64(0),
        );
        put(
            TableId::TempoEvent,
            initial_tempo_event_id,
            tempo_event_field::BPM_MILLI,
            CellValue::U32(DEFAULT_BPM_MILLI),
        );
        put(
            TableId::TempoEvent,
            initial_tempo_event_id,
            tempo_event_field::DELETED,
            CellValue::Bool(false),
        );

        store
    }

    /// Returns `true` if any cell exists for `(table, entity_id)`.
    pub fn entity_exists(&self, table: TableId, entity_id: EntityId) -> bool {
        let start = CellKey::new(table, entity_id, 0);
        let end = CellKey::new(table, entity_id, u32::MAX);
        self.cells.range(start..=end).next().is_some()
    }

    /// Merges a single `CellEntry` into the store. Returns `true` iff it won.
    pub fn apply_cell(&mut self, incoming: CellEntry) -> bool {
        if let Some(current) = self.cells.get_mut(&incoming.key) {
            merge_cell(current, incoming)
        } else {
            self.cells.insert(incoming.key, incoming);
            true
        }
    }

    /// Verifies and merges a single `AudioAsset` into the G-Set + `max(peaks_hash)` semilattice.
    /// Returns `Ok(true)` iff the asset was newly inserted or its `peaks_hash` strictly increased.
    pub fn apply_asset(&mut self, incoming: AudioAsset) -> Result<bool, AssetMergeError> {
        let computed = compute_asset_hash(&incoming);
        if incoming.hash != computed {
            return Err(AssetMergeError::HashMismatch {
                declared: incoming.hash,
                computed,
            });
        }
        if let Some(current) = self.assets.get_mut(&incoming.hash) {
            merge_asset(current, incoming)
        } else {
            self.assets.insert(incoming.hash, incoming);
            Ok(true)
        }
    }

    /// Pre-checks every asset in a slice so batch/delta application is atomic on error.
    fn precheck_assets(&self, assets: &[AudioAsset]) -> Result<(), AssetMergeError> {
        let mut seen_in_batch: BTreeMap<AssetHash, &AudioAsset> = BTreeMap::new();
        for incoming in assets {
            let computed = compute_asset_hash(incoming);
            if incoming.hash != computed {
                return Err(AssetMergeError::HashMismatch {
                    declared: incoming.hash,
                    computed,
                });
            }
            if let Some(existing) = self.assets.get(&incoming.hash)
                && !hashed_fields_equal(existing, incoming)
            {
                return Err(AssetMergeError::ContentMismatch {
                    hash: incoming.hash,
                });
            }
            if let Some(prev) = seen_in_batch.insert(incoming.hash, incoming)
                && !hashed_fields_equal(prev, incoming)
            {
                return Err(AssetMergeError::ContentMismatch {
                    hash: incoming.hash,
                });
            }
        }
        Ok(())
    }

    /// Atomically applies a `ChangeBatch` to the store, returning winning items,
    /// superseded cells, and the captured `UndoRecord`.
    pub fn apply_batch(
        &mut self,
        batch: &ChangeBatch,
    ) -> Result<BatchApplyResult, AssetMergeError> {
        self.precheck_assets(&batch.assets)?;

        let mut applied_count: u32 = 0;
        let mut winning_assets = Vec::new();
        let mut winning_cells = Vec::new();
        let mut superseded_cells = Vec::new();
        let mut undo_cells = Vec::new();

        for asset in &batch.assets {
            let changed = self.apply_asset(asset.clone())?;
            if changed {
                applied_count = applied_count.saturating_add(1);
                if let Some(merged) = self.assets.get(&asset.hash) {
                    winning_assets.push(merged.clone());
                }
            }
        }

        for (key, value) in &batch.writes {
            let incoming = CellEntry {
                key: *key,
                value: value.clone(),
                hlc: batch.hlc,
            };
            if let Some(current) = self.cells.get_mut(key) {
                if incoming.hlc > current.hlc {
                    undo_cells.push(UndoCellSnapshot {
                        key: *key,
                        prev_value: Some(current.value.clone()),
                        prev_hlc: Some(current.hlc),
                    });
                    *current = incoming.clone();
                    winning_cells.push(incoming);
                    applied_count = applied_count.saturating_add(1);
                } else {
                    debug_assert!(incoming.hlc < current.hlc || incoming.value == current.value);
                    superseded_cells.push(current.clone());
                }
            } else {
                undo_cells.push(UndoCellSnapshot {
                    key: *key,
                    prev_value: None,
                    prev_hlc: None,
                });
                self.cells.insert(*key, incoming.clone());
                winning_cells.push(incoming);
                applied_count = applied_count.saturating_add(1);
            }
        }

        Ok(BatchApplyResult {
            applied_count,
            winning_cells,
            winning_assets,
            superseded_cells,
            undo_record: UndoRecord {
                batch_id: batch.batch_id,
                hlc: batch.hlc,
                label: batch.label.clone(),
                cells: undo_cells,
            },
        })
    }

    /// Commutatively and idempotently merges a `Delta` into the store.
    /// Returns the count of winning asset and cell updates.
    pub fn merge_delta(&mut self, delta: &Delta) -> Result<u32, AssetMergeError> {
        self.precheck_assets(&delta.assets)?;

        let mut applied_count: u32 = 0;
        for asset in &delta.assets {
            if self.apply_asset(asset.clone())? {
                applied_count = applied_count.saturating_add(1);
            }
        }
        for entry in &delta.cells {
            if self.apply_cell(entry.clone()) {
                applied_count = applied_count.saturating_add(1);
            }
        }
        Ok(applied_count)
    }

    /// Unified 4-rule selective cell-revert core shared by Mode 1 (`build_selective_undo`)
    /// and Mode 2 (`build_revert_batch`) per ADR 0002 §2.6:
    /// 1. Newly created entity (`table.deleted_field_id()` present and had `prev_value == None`):
    ///    emit **only** `(entity, Deleted) = Bool(true)` if its current HLC still equals `target.hlc`.
    /// 2. Newly written `PluginParam` or `PadSample` (`prev_value == None`): emit `CellValue::Unset`.
    /// 3. Modified existing field (`prev_value == Some(v)`): restore `v`.
    ///    Newly written tempo `Curve` or plugin sidechain field (`prev_value == None`): emit its
    ///    default.
    ///    Newly written `Note` (`prev_value == None`): emit the same note with `deleted = true`.
    /// 4. Overwritten by another collaborator (`current_hlc != target.hlc`) or unexpected
    ///    `prev_value == None` on any other non-create cell: skip and increment
    ///    `skipped_conflicts`.
    ///
    /// `AudioAsset` G-Set entries are never removed.
    fn compute_revert_writes(&self, target: &UndoRecord) -> (Vec<(CellKey, CellValue)>, u32) {
        let mut newly_created: BTreeSet<(TableId, EntityId)> = BTreeSet::new();
        for snap in &target.cells {
            if snap.prev_value.is_none()
                && snap.key.table.deleted_field_id() == Some(snap.key.field_id)
            {
                newly_created.insert((snap.key.table, snap.key.entity_id));
            }
        }

        let mut writes = Vec::new();
        let mut skipped_conflicts: u32 = 0;

        for snap in &target.cells {
            let Some(current) = self
                .cells
                .get(&snap.key)
                .filter(|entry| entry.hlc == target.hlc)
            else {
                skipped_conflicts = skipped_conflicts.saturating_add(1);
                continue;
            };

            if newly_created.contains(&(snap.key.table, snap.key.entity_id)) {
                // Newly created entity: emit ONLY Deleted = true so Redo resurrects a complete entity.
                if snap.key.table.deleted_field_id() == Some(snap.key.field_id) {
                    writes.push((snap.key, CellValue::Bool(true)));
                }
                continue;
            }

            match (&snap.prev_value, &current.value) {
                (Some(prev), _) => {
                    writes.push((snap.key, prev.clone()));
                }
                (None, _)
                    if matches!(snap.key.table, TableId::PluginParam | TableId::PadSample) =>
                {
                    writes.push((snap.key, CellValue::Unset));
                }
                (None, _)
                    if snap.key.table == TableId::TempoEvent
                        && snap.key.field_id == tempo_event_field::CURVE =>
                {
                    // Absent means `Step`.
                    let step = CellValue::EnumTag(AutomationCurve::Step as u8);
                    writes.push((snap.key, step));
                }
                (None, _)
                    if snap.key.table == TableId::Plugin
                        && snap.key.field_id == plugin_field::SIDECHAIN_TRACK_ID =>
                {
                    writes.push((snap.key, CellValue::OptEntityId(None)));
                }
                (None, _)
                    if snap.key.table == TableId::Plugin
                        && snap.key.field_id == plugin_field::SIDECHAIN_PRE_FADER =>
                {
                    writes.push((snap.key, CellValue::Bool(false)));
                }
                (None, CellValue::Note(note)) => {
                    let deleted = Note {
                        deleted: true,
                        ..*note
                    };
                    writes.push((snap.key, CellValue::Note(deleted)));
                }
                (None, _) => {
                    // Unexpected prev_value == None on any other non-create cell.
                    skipped_conflicts = skipped_conflicts.saturating_add(1);
                }
            }
        }

        (writes, skipped_conflicts)
    }

    /// Mode 1: Local human selective undo (0 RTT, offline-capable, ADR 0002 §2.6).
    pub fn build_selective_undo(
        &self,
        target: &UndoRecord,
        new_batch_id: EntityId,
        new_hlc: Hlc,
        label: Option<String>,
    ) -> BuiltUndoBatch {
        let (writes, skipped_conflicts) = self.compute_revert_writes(target);
        let label = label
            .map(|l| truncate_utf8_bytes(&l, MAX_STRING_BYTES))
            .unwrap_or_else(|| {
                truncate_utf8_bytes(&format!("Undo: {}", target.label), MAX_STRING_BYTES)
            });
        BuiltUndoBatch {
            batch: ChangeBatch {
                group_id: None,
                batch_id: new_batch_id,
                hlc: new_hlc,
                label,
                assets: Vec::new(),
                writes,
            },
            skipped_conflicts,
        }
    }

    /// Mode 2: Server/DO historical `RevertBatch` (ADR 0002 §2.6).
    /// Advances `server_clock` strictly past `max(server_now_ms, target.hlc)` under
    /// `server_clock.actor_id()` and constructs the canonical revert `ChangeBatch`.
    pub fn build_revert_batch(
        &self,
        target: &UndoRecord,
        new_batch_id: EntityId,
        server_clock: &mut HlcClock,
        server_now_ms: u64,
        label: Option<String>,
    ) -> Result<BuiltUndoBatch, ClockError> {
        let new_hlc =
            server_clock.tick_past(target.hlc.wall_ms, target.hlc.counter, server_now_ms)?;
        let (writes, skipped_conflicts) = self.compute_revert_writes(target);
        let label = label
            .map(|l| truncate_utf8_bytes(&l, MAX_STRING_BYTES))
            .unwrap_or_else(|| {
                truncate_utf8_bytes(&format!("Revert: {}", target.label), MAX_STRING_BYTES)
            });
        Ok(BuiltUndoBatch {
            batch: ChangeBatch {
                group_id: None,
                batch_id: new_batch_id,
                hlc: new_hlc,
                label,
                assets: Vec::new(),
                writes,
            },
            skipped_conflicts,
        })
    }

    /// Canonical deterministic byte representation of the entire `CrdtStore`
    /// (`BTreeMap`-ordered cells + assets) for byte-for-byte convergence assertions.
    pub fn canonical_bytes(&self) -> Vec<u8> {
        serde_json::to_vec(self).expect("CrdtStore canonical JSON serialization is infallible")
    }
}
