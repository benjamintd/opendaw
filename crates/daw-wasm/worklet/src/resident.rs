//! Fixed 32 MB resident one-shot sample pool (ADR 0003 §2.4).
//!
//! Deterministic first-fit allocator over a table of at most [`MAX_RESIDENT_ASSETS`] entries
//! sorted by offset. Gaps left by evictions are reused. Nothing allocates after `new`.

use daw_model::AssetHash;
use daw_model::limits::MAX_RESIDENT_ASSETS;

pub const RESIDENT_POOL_BYTES: usize = 32 * 1024 * 1024;
pub const RESIDENT_POOL_FLOATS: usize = RESIDENT_POOL_BYTES / size_of::<f32>();

#[derive(Copy, Clone)]
struct Entry {
    hash: AssetHash,
    /// Offset and length in `f32`s.
    start: usize,
    len: usize,
    frames: usize,
    channels: usize,
    committed: bool,
}

const EMPTY: Entry = Entry {
    hash: AssetHash::ZERO,
    start: 0,
    len: 0,
    frames: 0,
    channels: 0,
    committed: false,
};

pub struct ResidentPool {
    samples: Box<[f32]>,
    /// `entries[..count]` is sorted by `start` and never overlaps.
    entries: [Entry; MAX_RESIDENT_ASSETS],
    count: usize,
}

impl Default for ResidentPool {
    fn default() -> Self {
        Self::new()
    }
}

impl ResidentPool {
    pub fn new() -> Self {
        Self {
            samples: vec![0.0; RESIDENT_POOL_FLOATS].into_boxed_slice(),
            entries: [EMPTY; MAX_RESIDENT_ASSETS],
            count: 0,
        }
    }

    pub fn samples(&self) -> &[f32] {
        &self.samples
    }

    pub fn samples_mut(&mut self) -> &mut [f32] {
        &mut self.samples
    }

    fn position(&self, hash: AssetHash) -> Option<usize> {
        self.entries[..self.count]
            .iter()
            .position(|e| e.hash == hash)
    }

    /// Reserves space for a planar asset and returns its offset in `f32`s, or `None` when
    /// the pool or table is full or the shape is invalid.
    ///
    /// Content is addressed by hash, so reserving the same hash and shape again returns the
    /// existing space (and keeps its committed state). A different shape is refused.
    pub fn alloc(&mut self, hash: AssetHash, channels: usize, frames: usize) -> Option<usize> {
        if !(1..=2).contains(&channels) || frames == 0 {
            return None;
        }
        let len = channels.checked_mul(frames)?;
        if let Some(i) = self.position(hash) {
            let e = self.entries[i];
            return (e.channels == channels && e.frames == frames).then_some(e.start);
        }
        if self.count == MAX_RESIDENT_ASSETS {
            return None;
        }

        // First gap that fits: before entry `i`, or after the last one.
        let mut start = 0usize;
        let mut slot = self.count;
        for (i, e) in self.entries[..self.count].iter().enumerate() {
            if e.start - start >= len {
                slot = i;
                break;
            }
            start = e.start + e.len;
        }
        if len > RESIDENT_POOL_FLOATS - start {
            return None;
        }

        self.entries.copy_within(slot..self.count, slot + 1);
        self.entries[slot] = Entry {
            hash,
            start,
            len,
            frames,
            channels,
            committed: false,
        };
        self.count += 1;
        Some(start)
    }

    /// Makes a reserved asset playable. Returns `false` if the hash is unknown.
    pub fn commit(&mut self, hash: AssetHash) -> bool {
        match self.position(hash) {
            Some(i) => {
                self.entries[i].committed = true;
                true
            }
            None => false,
        }
    }

    /// Frees an asset. Returns `false` if the hash is unknown.
    pub fn evict(&mut self, hash: AssetHash) -> bool {
        match self.position(hash) {
            Some(i) => {
                self.entries.copy_within(i + 1..self.count, i);
                self.count -= 1;
                self.entries[self.count] = EMPTY;
                true
            }
            None => false,
        }
    }

    /// Reads a committed asset from `asset_sample`, duplicating mono to both channels and
    /// zero-filling past its end. Returns `false` when nothing could be read.
    pub fn read(
        &self,
        hash: AssetHash,
        asset_sample: u64,
        left: &mut [f32],
        right: &mut [f32],
    ) -> bool {
        let Some(e) = self
            .position(hash)
            .map(|i| self.entries[i])
            .filter(|e| e.committed)
        else {
            return false;
        };
        let Some(pos) = usize::try_from(asset_sample).ok().filter(|&p| p < e.frames) else {
            return false;
        };
        let n = left.len().min(e.frames - pos);
        let ch0 = e.start + pos;
        let ch1 = ch0 + (e.channels - 1) * e.frames;
        left[..n].copy_from_slice(&self.samples[ch0..ch0 + n]);
        right[..n].copy_from_slice(&self.samples[ch1..ch1 + n]);
        left[n..].fill(0.0);
        right[n..].fill(0.0);
        true
    }
}
