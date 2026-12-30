/**
 * Pure Draw Mode (`B`) state machine and stroke geometry helpers (BEN-90).
 * No React, no DOM dependencies — shared by `DawController`, `PianoRoll`, and `TimelineCanvas`.
 */

import { MAX_SONG_TICKS, PPQ } from "../contracts";
import type { CurvePoint } from "../state/automationRange";

/** Holding `B` at least this long (or drawing while held) treats it as a momentary hold. */
export const DRAW_MODE_HOLD_MS = 200;
/** Vertical pointer movement during a note-paint stroke maps 1 px to 1 velocity unit. */
export const VELOCITY_DRAG_PX_PER_UNIT = 1;
/** Minimum interval between audition retriggers while dragging pitch or velocity. */
export const AUDITION_THROTTLE_MS = 70;
/** The pointer where draw mode can draw. Its hot spot is the tip of the pencil. */
export const PENCIL_CURSOR = `url("data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 16 16">' +
    '<path d="M11.2 2.8a1.4 1.4 0 0 1 2 2L5.5 12.5 2.5 13.5l1-3zM9.8 4.2l2 2" fill="white" stroke="black" stroke-linejoin="round"/></svg>',
)}") 4 20, crosshair`;
const DRAW_THIN_POINTS_PER_BEAT = 2;
const DRAW_MIN_THIN_POINTS = 16;

/**
 * Tap vs hold tracker for the `B` shortcut:
 * - Tapping `B` (< 200 ms, no draw stroke while held) toggles draw mode on/off.
 * - Holding `B` (>= 200 ms, or performing a draw stroke while held) activates draw mode
 *   temporarily and restores the prior state on `keyup`.
 */
export class DrawKeyHold {
  private active: { wasActive: boolean; downAtMs: number; used: boolean } | null = null;

  get isHeld(): boolean {
    return this.active !== null;
  }

  /** Called on non-repeat `B` keydown. Returns the drawMode value to apply immediately. */
  keyDown(currentlyActive: boolean, nowMs: number): boolean {
    if (this.active !== null) return true;
    this.active = { wasActive: currentlyActive, downAtMs: nowMs, used: false };
    return true;
  }

  /** Records that a draw stroke began while `B` was held, promoting it to a momentary hold. */
  markUsed(): void {
    if (this.active) this.active.used = true;
  }

  /**
   * Called on `B` keyup. Returns the next `drawMode` value, or `null` if `B` was not
   * tracked as held (e.g. cancelled by an explicit toolbar click or role change).
   */
  keyUp(nowMs: number): boolean | null {
    const held = this.active;
    if (!held) return null;
    this.active = null;
    const isHold = held.used || nowMs - held.downAtMs >= DRAW_MODE_HOLD_MS;
    return isHold ? held.wasActive : !held.wasActive;
  }

  /** Restores prior state if the window loses focus while `B` is held down. */
  blur(): boolean | null {
    const held = this.active;
    if (!held) return null;
    this.active = null;
    return held.wasActive;
  }

  /** Drops any pending key-hold tracking (e.g. explicit toolbar toggle or role downgrade). */
  cancel(): void {
    this.active = null;
  }
}

export function clampVelocity(velocity: number): number {
  if (!Number.isFinite(velocity)) return 100;
  return Math.max(1, Math.min(127, Math.round(velocity)));
}

/** Up (`y < startY`) is louder, down (`y > startY`) is softer, clamped to `1..127`. */
export function paintVelocityForY(startY: number, y: number, baseVelocity = 100): number {
  return clampVelocity(baseVelocity + (startY - y) / VELOCITY_DRAG_PX_PER_UNIT);
}

/**
 * Liang-Barsky intersection test between line segment `(x1, y1) -> (x2, y2)` and
 * axis-aligned rectangle `[rx, rx + rw] × [ry, ry + rh]`.
 */
export function segmentIntersectsRect(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
): boolean {
  const maxX = rx + rw;
  const maxY = ry + rh;
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (dx === 0 && dy === 0) {
    return x1 >= rx && x1 <= maxX && y1 >= ry && y1 <= maxY;
  }
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (p === 0) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  return (
    clip(-dx, x1 - rx) &&
    clip(dx, maxX - x1) &&
    clip(-dy, y1 - ry) &&
    clip(dy, maxY - y1) &&
    t0 <= t1
  );
}

export interface FreehandSample {
  tick: number;
  value: number;
}

/**
 * Inserts `(tick, value)` into a strictly ascending tick polyline, overwriting any
 * backtracked ticks spanned between `prevTick` and `tick`.
 */
export function insertFreehandSample(
  samples: FreehandSample[],
  prevTick: number,
  tick: number,
  value: number,
): void {
  const lo = Math.min(prevTick, tick);
  const hi = Math.max(prevTick, tick);
  const kept: FreehandSample[] = [];
  for (const s of samples) {
    if (s.tick === tick) continue;
    if (tick > prevTick && s.tick > lo && s.tick <= hi) continue;
    if (tick < prevTick && s.tick >= lo && s.tick < hi) continue;
    kept.push(s);
  }
  let idx = kept.length;
  while (idx > 0 && kept[idx - 1].tick > tick) idx -= 1;
  kept.splice(idx, 0, { tick, value });
  samples.length = 0;
  samples.push(...kept);
}

export interface AutomationStrokePlan {
  readonly startTick: number;
  readonly endTick: number;
  readonly points: readonly CurvePoint[];
  readonly thinTo?: number;
}

/**
 * Builds one flat `step` point per covered grid step over `[minStep * stepTicks, (maxStep + 1) * stepTicks)`.
 */
export function buildSteppedAutomationStroke(
  stepsByIndex: ReadonlyMap<number, number>,
  stepTicks: number,
): AutomationStrokePlan | null {
  if (stepsByIndex.size === 0 || stepTicks <= 0) return null;
  const sortedSteps = [...stepsByIndex.entries()].sort((a, b) => a[0] - b[0]);
  const minStep = sortedSteps[0][0];
  const maxStep = sortedSteps[sortedSteps.length - 1][0];
  const startTick = Math.min(MAX_SONG_TICKS, Math.max(0, Math.round(minStep * stepTicks)));
  const endTick = Math.min(MAX_SONG_TICKS + 1, Math.max(startTick + 1, Math.round((maxStep + 1) * stepTicks)));
  const points: CurvePoint[] = [];
  for (const [stepIdx, value] of sortedSteps) {
    const tick = Math.min(MAX_SONG_TICKS, Math.max(0, Math.round(stepIdx * stepTicks)));
    if (points.length > 0 && points[points.length - 1].tick === tick) {
      points[points.length - 1] = { tick, value, curve: "step" };
    } else {
      points.push({ tick, value, curve: "step" });
    }
  }
  return { startTick, endTick, points };
}

/**
 * Builds a freehand automation stroke ready for `rangeEditWrites` (with perceptual-space RDP
 * thinning for continuous parameters, or exact deduplicated step transitions for discrete params).
 */
export function buildFreehandAutomationStroke(
  samples: readonly FreehandSample[],
  isDiscrete: boolean,
): AutomationStrokePlan | null {
  if (samples.length === 0) return null;
  const startTick = samples[0].tick;
  const lastTick = samples[samples.length - 1].tick;
  const endTick = Math.min(MAX_SONG_TICKS + 1, lastTick + 1);
  if (isDiscrete) {
    const points: CurvePoint[] = [];
    for (const s of samples) {
      if (points.length > 0 && points[points.length - 1].value === s.value) continue;
      points.push({ tick: s.tick, value: s.value, curve: "step" });
    }
    return { startTick, endTick, points };
  }
  const points: CurvePoint[] = samples.map((s) => ({ tick: s.tick, value: s.value, curve: "linear" }));
  const beats = (lastTick - startTick) / PPQ;
  return {
    startTick,
    endTick,
    points,
    thinTo: Math.max(DRAW_MIN_THIN_POINTS, Math.round(beats * DRAW_THIN_POINTS_PER_BEAT)),
  };
}

/**
 * Caps stepped automation points to stay strictly within a single `ChangeBatch` write budget.
 * First collapses consecutive identical values, then decimates evenly (preserving endpoints).
 */
export function capSteppedPoints(points: readonly CurvePoint[], maxPoints: number): CurvePoint[] {
  const limit = Math.max(1, maxPoints);
  if (points.length <= limit) return [...points];
  const collapsed: CurvePoint[] = [];
  for (const pt of points) {
    if (collapsed.length > 0 && collapsed[collapsed.length - 1].value === pt.value) continue;
    collapsed.push(pt);
  }
  if (collapsed.length <= limit) return collapsed;
  if (limit === 1) return [collapsed[0]];
  const out: CurvePoint[] = [];
  for (let i = 0; i < limit; i += 1) {
    const idx = Math.round((i * (collapsed.length - 1)) / (limit - 1));
    const pt = collapsed[idx];
    if (out.length === 0 || out[out.length - 1].tick !== pt.tick) out.push(pt);
  }
  return out;
}
