//! Pure deterministic integer musical grid quantization (ADR 0001 §2.2).

use crate::limits::MAX_SONG_TICKS;
use crate::types::Tick;

/// Minimum swing in basis points (50.00% = straight).
pub const MIN_SWING_BP: u16 = 5_000;

/// Maximum swing in basis points (75.00% = dotted-eighth/sixteenth feel).
pub const MAX_SWING_BP: u16 = 7_500;

/// Maximum quantization pull strength in basis points (100.00%).
pub const MAX_STRENGTH_BP: u16 = 10_000;

/// Quantizes `tick` toward the nearest swung musical grid point using exact `u128`/`i128` math.
///
/// - If `grid_ticks == 0`, returns `tick.min(MAX_SONG_TICKS)` (never panics).
/// - Clamps `swing_bp` to `5_000..=7_500` and `strength_bp` to `0..=10_000`.
/// - Ties between adjacent grid points break upward to the higher tick.
/// - Idempotent at `strength_bp == 10_000` (including 75% swing) and exact identity for
///   `tick <= MAX_SONG_TICKS` at `strength_bp == 0`.
pub fn quantize_tick(tick: Tick, grid_ticks: u64, swing_bp: u16, strength_bp: u16) -> Tick {
    if grid_ticks == 0 {
        return tick.min(MAX_SONG_TICKS);
    }

    let swing = swing_bp.clamp(MIN_SWING_BP, MAX_SWING_BP) as u128;
    let strength = strength_bp.clamp(0, MAX_STRENGTH_BP) as i128;

    let t = tick as u128;
    let pair = 2u128 * (grid_ticks as u128);
    let base = (t / pair) * pair;
    let swung_mid = base + (pair * swing) / 10_000u128;
    let next = base + pair;

    // Pick nearest of {base, swung_mid, next}; ties break upward (higher tick wins).
    let d_base = t.abs_diff(base);
    let d_mid = t.abs_diff(swung_mid);
    let d_next = t.abs_diff(next);

    let mut target = base;
    let mut best_dist = d_base;

    if d_mid <= best_dist {
        best_dist = d_mid;
        target = swung_mid;
    }
    if d_next <= best_dist {
        target = next;
    }

    let delta = (target as i128) - (t as i128);
    let step = (delta * strength) / 10_000i128;
    let out = (t as i128) + step;
    out.clamp(0, MAX_SONG_TICKS as i128) as u64
}
