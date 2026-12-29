//! Local batches the server has not confirmed yet, and the state underneath them.
//!
//! A merged LWW store forgets every losing write, so it cannot say what it would hold without
//! one of them. For the cells and assets touched by unconfirmed batches, this log keeps the
//! confirmed value (which still absorbs remote deltas) and rebuilds the store by replaying the
//! batches that remain.

use crate::history::{History, Intent};
use daw_crdt::{CellKey, ChangeBatch, CrdtStore, Delta, Hlc};
use daw_model::{AssetHash, EntityId};
use std::collections::{BTreeMap, VecDeque};

/// Beyond this many unconfirmed batches, the oldest is treated as acknowledged.
pub const MAX_UNCONFIRMED_BATCHES: usize = 500;

struct Entry {
    batch: ChangeBatch,
    intent: Intent,
    /// Accepted by the server, but still above an older unconfirmed batch.
    acked: bool,
}

#[derive(Default)]
pub struct LocalLog {
    entries: VecDeque<Entry>,
    /// Confirmed values, only for what `entries` touch.
    confirmed: CrdtStore,
    confirmed_history: History,
    /// Number of entries touching each cell and asset.
    cell_refs: BTreeMap<CellKey, usize>,
    asset_refs: BTreeMap<AssetHash, usize>,
}

/// Drops one reference; returns `true` when it was the last.
fn release<K: Ord>(refs: &mut BTreeMap<K, usize>, key: &K) -> bool {
    match refs.get_mut(key) {
        Some(n) if *n > 1 => {
            *n -= 1;
            false
        }
        _ => refs.remove(key).is_some(),
    }
}

/// Applies a validated batch and records it in `history`.
fn apply(store: &mut CrdtStore, history: &mut History, entry: &Entry) {
    let result = store
        .apply_batch(&entry.batch)
        .expect("asset hashes were verified when the batch was first applied");
    history.record(&result.undo_record, &entry.batch, entry.intent);
}

impl LocalLog {
    fn position(&self, batch_id: EntityId) -> Option<usize> {
        self.entries
            .iter()
            .position(|e| e.batch.batch_id == batch_id)
    }

    /// Current HLC of an unconfirmed batch.
    pub fn hlc_of(&self, batch_id: EntityId) -> Option<Hlc> {
        self.position(batch_id).map(|i| self.entries[i].batch.hlc)
    }

    fn track(&mut self, store: &CrdtStore, batch: &ChangeBatch) {
        for (key, _) in &batch.writes {
            let refs = self.cell_refs.entry(*key).or_insert(0);
            if *refs == 0
                && let Some(cell) = store.cells.get(key)
            {
                self.confirmed.cells.insert(*key, cell.clone());
            }
            *refs += 1;
        }
        for asset in &batch.assets {
            let refs = self.asset_refs.entry(asset.hash).or_insert(0);
            if *refs == 0
                && let Some(known) = store.assets.get(&asset.hash)
            {
                self.confirmed.assets.insert(asset.hash, known.clone());
            }
            *refs += 1;
        }
    }

    fn untrack(&mut self, batch: &ChangeBatch) {
        for (key, _) in &batch.writes {
            if release(&mut self.cell_refs, key) {
                self.confirmed.cells.remove(key);
            }
        }
        for asset in &batch.assets {
            if release(&mut self.asset_refs, &asset.hash) {
                self.confirmed.assets.remove(&asset.hash);
            }
        }
    }

    /// Applies a new, validated local batch to `store` and `history`.
    pub fn push(
        &mut self,
        store: &mut CrdtStore,
        history: &mut History,
        batch: ChangeBatch,
        intent: Intent,
    ) {
        self.track(store, &batch);
        let entry = Entry {
            batch,
            intent,
            acked: false,
        };
        apply(store, history, &entry);
        self.entries.push_back(entry);
        if self.entries.len() > MAX_UNCONFIRMED_BATCHES {
            self.entries[0].acked = true;
            self.settle();
        }
    }

    /// Folds acknowledged batches at the front of the log into the confirmed state.
    fn settle(&mut self) {
        while let Some(entry) = self.entries.pop_front_if(|e| e.acked) {
            apply(&mut self.confirmed, &mut self.confirmed_history, &entry);
            self.untrack(&entry.batch);
        }
    }

    /// Returns `false` if the batch is unknown or already acknowledged.
    pub fn ack(&mut self, batch_id: EntityId) -> bool {
        let Some(at) = self.position(batch_id) else {
            return false;
        };
        let newly_acked = !std::mem::replace(&mut self.entries[at].acked, true);
        self.settle();
        newly_acked
    }

    /// Absorbs a delta that has already passed the store's own asset checks.
    pub fn merge_delta(&mut self, delta: &Delta) {
        for asset in &delta.assets {
            if self.asset_refs.contains_key(&asset.hash) {
                self.confirmed
                    .apply_asset(asset.clone())
                    .expect("the store accepted this asset");
            }
        }
        for cell in &delta.cells {
            if let Some(own) = self.entries.iter_mut().find(|e| e.batch.hlc == cell.hlc) {
                // The server echoed our batch, so it accepted it. Its log entry holds the value.
                own.acked = true;
            } else if self.cell_refs.contains_key(&cell.key) {
                self.confirmed.apply_cell(cell.clone());
            }
        }
        self.settle();
    }

    /// Removes a rejected batch. Returns `false` if it is unknown or already acknowledged.
    pub fn discard(
        &mut self,
        store: &mut CrdtStore,
        history: &mut History,
        batch_id: EntityId,
    ) -> bool {
        let Some(at) = self.position(batch_id).filter(|&i| !self.entries[i].acked) else {
            return false;
        };
        self.rewind(store);
        if let Some(entry) = self.entries.remove(at) {
            self.untrack(&entry.batch);
        }
        // Settling untracks cells, so the store must have its values back first.
        self.replay(store, history);
        self.settle();
        true
    }

    /// Replaces an unconfirmed batch with its re-stamped retry.
    pub fn replace(&mut self, store: &mut CrdtStore, history: &mut History, retry: ChangeBatch) {
        let Some(at) = self.position(retry.batch_id) else {
            return;
        };
        self.rewind(store);
        self.track(store, &retry);
        let earlier = std::mem::replace(&mut self.entries[at].batch, retry);
        self.untrack(&earlier);
        self.replay(store, history);
    }

    /// Puts every tracked cell and asset of `store` back to its confirmed value.
    fn rewind(&self, store: &mut CrdtStore) {
        for key in self.cell_refs.keys() {
            match self.confirmed.cells.get(key) {
                Some(cell) => store.cells.insert(*key, cell.clone()),
                None => store.cells.remove(key),
            };
        }
        for hash in self.asset_refs.keys() {
            match self.confirmed.assets.get(hash) {
                Some(asset) => store.assets.insert(*hash, asset.clone()),
                None => store.assets.remove(hash),
            };
        }
    }

    fn replay(&self, store: &mut CrdtStore, history: &mut History) {
        *history = self.confirmed_history.clone();
        for entry in &self.entries {
            apply(store, history, entry);
        }
    }
}
