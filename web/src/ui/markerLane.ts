/** The auto-collapsing Markers lane between the Time Ruler and Tempo Lane (PRD 0013 §2.4). */

import type { EntityId, MarkerDto, SongStateDto } from "../contracts";
import { orderedMarkers } from "../state/markers";
import type { TimelineView } from "./timelineView";
import { ALPHAS, COLORS, LAYOUT, TYPOGRAPHY, mixRgb24, rgb24WithAlpha } from "./tokens";

const FLAG_MIN_W_PX = 28;
const FLAG_MAX_W_PX = 136;
const FLAG_PAD_X = 6;
const FLAG_INSET_Y = 2;
const FLAG_ACCENT_W = 2;
const SAME_TICK_GAP_PX = 2;
const COLLAPSED_TICK_H = 4;
const COLLAPSED_TICK_W = 2;
const CHAR_WIDTH_EST_PX = 6.2;
const FONT = `500 ${TYPOGRAPHY.textXs.sizePx}px ${TYPOGRAPHY.fontSans}`;
const NAME_INK_MIX = 0.4;

export interface MarkerDraft {
  markerId: EntityId;
  tick: number;
}

export interface MarkerBox {
  marker: MarkerDto;
  tick: number;
  tickX: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Auto-collapses to 0 px when the song has zero active markers; expands when markers exist or toggled. */
export function isMarkerLaneOpen(snap: { markersLane?: boolean | null; song: Pick<SongStateDto, "markers"> }): boolean {
  return snap.markersLane ?? orderedMarkers(snap.song).length > 0;
}

/** Active markers in deterministic `(tick, id)` order, with any active drag preview applied. */
export function effectiveMarkers(song: SongStateDto, draft: MarkerDraft | null): MarkerDto[] {
  const active = orderedMarkers(song);
  if (!draft) return active;
  return active
    .map((m) => (m.id === draft.markerId ? { ...m, tick: draft.tick } : m))
    .sort((a, b) => a.tick - b.tick || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Computes visible marker flag boxes in deterministic drawing order. */
export function layoutMarkers(
  view: Pick<TimelineView, "widthPx" | "scrollX" | "pxPerTick" | "markerLaneTopPx">,
  song: SongStateDto,
  draft: MarkerDraft | null,
): MarkerBox[] {
  const markers = effectiveMarkers(song, draft);
  const top = view.markerLaneTopPx;
  const h = LAYOUT.markerLaneHeight - FLAG_INSET_Y * 2;
  const y = top + FLAG_INSET_Y;
  const all: MarkerBox[] = [];

  for (let i = 0; i < markers.length; i += 1) {
    const marker = markers[i];
    const tickX = marker.tick * view.pxPerTick - view.scrollX;
    const prev = all[i - 1];
    const sameTickAsPrev = prev !== undefined && prev.tick === marker.tick;
    const x = sameTickAsPrev ? prev.x + prev.w + SAME_TICK_GAP_PX : tickX;
    const idealW = Math.max(FLAG_MIN_W_PX, Math.min(FLAG_MAX_W_PX, Math.ceil(marker.name.length * CHAR_WIDTH_EST_PX) + FLAG_PAD_X * 2 + FLAG_ACCENT_W));
    const nextDifferent = markers.slice(i + 1).find((m) => m.tick > marker.tick);
    const maxW = nextDifferent
      ? Math.max(FLAG_MIN_W_PX, nextDifferent.tick * view.pxPerTick - view.scrollX - x - SAME_TICK_GAP_PX)
      : FLAG_MAX_W_PX;
    const w = Math.min(idealW, maxW);
    all.push({ marker, tick: marker.tick, tickX, x, y, w, h });
  }

  return all.filter((box) => box.x + box.w >= 0 && box.x <= view.widthPx);
}

/** Returns the topmost marker flag hit at canvas x-coordinate, or `null`. */
export function markerAt(
  view: Pick<TimelineView, "widthPx" | "scrollX" | "pxPerTick" | "markerLaneTopPx">,
  song: SongStateDto,
  x: number,
): MarkerBox | null {
  const boxes = layoutMarkers(view, song, null);
  for (let i = boxes.length - 1; i >= 0; i -= 1) {
    const box = boxes[i];
    if (x >= box.x && x <= box.x + box.w) return box;
  }
  return null;
}

/** Draws subtle 4 px bottom ticks on the Time Ruler when the Markers lane is collapsed with markers present. */
export function drawCollapsedRulerMarkerTicks(
  ctx: CanvasRenderingContext2D,
  view: Pick<TimelineView, "widthPx" | "scrollX" | "pxPerTick">,
  song: SongStateDto,
): void {
  const markers = orderedMarkers(song);
  if (markers.length === 0) return;
  const y = LAYOUT.rulerHeight - COLLAPSED_TICK_H;
  for (const m of markers) {
    const x = Math.floor(m.tick * view.pxPerTick - view.scrollX);
    if (x + COLLAPSED_TICK_W < 0 || x > view.widthPx) continue;
    ctx.fillStyle = mixRgb24(m.color_rgb, COLORS.surface.inkBright, 0.25);
    ctx.fillRect(x, y, COLLAPSED_TICK_W, COLLAPSED_TICK_H);
  }
}

/** Draws the 20 px Markers lane between the Time Ruler and Tempo Lane. */
export function drawMarkerLane(
  ctx: CanvasRenderingContext2D,
  view: TimelineView,
  song: SongStateDto,
  draft: MarkerDraft | null,
  hoveredMarkerId: EntityId | null,
): void {
  const top = view.markerLaneTopPx;
  const height = LAYOUT.markerLaneHeight;
  const boxes = layoutMarkers(view, song, draft);

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, top, view.widthPx, height);
  ctx.clip();
  ctx.font = FONT;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";

  for (const box of boxes) {
    const { marker, tickX, x, y, w, h } = box;
    const isActive = marker.id === (draft?.markerId ?? hoveredMarkerId);
    const drawX = Math.floor(x);
    const drawW = Math.max(FLAG_ACCENT_W + 2, Math.floor(w));

    // Anchor hairline at exact tick position.
    ctx.fillStyle = rgb24WithAlpha(marker.color_rgb, ALPHAS.secondary);
    ctx.fillRect(Math.floor(tickX), top, 1, height);

    // Flag body fill.
    ctx.fillStyle = rgb24WithAlpha(marker.color_rgb, isActive ? ALPHAS.muted : ALPHAS.tint);
    ctx.fillRect(drawX, y, drawW, h);

    // Left 2 px color bar.
    ctx.fillStyle = mixRgb24(marker.color_rgb, COLORS.surface.inkBright, 0.15);
    ctx.fillRect(drawX, y, FLAG_ACCENT_W, h);

    if (isActive) {
      ctx.strokeStyle = mixRgb24(marker.color_rgb, COLORS.surface.inkBright, 0.35);
      ctx.lineWidth = 1;
      ctx.strokeRect(drawX + 0.5, y + 0.5, drawW - 1, h - 1);
    }

    // Label clipped to flag width.
    const textX = drawX + FLAG_ACCENT_W + 4;
    const textMaxW = drawW - FLAG_ACCENT_W - 7;
    if (textMaxW > 4) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(textX, y, textMaxW, h);
      ctx.clip();
      ctx.fillStyle = mixRgb24(marker.color_rgb, COLORS.surface.inkBright, NAME_INK_MIX);
      ctx.fillText(marker.name, textX, y + h / 2 + 0.5);
      ctx.restore();
    }
  }

  ctx.restore();
}
