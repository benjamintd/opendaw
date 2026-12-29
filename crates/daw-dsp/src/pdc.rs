//! Multi-tap Plugin Delay Compensation (PDC) ring-buffer pool keyed by stable
//! `(EntityId, PdcTapPoint)` (ADR 0003 §2.5.2, §2.6, §3).
//!
//! Each ring buffer has length `MAX_TOTAL_PDC_LATENCY_SAMPLES + RENDER_QUANTUM_SAMPLES = 16_512`
//! samples per stereo channel (`64 × 2 × 16_512 × 4 B = 8.45 MB`), guaranteeing zero
//! overwrite even at the exact maximum `delay_samples == 16_384`.

use daw_graph::{CompiledPdcSlot, MAX_PDC_SLOTS, PdcTapPoint};
use daw_model::EntityId;
use daw_model::limits::{MAX_TOTAL_PDC_LATENCY_SAMPLES, RENDER_QUANTUM_SAMPLES};
use std::mem::MaybeUninit;
use std::ptr;

/// Exact ring buffer capacity per stereo channel (`16_384 + 128 = 16_512`).
pub const PDC_RING_LEN: usize = (MAX_TOTAL_PDC_LATENCY_SAMPLES as usize) + RENDER_QUANTUM_SAMPLES;

/// Single stereo multi-tap PDC ring buffer supporting simultaneous reads at arbitrary
/// delays `0..=MAX_TOTAL_PDC_LATENCY_SAMPLES` after writing the current 128-sample quantum.
pub struct PdcRingBuffer {
    left: [f32; PDC_RING_LEN],
    right: [f32; PDC_RING_LEN],
    write_pos: usize,
}

impl PdcRingBuffer {
    /// Initializes a zeroed `PdcRingBuffer` directly in-place (zero stack footprint).
    ///
    /// # Safety
    /// `dst` must point to valid, aligned, exclusively owned uninitialized memory.
    pub unsafe fn init_in_place(dst: *mut Self) {
        // SAFETY: Caller guarantees `dst` is valid, aligned, and writable.
        unsafe {
            ptr::write_bytes(
                ptr::addr_of_mut!((*dst).left).cast::<f32>(),
                0,
                PDC_RING_LEN,
            );
            ptr::write_bytes(
                ptr::addr_of_mut!((*dst).right).cast::<f32>(),
                0,
                PDC_RING_LEN,
            );
            ptr::addr_of_mut!((*dst).write_pos).write(0);
        }
    }

    /// Allocates and initializes a zeroed `PdcRingBuffer` directly on the heap.
    pub fn new_boxed() -> Box<Self> {
        let mut uninit: Box<MaybeUninit<Self>> = Box::new_uninit();
        // SAFETY: `uninit` points to heap-allocated, aligned storage for `PdcRingBuffer`.
        unsafe {
            Self::init_in_place(uninit.as_mut_ptr());
            uninit.assume_init()
        }
    }

    pub fn reset(&mut self) {
        self.left.fill(0.0);
        self.right.fill(0.0);
        self.write_pos = 0;
    }

    /// Writes one 128-sample stereo quantum into the ring buffer and advances `write_pos`.
    pub fn write_block(
        &mut self,
        left: &[f32; RENDER_QUANTUM_SAMPLES],
        right: &[f32; RENDER_QUANTUM_SAMPLES],
    ) {
        let wp = self.write_pos;
        let first = (PDC_RING_LEN - wp).min(RENDER_QUANTUM_SAMPLES);
        self.left[wp..wp + first].copy_from_slice(&left[..first]);
        self.right[wp..wp + first].copy_from_slice(&right[..first]);

        let rem = RENDER_QUANTUM_SAMPLES - first;
        if rem > 0 {
            self.left[..rem].copy_from_slice(&left[first..]);
            self.right[..rem].copy_from_slice(&right[first..]);
        }

        let next_wp = wp + RENDER_QUANTUM_SAMPLES;
        self.write_pos = if next_wp >= PDC_RING_LEN {
            next_wp - PDC_RING_LEN
        } else {
            next_wp
        };
    }

    /// Reads 128 samples delayed by `delay_samples` (`0..=16_384`) relative to the block
    /// just written by [`Self::write_block`], writing into `dst_l` / `dst_r`.
    pub fn read_delayed_into(
        &self,
        delay_samples: u32,
        dst_l: &mut [f32; RENDER_QUANTUM_SAMPLES],
        dst_r: &mut [f32; RENDER_QUANTUM_SAMPLES],
    ) {
        let d = (delay_samples as usize).min(MAX_TOTAL_PDC_LATENCY_SAMPLES as usize);
        let back = RENDER_QUANTUM_SAMPLES + d;
        let rpos = if self.write_pos >= back {
            self.write_pos - back
        } else {
            self.write_pos + PDC_RING_LEN - back
        };

        let first = (PDC_RING_LEN - rpos).min(RENDER_QUANTUM_SAMPLES);
        dst_l[..first].copy_from_slice(&self.left[rpos..rpos + first]);
        dst_r[..first].copy_from_slice(&self.right[rpos..rpos + first]);

        let rem = RENDER_QUANTUM_SAMPLES - first;
        if rem > 0 {
            dst_l[first..].copy_from_slice(&self.left[..rem]);
            dst_r[first..].copy_from_slice(&self.right[..rem]);
        }
    }

    /// Reads 128 samples delayed by `delay_samples` and accumulates directly into `dst_l`/`dst_r`.
    pub fn read_delayed_add(
        &self,
        delay_samples: u32,
        dst_l: &mut [f32; RENDER_QUANTUM_SAMPLES],
        dst_r: &mut [f32; RENDER_QUANTUM_SAMPLES],
    ) {
        let d = (delay_samples as usize).min(MAX_TOTAL_PDC_LATENCY_SAMPLES as usize);
        let back = RENDER_QUANTUM_SAMPLES + d;
        let rpos = if self.write_pos >= back {
            self.write_pos - back
        } else {
            self.write_pos + PDC_RING_LEN - back
        };

        let first = (PDC_RING_LEN - rpos).min(RENDER_QUANTUM_SAMPLES);
        for i in 0..first {
            dst_l[i] += self.left[rpos + i];
            dst_r[i] += self.right[rpos + i];
        }
        let rem = RENDER_QUANTUM_SAMPLES - first;
        for i in 0..rem {
            dst_l[first + i] += self.left[i];
            dst_r[first + i] += self.right[i];
        }
    }
}

/// Pre-allocated 64-slot multi-tap PDC delay-line pool keyed by stable `(EntityId, PdcTapPoint)`.
pub struct PdcPool {
    slots: [PdcRingBuffer; MAX_PDC_SLOTS],
    keys: [Option<(EntityId, PdcTapPoint)>; MAX_PDC_SLOTS],
    compiled_to_pool: [Option<u8>; MAX_PDC_SLOTS],
}

impl PdcPool {
    /// Allocates and initializes the entire 64-slot PDC pool directly on the heap
    /// (zero large stack temporaries — safe on `wasm32`'s 1 MB stack).
    pub fn new_boxed() -> Box<Self> {
        let mut uninit: Box<MaybeUninit<Self>> = Box::new_uninit();
        // SAFETY: `uninit` points to heap-allocated, aligned storage for `PdcPool`.
        unsafe {
            let dst = uninit.as_mut_ptr();
            let slots_ptr = ptr::addr_of_mut!((*dst).slots).cast::<PdcRingBuffer>();
            for i in 0..MAX_PDC_SLOTS {
                PdcRingBuffer::init_in_place(slots_ptr.add(i));
            }
            ptr::addr_of_mut!((*dst).keys).write([None; MAX_PDC_SLOTS]);
            ptr::addr_of_mut!((*dst).compiled_to_pool).write([None; MAX_PDC_SLOTS]);
            uninit.assume_init()
        }
    }

    /// Resets all slots and clears all bindings (used on seek / offline render start).
    pub fn reset_all(&mut self) {
        for i in 0..MAX_PDC_SLOTS {
            if self.keys[i].is_some() {
                self.slots[i].reset();
                self.keys[i] = None;
            }
            self.compiled_to_pool[i] = None;
        }
    }

    /// Reconciles pool bindings with a newly swapped `CompiledGraph`'s `pdc_slots`,
    /// preserving ring-buffer history for any `(track_id, tap_point)` that survived the swap.
    /// Zero heap allocations.
    pub fn sync_with_graph(&mut self, compiled_slots: &[CompiledPdcSlot]) {
        let mut used = [false; MAX_PDC_SLOTS];
        self.compiled_to_pool.fill(None);

        // Pass 1: preserve existing bindings.
        for (c_idx, c_slot) in compiled_slots.iter().enumerate().take(MAX_PDC_SLOTS) {
            let key = (c_slot.track_id, c_slot.tap_point);
            if let Some(p_idx) = self.keys.iter().position(|&k| k == Some(key)) {
                used[p_idx] = true;
                self.compiled_to_pool[c_idx] = Some(p_idx as u8);
            }
        }

        // Release slots no longer present in the graph.
        for (p_idx, &is_used) in used.iter().enumerate() {
            if !is_used && self.keys[p_idx].is_some() {
                self.keys[p_idx] = None;
                self.slots[p_idx].reset();
            }
        }

        // Pass 2: assign free slots to newly created PDC taps.
        for (c_idx, c_slot) in compiled_slots.iter().enumerate().take(MAX_PDC_SLOTS) {
            if self.compiled_to_pool[c_idx].is_some() {
                continue;
            }
            if let Some(free_idx) = self.keys.iter().position(|k| k.is_none()) {
                self.keys[free_idx] = Some((c_slot.track_id, c_slot.tap_point));
                self.slots[free_idx].reset();
                self.compiled_to_pool[c_idx] = Some(free_idx as u8);
            }
        }
    }

    #[inline]
    pub fn slot_mut(&mut self, compiled_slot_idx: u16) -> Option<&mut PdcRingBuffer> {
        let idx = compiled_slot_idx as usize;
        if idx >= MAX_PDC_SLOTS {
            return None;
        }
        let pool_idx = self.compiled_to_pool[idx]? as usize;
        Some(&mut self.slots[pool_idx])
    }

    #[inline]
    pub fn slot(&self, compiled_slot_idx: u16) -> Option<&PdcRingBuffer> {
        let idx = compiled_slot_idx as usize;
        if idx >= MAX_PDC_SLOTS {
            return None;
        }
        let pool_idx = self.compiled_to_pool[idx]? as usize;
        Some(&self.slots[pool_idx])
    }
}
