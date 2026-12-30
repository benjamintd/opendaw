//! Deterministic Simulation Testing (DST) harness inspired by TigerBeetle's VOPR
//! (ADR 0006 Pillar 2, ADR 0002 §2.5.B & §3).
//!
//! Runs 2–8 virtual peers (`human` + `agent`) against 1 simulated SQLite Durable Object hub
//! in two explicit phases:
//! 1. **Fault-injection phase:** concurrent edits, `peaks_hash` collisions, packet drops,
//!    duplicates, reordering, partitions, paginated `Delta` catch-up interleaved with live
//!    broadcasts (`SyncPull` gap recovery), clock skew + `ClockSkewExceeded` re-stamping,
//!    agent monotonic `last_hlc` enforcement, Mode 1 local selective undo, and Mode 2 server
//!    `RevertBatch` -> redo chains.
//! 2. **Heal-and-drain phase:** heals all partitions, stops new faults/edits, drains all queues,
//!    and asserts bounded convergence (`<= 1_000` ticks) to byte-for-byte identical canonical
//!    `CrdtStore` and bit-for-bit identical materialized `(SongState, Vec<MaterializeDiagnostic>)`.

use crate::asset::compute_asset_hash;
use crate::hlc::{Hlc, HlcClock};
use crate::materialize::{MaterializeDiagnostic, materialize};
use crate::store::{CrdtStore, UndoRecord};
use crate::types::{
    ActorKind, BatchAck, CellEntry, CellKey, CellValue, ChangeBatch, ClipKindTag, Delta,
    MAX_CLOCK_DRIFT_MS, MAX_HISTORY_BATCHES, SyncErrorCode, TableId, automation_field, clip_field,
    groove_field, marker_field, note_field, plugin_field, route_field, song_meta_field,
    tempo_event_field, track_field,
};
use crate::validate::validate_batch;
use daw_model::limits::{ASSET_CHUNK_SAMPLES, CANONICAL_SAMPLE_RATE_HZ, MAX_COLOR_RGB};
use daw_model::{
    ActorId, AssetHash, AudioAsset, AudioCodec, AutomationCurve, AutomationTarget, EntityId,
    FiniteF32, GrooveMode, GrooveStep, Note, Rank, SongState, TimelinePos, TrackKind,
};
use std::collections::{BTreeMap, BTreeSet};

/// Maximum drain ticks allowed for full convergence after partitions heal (ADR 0006 Pillar 2).
pub const MAX_DRAIN_TICKS: u32 = 1_000;

/// Deterministic zero-dependency SplitMix64 + Xoshiro256** PRNG.
#[derive(Clone, Debug)]
pub struct SimRng {
    state: [u64; 4],
}

impl SimRng {
    pub fn from_seed(seed: u64) -> Self {
        let mut sm = seed;
        let mut next_sm = || {
            sm = sm.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let mut z = sm;
            z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            z ^ (z >> 31)
        };
        let state = [next_sm(), next_sm(), next_sm(), next_sm()];
        Self { state }
    }

    pub fn next_u64(&mut self) -> u64 {
        let result = self.state[1].wrapping_mul(5).rotate_left(7).wrapping_mul(9);
        let t = self.state[1] << 17;
        self.state[2] ^= self.state[0];
        self.state[3] ^= self.state[1];
        self.state[1] ^= self.state[2];
        self.state[0] ^= self.state[3];
        self.state[2] ^= t;
        self.state[3] = self.state[3].rotate_left(45);
        result
    }

    pub fn range_u64(&mut self, lo: u64, hi_inclusive: u64) -> u64 {
        debug_assert!(lo <= hi_inclusive);
        let span = hi_inclusive - lo;
        if span == u64::MAX {
            return self.next_u64();
        }
        lo + (self.next_u64() % (span + 1))
    }

    pub fn range_usize(&mut self, lo: usize, hi_exclusive: usize) -> usize {
        debug_assert!(lo < hi_exclusive);
        lo + (self.next_u64() as usize % (hi_exclusive - lo))
    }

    pub fn chance(&mut self, numerator: u64, denominator: u64) -> bool {
        (self.next_u64() % denominator) < numerator
    }

    pub fn next_entity_id(&mut self) -> EntityId {
        let mut bytes = [0u8; 16];
        bytes[..8].copy_from_slice(&self.next_u64().to_be_bytes());
        bytes[8..].copy_from_slice(&self.next_u64().to_be_bytes());
        // Ensure never EntityId::NIL
        if bytes == [0u8; 16] {
            bytes[15] = 1;
        }
        EntityId::from_bytes(bytes)
    }

    pub fn next_actor_id(&mut self) -> ActorId {
        let mut bytes = [0u8; 16];
        bytes[..8].copy_from_slice(&self.next_u64().to_be_bytes());
        bytes[8..].copy_from_slice(&self.next_u64().to_be_bytes());
        if bytes == [0u8; 16] {
            bytes[15] = 2;
        }
        ActorId::from_bytes(bytes)
    }

    pub fn next_hash(&mut self) -> AssetHash {
        let mut bytes = [0u8; 32];
        for chunk in bytes.chunks_exact_mut(8) {
            chunk.copy_from_slice(&self.next_u64().to_be_bytes());
        }
        AssetHash::from_bytes(bytes)
    }
}

/// Simulation statistics returned on successful convergence.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SimReport {
    pub seed: u64,
    pub peer_count: usize,
    pub fault_ticks: u32,
    pub drain_ticks: u32,
    pub final_head_seq: u64,
    pub total_cells: usize,
    pub total_assets: usize,
    pub clock_skew_rejections: u32,
    pub monotonic_hlc_rejections: u32,
    pub peaks_collisions_resolved: u32,
    pub local_undos_submitted: u32,
    pub server_reverts_applied: u32,
    pub paginated_deltas_sent: u32,
    pub sync_pull_gap_recoveries: u32,
}

#[derive(Clone, Debug)]
enum ClientToHub {
    SyncPull {
        since_seq: u64,
    },
    ApplyBatch {
        batch: ChangeBatch,
    },
    RevertBatch {
        target_batch_id: EntityId,
        new_batch_id: EntityId,
        label: Option<String>,
    },
}

#[derive(Clone, Debug)]
enum HubToClient {
    Delta(Delta),
    BatchAck(BatchAck),
    Error {
        code: SyncErrorCode,
        batch_id: Option<EntityId>,
        server_now_ms: Option<u64>,
        min_hlc: Option<Hlc>,
    },
}

#[derive(Clone, Debug)]
enum PacketPayload {
    ToHub { peer: usize, msg: ClientToHub },
    ToClient { peer: usize, msg: HubToClient },
}

#[derive(Clone, Debug)]
struct InFlightPacket {
    deliver_at_tick: u32,
    payload: PacketPayload,
}

#[derive(Clone, Debug)]
struct HubHistoryEntry {
    server_seq: u64,
    batch_id: EntityId,
    undo_record: UndoRecord,
    ack: BatchAck,
}

struct SimHub {
    master_track_id: EntityId,
    server_clock: HlcClock,
    server_now_ms: u64,
    head_seq: u64,
    max_delta_cells: usize,
    store: CrdtStore,
    cell_seqs: BTreeMap<CellKey, u64>,
    asset_seqs: BTreeMap<AssetHash, u64>,
    peer_last_hlc: BTreeMap<ActorId, (u64, u16)>,
    history_by_seq: BTreeMap<u64, HubHistoryEntry>,
    seq_by_batch_id: BTreeMap<EntityId, u64>,
    /// Tracks all `(CellKey, Hlc) -> CellValue` ever accepted to verify zero HLC collisions.
    hlc_audit: BTreeMap<(CellKey, Hlc), CellValue>,
}

impl SimHub {
    fn new(
        server_actor_id: ActorId,
        master_track_id: EntityId,
        initial_tempo_event_id: EntityId,
        start_ms: u64,
        max_delta_cells: usize,
    ) -> Self {
        let store = CrdtStore::new_seeded(server_actor_id, master_track_id, initial_tempo_event_id);
        let mut cell_seqs = BTreeMap::new();
        let mut hlc_audit = BTreeMap::new();
        for (&key, entry) in &store.cells {
            cell_seqs.insert(key, 1);
            hlc_audit.insert((key, entry.hlc), entry.value.clone());
        }
        Self {
            master_track_id,
            server_clock: HlcClock::new(server_actor_id),
            server_now_ms: start_ms,
            head_seq: 1,
            max_delta_cells: max_delta_cells.max(4),
            store,
            cell_seqs,
            asset_seqs: BTreeMap::new(),
            peer_last_hlc: BTreeMap::new(),
            history_by_seq: BTreeMap::new(),
            seq_by_batch_id: BTreeMap::new(),
            hlc_audit,
        }
    }

    fn audit_hlc_collision(&mut self, entry: &CellEntry) {
        if let Some(prev_val) = self.hlc_audit.get(&(entry.key, entry.hlc)) {
            assert_eq!(
                prev_val, &entry.value,
                "HLC collision with conflicting values for {:?} at {:?}",
                entry.key, entry.hlc
            );
        } else {
            self.hlc_audit
                .insert((entry.key, entry.hlc), entry.value.clone());
        }
    }

    /// Exact whole-`server_seq` pagination per ADR 0002 §2.5.B.
    fn build_delta(&self, since_seq: u64) -> Result<Delta, SyncErrorCode> {
        if since_seq > self.head_seq {
            return Err(SyncErrorCode::InvalidCursor);
        }
        let mut buckets_cells: BTreeMap<u64, Vec<CellEntry>> = BTreeMap::new();
        for (&key, &seq) in &self.cell_seqs {
            if seq > since_seq
                && let Some(entry) = self.store.cells.get(&key)
            {
                buckets_cells.entry(seq).or_default().push(entry.clone());
            }
        }
        let mut buckets_assets: BTreeMap<u64, Vec<AudioAsset>> = BTreeMap::new();
        for (&hash, &seq) in &self.asset_seqs {
            if seq > since_seq
                && let Some(asset) = self.store.assets.get(&hash)
            {
                buckets_assets.entry(seq).or_default().push(asset.clone());
            }
        }

        let all_seqs: BTreeSet<u64> = buckets_cells
            .keys()
            .chain(buckets_assets.keys())
            .copied()
            .collect();

        let mut cells = Vec::new();
        let mut assets = Vec::new();
        let mut to_seq = since_seq;
        let mut has_more = false;

        for seq in all_seqs {
            let bucket_cells = buckets_cells.remove(&seq).unwrap_or_default();
            let bucket_assets = buckets_assets.remove(&seq).unwrap_or_default();
            if !cells.is_empty() && cells.len() + bucket_cells.len() > self.max_delta_cells {
                has_more = true;
                break;
            }
            cells.extend(bucket_cells);
            assets.extend(bucket_assets);
            to_seq = seq;
        }

        if !has_more {
            to_seq = self.head_seq;
        }

        Ok(Delta {
            from_seq: since_seq,
            to_seq,
            has_more,
            assets,
            cells,
        })
    }

    fn record_history(&mut self, entry: HubHistoryEntry) {
        self.seq_by_batch_id
            .insert(entry.batch_id, entry.server_seq);
        self.history_by_seq.insert(entry.server_seq, entry);
        while self.history_by_seq.len() > MAX_HISTORY_BATCHES {
            if let Some((&oldest_seq, _)) = self.history_by_seq.iter().next()
                && let Some(removed) = self.history_by_seq.remove(&oldest_seq)
            {
                self.seq_by_batch_id.remove(&removed.batch_id);
            }
        }
    }

    fn apply_batch(
        &mut self,
        expected_actor: ActorId,
        batch: &ChangeBatch,
        report: &mut SimReport,
    ) -> Result<(BatchAck, Option<Delta>), HubToClient> {
        // 1. Idempotency check first.
        if let Some(&seq) = self.seq_by_batch_id.get(&batch.batch_id)
            && let Some(hist) = self.history_by_seq.get(&seq)
        {
            let mut cached = hist.ack.clone();
            cached.superseded_cells.clear();
            return Ok((cached, None));
        }

        // 2. Ingress validation (including drift guard & actor binding).
        let raw_json_len = serde_json::to_vec(batch)
            .expect("ChangeBatch serialization")
            .len();
        if let Err(err) = validate_batch(
            batch,
            self.master_track_id,
            expected_actor,
            self.server_now_ms,
            raw_json_len,
        ) {
            let code = err.sync_error_code();
            if code == SyncErrorCode::ClockSkewExceeded {
                report.clock_skew_rejections += 1;
            }
            let min_hlc = self
                .peer_last_hlc
                .get(&expected_actor)
                .map(|&(w, c)| Hlc::new(w, c, expected_actor));
            return Err(HubToClient::Error {
                code,
                batch_id: Some(batch.batch_id),
                server_now_ms: Some(self.server_now_ms),
                min_hlc,
            });
        }

        // 3. Monotonic per-actor HLC check (both WS & HTTP / human & agent).
        let stamp = (batch.hlc.wall_ms, batch.hlc.counter);
        if let Some(&last_stamp) = self.peer_last_hlc.get(&expected_actor)
            && stamp <= last_stamp
        {
            report.monotonic_hlc_rejections += 1;
            return Err(HubToClient::Error {
                code: SyncErrorCode::ClockSkewExceeded,
                batch_id: Some(batch.batch_id),
                server_now_ms: Some(self.server_now_ms),
                min_hlc: Some(Hlc::new(last_stamp.0, last_stamp.1, expected_actor)),
            });
        }

        // Track peaks_hash collision before apply.
        let mut peaks_advanced = 0u32;
        for asset in &batch.assets {
            if let Some(existing) = self.store.assets.get(&asset.hash)
                && asset.peaks_hash > existing.peaks_hash
            {
                peaks_advanced += 1;
            }
        }

        // 4. Apply atomically.
        let apply_res = self
            .store
            .apply_batch(batch)
            .expect("validated batch must apply cleanly");

        report.peaks_collisions_resolved += peaks_advanced;
        self.peer_last_hlc.insert(expected_actor, stamp);

        for entry in &apply_res.winning_cells {
            self.audit_hlc_collision(entry);
        }

        if apply_res.applied_count == 0 {
            let ack = BatchAck {
                warnings: vec![],
                batch_id: batch.batch_id,
                server_seq: self.head_seq,
                applied_count: 0,
                superseded_cells: apply_res.superseded_cells,
                skipped_conflicts: 0,
            };
            return Ok((ack, None));
        }

        let prev_seq = self.head_seq;
        self.head_seq += 1;
        let new_seq = self.head_seq;

        for entry in &apply_res.winning_cells {
            self.cell_seqs.insert(entry.key, new_seq);
        }
        for asset in &apply_res.winning_assets {
            self.asset_seqs.insert(asset.hash, new_seq);
        }

        let ack = BatchAck {
            warnings: vec![],
            batch_id: batch.batch_id,
            server_seq: new_seq,
            applied_count: apply_res.applied_count,
            superseded_cells: apply_res.superseded_cells,
            skipped_conflicts: 0,
        };

        self.record_history(HubHistoryEntry {
            server_seq: new_seq,
            batch_id: batch.batch_id,
            undo_record: apply_res.undo_record,
            ack: ack.clone(),
        });

        let live_delta = Delta {
            from_seq: prev_seq,
            to_seq: new_seq,
            has_more: false,
            assets: apply_res.winning_assets,
            cells: apply_res.winning_cells,
        };

        Ok((ack, Some(live_delta)))
    }

    fn revert_batch(
        &mut self,
        target_batch_id: EntityId,
        new_batch_id: EntityId,
        label: Option<String>,
        report: &mut SimReport,
    ) -> Result<(BatchAck, Option<Delta>), HubToClient> {
        // 1. Idempotency check on new_batch_id first.
        if let Some(&seq) = self.seq_by_batch_id.get(&new_batch_id)
            && let Some(hist) = self.history_by_seq.get(&seq)
        {
            let mut cached = hist.ack.clone();
            cached.superseded_cells.clear();
            return Ok((cached, None));
        }

        // 2. Look up target_batch_id in history.
        let Some(&target_seq) = self.seq_by_batch_id.get(&target_batch_id) else {
            return Err(HubToClient::Error {
                code: SyncErrorCode::BatchNotFound,
                batch_id: Some(new_batch_id),
                server_now_ms: Some(self.server_now_ms),
                min_hlc: None,
            });
        };
        let target_record = self
            .history_by_seq
            .get(&target_seq)
            .expect("history entry exists")
            .undo_record
            .clone();

        // 3. Build revert batch under server_actor_id strictly past max(server_now_ms, target.hlc).
        let built = self
            .store
            .build_revert_batch(
                &target_record,
                new_batch_id,
                &mut self.server_clock,
                self.server_now_ms,
                label,
            )
            .expect("server clock tick_past should not overflow");

        let apply_res = self
            .store
            .apply_batch(&built.batch)
            .expect("server revert batch must apply cleanly");

        for entry in &apply_res.winning_cells {
            self.audit_hlc_collision(entry);
        }

        if apply_res.applied_count == 0 {
            let ack = BatchAck {
                warnings: vec![],
                batch_id: new_batch_id,
                server_seq: self.head_seq,
                applied_count: 0,
                superseded_cells: apply_res.superseded_cells,
                skipped_conflicts: built.skipped_conflicts,
            };
            return Ok((ack, None));
        }

        report.server_reverts_applied += 1;

        let prev_seq = self.head_seq;
        self.head_seq += 1;
        let new_seq = self.head_seq;

        for entry in &apply_res.winning_cells {
            self.cell_seqs.insert(entry.key, new_seq);
        }

        let ack = BatchAck {
            warnings: vec![],
            batch_id: new_batch_id,
            server_seq: new_seq,
            applied_count: apply_res.applied_count,
            superseded_cells: apply_res.superseded_cells,
            skipped_conflicts: built.skipped_conflicts,
        };

        self.record_history(HubHistoryEntry {
            server_seq: new_seq,
            batch_id: new_batch_id,
            undo_record: apply_res.undo_record,
            ack: ack.clone(),
        });

        let live_delta = Delta {
            from_seq: prev_seq,
            to_seq: new_seq,
            has_more: false,
            assets: Vec::new(),
            cells: apply_res.winning_cells,
        };

        Ok((ack, Some(live_delta)))
    }
}

#[derive(Clone, Debug)]
struct PendingBatch {
    batch: ChangeBatch,
    optimistically_applied: bool,
    last_sent_tick: u32,
}

struct SimPeer {
    actor_id: ActorId,
    kind: ActorKind,
    clock: HlcClock,
    /// Intrinsic physical clock drift relative to hub wall time (ms).
    raw_skew_ms: i64,
    /// Learned correction offset from server `Welcome` / `Error.server_now_ms`.
    clock_offset_ms: i64,
    store: CrdtStore,
    last_seen_seq: u64,
    partitioned: bool,
    undo_stack: Vec<UndoRecord>,
    pending_batch: Option<PendingBatch>,
    last_pull_tick: u32,
}

impl SimPeer {
    fn raw_local_now_ms(&self, hub_now_ms: u64) -> u64 {
        (hub_now_ms as i64).saturating_add(self.raw_skew_ms).max(1) as u64
    }

    fn adjusted_now_ms(&self, hub_now_ms: u64) -> u64 {
        (self.raw_local_now_ms(hub_now_ms) as i64)
            .saturating_add(self.clock_offset_ms)
            .max(1) as u64
    }
}

/// Deterministic simulation world for `daw-crdt` convergence and invariant testing.
pub struct SimWorld {
    seed: u64,
    rng: SimRng,
    hub: SimHub,
    peers: Vec<SimPeer>,
    in_flight: Vec<InFlightPacket>,
    tick: u32,
    shared_asset_templates: Vec<AudioAsset>,
    submitted_batch_ids: Vec<EntityId>,
    report: SimReport,
}

impl SimWorld {
    /// Builds a deterministic simulation world from `seed` with 2..=8 peers (human + agent).
    pub fn new(seed: u64) -> Self {
        let mut rng = SimRng::from_seed(seed);
        let peer_count = rng.range_usize(2, 9); // 2..=8 peers
        let server_actor_id = rng.next_actor_id();
        let master_track_id = rng.next_entity_id();
        let initial_tempo_event_id = rng.next_entity_id();
        let start_ms = 1_735_468_800_000u64 + rng.range_u64(0, 10_000_000);
        // Small page cap forces heavy multi-page Delta pagination on every seed.
        let max_delta_cells = rng.range_usize(6, 28);

        let hub = SimHub::new(
            server_actor_id,
            master_track_id,
            initial_tempo_event_id,
            start_ms,
            max_delta_cells,
        );

        let mut peers = Vec::with_capacity(peer_count);
        for i in 0..peer_count {
            let actor_id = rng.next_actor_id();
            let kind = if i == 0 {
                ActorKind::Human
            } else if i == 1 {
                ActorKind::Agent
            } else if rng.chance(1, 2) {
                ActorKind::Human
            } else {
                ActorKind::Agent
            };
            // Skew within [-50s, +50s] initially; severe > +60s spikes injected dynamically.
            let raw_skew_ms = rng.range_u64(0, 100_000) as i64 - 50_000;
            peers.push(SimPeer {
                actor_id,
                kind,
                clock: HlcClock::new(actor_id),
                raw_skew_ms,
                clock_offset_ms: 0,
                store: CrdtStore::new(),
                last_seen_seq: 0,
                partitioned: false,
                undo_stack: Vec::new(),
                pending_batch: None,
                last_pull_tick: 0,
            });
        }

        // Pre-generate 2–3 shared AudioAsset templates to intentionally force peaks_hash collisions.
        let template_count = rng.range_usize(2, 4);
        let mut shared_asset_templates = Vec::with_capacity(template_count);
        for _ in 0..template_count {
            let chunks = rng.range_usize(1, 4);
            let total_samples =
                (chunks as u64 - 1) * u64::from(ASSET_CHUNK_SAMPLES) + rng.range_u64(1, 48_000);
            let chunk_hashes: Vec<AssetHash> = (0..chunks).map(|_| rng.next_hash()).collect();
            let codec = if rng.chance(4, 5) {
                AudioCodec::PcmF32Le
            } else {
                AudioCodec::Flac
            };
            let mut asset = AudioAsset {
                hash: AssetHash::ZERO,
                sample_rate_hz: CANONICAL_SAMPLE_RATE_HZ,
                channels: if rng.chance(1, 2) { 2 } else { 1 },
                total_samples,
                chunk_hashes,
                peaks_hash: rng.next_hash(),
                codec,
            };
            asset.hash = compute_asset_hash(&asset);
            shared_asset_templates.push(asset);
        }

        let report = SimReport {
            seed,
            peer_count,
            fault_ticks: 0,
            drain_ticks: 0,
            final_head_seq: 1,
            total_cells: 0,
            total_assets: 0,
            clock_skew_rejections: 0,
            monotonic_hlc_rejections: 0,
            peaks_collisions_resolved: 0,
            local_undos_submitted: 0,
            server_reverts_applied: 0,
            paginated_deltas_sent: 0,
            sync_pull_gap_recoveries: 0,
        };

        let mut world = Self {
            seed,
            rng,
            hub,
            peers,
            in_flight: Vec::new(),
            tick: 0,
            shared_asset_templates,
            submitted_batch_ids: Vec::new(),
            report,
        };

        // Initial SyncPull from all peers so they bootstrap the seeded song.
        for p in 0..peer_count {
            world.enqueue_packet(
                PacketPayload::ToHub {
                    peer: p,
                    msg: ClientToHub::SyncPull { since_seq: 0 },
                },
                false,
            );
        }

        world
    }

    fn enqueue_packet(&mut self, payload: PacketPayload, allow_faults: bool) {
        let peer_idx = match &payload {
            PacketPayload::ToHub { peer, .. } | PacketPayload::ToClient { peer, .. } => *peer,
        };
        if allow_faults {
            if self.peers[peer_idx].partitioned {
                return;
            }
            // ~12% packet drop rate during fault phase.
            if self.rng.chance(12, 100) {
                return;
            }
        }
        let delay = if allow_faults {
            self.rng.range_u64(1, 6) as u32
        } else {
            1
        };
        self.in_flight.push(InFlightPacket {
            deliver_at_tick: self.tick + delay,
            payload: payload.clone(),
        });
        // ~10% packet duplication with different delivery delay (forces reordering + idempotency).
        if allow_faults && self.rng.chance(10, 100) {
            let dup_delay = self.rng.range_u64(1, 8) as u32;
            self.in_flight.push(InFlightPacket {
                deliver_at_tick: self.tick + dup_delay,
                payload,
            });
        }
    }

    fn deliver_due_packets(&mut self, allow_faults: bool) {
        let now_tick = self.tick;
        let mut due = Vec::new();
        let mut remaining = Vec::with_capacity(self.in_flight.len());
        for pkt in self.in_flight.drain(..) {
            if pkt.deliver_at_tick <= now_tick {
                due.push(pkt);
            } else {
                remaining.push(pkt);
            }
        }
        self.in_flight = remaining;

        for pkt in due {
            match pkt.payload {
                PacketPayload::ToHub { peer, msg } => {
                    if allow_faults && self.peers[peer].partitioned {
                        continue;
                    }
                    self.handle_hub_message(peer, msg, allow_faults);
                }
                PacketPayload::ToClient { peer, msg } => {
                    if allow_faults && self.peers[peer].partitioned {
                        continue;
                    }
                    self.handle_client_message(peer, msg, allow_faults);
                }
            }
        }
    }

    fn handle_hub_message(&mut self, peer: usize, msg: ClientToHub, allow_faults: bool) {
        let actor_id = self.peers[peer].actor_id;
        match msg {
            ClientToHub::SyncPull { since_seq } => match self.hub.build_delta(since_seq) {
                Ok(delta) => {
                    if delta.has_more {
                        self.report.paginated_deltas_sent += 1;
                    }
                    self.enqueue_packet(
                        PacketPayload::ToClient {
                            peer,
                            msg: HubToClient::Delta(delta),
                        },
                        allow_faults,
                    );
                }
                Err(code) => {
                    self.enqueue_packet(
                        PacketPayload::ToClient {
                            peer,
                            msg: HubToClient::Error {
                                code,
                                batch_id: None,
                                server_now_ms: Some(self.hub.server_now_ms),
                                min_hlc: None,
                            },
                        },
                        allow_faults,
                    );
                }
            },
            ClientToHub::ApplyBatch { batch } => {
                match self.hub.apply_batch(actor_id, &batch, &mut self.report) {
                    Ok((ack, maybe_delta)) => {
                        if ack.applied_count > 0 {
                            self.submitted_batch_ids.push(batch.batch_id);
                        }
                        self.enqueue_packet(
                            PacketPayload::ToClient {
                                peer,
                                msg: HubToClient::BatchAck(ack),
                            },
                            allow_faults,
                        );
                        if let Some(delta) = maybe_delta {
                            // ADR 0002 §2.4: live Delta for ApplyBatch goes to non-sender peers.
                            for other in 0..self.peers.len() {
                                if other != peer {
                                    self.enqueue_packet(
                                        PacketPayload::ToClient {
                                            peer: other,
                                            msg: HubToClient::Delta(delta.clone()),
                                        },
                                        allow_faults,
                                    );
                                }
                            }
                        }
                    }
                    Err(err_msg) => {
                        self.enqueue_packet(
                            PacketPayload::ToClient { peer, msg: err_msg },
                            allow_faults,
                        );
                    }
                }
            }
            ClientToHub::RevertBatch {
                target_batch_id,
                new_batch_id,
                label,
            } => {
                match self
                    .hub
                    .revert_batch(target_batch_id, new_batch_id, label, &mut self.report)
                {
                    Ok((ack, maybe_delta)) => {
                        if ack.applied_count > 0 {
                            self.submitted_batch_ids.push(new_batch_id);
                        }
                        self.enqueue_packet(
                            PacketPayload::ToClient {
                                peer,
                                msg: HubToClient::BatchAck(ack),
                            },
                            allow_faults,
                        );
                        if let Some(delta) = maybe_delta {
                            // RevertBatch cells are computed on the server, so broadcast to ALL peers including requester.
                            for target_peer in 0..self.peers.len() {
                                self.enqueue_packet(
                                    PacketPayload::ToClient {
                                        peer: target_peer,
                                        msg: HubToClient::Delta(delta.clone()),
                                    },
                                    allow_faults,
                                );
                            }
                        }
                    }
                    Err(err_msg) => {
                        self.enqueue_packet(
                            PacketPayload::ToClient { peer, msg: err_msg },
                            allow_faults,
                        );
                    }
                }
            }
        }
    }

    fn handle_client_message(&mut self, peer: usize, msg: HubToClient, allow_faults: bool) {
        let hub_now = self.hub.server_now_ms;
        match msg {
            HubToClient::Delta(delta) => {
                let p = &mut self.peers[peer];
                // Unconditionally merge authoritative Delta into CrdtStore.
                p.store
                    .merge_delta(&delta)
                    .expect("authoritative Delta must merge cleanly");

                // Observe cell HLCs only when within drift (ADR 0002 §2.2).
                let local_now = p.adjusted_now_ms(hub_now);
                for entry in &delta.cells {
                    let _ = p.clock.observe(entry.hlc, local_now);
                }

                // Exact cursor invariant (ADR 0002 §2.5.B):
                // Advance last_seen_seq ONLY IF delta.from_seq <= last_seen_seq.
                let need_pull = if delta.from_seq <= p.last_seen_seq {
                    if delta.to_seq > p.last_seen_seq {
                        p.last_seen_seq = delta.to_seq;
                    }
                    delta.has_more
                } else {
                    self.report.sync_pull_gap_recoveries += 1;
                    true
                };

                if need_pull {
                    let since_seq = p.last_seen_seq;
                    p.last_pull_tick = self.tick;
                    self.enqueue_packet(
                        PacketPayload::ToHub {
                            peer,
                            msg: ClientToHub::SyncPull { since_seq },
                        },
                        allow_faults,
                    );
                }
            }
            HubToClient::BatchAck(ack) => {
                let p = &mut self.peers[peer];
                let local_now = p.adjusted_now_ms(hub_now);

                // If pending batch wasn't optimistically applied (e.g., clock-skew recovery), apply now.
                let is_local_apply_ack = matches!(p.pending_batch.as_ref(), Some(pending) if pending.batch.batch_id == ack.batch_id);
                if let Some(pending) = p.pending_batch.as_ref()
                    && pending.batch.batch_id == ack.batch_id
                {
                    if !pending.optimistically_applied {
                        let res = p
                            .store
                            .apply_batch(&pending.batch)
                            .expect("acked batch must apply locally");
                        if p.kind == ActorKind::Human && !res.undo_record.cells.is_empty() {
                            p.undo_stack.push(res.undo_record);
                        }
                    }
                    // Ensure local HLC clock advances at least to the accepted batch's HLC.
                    let _ = p.clock.observe(pending.batch.hlc, local_now);
                    p.pending_batch = None;
                }

                // Always merge superseded_cells from BatchAck.
                for entry in &ack.superseded_cells {
                    p.store.apply_cell(entry.clone());
                    let _ = p.clock.observe(entry.hlc, local_now);
                }

                // Exact BatchAck cursor invariant (ADR 0002 §2.5.B):
                // Advance ONLY IF this ack is for our locally-applied ApplyBatch AND
                // applied_count > 0 && ack.server_seq == last_seen_seq + 1.
                // (Server-computed RevertBatch cells must be received via Delta / SyncPull.)
                if is_local_apply_ack
                    && ack.applied_count > 0
                    && ack.server_seq == p.last_seen_seq + 1
                {
                    p.last_seen_seq = ack.server_seq;
                } else if ack.server_seq > p.last_seen_seq {
                    let since_seq = p.last_seen_seq;
                    p.last_pull_tick = self.tick;
                    self.enqueue_packet(
                        PacketPayload::ToHub {
                            peer,
                            msg: ClientToHub::SyncPull { since_seq },
                        },
                        allow_faults,
                    );
                }
            }
            HubToClient::Error {
                code,
                batch_id,
                server_now_ms,
                min_hlc,
            } => {
                if code == SyncErrorCode::ClockSkewExceeded {
                    let fresh_batch_id = self.rng.next_entity_id();
                    let p = &mut self.peers[peer];
                    if let Some(srv_now) = server_now_ms {
                        let raw_local = p.raw_local_now_ms(hub_now);
                        p.clock_offset_ms = srv_now as i64 - raw_local as i64;
                    }
                    // Only re-stamp if this error corresponds to the currently pending batch_id
                    // (ignoring stale duplicate errors for already-superseded attempts).
                    let matches_pending = match (&p.pending_batch, batch_id) {
                        (Some(pending), Some(err_bid)) => pending.batch.batch_id == err_bid,
                        (Some(_), None) => true,
                        _ => false,
                    };
                    if matches_pending && let Some(mut pending) = p.pending_batch.take() {
                        // Re-stamp with a fresh batch_id and server-aligned HLC strictly past min_hlc.
                        let adj_now = p.adjusted_now_ms(hub_now);
                        let new_hlc = if let Some(min) = min_hlc {
                            p.clock
                                .tick_past(min.wall_ms, min.counter, adj_now)
                                .expect("re-stamp tick_past")
                        } else {
                            p.clock.tick(adj_now).expect("re-stamp tick")
                        };
                        pending.batch.batch_id = fresh_batch_id;
                        pending.batch.hlc = new_hlc;
                        pending.optimistically_applied = false;
                        pending.last_sent_tick = self.tick;
                        let batch_to_send = pending.batch.clone();
                        p.pending_batch = Some(pending);
                        self.enqueue_packet(
                            PacketPayload::ToHub {
                                peer,
                                msg: ClientToHub::ApplyBatch {
                                    batch: batch_to_send,
                                },
                            },
                            allow_faults,
                        );
                    }
                }
            }
        }
    }

    fn known_entities(&self, peer: usize, table: TableId) -> Vec<EntityId> {
        let store = &self.peers[peer].store;
        let start = CellKey::new(table, EntityId::NIL, 0);
        let end = CellKey::new(table, EntityId([0xFF; 16]), u32::MAX);
        let mut ids = BTreeSet::new();
        for (key, _) in store.cells.range(start..=end) {
            ids.insert(key.entity_id);
        }
        ids.into_iter().collect()
    }

    fn random_groove_steps(&mut self) -> CellValue {
        let steps = (0..self.rng.range_usize(1, 17))
            .map(|_| GrooveStep {
                tick_offset: self.rng.range_u64(0, 200) as i16 - 100,
                velocity_delta: self.rng.range_u64(0, 60) as i8 - 30,
            })
            .collect();
        CellValue::GrooveSteps(steps)
    }

    fn build_random_edit_batch(&mut self, peer: usize, hlc: Hlc) -> ChangeBatch {
        let batch_id = self.rng.next_entity_id();
        let master_id = self.hub.master_track_id;
        let mut assets = Vec::new();
        let mut writes: Vec<(CellKey, CellValue)> = Vec::new();
        let label: String;

        let tracks = self.known_entities(peer, TableId::Track);
        let non_master_tracks: Vec<EntityId> = tracks
            .iter()
            .copied()
            .filter(|&id| id != master_id)
            .collect();
        let clips = self.known_entities(peer, TableId::Clip);
        let plugins = self.known_entities(peer, TableId::Plugin);
        let routes = self.known_entities(peer, TableId::Route);
        let markers = self.known_entities(peer, TableId::Marker);
        let grooves = self.known_entities(peer, TableId::Groove);

        let notes: Vec<(EntityId, Note)> = self.peers[peer]
            .store
            .cells
            .values()
            .filter_map(|cell| match cell.value {
                CellValue::Note(note) => Some((cell.key.entity_id, note)),
                _ => None,
            })
            .collect();

        let action = self.rng.range_usize(0, 18);
        match action {
            // 0: Create a new Audio or Bus track
            0 => {
                let id = self.rng.next_entity_id();
                let kind = if self.rng.chance(3, 4) {
                    TrackKind::Audio
                } else {
                    TrackKind::Bus
                };
                let out_target = if self.rng.chance(3, 4) {
                    Some(master_id)
                } else {
                    non_master_tracks
                        .get(self.rng.range_usize(0, non_master_tracks.len().max(1)))
                        .copied()
                };
                let gain = FiniteF32::new((self.rng.range_u64(0, 40) as f32) - 30.0).unwrap();
                let pan = FiniteF32::new((self.rng.range_u64(0, 20) as f32 - 10.0) / 10.0).unwrap();
                let color = self.rng.range_u64(0, u64::from(MAX_COLOR_RGB)) as u32;
                let rank_char = (b'1' + (self.rng.range_u64(0, 8) as u8)) as char;
                let rank = Rank::new(format!("V{rank_char}")).unwrap();
                writes.push((
                    CellKey::new(TableId::Track, id, track_field::NAME),
                    CellValue::Str(format!("Track {}", self.tick)),
                ));
                writes.push((
                    CellKey::new(TableId::Track, id, track_field::KIND),
                    CellValue::EnumTag(kind as u8),
                ));
                writes.push((
                    CellKey::new(TableId::Track, id, track_field::RANK),
                    CellValue::Rank(rank),
                ));
                writes.push((
                    CellKey::new(TableId::Track, id, track_field::COLOR_RGB),
                    CellValue::U32(color),
                ));
                writes.push((
                    CellKey::new(TableId::Track, id, track_field::GAIN_DB),
                    CellValue::FiniteF32(gain),
                ));
                writes.push((
                    CellKey::new(TableId::Track, id, track_field::PAN),
                    CellValue::FiniteF32(pan),
                ));
                writes.push((
                    CellKey::new(TableId::Track, id, track_field::MUTE),
                    CellValue::Bool(false),
                ));
                writes.push((
                    CellKey::new(TableId::Track, id, track_field::SOLO),
                    CellValue::Bool(false),
                ));
                writes.push((
                    CellKey::new(TableId::Track, id, track_field::OUTPUT_TRACK_ID),
                    CellValue::OptEntityId(out_target),
                ));
                writes.push((
                    CellKey::new(TableId::Track, id, track_field::DELETED),
                    CellValue::Bool(false),
                ));
                label = "Create track".to_string();
            }
            // 1: Edit an existing track (gain/pan/mute/solo/routing)
            1 if !non_master_tracks.is_empty() => {
                let tid = non_master_tracks[self.rng.range_usize(0, non_master_tracks.len())];
                let gain = FiniteF32::new((self.rng.range_u64(0, 60) as f32) - 48.0).unwrap();
                writes.push((
                    CellKey::new(TableId::Track, tid, track_field::GAIN_DB),
                    CellValue::FiniteF32(gain),
                ));
                if self.rng.chance(1, 2) {
                    let target = if self.rng.chance(1, 2) {
                        Some(master_id)
                    } else {
                        Some(non_master_tracks[self.rng.range_usize(0, non_master_tracks.len())])
                    };
                    writes.push((
                        CellKey::new(TableId::Track, tid, track_field::OUTPUT_TRACK_ID),
                        CellValue::OptEntityId(target),
                    ));
                }
                if self.rng.chance(1, 3) {
                    writes.push((
                        CellKey::new(TableId::Track, tid, track_field::MUTE),
                        CellValue::Bool(self.rng.chance(1, 2)),
                    ));
                }
                label = "Edit track".to_string();
            }
            // 2: Emit shared AudioAsset with a fresh random peaks_hash (forces semilattice merge!) + Clip
            2 => {
                let tmpl_idx = self.rng.range_usize(0, self.shared_asset_templates.len());
                let mut asset = self.shared_asset_templates[tmpl_idx].clone();
                asset.peaks_hash = self.rng.next_hash();
                let asset_hash = asset.hash;
                let max_len = asset.total_samples;
                assets.push(asset);

                let track_id = if non_master_tracks.is_empty() {
                    master_id
                } else {
                    non_master_tracks[self.rng.range_usize(0, non_master_tracks.len())]
                };
                let clip_id = self.rng.next_entity_id();
                let start = if self.rng.chance(1, 2) {
                    TimelinePos::Ticks(self.rng.range_u64(0, 38_400))
                } else {
                    TimelinePos::Samples(self.rng.range_u64(0, 480_000))
                };
                let fade_in = self.rng.range_u64(0, 2_048) as u32;
                let fade_out = self.rng.range_u64(0, 2_048) as u32;
                writes.push((
                    CellKey::new(TableId::Clip, clip_id, clip_field::TRACK_ID),
                    CellValue::EntityId(track_id),
                ));
                writes.push((
                    CellKey::new(TableId::Clip, clip_id, clip_field::NAME),
                    CellValue::Str(format!("Take {}", self.tick)),
                ));
                writes.push((
                    CellKey::new(TableId::Clip, clip_id, clip_field::START),
                    CellValue::TimelinePos(start),
                ));
                writes.push((
                    CellKey::new(TableId::Clip, clip_id, clip_field::MUTE),
                    CellValue::Bool(false),
                ));
                writes.push((
                    CellKey::new(TableId::Clip, clip_id, clip_field::KIND_TAG),
                    CellValue::EnumTag(ClipKindTag::Audio as u8),
                ));
                writes.push((
                    CellKey::new(TableId::Clip, clip_id, clip_field::ASSET_HASH),
                    CellValue::AssetHash(asset_hash),
                ));
                writes.push((
                    CellKey::new(TableId::Clip, clip_id, clip_field::ASSET_OFFSET_SAMPLES),
                    CellValue::U64(0),
                ));
                writes.push((
                    CellKey::new(TableId::Clip, clip_id, clip_field::LENGTH_SAMPLES),
                    CellValue::U64(max_len),
                ));
                writes.push((
                    CellKey::new(TableId::Clip, clip_id, clip_field::GAIN_DB),
                    CellValue::FiniteF32(FiniteF32::ZERO),
                ));
                writes.push((
                    CellKey::new(TableId::Clip, clip_id, clip_field::FADE_IN_SAMPLES),
                    CellValue::U32(fade_in),
                ));
                writes.push((
                    CellKey::new(TableId::Clip, clip_id, clip_field::FADE_OUT_SAMPLES),
                    CellValue::U32(fade_out),
                ));
                writes.push((
                    CellKey::new(TableId::Clip, clip_id, clip_field::DELETED),
                    CellValue::Bool(false),
                ));
                label = "Add clip and asset".to_string();
            }
            // 3: Concurrent fade / length / mute edit on existing clip
            3 if !clips.is_empty() => {
                let cid = clips[self.rng.range_usize(0, clips.len())];
                writes.push((
                    CellKey::new(TableId::Clip, cid, clip_field::FADE_IN_SAMPLES),
                    CellValue::U32(self.rng.range_u64(0, 64_000) as u32),
                ));
                writes.push((
                    CellKey::new(TableId::Clip, cid, clip_field::FADE_OUT_SAMPLES),
                    CellValue::U32(self.rng.range_u64(0, 64_000) as u32),
                ));
                writes.push((
                    CellKey::new(TableId::Clip, cid, clip_field::MUTE),
                    CellValue::Bool(self.rng.chance(1, 3)),
                ));
                label = "Edit clip fades".to_string();
            }
            // 4: Create a plugin + initial params
            4 => {
                let pid = self.rng.next_entity_id();
                let track_id = if non_master_tracks.is_empty() {
                    master_id
                } else {
                    non_master_tracks[self.rng.range_usize(0, non_master_tracks.len())]
                };
                let uri = match self.rng.range_usize(0, 6) {
                    4 => "daw://builtin/synth",
                    5 => "daw://builtin/drums",
                    0 => "daw://builtin/eq4",
                    1 => "daw://builtin/comp",
                    2 => "daw://builtin/delay",
                    _ => "daw://builtin/reverb",
                };
                writes.push((
                    CellKey::new(TableId::Plugin, pid, plugin_field::TRACK_ID),
                    CellValue::EntityId(track_id),
                ));
                writes.push((
                    CellKey::new(TableId::Plugin, pid, plugin_field::SLOT_RANK),
                    CellValue::Rank(Rank::first()),
                ));
                writes.push((
                    CellKey::new(TableId::Plugin, pid, plugin_field::PLUGIN_URI),
                    CellValue::Str(uri.to_string()),
                ));
                writes.push((
                    CellKey::new(TableId::Plugin, pid, plugin_field::BYPASS),
                    CellValue::Bool(false),
                ));
                writes.push((
                    CellKey::new(TableId::Plugin, pid, plugin_field::DELETED),
                    CellValue::Bool(false),
                ));
                writes.push((
                    CellKey::new(TableId::PluginParam, pid, 0),
                    CellValue::FiniteF32(
                        FiniteF32::new((self.rng.range_u64(0, 100) as f32) / 100.0).unwrap(),
                    ),
                ));
                // Older clients leave the sidechain out.
                if self.rng.chance(1, 2) {
                    writes.push((
                        CellKey::new(TableId::Plugin, pid, plugin_field::SIDECHAIN_TRACK_ID),
                        CellValue::OptEntityId(Some(track_id)),
                    ));
                    writes.push((
                        CellKey::new(TableId::Plugin, pid, plugin_field::SIDECHAIN_PRE_FADER),
                        CellValue::Bool(self.rng.chance(1, 2)),
                    ));
                }
                label = "Insert plugin".to_string();
            }
            // 5: Set or Unset PluginParam
            5 if !plugins.is_empty() => {
                let pid = plugins[self.rng.range_usize(0, plugins.len())];
                let param_id = self.rng.range_u64(0, 4) as u32;
                let val = if self.rng.chance(1, 3) {
                    CellValue::Unset
                } else {
                    CellValue::FiniteF32(
                        FiniteF32::new((self.rng.range_u64(0, 200) as f32 - 100.0) / 10.0).unwrap(),
                    )
                };
                writes.push((CellKey::new(TableId::PluginParam, pid, param_id), val));
                let sample = if param_id == 0 {
                    CellValue::Unset
                } else {
                    let asset = self.shared_asset_templates[0].clone();
                    assets.push(asset.clone());
                    CellValue::AssetHash(asset.hash)
                };
                writes.push((CellKey::new(TableId::PadSample, pid, param_id), sample));
                label = "Tweak plugin param".to_string();
            }
            // 6: Create Route (auxiliary send)
            6 if !non_master_tracks.is_empty() => {
                let rid = self.rng.next_entity_id();
                let src = non_master_tracks[self.rng.range_usize(0, non_master_tracks.len())];
                let dst = if self.rng.chance(1, 2) {
                    master_id
                } else {
                    non_master_tracks[self.rng.range_usize(0, non_master_tracks.len())]
                };
                let gain = FiniteF32::new((self.rng.range_u64(0, 36) as f32) - 36.0).unwrap();
                writes.push((
                    CellKey::new(TableId::Route, rid, route_field::SRC_TRACK_ID),
                    CellValue::EntityId(src),
                ));
                writes.push((
                    CellKey::new(TableId::Route, rid, route_field::DST_TRACK_ID),
                    CellValue::EntityId(dst),
                ));
                writes.push((
                    CellKey::new(TableId::Route, rid, route_field::GAIN_DB),
                    CellValue::FiniteF32(gain),
                ));
                writes.push((
                    CellKey::new(TableId::Route, rid, route_field::PRE_FADER),
                    CellValue::Bool(self.rng.chance(1, 3)),
                ));
                writes.push((
                    CellKey::new(TableId::Route, rid, route_field::MUTE),
                    CellValue::Bool(false),
                ));
                writes.push((
                    CellKey::new(TableId::Route, rid, route_field::DELETED),
                    CellValue::Bool(false),
                ));
                label = "Add send route".to_string();
            }
            // 7: Create AutomationPoint
            7 => {
                let aid = self.rng.next_entity_id();
                let target = if !routes.is_empty() && self.rng.chance(1, 3) {
                    AutomationTarget::RouteGain(routes[self.rng.range_usize(0, routes.len())])
                } else if !plugins.is_empty() && self.rng.chance(1, 2) {
                    AutomationTarget::PluginParam {
                        plugin_id: plugins[self.rng.range_usize(0, plugins.len())],
                        param_id: 0,
                    }
                } else {
                    AutomationTarget::TrackGain(master_id)
                };
                let tick = self.rng.range_u64(0, 15_360);
                let val = FiniteF32::new((self.rng.range_u64(0, 24) as f32) - 18.0).unwrap();
                let curve = AutomationCurve::ALL[self.rng.range_usize(0, 5)];
                writes.push((
                    CellKey::new(TableId::Automation, aid, automation_field::TARGET),
                    CellValue::AutomationTarget(target),
                ));
                writes.push((
                    CellKey::new(TableId::Automation, aid, automation_field::TICK),
                    CellValue::U64(tick),
                ));
                writes.push((
                    CellKey::new(TableId::Automation, aid, automation_field::VALUE),
                    CellValue::FiniteF32(val),
                ));
                writes.push((
                    CellKey::new(TableId::Automation, aid, automation_field::CURVE),
                    CellValue::EnumTag(curve as u8),
                ));
                writes.push((
                    CellKey::new(TableId::Automation, aid, automation_field::DELETED),
                    CellValue::Bool(false),
                ));
                label = "Add automation".to_string();
            }
            // 8: Create TempoEvent
            8 => {
                let eid = self.rng.next_entity_id();
                let tick = self.rng.range_u64(0, 15_360);
                let bpm = self.rng.range_u64(80_000, 180_000) as u32;
                writes.push((
                    CellKey::new(TableId::TempoEvent, eid, tempo_event_field::TICK),
                    CellValue::U64(tick),
                ));
                writes.push((
                    CellKey::new(TableId::TempoEvent, eid, tempo_event_field::BPM_MILLI),
                    CellValue::U32(bpm),
                ));
                writes.push((
                    CellKey::new(TableId::TempoEvent, eid, tempo_event_field::DELETED),
                    CellValue::Bool(false),
                ));
                // Older clients leave the curve out.
                if self.rng.chance(1, 2) {
                    let curve = AutomationCurve::ALL[self.rng.range_usize(0, 5)];
                    writes.push((
                        CellKey::new(TableId::TempoEvent, eid, tempo_event_field::CURVE),
                        CellValue::EnumTag(curve as u8),
                    ));
                }
                label = "Add tempo marker".to_string();
            }
            // 9: Create a MIDI track with an instrument, a clip and its notes
            9 => {
                let (track, plugin, clip) = (
                    self.rng.next_entity_id(),
                    self.rng.next_entity_id(),
                    self.rng.next_entity_id(),
                );
                let uri = if self.rng.chance(1, 2) {
                    "daw://builtin/synth"
                } else {
                    "daw://builtin/drums"
                };
                let track_values = [
                    CellValue::Str(format!("Inst {}", self.tick)),
                    CellValue::EnumTag(TrackKind::Midi as u8),
                    CellValue::Rank(Rank::first()),
                    CellValue::U32(0),
                    CellValue::FiniteF32(FiniteF32::ZERO),
                    CellValue::FiniteF32(FiniteF32::ZERO),
                    CellValue::Bool(false),
                    CellValue::Bool(false),
                    CellValue::OptEntityId(Some(master_id)),
                    CellValue::Bool(false),
                ];
                for (field, value) in track_values.into_iter().enumerate() {
                    writes.push((CellKey::new(TableId::Track, track, field as u32), value));
                }
                let plugin_values = [
                    CellValue::EntityId(track),
                    CellValue::Rank(Rank::first()),
                    CellValue::Str(uri.to_string()),
                    CellValue::Bool(false),
                    CellValue::Bool(false),
                ];
                for (field, value) in plugin_values.into_iter().enumerate() {
                    writes.push((CellKey::new(TableId::Plugin, plugin, field as u32), value));
                }
                for (field, value) in [
                    (clip_field::TRACK_ID, CellValue::EntityId(track)),
                    (clip_field::NAME, CellValue::Str("Notes".to_string())),
                    (
                        clip_field::START,
                        CellValue::TimelinePos(TimelinePos::Ticks(self.rng.range_u64(0, 8) * 960)),
                    ),
                    (clip_field::MUTE, CellValue::Bool(false)),
                    (
                        clip_field::KIND_TAG,
                        CellValue::EnumTag(ClipKindTag::Midi as u8),
                    ),
                    (clip_field::DELETED, CellValue::Bool(false)),
                    (clip_field::LENGTH_TICKS, CellValue::U64(3_840)),
                    (clip_field::OFFSET_TICKS, CellValue::U64(0)),
                ] {
                    writes.push((CellKey::new(TableId::Clip, clip, field), value));
                }
                for _ in 0..self.rng.range_usize(1, 9) {
                    let note = Note {
                        clip_id: clip,
                        start_tick: self.rng.range_u64(0, 4_000) as u32,
                        length_ticks: self.rng.range_u64(1, 1_920) as u32,
                        pitch: self.rng.range_u64(30, 80) as u8,
                        velocity: self.rng.range_u64(1, 127) as u8,
                        deleted: false,
                    };
                    let id = self.rng.next_entity_id();
                    writes.push((
                        CellKey::new(TableId::Note, id, note_field::NOTE),
                        CellValue::Note(note),
                    ));
                }
                label = "Add instrument part".to_string();
            }
            // 10: Move or delete notes that others may be editing too
            10 if !notes.is_empty() => {
                let (id, mut note) = notes[self.rng.range_usize(0, notes.len())];
                if self.rng.chance(1, 4) {
                    note.deleted = !note.deleted;
                } else {
                    note.start_tick = self.rng.range_u64(0, 4_000) as u32;
                    note.pitch = self.rng.range_u64(30, 80) as u8;
                }
                writes.push((
                    CellKey::new(TableId::Note, id, note_field::NOTE),
                    CellValue::Note(note),
                ));
                label = "Edit note".to_string();
            }
            // 11: Trim the window of a MIDI clip
            11 if !notes.is_empty() => {
                let clip = notes[self.rng.range_usize(0, notes.len())].1.clip_id;
                for (field, value) in [
                    (clip_field::LENGTH_TICKS, self.rng.range_u64(1, 7_680)),
                    (clip_field::OFFSET_TICKS, self.rng.range_u64(0, 1_920)),
                ] {
                    writes.push((
                        CellKey::new(TableId::Clip, clip, field),
                        CellValue::U64(value),
                    ));
                }
                label = "Trim MIDI clip".to_string();
            }
            // 12: Create a Song Marker
            12 => {
                let mid = self.rng.next_entity_id();
                let tick = self.rng.range_u64(0, 30_720);
                let color = self.rng.range_u64(0, u64::from(MAX_COLOR_RGB)) as u32;
                writes.push((
                    CellKey::new(TableId::Marker, mid, marker_field::TICK),
                    CellValue::U64(tick),
                ));
                writes.push((
                    CellKey::new(TableId::Marker, mid, marker_field::NAME),
                    CellValue::Str(format!("Section {}", self.tick)),
                ));
                writes.push((
                    CellKey::new(TableId::Marker, mid, marker_field::COLOR_RGB),
                    CellValue::U32(color),
                ));
                writes.push((
                    CellKey::new(TableId::Marker, mid, marker_field::DELETED),
                    CellValue::Bool(false),
                ));
                label = "Add marker".to_string();
            }
            // 13: Move, rename, recolor, or toggle delete on an existing Marker
            13 if !markers.is_empty() => {
                let mid = markers[self.rng.range_usize(0, markers.len())];
                match self.rng.range_usize(0, 4) {
                    0 => {
                        writes.push((
                            CellKey::new(TableId::Marker, mid, marker_field::TICK),
                            CellValue::U64(self.rng.range_u64(0, 30_720)),
                        ));
                        label = "Move marker".to_string();
                    }
                    1 => {
                        writes.push((
                            CellKey::new(TableId::Marker, mid, marker_field::NAME),
                            CellValue::Str(format!("Part {}", self.tick)),
                        ));
                        label = "Rename marker".to_string();
                    }
                    2 => {
                        writes.push((
                            CellKey::new(TableId::Marker, mid, marker_field::COLOR_RGB),
                            CellValue::U32(self.rng.range_u64(0, u64::from(MAX_COLOR_RGB)) as u32),
                        ));
                        label = "Recolor marker".to_string();
                    }
                    _ => {
                        writes.push((
                            CellKey::new(TableId::Marker, mid, marker_field::DELETED),
                            CellValue::Bool(self.rng.chance(1, 2)),
                        ));
                        label = "Delete marker".to_string();
                    }
                }
            }
            // 14: Add a groove to the pool, sometimes as the song's default
            14 => {
                let gid = self.rng.next_entity_id();
                for (field, value) in [
                    (
                        groove_field::NAME,
                        CellValue::Str(format!("Groove {}", self.tick)),
                    ),
                    (groove_field::BASE_TICKS, CellValue::U32(240)),
                    (groove_field::STEPS, self.random_groove_steps()),
                    (groove_field::QUANTIZE_BP, CellValue::U32(0)),
                    (groove_field::TIMING_BP, CellValue::U32(10_000)),
                    (
                        groove_field::RANDOM_BP,
                        CellValue::U32(self.rng.range_u64(0, 10_000) as u32),
                    ),
                    (groove_field::VELOCITY_BP, CellValue::I32(10_000)),
                    (groove_field::DELETED, CellValue::Bool(false)),
                ] {
                    writes.push((CellKey::new(TableId::Groove, gid, field), value));
                }
                if self.rng.chance(1, 2) {
                    writes.push((
                        CellKey::new(
                            TableId::SongMeta,
                            EntityId::NIL,
                            song_meta_field::DEFAULT_GROOVE_ID,
                        ),
                        CellValue::OptEntityId(Some(gid)),
                    ));
                }
                label = "Add groove".to_string();
            }
            // 15: Change one parameter of a groove, or toggle its tombstone
            15 if !grooves.is_empty() => {
                let gid = grooves[self.rng.range_usize(0, grooves.len())];
                let bp = self.rng.range_u64(0, 10_000);
                let (field, value) = match self.rng.range_usize(0, 7) {
                    0 => (groove_field::QUANTIZE_BP, CellValue::U32(bp as u32)),
                    1 => (groove_field::TIMING_BP, CellValue::U32(bp as u32)),
                    2 => (groove_field::RANDOM_BP, CellValue::U32(bp as u32)),
                    3 => (groove_field::VELOCITY_BP, CellValue::I32(5_000 - bp as i32)),
                    4 => (groove_field::STEPS, self.random_groove_steps()),
                    5 => (
                        groove_field::NAME,
                        CellValue::Str(format!("Feel {}", self.tick)),
                    ),
                    _ => (
                        groove_field::DELETED,
                        CellValue::Bool(self.rng.chance(1, 2)),
                    ),
                };
                writes.push((CellKey::new(TableId::Groove, gid, field), value));
                label = "Edit groove".to_string();
            }
            // 16: Choose the groove of a track, and the song's amount
            16 if !grooves.is_empty() && !tracks.is_empty() => {
                let tid = tracks[self.rng.range_usize(0, tracks.len())];
                let mode = match self.rng.range_usize(0, 3) {
                    0 => GrooveMode::Inherit,
                    1 => GrooveMode::None,
                    _ => GrooveMode::Custom(grooves[self.rng.range_usize(0, grooves.len())]),
                };
                writes.push((
                    CellKey::new(TableId::Track, tid, track_field::GROOVE_MODE),
                    CellValue::GrooveMode(mode),
                ));
                writes.push((
                    CellKey::new(
                        TableId::SongMeta,
                        EntityId::NIL,
                        song_meta_field::GROOVE_AMOUNT_BP,
                    ),
                    CellValue::U32(self.rng.range_u64(0, 13_000) as u32),
                ));
                label = "Choose groove".to_string();
            }
            // 17 (and fallthrough): Edit mutable SongMeta.title & Master.gain_db
            _ => {
                writes.push((
                    CellKey::new(TableId::SongMeta, EntityId::NIL, song_meta_field::TITLE),
                    CellValue::Str(format!("Session {} t{}", self.seed % 1000, self.tick)),
                ));
                let master_gain =
                    FiniteF32::new((self.rng.range_u64(0, 18) as f32) - 12.0).unwrap();
                writes.push((
                    CellKey::new(TableId::Track, master_id, track_field::GAIN_DB),
                    CellValue::FiniteF32(master_gain),
                ));
                label = "Update song meta".to_string();
            }
        }

        ChangeBatch {
            group_id: None,
            batch_id,
            hlc,
            label,
            assets,
            writes,
        }
    }

    fn step_fault_phase_tick(&mut self) {
        self.tick += 1;
        // Advance hub wall time 1..=250 ms per tick.
        self.hub.server_now_ms += self.rng.range_u64(1, 250);

        // 1. Randomly toggle network partitions (~5% per peer per tick).
        for p in 0..self.peers.len() {
            if self.rng.chance(5, 100) {
                self.peers[p].partitioned = !self.peers[p].partitioned;
            }
        }

        // 2. Deliver packets due at this tick (with fault injection).
        self.deliver_due_packets(true);

        // 3. Drive peer actions.
        let hub_now = self.hub.server_now_ms;
        for p in 0..self.peers.len() {
            // Retry timed-out un-acked pending batch.
            if let Some(pending) = &mut self.peers[p].pending_batch {
                if self.tick.saturating_sub(pending.last_sent_tick) >= 10 {
                    pending.last_sent_tick = self.tick;
                    let batch = pending.batch.clone();
                    self.enqueue_packet(
                        PacketPayload::ToHub {
                            peer: p,
                            msg: ClientToHub::ApplyBatch { batch },
                        },
                        true,
                    );
                }
                continue;
            }

            // Occasionally issue a SyncPull if behind or stalled.
            if self.peers[p].last_seen_seq < self.hub.head_seq
                && self.tick.saturating_sub(self.peers[p].last_pull_tick) >= 8
                && self.rng.chance(1, 2)
            {
                let since_seq = self.peers[p].last_seen_seq;
                self.peers[p].last_pull_tick = self.tick;
                self.enqueue_packet(
                    PacketPayload::ToHub {
                        peer: p,
                        msg: ClientToHub::SyncPull { since_seq },
                    },
                    true,
                );
            }

            // ~28% chance per idle peer per tick to emit a mutation / undo / revert / fault probe.
            if !self.rng.chance(28, 100) {
                continue;
            }

            // Mode 1: Human local selective undo (including undo-of-undo = Redo!).
            if self.peers[p].kind == ActorKind::Human
                && !self.peers[p].undo_stack.is_empty()
                && self.rng.chance(18, 100)
            {
                let idx = self.peers[p].undo_stack.len() - 1;
                let target = self.peers[p].undo_stack.remove(idx);
                let now_ms = self.peers[p].adjusted_now_ms(hub_now);
                let hlc = self.peers[p].clock.tick(now_ms).expect("peer clock tick");
                let new_batch_id = self.rng.next_entity_id();
                let built =
                    self.peers[p]
                        .store
                        .build_selective_undo(&target, new_batch_id, hlc, None);
                if !built.batch.writes.is_empty() {
                    let res = self.peers[p]
                        .store
                        .apply_batch(&built.batch)
                        .expect("local selective undo applies cleanly");
                    if !res.undo_record.cells.is_empty() {
                        // Push undo's UndoRecord so a subsequent undo performs Redo!
                        self.peers[p].undo_stack.push(res.undo_record);
                    }
                    self.report.local_undos_submitted += 1;
                    self.peers[p].pending_batch = Some(PendingBatch {
                        batch: built.batch.clone(),
                        optimistically_applied: true,
                        last_sent_tick: self.tick,
                    });
                    self.enqueue_packet(
                        PacketPayload::ToHub {
                            peer: p,
                            msg: ClientToHub::ApplyBatch { batch: built.batch },
                        },
                        true,
                    );
                    continue;
                }
            }

            // Mode 2: Server RevertBatch (including reverting a previous revert = Redo!).
            if !self.submitted_batch_ids.is_empty() && self.rng.chance(12, 100) {
                let target_idx = self.rng.range_usize(0, self.submitted_batch_ids.len());
                let target_batch_id = self.submitted_batch_ids[target_idx];
                let new_batch_id = self.rng.next_entity_id();
                self.enqueue_packet(
                    PacketPayload::ToHub {
                        peer: p,
                        msg: ClientToHub::RevertBatch {
                            target_batch_id,
                            new_batch_id,
                            label: None,
                        },
                    },
                    true,
                );
                continue;
            }

            // Fault probe A: Severe forward clock skew (> +60s) -> ClockSkewExceeded -> re-stamp -> retry.
            if self.rng.chance(6, 100) {
                let poisoned_wall =
                    hub_now + MAX_CLOCK_DRIFT_MS + self.rng.range_u64(5_000, 40_000);
                let poisoned_hlc = Hlc::new(poisoned_wall, 0, self.peers[p].actor_id);
                let batch = self.build_random_edit_batch(p, poisoned_hlc);
                // Do NOT optimistically apply a poisoned future-clock batch before hub validation!
                self.peers[p].pending_batch = Some(PendingBatch {
                    batch: batch.clone(),
                    optimistically_applied: false,
                    last_sent_tick: self.tick,
                });
                self.enqueue_packet(
                    PacketPayload::ToHub {
                        peer: p,
                        msg: ClientToHub::ApplyBatch { batch },
                    },
                    true,
                );
                continue;
            }

            // Fault probe B: Agent non-monotonic (stale) HLC probe -> rejected -> advances past min_hlc.
            if self.peers[p].kind == ActorKind::Agent
                && self.peers[p].clock.last_wall_ms() > 0
                && self.rng.chance(8, 100)
            {
                let stale_hlc = Hlc::new(
                    self.peers[p].clock.last_wall_ms(),
                    self.peers[p].clock.last_counter(),
                    self.peers[p].actor_id,
                );
                let batch = self.build_random_edit_batch(p, stale_hlc);
                self.peers[p].pending_batch = Some(PendingBatch {
                    batch: batch.clone(),
                    optimistically_applied: false,
                    last_sent_tick: self.tick,
                });
                self.enqueue_packet(
                    PacketPayload::ToHub {
                        peer: p,
                        msg: ClientToHub::ApplyBatch { batch },
                    },
                    true,
                );
                continue;
            }

            // Standard optimistic edit (within valid clock bounds).
            let adj_now = self.peers[p].adjusted_now_ms(hub_now);
            let can_optimistically_apply = adj_now <= hub_now + MAX_CLOCK_DRIFT_MS
                && self.peers[p].clock.last_wall_ms() <= hub_now + MAX_CLOCK_DRIFT_MS;
            let hlc = self.peers[p].clock.tick(adj_now).expect("peer clock tick");
            let batch = self.build_random_edit_batch(p, hlc);
            if can_optimistically_apply {
                let res = self.peers[p]
                    .store
                    .apply_batch(&batch)
                    .expect("valid local batch applies cleanly");
                if self.peers[p].kind == ActorKind::Human && !res.undo_record.cells.is_empty() {
                    self.peers[p].undo_stack.push(res.undo_record);
                }
            }
            self.peers[p].pending_batch = Some(PendingBatch {
                batch: batch.clone(),
                optimistically_applied: can_optimistically_apply,
                last_sent_tick: self.tick,
            });
            self.enqueue_packet(
                PacketPayload::ToHub {
                    peer: p,
                    msg: ClientToHub::ApplyBatch { batch },
                },
                true,
            );
        }
    }

    fn run_heal_and_drain(&mut self) -> u32 {
        // Heal all partitions.
        for peer in &mut self.peers {
            peer.partitioned = false;
        }

        // Flush any pending batches immediately.
        for p in 0..self.peers.len() {
            if let Some(pending) = &mut self.peers[p].pending_batch {
                pending.last_sent_tick = self.tick;
                let batch = pending.batch.clone();
                self.enqueue_packet(
                    PacketPayload::ToHub {
                        peer: p,
                        msg: ClientToHub::ApplyBatch { batch },
                    },
                    false,
                );
            }
        }

        let mut drain_ticks = 0u32;
        while drain_ticks < MAX_DRAIN_TICKS {
            let all_synced = self.in_flight.is_empty()
                && self
                    .peers
                    .iter()
                    .all(|p| p.pending_batch.is_none() && p.last_seen_seq == self.hub.head_seq);
            if all_synced {
                return drain_ticks;
            }

            self.tick += 1;
            drain_ticks += 1;
            self.hub.server_now_ms += 10;

            // Deliver all due packets with faults disabled.
            self.deliver_due_packets(false);

            // Trigger SyncPull for any peer still behind without an active pull.
            for p in 0..self.peers.len() {
                if self.peers[p].last_seen_seq < self.hub.head_seq
                    && self.tick.saturating_sub(self.peers[p].last_pull_tick) >= 2
                {
                    let since_seq = self.peers[p].last_seen_seq;
                    self.peers[p].last_pull_tick = self.tick;
                    self.enqueue_packet(
                        PacketPayload::ToHub {
                            peer: p,
                            msg: ClientToHub::SyncPull { since_seq },
                        },
                        false,
                    );
                }
            }
        }

        panic!(
            "DST failed to converge within {MAX_DRAIN_TICKS} drain ticks! Replay:\n  DST_SEED={} cargo test -p daw-crdt --release dst_replay -- --nocapture",
            self.seed
        );
    }

    /// Runs the full 2-phase simulation and asserts all hard convergence invariants.
    pub fn run(self) -> SimReport {
        self.run_into_stores().0
    }

    /// Like [`Self::run`], but also returns every converged store: the hub first, then each peer.
    pub fn run_into_stores(mut self) -> (SimReport, Vec<CrdtStore>) {
        let fault_ticks = self.rng.range_u64(50, 100) as u32;
        self.report.fault_ticks = fault_ticks;

        for _ in 0..fault_ticks {
            self.step_fault_phase_tick();
        }

        let drain_ticks = self.run_heal_and_drain();
        self.report.drain_ticks = drain_ticks;
        self.report.final_head_seq = self.hub.head_seq;
        self.report.total_cells = self.hub.store.cells.len();
        self.report.total_assets = self.hub.store.assets.len();

        // Hard post-drain assertions.
        let hub_bytes = self.hub.store.canonical_bytes();
        let (hub_song, hub_diags): (SongState, Vec<MaterializeDiagnostic>) =
            materialize(&self.hub.store);

        // Verify singleton Master invariant on converged SongState.
        assert_eq!(
            hub_song.meta.master_track_id, self.hub.master_track_id,
            "master_track_id drifted on seed {}",
            self.seed
        );
        let master = hub_song
            .tracks
            .get(&self.hub.master_track_id)
            .expect("master track must exist");
        assert!(
            !master.deleted,
            "master track deleted on seed {}",
            self.seed
        );
        assert_eq!(master.kind, TrackKind::Master);
        assert_eq!(master.output_track_id, None);
        for (&tid, tr) in &hub_song.tracks {
            if tid != self.hub.master_track_id {
                assert_ne!(
                    tr.kind,
                    TrackKind::Master,
                    "duplicate Master track on seed {}",
                    self.seed
                );
            }
        }

        // Verify byte-for-byte identical CrdtStore & bit-for-bit identical SongState across all peers.
        for (idx, peer) in self.peers.iter().enumerate() {
            assert_eq!(
                peer.last_seen_seq, self.hub.head_seq,
                "peer {idx} seq mismatch on seed {}. Replay:\n  DST_SEED={} cargo test -p daw-crdt --release dst_replay -- --nocapture",
                self.seed, self.seed
            );
            let peer_bytes = peer.store.canonical_bytes();
            if peer_bytes != hub_bytes {
                let mut diff_summary = String::new();
                for (k, h_entry) in &self.hub.store.cells {
                    match peer.store.cells.get(k) {
                        Some(p_entry) if p_entry != h_entry => {
                            diff_summary.push_str(&format!(
                                "\n  cell {k:?}: peer={:?}@{:?}, hub={:?}@{:?}",
                                p_entry.value, p_entry.hlc, h_entry.value, h_entry.hlc
                            ));
                        }
                        None => {
                            diff_summary.push_str(&format!("\n  missing cell {k:?} on peer"));
                        }
                        _ => {}
                    }
                }
                for (k, p_entry) in &peer.store.cells {
                    if !self.hub.store.cells.contains_key(k) {
                        diff_summary.push_str(&format!(
                            "\n  extra cell {k:?} on peer: {:?}@{:?}",
                            p_entry.value, p_entry.hlc
                        ));
                    }
                }
                for (h, h_asset) in &self.hub.store.assets {
                    if peer.store.assets.get(h) != Some(h_asset) {
                        diff_summary.push_str(&format!(
                            "\n  asset {h}: peer={:?}, hub={:?}",
                            peer.store.assets.get(h),
                            h_asset
                        ));
                    }
                }
                panic!(
                    "peer {idx} CrdtStore diverged from hub on seed {}! (peer cells={}, hub cells={}, peer assets={}, hub assets={}){diff_summary}\nReplay:\n  DST_SEED={} cargo test -p daw-crdt --release dst_replay -- --nocapture",
                    self.seed,
                    peer.store.cells.len(),
                    self.hub.store.cells.len(),
                    peer.store.assets.len(),
                    self.hub.store.assets.len(),
                    self.seed
                );
            }
            let (peer_song, peer_diags) = materialize(&peer.store);
            assert_eq!(
                peer_song, hub_song,
                "peer {idx} SongState diverged on seed {}! Replay:\n  DST_SEED={} cargo test -p daw-crdt --release dst_replay -- --nocapture",
                self.seed, self.seed
            );
            assert_eq!(
                peer_diags, hub_diags,
                "peer {idx} diagnostics diverged on seed {}! Replay:\n  DST_SEED={} cargo test -p daw-crdt --release dst_replay -- --nocapture",
                self.seed, self.seed
            );
        }

        let stores = std::iter::once(self.hub.store)
            .chain(self.peers.into_iter().map(|peer| peer.store))
            .collect();
        (self.report, stores)
    }
}

/// Convenience entrypoint to execute a single deterministic DST seed.
pub fn run_seed(seed: u64) -> SimReport {
    SimWorld::new(seed).run()
}
