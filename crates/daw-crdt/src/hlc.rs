//! Hybrid Logical Clock (HLC) implementation with clock-skew protection and
//! zero-increment remote observation (ADR 0002 §2.2).

use crate::types::{MAX_CLOCK_DRIFT_MS, MAX_SAFE_JS_INT};
use daw_model::ActorId;
use serde::{Deserialize, Serialize};
use std::fmt;

/// Hybrid Logical Clock timestamp ordered lexicographically by
/// `(wall_ms, counter, actor_id)` (matching SQLite unsigned BLOB `memcmp`).
#[derive(Copy, Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct Hlc {
    pub wall_ms: u64,
    pub counter: u16,
    pub actor_id: ActorId,
}

impl Hlc {
    pub const fn new(wall_ms: u64, counter: u16, actor_id: ActorId) -> Self {
        Self {
            wall_ms,
            counter,
            actor_id,
        }
    }

    /// Canonical song-creation seed timestamp (`wall_ms = 0, counter = 0, server_actor_id`).
    pub const fn seed(server_actor_id: ActorId) -> Self {
        Self {
            wall_ms: 0,
            counter: 0,
            actor_id: server_actor_id,
        }
    }
}

/// Errors produced by `HlcClock::tick` and `HlcClock::observe`.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum ClockError {
    /// Logical counter exhausted `u16::MAX` within the same physical millisecond.
    CounterOverflow,
    /// Remote timestamp exceeded `local_now_ms + MAX_CLOCK_DRIFT_MS`.
    ClockSkewExceeded {
        remote_wall_ms: u64,
        local_now_ms: u64,
        max_drift_ms: u64,
    },
    /// Physical wall time exceeded `MAX_SAFE_JS_INT`.
    WallTimeOutOfRange { wall_ms: u64 },
}

impl fmt::Display for ClockError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::CounterOverflow => write!(f, "HLC logical counter overflowed u16::MAX"),
            Self::ClockSkewExceeded {
                remote_wall_ms,
                local_now_ms,
                max_drift_ms,
            } => write!(
                f,
                "remote HLC wall_ms ({remote_wall_ms}) exceeds local now_ms ({local_now_ms}) + max drift ({max_drift_ms})"
            ),
            Self::WallTimeOutOfRange { wall_ms } => {
                write!(
                    f,
                    "HLC wall_ms ({wall_ms}) exceeds MAX_SAFE_JS_INT ({MAX_SAFE_JS_INT})"
                )
            }
        }
    }
}

impl std::error::Error for ClockError {}

/// Per-actor Hybrid Logical Clock generator (ADR 0002 §2.2).
///
/// Key design invariant: `observe()` absorbs `max(self.last, (remote.wall_ms, remote.counter))`
/// **without** incrementing `counter`. This prevents `u16` `CounterOverflow` during 70k-cell
/// catch-up while preserving all 4 Kulkarni et al. causality cases on the subsequent `tick()`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HlcClock {
    actor_id: ActorId,
    last_wall_ms: u64,
    last_counter: u16,
}

impl HlcClock {
    pub const fn new(actor_id: ActorId) -> Self {
        Self {
            actor_id,
            last_wall_ms: 0,
            last_counter: 0,
        }
    }

    pub const fn from_last(actor_id: ActorId, last_wall_ms: u64, last_counter: u16) -> Self {
        Self {
            actor_id,
            last_wall_ms,
            last_counter,
        }
    }

    pub const fn actor_id(&self) -> ActorId {
        self.actor_id
    }

    pub const fn last_wall_ms(&self) -> u64 {
        self.last_wall_ms
    }

    pub const fn last_counter(&self) -> u16 {
        self.last_counter
    }

    pub const fn last_stamp(&self) -> (u64, u16) {
        (self.last_wall_ms, self.last_counter)
    }

    /// Mints the next strictly monotonic local `Hlc` timestamp for `now_ms`.
    pub fn tick(&mut self, now_ms: u64) -> Result<Hlc, ClockError> {
        if now_ms > MAX_SAFE_JS_INT {
            return Err(ClockError::WallTimeOutOfRange { wall_ms: now_ms });
        }
        if now_ms > self.last_wall_ms {
            self.last_wall_ms = now_ms;
            self.last_counter = 0;
        } else {
            self.last_counter = self
                .last_counter
                .checked_add(1)
                .ok_or(ClockError::CounterOverflow)?;
        }
        Ok(Hlc {
            wall_ms: self.last_wall_ms,
            counter: self.last_counter,
            actor_id: self.actor_id,
        })
    }

    /// Observes a remote `Hlc` timestamp with forward-drift enforcement.
    /// Does **not** increment `counter` so massive Delta catch-up cannot overflow `u16`.
    pub fn observe(&mut self, remote: Hlc, now_ms: u64) -> Result<(), ClockError> {
        if remote.wall_ms > MAX_SAFE_JS_INT {
            return Err(ClockError::WallTimeOutOfRange {
                wall_ms: remote.wall_ms,
            });
        }
        if remote.wall_ms > now_ms.saturating_add(MAX_CLOCK_DRIFT_MS) {
            return Err(ClockError::ClockSkewExceeded {
                remote_wall_ms: remote.wall_ms,
                local_now_ms: now_ms,
                max_drift_ms: MAX_CLOCK_DRIFT_MS,
            });
        }
        if (remote.wall_ms, remote.counter) > (self.last_wall_ms, self.last_counter) {
            self.last_wall_ms = remote.wall_ms;
            self.last_counter = remote.counter;
        }
        Ok(())
    }

    /// Absorbs an authoritative minimum `(wall_ms, counter)` (e.g., from a server
    /// `RevertBatch` target or `ClockSkewExceeded.min_hlc`) and immediately ticks
    /// strictly past both it and `now_ms`.
    pub fn tick_past(
        &mut self,
        min_wall_ms: u64,
        min_counter: u16,
        now_ms: u64,
    ) -> Result<Hlc, ClockError> {
        if min_wall_ms > MAX_SAFE_JS_INT {
            return Err(ClockError::WallTimeOutOfRange {
                wall_ms: min_wall_ms,
            });
        }
        if (min_wall_ms, min_counter) > (self.last_wall_ms, self.last_counter) {
            self.last_wall_ms = min_wall_ms;
            self.last_counter = min_counter;
        }
        self.tick(now_ms)
    }
}
