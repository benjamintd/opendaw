/**
 * Pure audio peak meter ballistics & physical unit formatters (ADR 0008 §2.1, §2.4.1).
 */

import { PPQ, type ParamUnit } from "../contracts";

export const PEAK_FIXED_UNITY = 1_000_000;
export const METER_MIN_DB = -60.0;
export const METER_MAX_DB = 6.0;
export const METER_DECAY_DB_PER_SEC = 24.0;
export const METER_PEAK_HOLD_SEC = 1.5;
export const METER_MAX_DT_SEC = 0.1;

export interface MeterBallisticsState {
  displayDb: number;
  peakHoldDb: number;
  peakHoldRemainingSec: number;
  clipped: boolean;
}

export function createMeterBallisticsState(): MeterBallisticsState {
  return {
    displayDb: -Infinity,
    peakHoldDb: -Infinity,
    peakHoldRemainingSec: 0,
    clipped: false,
  };
}

/**
 * Closed-form piecewise meter mapping (ADR 0008 §2.4.1):
 *   db <= -60      -> 0.00
 *   [-60, -36]     -> [0.00, 0.15]
 *   [-36, -18]     -> [0.15, 0.35]
 *   [-18,   0]     -> [0.35, 0.85]
 *   [  0,  +6]     -> [0.85, 1.00]
 */
export function dbToMeterNorm(db: number): number {
  if (!Number.isFinite(db) || db <= -60.0) return 0.0;
  if (db >= 6.0) return 1.0;
  if (db <= -36.0) {
    return ((db + 60.0) / 24.0) * 0.15;
  }
  if (db <= -18.0) {
    return 0.15 + ((db + 36.0) / 18.0) * 0.2;
  }
  if (db <= 0.0) {
    return 0.35 + ((db + 18.0) / 18.0) * 0.5;
  }
  return 0.85 + (db / 6.0) * 0.15;
}

export function linearPeakToMeterNorm(p: number): number {
  if (!Number.isFinite(p) || p <= 0) return 0.0;
  const db = Math.min(METER_MAX_DB, Math.max(METER_MIN_DB, 20 * Math.log10(p)));
  return dbToMeterNorm(db);
}

/**
 * Updates meter ballistics in-place (or returns the updated state).
 * Clamps `dt <= 0.1 s` so backgrounded tabs never glitch, decays at `24 dB/s`,
 * holds peak hairline for `1.5 s`, and latches clip strictly on integer `peakFixed >= 1_000_000`.
 */
export function updateMeterBallistics(
  state: MeterBallisticsState,
  peakFixed: number,
  rawDtSec: number,
): MeterBallisticsState {
  const dt = Math.min(Math.max(Number.isFinite(rawDtSec) ? rawDtSec : 0, 0), METER_MAX_DT_SEC);
  const p = peakFixed / PEAK_FIXED_UNITY;
  const instDb =
    !Number.isFinite(p) || p <= 0
      ? -Infinity
      : Math.min(METER_MAX_DB, Math.max(METER_MIN_DB, 20 * Math.log10(p)));

  const decayedDisplay = Number.isFinite(state.displayDb)
    ? state.displayDb - METER_DECAY_DB_PER_SEC * dt
    : -Infinity;
  const nextDisplayDb = Math.max(instDb, decayedDisplay);
  state.displayDb = nextDisplayDb <= METER_MIN_DB ? -Infinity : nextDisplayDb;

  if (instDb >= state.peakHoldDb) {
    state.peakHoldDb = instDb;
    state.peakHoldRemainingSec = Number.isFinite(instDb) ? METER_PEAK_HOLD_SEC : 0;
  } else if (Number.isFinite(state.peakHoldDb)) {
    if (state.peakHoldRemainingSec > dt) {
      state.peakHoldRemainingSec -= dt;
    } else {
      const decayDt = dt - state.peakHoldRemainingSec;
      state.peakHoldRemainingSec = 0;
      const decayedHold = state.peakHoldDb - METER_DECAY_DB_PER_SEC * decayDt;
      state.peakHoldDb = decayedHold <= METER_MIN_DB ? -Infinity : decayedHold;
    }
  }

  // Strictly integer threshold >= 1_000_000 (>= 0.0 dBFS)
  if (peakFixed >= PEAK_FIXED_UNITY) {
    state.clipped = true;
  }

  return state;
}

export function clearMeterClip(state: MeterBallisticsState): void {
  state.clipped = false;
}

// ─── Physical Unit Formatters (ADR 0008 §2.1) ────────────────────────────────

export function formatDb(db: number): string {
  if (!Number.isFinite(db) || db <= -96.0) return "-∞ dB";
  const rounded = Math.abs(db) < 0.05 ? 0 : db;
  const sign = rounded > 0 ? "+" : "";
  return `${sign}${rounded.toFixed(1)} dB`;
}

export function formatHz(hz: number): string {
  if (!Number.isFinite(hz)) return "0 Hz";
  if (hz >= 1000) {
    return `${(hz / 1000).toFixed(2)} kHz`;
  }
  return `${Math.round(hz)} Hz`;
}

export function formatMs(ms: number): string {
  if (!Number.isFinite(ms)) return "0.0 ms";
  if (ms >= 100) return `${Math.round(ms)} ms`;
  return `${ms.toFixed(1)} ms`;
}

export function formatPercent(pct: number): string {
  if (!Number.isFinite(pct)) return "0%";
  return `${Math.round(pct)}%`;
}

export function formatRatio(ratio: number): string {
  if (!Number.isFinite(ratio)) return "1.0:1";
  return `${ratio.toFixed(1)}:1`;
}

export function formatLinear(val: number): string {
  if (!Number.isFinite(val)) return "0.00";
  return val.toFixed(2);
}

export function formatPan(pan: number): string {
  if (!Number.isFinite(pan)) return "C";
  const pct = Math.round(Math.max(-1, Math.min(1, pan)) * 100);
  if (pct === 0) return "C";
  return pct < 0 ? `L${Math.abs(pct)}` : `R${pct}`;
}

export function formatParamValue(unit: ParamUnit, value: number, enumLabels: readonly string[] = []): string {
  switch (unit) {
    case "db":
      return formatDb(value);
    case "hz":
      return formatHz(value);
    case "ms":
      return formatMs(value);
    case "percent":
      return formatPercent(value);
    case "ratio":
      return formatRatio(value);
    case "linear":
      return formatLinear(value);
    case "bool":
      return value >= 0.5 ? "ON" : "OFF";
    case "enum":
      return enumLabels[Math.round(value)] ?? String(value);
  }
}

/** Longest render quantum, or `N/A` when the engine has no timer (it reports -1). */
export function formatAudioLoad(quantumUsMax: number): string {
  return quantumUsMax < 0 ? "N/A" : `${(quantumUsMax / 1000).toFixed(1)}ms`;
}

/**
 * Formats musical time as `BBB.b.ttt` (or `-BBB.b.ttt` during negative count-in).
 * `PPQ = 960`, adaptive to `timeSigNum / timeSigDen` (ADR 0008 §2.2).
 */
export function formatLcdTime(
  tick: number,
  timeSigNum = 4,
  timeSigDen = 4,
): string {
  const safeNum = Math.max(1, Math.floor(timeSigNum));
  const safeDen = Math.max(1, Math.floor(timeSigDen));
  const ticksPerBeat = Math.max(1, Math.round((PPQ * 4) / safeDen));
  const ticksPerBar = ticksPerBeat * safeNum;
  const roundedTick = Math.round(tick);

  if (roundedTick < 0) {
    // Negative countdown: e.g., -3840 ticks in 4/4 -> -001.1.000
    const absTick = Math.abs(roundedTick);
    const barIdx = Math.floor((absTick - 1) / ticksPerBar) + 1;
    const withinBar = (ticksPerBar - (absTick % ticksPerBar)) % ticksPerBar;
    const beatIdx = Math.floor(withinBar / ticksPerBeat) + 1;
    const remTick = withinBar % ticksPerBeat;
    const barStr = String(barIdx).padStart(3, "0");
    const tickStr = String(remTick).padStart(3, "0");
    return `-${barStr}.${beatIdx}.${tickStr}`;
  }

  const bar = Math.floor(roundedTick / ticksPerBar) + 1;
  const remBar = roundedTick % ticksPerBar;
  const beat = Math.floor(remBar / ticksPerBeat) + 1;
  const remTick = remBar % ticksPerBeat;
  const barStr = String(bar).padStart(3, "0");
  const tickStr = String(remTick).padStart(3, "0");
  return `${barStr}.${beat}.${tickStr}`;
}
