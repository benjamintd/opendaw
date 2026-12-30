//! Splits an edit that is too big for one batch into a group of batches (PRD 0017 §3.4).

use crate::diff::Write;
use crate::error::{CliError, Result};
use crate::fsio;
use crate::workspace::StoreFile;
use daw_crdt::{
    ChangeBatch, MAX_ASSETS_PER_BATCH, MAX_BATCH_JSON_BYTES, MAX_BATCHES_PER_GROUP,
    MAX_WRITES_PER_BATCH, MAX_WRITES_PER_GROUP, TableId,
};
use daw_model::AudioAsset;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// Room for everything in a batch except its label, assets and writes.
const BATCH_ENVELOPE_BYTES: usize = 512;

/// The rest of a push that was split, saved with the batch in `StoreFile::pending_push`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingGroup {
    /// Batches after the pending one, in order. They get their HLC when it is their turn.
    pub rest: Vec<ChangeBatch>,
    pub batches: usize,
    pub batches_done: usize,
    pub writes: usize,
    pub writes_done: usize,
}

impl PendingGroup {
    pub fn progress(&self) -> Value {
        json!({
            "batches": self.batches,
            "batches_done": self.batches_done,
            "writes": self.writes,
            "writes_done": self.writes_done,
        })
    }
}

impl StoreFile {
    pub fn clear_pending(&mut self) {
        self.pending_push = None;
        self.pending_group = None;
    }

    /// Makes the first batch the pending one, and queues the others behind it.
    pub fn set_pending(&mut self, mut batches: Vec<ChangeBatch>) -> Result<()> {
        self.clear_pending();
        if batches.is_empty() {
            return Ok(());
        }
        let mut first = batches.remove(0);
        if !batches.is_empty() {
            self.pending_group = Some(PendingGroup {
                batches: batches.len() + 1,
                writes: first.writes.len() + batches.iter().map(|b| b.writes.len()).sum::<usize>(),
                rest: batches,
                ..PendingGroup::default()
            });
        }
        first.hlc = self.tick()?;
        self.pending_push = Some(first);
        Ok(())
    }

    /// The pending batch was accepted: the next one of its group takes its place.
    pub fn advance_pending(&mut self) -> Result<()> {
        let done = self.pending_push.take().map_or(0, |b| b.writes.len());
        let Some(mut group) = self.pending_group.take() else {
            return Ok(());
        };
        if group.rest.is_empty() {
            return Ok(());
        }
        let mut next = group.rest.remove(0);
        next.hlc = self.tick()?;
        self.pending_push = Some(next);
        group.batches_done += 1;
        group.writes_done += done;
        self.pending_group = Some(group);
        Ok(())
    }

    /// The server takes the batches of a group from one actor only. The part that is in the song
    /// stays a group of its own, and what is left becomes another.
    pub fn regroup_pending(&mut self, batch: &mut ChangeBatch) -> Result<()> {
        if let Some(group) = self.pending_group.as_mut().filter(|g| g.batches_done > 0) {
            let id = Some(fsio::new_id()?);
            batch.group_id = id;
            group.rest.iter_mut().for_each(|b| b.group_id = id);
        }
        Ok(())
    }
}

/// The assets and writes of one batch.
pub type Part = (Vec<AudioAsset>, Vec<Write>);

/// Parents go before what refers to them, so that others never see a note without its clip.
fn order(table: TableId) -> u8 {
    match table {
        // The song and its tracks refer to grooves.
        TableId::Groove => 0,
        TableId::SongMeta => 1,
        TableId::TempoEvent => 2,
        TableId::Track => 3,
        TableId::Plugin => 4,
        TableId::PluginParam => 5,
        TableId::PadSample => 6,
        TableId::Clip => 7,
        TableId::Route => 8,
        TableId::Note => 9,
        TableId::Automation => 10,
        TableId::Marker => 11,
    }
}

fn json_bytes<T: Serialize>(value: &T) -> Result<usize> {
    let bytes =
        serde_json::to_vec(value).map_err(|e| CliError::runtime("serialize", e.to_string()))?;
    Ok(bytes.len() + 1)
}

/// Divides an edit into as few batches as its order allows: one, if it fits. Fails if it needs
/// more than a group can have.
pub fn split(assets: &[AudioAsset], writes: &[Write], label: &str) -> Result<Vec<Part>> {
    let room = MAX_BATCH_JSON_BYTES - BATCH_ENVELOPE_BYTES - json_bytes(&label)?;
    let sizes: Vec<usize> = writes.iter().map(json_bytes).collect::<Result<_>>()?;
    let asset_sizes: Vec<usize> = assets.iter().map(json_bytes).collect::<Result<_>>()?;
    let total: usize = sizes.iter().chain(&asset_sizes).sum();
    if writes.len() <= MAX_WRITES_PER_BATCH && assets.len() <= MAX_ASSETS_PER_BATCH && total <= room
    {
        return Ok(vec![(assets.to_vec(), writes.to_vec())]);
    }

    let mut parts: Vec<Part> = vec![Part::default()];
    let mut used = 0;
    for (asset, size) in assets.iter().zip(asset_sizes) {
        if parts[parts.len() - 1].0.len() >= MAX_ASSETS_PER_BATCH || used + size > room {
            parts.push(Part::default());
            used = 0;
        }
        let last = parts.len() - 1;
        parts[last].0.push(asset.clone());
        used += size;
    }
    let mut sorted: Vec<(&Write, usize)> = writes.iter().zip(sizes).collect();
    sorted.sort_by_key(|((key, _), _)| (order(key.table), key.entity_id));
    // The server wants all fields of a new entity in one batch.
    for entity in
        sorted.chunk_by(|((a, _), _), ((b, _), _)| (a.table, a.entity_id) == (b.table, b.entity_id))
    {
        let size: usize = entity.iter().map(|(_, size)| size).sum();
        let count = parts[parts.len() - 1].1.len() + entity.len();
        if count > MAX_WRITES_PER_BATCH || used + size > room {
            parts.push(Part::default());
            used = 0;
        }
        let last = parts.len() - 1;
        parts[last]
            .1
            .extend(entity.iter().map(|(write, _)| (*write).clone()));
        used += size;
    }
    if parts.len() > MAX_BATCHES_PER_GROUP {
        let message = format!(
            "the edit needs {} cell writes in {} batches, but one push can have at most {MAX_BATCHES_PER_GROUP} batches of {MAX_WRITES_PER_BATCH} writes; push it in smaller steps",
            writes.len(),
            parts.len()
        );
        return Err(
            CliError::invalid("limit_exceeded", message).with_details(json!({
                "writes": writes.len(),
                "max_writes": MAX_WRITES_PER_GROUP,
                "batches": parts.len(),
                "max_batches": MAX_BATCHES_PER_GROUP,
            })),
        );
    }
    Ok(parts)
}
