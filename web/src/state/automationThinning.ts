/**
 * Ramer-Douglas-Peucker thinning of recorded automation (PRD 0012 §3.5).
 *
 * The distance of a point is how far playback would miss it: the engine moves in physical units
 * between two points, and the miss is measured where the hand and the ear are, along the taper
 * (`valueToU`). So an epsilon of 0.01 is 1% of the travel of the control, whatever its unit.
 *
 * Points are added where the miss is largest, over all runs. That gives the points of plain RDP,
 * and when the budget is used up first, epsilon is whatever miss is left. Raising epsilon and
 * starting over would drop all of a fast movement at once, as RDP looks at its widest swing first.
 */

import type { TaperCurve } from "../ui/tapers";

export interface ThinPoint {
  /** Song position, in any unit in which playback is linear. */
  readonly x: number;
  readonly value: number;
}

/** Misses up to this are noise of the hand; no more points are spent on them. */
export const THIN_EPSILON_U = 0.004;
/** Up to here the epsilon rises to give a pass a comfortable number of points. */
export const THIN_SOFT_EPSILON_U = 0.012;

export interface ThinRun {
  readonly points: readonly ThinPoint[];
  readonly taper: TaperCurve;
}

export interface ThinBudget {
  /** Never more points than this, both ends of the runs not counted. */
  readonly maxPoints: number;
  /** Above this many points, misses up to `THIN_SOFT_EPSILON_U` are let go. */
  readonly comfortablePoints: number;
  readonly epsilonU?: number;
}

interface Span {
  readonly run: number;
  readonly from: number;
  readonly to: number;
  /** The point that playback from `from` to `to` misses most. */
  readonly farthest: number;
  readonly missU: number;
}

/** For every run, which of its points to keep. Both ends always are. */
export function thinRuns(runs: readonly ThinRun[], budget: ThinBudget): boolean[][] {
  const { maxPoints, comfortablePoints, epsilonU = THIN_EPSILON_U } = budget;
  const us = runs.map(({ points, taper }) => Float64Array.from(points, (p) => taper.valueToU(p.value)));
  const kept = runs.map(({ points }) => points.map((_, i) => i === 0 || i === points.length - 1));
  const open: Span[] = [];
  const measure = (run: number, from: number, to: number) => {
    const { points, taper } = runs[run];
    const a = points[from];
    const b = points[to];
    let farthest = -1;
    let missU = epsilonU;
    for (let i = from + 1; i < to; i += 1) {
      const t = b.x > a.x ? (points[i].x - a.x) / (b.x - a.x) : 0;
      const miss = Math.abs(us[run][i] - taper.valueToU(a.value + (b.value - a.value) * t));
      if (miss > missU) {
        missU = miss;
        farthest = i;
      }
    }
    if (farthest >= 0) open.push({ run, from, to, farthest, missU });
  };
  runs.forEach(({ points }, run) => measure(run, 0, points.length - 1));
  for (let count = 0; count < maxPoints && open.length > 0; count += 1) {
    let worst = 0;
    for (let i = 1; i < open.length; i += 1) if (open[i].missU > open[worst].missU) worst = i;
    const { run, from, to, farthest, missU } = open[worst];
    if (count >= comfortablePoints && missU <= THIN_SOFT_EPSILON_U) break;
    open[worst] = open[open.length - 1];
    open.pop();
    kept[run][farthest] = true;
    measure(run, from, farthest);
    measure(run, farthest, to);
  }
  return kept;
}
