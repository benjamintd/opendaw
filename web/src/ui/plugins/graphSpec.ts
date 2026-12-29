import type { ReactNode } from "react";

/** Maps a parameter to a position in the graph. `v` holds the other parameters. */
export interface GraphAxis<K extends string> {
  key: K;
  toPx(v: Record<K, number>): number;
  /** May leave the parameter's range: the caller clamps. */
  toValue(px: number, v: Record<K, number>): number;
}

export interface GraphNodeSpec<K extends string> {
  id: string;
  /** Optional 1-2 char studio node badge (e.g. "HP", "L", "M", "H", "T", "R"). */
  badge?: string;
  tip: string;
  x?: GraphAxis<K>;
  y?: GraphAxis<K>;
  /** Vertical, for Alt+drag and the wheel. */
  alt?: GraphAxis<K>;
  /** A click without a drag sets this, if it is not set yet. */
  click?: { key: K; value: number };
}

export interface GraphCanvas {
  path(part: string, d: string): void;
  text(part: string, text: string): void;
  /** Moves a node, or a group with the same `data-part`. */
  move(part: string, x: number, y: number): void;
  toggle(part: string, className: string, on: boolean): void;
}

export interface GraphSpec<K extends string> {
  /** The parameters it needs. A descriptor without all of them gets the generic UI. */
  keys: readonly K[];
  width: number;
  height?: number;
  /** What never moves, behind and including the `data-part` elements that `draw` fills in. */
  scene: ReactNode;
  nodes: readonly GraphNodeSpec<K>[];
  draw(canvas: GraphCanvas, v: Record<K, number>): void;
}

export const GRAPH_HEIGHT = 172;

/** Erases the key type, once `keys` has been checked against the descriptor. */
export function defineGraph<K extends string>(spec: GraphSpec<K>): GraphSpec<string> {
  return spec as unknown as GraphSpec<string>;
}

export const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/** Polyline through one point per pixel from `x0` to `x1`, both included. */
export function tracePath(x0: number, x1: number, yAt: (x: number) => number): string {
  let d = `M${x0.toFixed(1)} ${yAt(x0).toFixed(2)}`;
  for (let x = Math.floor(x0) + 1; x < x1; x += 1) d += `L${x} ${yAt(x).toFixed(2)}`;
  return `${d}L${x1.toFixed(1)} ${yAt(x1).toFixed(2)}`;
}
