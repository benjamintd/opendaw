//! Deterministic piecewise-constant `TempoMap` with exact `u128` forward and
//! Galois-inverse tick/sample conversion (ADR 0001 §2.2).

use crate::entities::TempoEvent;
use crate::limits::{
    CANONICAL_SAMPLE_RATE_HZ, DEFAULT_BPM_MILLI, MAX_BPM_MILLI, MAX_SONG_TICKS, MAX_TEMPO_EVENTS,
    MAX_TEMPO_RAMP_SEGMENTS, MAX_TEMPO_SEGMENTS, MIN_BPM_MILLI, PPQ, TEMPO_RAMP_STEP_TICKS,
};
use crate::types::{AutomationCurve, EntityId, Tick};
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
/// coalesced identical-BPM segments, and at most `MAX_TEMPO_SEGMENTS` segments.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TempoMap {
    segments: Vec<TempoSegment>,
    truncated: bool,
}

impl TempoMap {
    /// Builds a canonical `TempoMap` from raw CRDT `TempoEvent` records (ADR 0001 §2.2).
    pub fn from_events(events: &BTreeMap<EntityId, TempoEvent>) -> Self {
        // 1 & 2. Ignore deleted/out-of-range-tick events; deduplicate same-tick by highest EntityId.
        let mut by_tick: BTreeMap<Tick, (EntityId, u32, AutomationCurve)> = BTreeMap::new();
        for (&id, ev) in events {
            if ev.deleted || ev.tick > MAX_SONG_TICKS {
                continue;
            }
            let bpm = ev.bpm_milli.clamp(MIN_BPM_MILLI, MAX_BPM_MILLI);
            match by_tick.get(&ev.tick) {
                Some(&(existing_id, ..)) if existing_id >= id => {}
                _ => {
                    by_tick.insert(ev.tick, (id, bpm, ev.curve));
                }
            }
        }

        // 3. Ensure tick == 0 anchor exists (fallback DEFAULT_BPM_MILLI).
        by_tick
            .entry(0)
            .or_insert((EntityId::NIL, DEFAULT_BPM_MILLI, AutomationCurve::Step));

        // 4. Drop steps to the tempo that already holds.
        let mut markers: Vec<(Tick, u32, AutomationCurve)> = Vec::with_capacity(by_tick.len());
        for (tick, (_, bpm, curve)) in by_tick {
            let step = AutomationCurve::Step;
            if curve == step && markers.last().is_some_and(|m| (m.1, m.2) == (bpm, step)) {
                continue;
            }
            markers.push((tick, bpm, curve));
        }

        // 5. Enforce MAX_TEMPO_EVENTS after deduplication & coalescing (preserving tick == 0, ascending tick).
        let truncated = markers.len() > MAX_TEMPO_EVENTS;
        markers.truncate(MAX_TEMPO_EVENTS);

        // 6. Divide ramps into short constant segments, so that everything downstream only
        // knows constant tempos. Every ramp gets an equal share of the limit.
        let ramps = markers
            .windows(2)
            .filter(|w| w[0].2 != AutomationCurve::Step)
            .count();
        let share = (MAX_TEMPO_SEGMENTS - markers.len()) / ramps.max(1);
        let max_pieces = MAX_TEMPO_RAMP_SEGMENTS.min(share as u64);
        let mut coalesced: Vec<(Tick, u32)> = Vec::with_capacity(markers.len());
        let mut push = |tick, bpm| {
            if coalesced.last().is_none_or(|&(_, prev)| prev != bpm) {
                coalesced.push((tick, bpm));
            }
        };
        for (i, &(tick, bpm, curve)) in markers.iter().enumerate() {
            let next = markers.get(i + 1);
            let Some(&(next_tick, next_bpm, _)) = next.filter(|_| curve != AutomationCurve::Step)
            else {
                push(tick, bpm);
                continue;
            };
            let span = next_tick - tick;
            let pieces = span.div_ceil(TEMPO_RAMP_STEP_TICKS).min(max_pieces);
            let (from, change) = (f64::from(bpm), f64::from(next_bpm) - f64::from(bpm));
            for k in 0..pieces {
                // The tempo in the middle of the piece.
                let t = (k as f64 + 0.5) / pieces as f64;
                let value = (from + change * curve.shape(t) + 0.5) as u32;
                push(tick + span * k / pieces, value);
            }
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

    /// True if canonicalization truncated markers to `MAX_TEMPO_EVENTS`.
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
