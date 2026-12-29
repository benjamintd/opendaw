//! Deterministic piecewise-constant `TempoMap` with exact `u128` forward and
//! Galois-inverse tick/sample conversion (ADR 0001 §2.2).

use crate::entities::TempoEvent;
use crate::limits::{
    CANONICAL_SAMPLE_RATE_HZ, DEFAULT_BPM_MILLI, MAX_BPM_MILLI, MAX_SONG_TICKS, MAX_TEMPO_EVENTS,
    MIN_BPM_MILLI, PPQ,
};
use crate::types::{EntityId, Tick};
use std::collections::BTreeMap;
use std::fmt;

const NUM: u128 = (CANONICAL_SAMPLE_RATE_HZ as u128) * 60_000;

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum TimebaseError {
    TickOutOfBounds { tick: Tick, max: Tick },
}

impl fmt::Display for TimebaseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TickOutOfBounds { tick, max } => {
                write!(f, "tick {tick} exceeds MAX_SONG_TICKS ({max})")
            }
        }
    }
}

impl std::error::Error for TimebaseError {}

/// Canonical piecewise-constant tempo segment.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct TempoSegment {
    pub start_tick: Tick,
    pub start_sample: u64,
    pub bpm_milli: u32,
}

/// Canonicalized tempo map guaranteed to contain an anchor at `tick == 0`,
/// coalesced identical-BPM segments, and at most `MAX_TEMPO_EVENTS` segments.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TempoMap {
    segments: Vec<TempoSegment>,
    truncated: bool,
}

impl TempoMap {
    /// Builds a canonical `TempoMap` from raw CRDT `TempoEvent` records (ADR 0001 §2.2).
    pub fn from_events(events: &BTreeMap<EntityId, TempoEvent>) -> Self {
        // 1 & 2. Ignore deleted/out-of-range-tick events; deduplicate same-tick by highest EntityId.
        let mut by_tick: BTreeMap<Tick, (EntityId, u32)> = BTreeMap::new();
        for (&id, ev) in events {
            if ev.deleted || ev.tick > MAX_SONG_TICKS {
                continue;
            }
            let bpm = ev.bpm_milli.clamp(MIN_BPM_MILLI, MAX_BPM_MILLI);
            match by_tick.get(&ev.tick) {
                Some(&(existing_id, _)) if existing_id >= id => {}
                _ => {
                    by_tick.insert(ev.tick, (id, bpm));
                }
            }
        }

        // 3. Ensure tick == 0 anchor exists (fallback DEFAULT_BPM_MILLI).
        let anchor_bpm = by_tick
            .get(&0)
            .map(|&(_, bpm)| bpm)
            .unwrap_or(DEFAULT_BPM_MILLI);

        // 4. Coalesce consecutive identical-BPM segments.
        let mut coalesced: Vec<(Tick, u32)> =
            Vec::with_capacity(by_tick.len().min(MAX_TEMPO_EVENTS) + 1);
        coalesced.push((0, anchor_bpm));
        for (tick, (_, bpm)) in by_tick {
            if tick == 0 {
                continue;
            }
            if coalesced.last().map(|&(_, prev_bpm)| prev_bpm) == Some(bpm) {
                continue;
            }
            coalesced.push((tick, bpm));
        }

        // 5. Enforce MAX_TEMPO_EVENTS after deduplication & coalescing (preserving tick == 0, ascending tick).
        let truncated = coalesced.len() > MAX_TEMPO_EVENTS;
        if truncated {
            coalesced.truncate(MAX_TEMPO_EVENTS);
        }

        // Build cumulative start_sample per segment using exact u128 arithmetic.
        let mut segments: Vec<TempoSegment> = Vec::with_capacity(coalesced.len());
        let mut cur_tick: u64 = 0;
        let mut cur_sample: u64 = 0;
        for (idx, (tick, bpm_milli)) in coalesced.into_iter().enumerate() {
            if idx > 0 {
                let prev_bpm = segments[idx - 1].bpm_milli;
                let dt = (tick - cur_tick) as u128;
                let den = (prev_bpm as u128) * (PPQ as u128);
                let ds = (dt * NUM) / den;
                cur_sample = cur_sample
                    .checked_add(u64::try_from(ds).expect("bounded by MAX_SONG_TICKS"))
                    .expect("bounded by MAX_SONG_TICKS");
                cur_tick = tick;
            }
            segments.push(TempoSegment {
                start_tick: cur_tick,
                start_sample: cur_sample,
                bpm_milli,
            });
        }

        debug_assert!(!segments.is_empty());
        debug_assert_eq!(segments[0].start_tick, 0);
        debug_assert_eq!(segments[0].start_sample, 0);

        Self {
            segments,
            truncated,
        }
    }

    /// Creates a constant-tempo map at `bpm_milli` (clamped to `[MIN_BPM_MILLI, MAX_BPM_MILLI]`).
    pub fn constant(bpm_milli: u32) -> Self {
        Self {
            segments: vec![TempoSegment {
                start_tick: 0,
                start_sample: 0,
                bpm_milli: bpm_milli.clamp(MIN_BPM_MILLI, MAX_BPM_MILLI),
            }],
            truncated: false,
        }
    }

    pub fn segments(&self) -> &[TempoSegment] {
        &self.segments
    }

    /// True if canonicalization truncated segments to `MAX_TEMPO_EVENTS`.
    pub fn was_truncated(&self) -> bool {
        self.truncated
    }

    /// Forward conversion: strictly monotonic for `tick in 0..=MAX_SONG_TICKS`.
    pub fn tick_to_sample(&self, tick: Tick) -> Result<u64, TimebaseError> {
        if tick > MAX_SONG_TICKS {
            return Err(TimebaseError::TickOutOfBounds {
                tick,
                max: MAX_SONG_TICKS,
            });
        }
        let seg_idx = match self.segments.binary_search_by_key(&tick, |s| s.start_tick) {
            Ok(i) => i,
            Err(next) => next - 1,
        };
        let seg = self.segments[seg_idx];
        let dt = (tick - seg.start_tick) as u128;
        let den = (seg.bpm_milli as u128) * (PPQ as u128);
        let ds = (dt * NUM) / den;
        Ok(seg.start_sample + u64::try_from(ds).expect("bounded by MAX_SONG_TICKS"))
    }

    /// Exact Galois inverse: guarantees `sample_to_tick(tick_to_sample(t).unwrap()) == t`
    /// for all `t in 0..=MAX_SONG_TICKS`, clamped to `0..=MAX_SONG_TICKS`.
    pub fn sample_to_tick(&self, sample: u64) -> Tick {
        let seg_idx = match self
            .segments
            .binary_search_by_key(&sample, |s| s.start_sample)
        {
            Ok(i) => i,
            Err(next) => next - 1,
        };
        let seg = self.segments[seg_idx];
        let ds = (sample - seg.start_sample) as u128;
        let den = (seg.bpm_milli as u128) * (PPQ as u128);
        let dt = ((ds + 1) * den - 1) / NUM;
        let tick = seg
            .start_tick
            .saturating_add(u64::try_from(dt).unwrap_or(u64::MAX));
        tick.min(MAX_SONG_TICKS)
    }
}
