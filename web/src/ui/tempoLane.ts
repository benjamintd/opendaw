/** The tempo lane under the ruler: geometry, hit testing and drawing. */

import type { SongStateDto } from "../contracts";
import { curveShape } from "../state/curves";
import type { DawUiSnapshot } from "../state/dawStore";
import { clampBpmMilli, tempoChanges, type TempoChange } from "../state/tempoChanges";
import type { TimelineView } from "./timelineView";
import { ALPHAS, COLORS, LAYOUT, TYPOGRAPHY, hexWithAlpha } from "./tokens";

export const TEMPO_PX_PER_BPM = 2;
const GRAB_PX = 6;
const PAD_PX = 5;
const DOT_PX = 4;
const RAMP_STEP_PX = 2;
/** Room that a label needs until the next change. */
const LABEL_PX = 34;
/** Smaller ranges are not stretched to the full height, or 1 BPM would look like a cliff. */
const MIN_RANGE_MILLI = 20_000;
const FONT = `${TYPOGRAPHY.textXs.sizePx}px ${TYPOGRAPHY.fontMono}`;

/** Closed until the user opens it, except in a song whose tempo changes. */
export function isTempoLaneOpen(snap: Pick<DawUiSnapshot, "tempoLane" | "song">): boolean {
  return snap.tempoLane ?? tempoChanges(snap.song).length > 1;
}

export const formatBpm = (bpmMilli: number): string => String(Math.round(bpmMilli / 100) / 10);

/** Tick of the nearest change within reach of the pointer. */
export function tempoTickAt(view: TimelineView, song: SongStateDto, x: number): number | null {
  let best: number | null = null;
  let bestPx = GRAB_PX + 1;
  for (const { tick } of tempoChanges(song)) {
    const px = Math.abs(tick * view.pxPerTick - view.scrollX - x);
    if (px < bestPx) [best, bestPx] = [tick, px];
  }
  return best;
}

/** Whole BPM, relative to where the drag began. */
export function draggedBpmMilli(startBpmMilli: number, dyPx: number): number {
  const bpm = Math.round(-dyPx / TEMPO_PX_PER_BPM);
  return bpm === 0 ? startBpmMilli : clampBpmMilli(Math.round(startBpmMilli / 1_000 + bpm) * 1_000);
}

/** `changes` with the one being dragged at its new tempo. */
export function withDraft(changes: readonly TempoChange[], draft: TempoChange | null): readonly TempoChange[] {
  if (!draft) return changes;
  return [...changes.filter((c) => c.tick !== draft.tick), draft].sort((a, b) => a.tick - b.tick);
}

export function drawTempoLane(
  ctx: CanvasRenderingContext2D,
  view: TimelineView,
  song: SongStateDto,
  draft: TempoChange | null,
  hoveredTick: number | null,
  top: number = LAYOUT.rulerHeight,
): void {
  const bottom = top + LAYOUT.tempoLaneHeight - 1;
  const committed = tempoChanges(song);
  const changes = withDraft(committed, draft);

  // The scale holds still during a drag.
  let low = Infinity;
  let high = -Infinity;
  for (const { bpmMilli } of committed) {
    low = Math.min(low, bpmMilli);
    high = Math.max(high, bpmMilli);
  }
  const range = Math.max(MIN_RANGE_MILLI, high - low);
  const middle = (low + high) / 2;
  const yOf = (bpmMilli: number) => {
    const up = Math.min(1, Math.max(0, (bpmMilli - middle) / range + 0.5));
    return Math.round(bottom - PAD_PX - up * (bottom - top - 2 * PAD_PX));
  };

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, top, view.widthPx, bottom - top);
  ctx.clip();
  ctx.font = FONT;
  ctx.textAlign = "left";
  let labelEndX = -Infinity;
  for (let i = 0; i < changes.length; i += 1) {
    const { tick, bpmMilli, curve } = changes[i];
    const x = tick * view.pxPerTick - view.scrollX;
    const next = changes[i + 1];
    const endX = next ? next.tick * view.pxPerTick - view.scrollX : view.widthPx;
    if (x > view.widthPx) break;
    const isActive = tick === (draft?.tick ?? hoveredTick);
    if (endX < 0 && !isActive) continue;
    const y = yOf(bpmMilli);
    const left = Math.max(x, 0);
    const color = isActive ? COLORS.surface.inkBright : hexWithAlpha(COLORS.surface.inkBright, ALPHAS.secondary);
    ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.hairline);
    if (next && curve !== "step") {
      const nextY = yOf(next.bpmMilli);
      const right = Math.min(endX, view.widthPx);
      ctx.beginPath();
      for (let px = left; ; px = Math.min(px + RAMP_STEP_PX, right)) {
        ctx.lineTo(px, y + 0.5 + (nextY - y) * curveShape(curve, (px - x) / (endX - x)));
        if (px >= right) break;
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.lineTo(right, bottom);
      ctx.lineTo(left, bottom);
      ctx.fill();
    } else {
      ctx.fillRect(left, y, Math.max(0, endX - left), bottom - y);
      ctx.fillStyle = color;
      ctx.fillRect(left, y, Math.max(1, endX - left), 1);
    }
    ctx.fillStyle = color;
    if (next && curve === "step") {
      const nextY = yOf(next.bpmMilli);
      ctx.fillRect(Math.floor(endX), Math.min(y, nextY), 1, Math.abs(nextY - y) + 1);
    }
    ctx.fillRect(Math.floor(x) - DOT_PX / 2, y - DOT_PX / 2 + 0.5, DOT_PX, DOT_PX);
    // The label of the first visible stretch stays readable while its start is scrolled away.
    if (!isActive && endX - left >= LABEL_PX && left >= labelEndX) {
      drawLabel(ctx, bpmMilli, left + 4, y, (top + bottom) / 2, color);
      labelEndX = left + LABEL_PX;
    }
  }
  const active = changes.find((c) => c.tick === (draft?.tick ?? hoveredTick));
  if (active) {
    const x = active.tick * view.pxPerTick - view.scrollX + 4;
    const y = yOf(active.bpmMilli);
    ctx.fillStyle = COLORS.surface.bg0;
    ctx.fillRect(x - 1, y < (top + bottom) / 2 ? y + 2 : y - 13, LABEL_PX, 12);
    drawLabel(ctx, active.bpmMilli, x, y, (top + bottom) / 2, COLORS.surface.inkBright);
  }
  ctx.restore();
}

/** Below the line in the upper half of the lane, above it in the lower. */
function drawLabel(ctx: CanvasRenderingContext2D, bpmMilli: number, x: number, y: number, midY: number, color: string): void {
  ctx.fillStyle = color;
  ctx.textBaseline = "middle";
  ctx.fillText(formatBpm(bpmMilli), x, y < midY ? y + 8 : y - 7);
}
