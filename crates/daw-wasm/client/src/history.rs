//! Selective undo/redo stacks over `CrdtStore::build_selective_undo` (ADR 0002 §2.6).
//!
//! The core rule reverts a cell only while it still carries the target batch's HLC. Undoing a
//! newer own batch rewrites the cell under a fresh HLC even though the older batch's value is
//! back, so each step here tracks the stamp under which its value currently lives. Without
//! that, undoing two edits of the same fader would skip the second as a conflict.

use daw_crdt::{ChangeBatch, CrdtStore, Hlc, UndoCellSnapshot, UndoRecord};
use daw_model::{ActorId, EntityId};
use std::collections::BTreeMap;

/// Bound for each stack.
pub const MAX_HISTORY_STEPS: usize = 500;

#[derive(Clone)]
struct StepCell {
    snapshot: UndoCellSnapshot,
    /// HLC of the cell while this step's value is the current one.
    stamp: Hlc,
}

#[derive(Clone)]
struct Step {
    batch_id: EntityId,
    /// Label of the original edit, without any `Undo:`/`Redo:` prefix.
    label: String,
    cells: Vec<StepCell>,
}

impl Step {
    fn new(record: &UndoRecord, label: String) -> Self {
        Self {
            batch_id: record.batch_id,
            label,
            cells: record
                .cells
                .iter()
                .map(|snapshot| StepCell {
                    snapshot: snapshot.clone(),
                    stamp: record.hlc,
                })
                .collect(),
        }
    }

    /// Reverts the cells that still hold this step's value. `None` if none do.
    fn revert(
        &self,
        store: &CrdtStore,
        batch_id: EntityId,
        hlc: Hlc,
        label: String,
    ) -> Option<ChangeBatch> {
        let mut by_stamp: BTreeMap<Hlc, Vec<UndoCellSnapshot>> = BTreeMap::new();
        for cell in &self.cells {
            by_stamp
                .entry(cell.stamp)
                .or_default()
                .push(cell.snapshot.clone());
        }
        let mut merged: Option<ChangeBatch> = None;
        for (stamp, cells) in by_stamp {
            let record = UndoRecord {
                batch_id: self.batch_id,
                hlc: stamp,
                label: String::new(),
                cells,
            };
            let part = store
                .build_selective_undo(&record, batch_id, hlc, Some(label.clone()))
                .batch;
            match &mut merged {
                Some(batch) => batch.writes.extend(part.writes),
                None => merged = Some(part),
            }
        }
        merged.filter(|batch| !batch.writes.is_empty())
    }

    fn is_revertible(&self, store: &CrdtStore) -> bool {
        let hlc = Hlc::seed(ActorId::NIL);
        self.revert(store, EntityId::NIL, hlc, String::new())
            .is_some()
    }
}

#[derive(Copy, Clone, PartialEq, Eq)]
pub enum Direction {
    Undo,
    Redo,
}

/// What a local batch does to the stacks.
#[derive(Copy, Clone)]
pub enum Intent {
    Edit,
    Revert {
        direction: Direction,
        target_batch_id: EntityId,
    },
}

#[derive(Clone, Default)]
pub struct History {
    undo: Vec<Step>,
    redo: Vec<Step>,
}

fn push_bounded<T>(list: &mut Vec<T>, item: T) {
    if list.len() == MAX_HISTORY_STEPS {
        list.remove(0);
    }
    list.push(item);
}

impl History {
    fn stack(&self, direction: Direction) -> &Vec<Step> {
        match direction {
            Direction::Undo => &self.undo,
            Direction::Redo => &self.redo,
        }
    }

    fn stack_mut(&mut self, direction: Direction) -> &mut Vec<Step> {
        match direction {
            Direction::Undo => &mut self.undo,
            Direction::Redo => &mut self.redo,
        }
    }

    pub fn can(&self, direction: Direction, store: &CrdtStore) -> bool {
        self.stack(direction)
            .iter()
            .rev()
            .any(|step| step.is_revertible(store))
    }

    /// Builds the batch for the newest step that still has something to revert.
    pub fn build(
        &self,
        direction: Direction,
        store: &CrdtStore,
        batch_id: EntityId,
        hlc: Hlc,
    ) -> Option<(ChangeBatch, Intent)> {
        let verb = match direction {
            Direction::Undo => "Undo",
            Direction::Redo => "Redo",
        };
        self.stack(direction).iter().rev().find_map(|step| {
            let label = format!("{verb}: {}", step.label);
            let batch = step.revert(store, batch_id, hlc, label)?;
            let intent = Intent::Revert {
                direction,
                target_batch_id: step.batch_id,
            };
            Some((batch, intent))
        })
    }

    /// Records an applied local batch.
    pub fn record(&mut self, record: &UndoRecord, batch: &ChangeBatch, intent: Intent) {
        let (direction, target_batch_id) = match intent {
            Intent::Edit => {
                if !record.cells.is_empty() {
                    let step = Step::new(record, record.label.clone());
                    push_bounded(&mut self.undo, step);
                    self.redo.clear();
                }
                return;
            }
            Intent::Revert {
                direction,
                target_batch_id,
            } => (direction, target_batch_id),
        };

        let stack = self.stack_mut(direction);
        let Some(at) = stack.iter().position(|s| s.batch_id == target_batch_id) else {
            // The target was discarded, so this only repeats values that were already there.
            // Their steps keep owning them, and there is nothing to undo or redo.
            for cell in &record.cells {
                let written = batch.writes.iter().find(|(key, _)| *key == cell.key);
                if written.map(|(_, value)| value) == cell.prev_value.as_ref() {
                    self.transfer(cell, cell.prev_hlc, record.hlc);
                }
            }
            return;
        };
        let target = stack.remove(at);

        // Cells went back to the value they had before `target`: the older step that wrote that
        // value owns it again, under the new stamp.
        for cell in &record.cells {
            let restored = target
                .cells
                .iter()
                .find(|c| c.snapshot.key == cell.key)
                .and_then(|c| c.snapshot.prev_hlc);
            self.transfer(cell, restored, record.hlc);
        }
        let opposite = match direction {
            Direction::Undo => Direction::Redo,
            Direction::Redo => Direction::Undo,
        };
        push_bounded(self.stack_mut(opposite), Step::new(record, target.label));
    }

    /// Moves ownership of one cell from the stamp `from` to `to`.
    fn transfer(&mut self, written: &UndoCellSnapshot, from: Option<Hlc>, to: Hlc) {
        for step in self.undo.iter_mut().chain(&mut self.redo) {
            for cell in &mut step.cells {
                if cell.snapshot.key == written.key && Some(cell.stamp) == from {
                    cell.stamp = to;
                }
            }
        }
    }
}
