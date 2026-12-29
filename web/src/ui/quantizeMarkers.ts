/** Transient markers of the audio quantize preview, drawn on its clip. */

import type { AudioQuantizePreview } from "../state/audioQuantize";
import { ALPHAS, COLORS, hexWithAlpha } from "./tokens";
import { sampleToX, type ClipBox, type TimelineView } from "./timelineView";

const HEAD_PX = 3;

/** A line with a head where the clip will be cut, a faint line at every other transient. */
export function drawQuantizeMarkers(
  ctx: CanvasRenderingContext2D,
  view: TimelineView,
  box: ClipBox,
  { onsets, cuts }: AudioQuantizePreview,
): void {
  const mark = (offset: number, isCut: boolean) => {
    const x = Math.floor(sampleToX(view, box.startSample + offset));
    if (x < -HEAD_PX || x > view.widthPx + HEAD_PX) return;
    ctx.fillStyle = isCut ? COLORS.surface.inkBright : hexWithAlpha(COLORS.surface.inkBright, ALPHAS.muted);
    ctx.fillRect(x, box.bodyY, 1, box.bodyH);
    if (!isCut) return;
    ctx.beginPath();
    ctx.moveTo(x + 0.5 - HEAD_PX, box.bodyY);
    ctx.lineTo(x + 0.5 + HEAD_PX, box.bodyY);
    ctx.lineTo(x + 0.5, box.bodyY + HEAD_PX + 1);
    ctx.fill();
  };
  for (const offset of onsets ?? []) if (!cuts.has(offset)) mark(offset, false);
  for (const offset of cuts) mark(offset, true);
}
