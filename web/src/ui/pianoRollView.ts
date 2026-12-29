/** Piano roll geometry: pitch/tick/pixel mapping and hit testing. No drawing. */

import type { EntityId } from "../contracts";
import type { PitchRange, PlacedNote, TrackNotes } from "../state/notes";

export const KEYS_W_PX = 72;
export const VELOCITY_LANE_H_PX = 48;
const VELOCITY_PAD_PX = 5;
const MIN_ROW_H_PX = 11;
const MAX_ROW_H_PX = 18;
const END_GRAB_PX = 5;
/** Narrower notes can only be moved. */
const MIN_RESIZABLE_PX = 9;
const STEM_GRAB_PX = 6;

export interface RollView {
  widthPx: number;
  heightPx: number;
  /** Shared with the timeline above, so that both show the same bars. */
  scrollX: number;
  scrollY: number;
  pxPerTick: number;
  range: PitchRange;
  rowH: number;
  /** Height of the notes, above the velocity lane. */
  notesH: number;
}

export function createRollView(
  size: { widthPx: number; heightPx: number },
  scroll: { x: number; y: number },
  pxPerTick: number,
  range: PitchRange,
): RollView {
  const notesH = Math.max(0, size.heightPx - VELOCITY_LANE_H_PX);
  const rows = range.high - range.low + 1;
  const rowH = Math.min(MAX_ROW_H_PX, Math.max(MIN_ROW_H_PX, notesH / rows));
  const scrollY = Math.max(0, Math.min(rows * rowH - notesH, scroll.y));
  return { ...size, scrollX: scroll.x, scrollY, pxPerTick, range, rowH, notesH };
}

export const tickToX = (view: RollView, tick: number): number => KEYS_W_PX + tick * view.pxPerTick - view.scrollX;
export const xToTick = (view: RollView, x: number): number =>
  Math.max(0, (x - KEYS_W_PX + view.scrollX) / view.pxPerTick);

/** Top of a pitch's row. */
export const pitchToY = (view: RollView, pitch: number): number =>
  (view.range.high - pitch) * view.rowH - view.scrollY;
export const yToPitch = (view: RollView, y: number): number =>
  Math.max(view.range.low, Math.min(view.range.high, view.range.high - Math.floor((y + view.scrollY) / view.rowH)));

/** Scroll position that puts `pitch` in the middle. */
export const scrollYFor = (view: RollView, pitch: number): number =>
  (view.range.high - pitch + 0.5) * view.rowH - view.notesH / 2;

export function velocityToY(view: RollView, velocity: number): number {
  const top = view.notesH + VELOCITY_PAD_PX;
  return top + (1 - velocity / 127) * (view.heightPx - top);
}

export function yToVelocity(view: RollView, y: number): number {
  const top = view.notesH + VELOCITY_PAD_PX;
  return Math.max(1, Math.min(127, Math.round((1 - (y - top) / (view.heightPx - top)) * 127)));
}

/** Where a note is drawn, which during a drag is not where it is. */
export interface NoteShape {
  startTick: number;
  endTick: number;
  pitch: number;
  velocity: number;
}

export const shapeOf = ({ note, startTick, endTick }: PlacedNote): NoteShape => ({
  startTick,
  endTick,
  pitch: note.pitch,
  velocity: note.velocity,
});

export function noteBox(view: RollView, shape: NoteShape): { x: number; y: number; w: number; h: number } {
  const x = tickToX(view, shape.startTick);
  return {
    x,
    y: pitchToY(view, shape.pitch),
    w: Math.max(3, (shape.endTick - shape.startTick) * view.pxPerTick - 1),
    h: view.rowH - 1,
  };
}

export type RollHit =
  | { kind: "key"; pitch: number }
  | { kind: "note"; placed: PlacedNote; part: "body" | "end" }
  | { kind: "velocity"; placed: PlacedNote | null }
  | { kind: "empty"; tick: number; pitch: number };

export function hitRoll(
  view: RollView,
  { notes }: TrackNotes,
  selected: ReadonlySet<EntityId>,
  x: number,
  y: number,
): RollHit {
  // Selected notes are drawn on top.
  const byTop = [...notes].sort((a, b) => Number(selected.has(b.note.id)) - Number(selected.has(a.note.id)));
  if (y >= view.notesH) {
    if (x < KEYS_W_PX) return { kind: "velocity", placed: null };
    let best: PlacedNote | null = null;
    let bestDistance = Infinity;
    for (const placed of byTop) {
      const dx = Math.abs(tickToX(view, placed.startTick) - x);
      if (dx > STEM_GRAB_PX) continue;
      // The stems of a chord share one place; the nearest head wins, selected ones first.
      const dy = Math.abs(velocityToY(view, placed.note.velocity) - y) / view.heightPx;
      const distance = dx + dy + (selected.has(placed.note.id) ? 0 : 1);
      if (distance < bestDistance) [best, bestDistance] = [placed, distance];
    }
    return { kind: "velocity", placed: best };
  }
  const pitch = yToPitch(view, y);
  if (x < KEYS_W_PX) return { kind: "key", pitch };
  for (const placed of byTop) {
    if (placed.note.pitch !== pitch) continue;
    const box = noteBox(view, shapeOf(placed));
    if (x < box.x || x > box.x + box.w + 1) continue;
    const atEnd = box.w >= MIN_RESIZABLE_PX && x >= box.x + box.w - END_GRAB_PX;
    return { kind: "note", placed, part: atEnd ? "end" : "body" };
  }
  return { kind: "empty", tick: xToTick(view, x), pitch };
}
