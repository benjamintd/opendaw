/** What the timeline and the piano roll below it share, so that their bars line up. */

import type { TelemetryView } from "../contracts";
import type { DawController } from "../state/dawStore";

const WHEEL_ZOOM_PER_PX = 0.005;
const WHEEL_LINE_PX = 16;

export interface TimelineLink {
  scrollX: number;
  /** Where the next zoom step holds still; `null` for the playhead. */
  zoomAnchorX: number | null;
  /** Called on every frame of the app's one rAF loop, after the timeline is drawn. */
  readonly frameListeners: Set<(telemetry: TelemetryView) => void>;
}

export const createTimelineLink = (): TimelineLink => ({
  scrollX: 0,
  zoomAnchorX: null,
  frameListeners: new Set(),
});

/** Updates `link.scrollX` to frame `targetAbsX` (unscrolled x) cleanly for Follow Mode. */
export function applyFollowScrollX(
  link: TimelineLink,
  targetAbsX: number,
  widthPx: number,
  mode: "center" | "left" | "ensure-visible",
): void {
  if (mode === "left") {
    link.scrollX = Math.max(0, targetAbsX);
    return;
  }
  if (mode === "ensure-visible") {
    const viewX = targetAbsX - link.scrollX;
    if (viewX >= widthPx * 0.15 && viewX <= widthPx * 0.85) return;
  }
  link.scrollX = Math.max(0, targetAbsX - widthPx / 2);
}

/** Zooms or scrolls in time, and returns what is left to scroll vertically. */
export function wheelTimeline(e: WheelEvent, link: TimelineLink, controller: DawController, anchorX: number): number {
  e.preventDefault();
  const unit = e.deltaMode === 1 ? WHEEL_LINE_PX : 1;
  let dx = e.deltaX * unit;
  let dy = e.deltaY * unit;
  if (e.metaKey || e.ctrlKey) {
    link.zoomAnchorX = anchorX;
    controller.setZoomPxPerBeat(controller.getSnapshot().zoomPxPerBeat * Math.exp(-dy * WHEEL_ZOOM_PER_PX));
    return 0;
  }
  if (e.shiftKey && dx === 0) [dx, dy] = [dy, 0];
  link.scrollX = Math.max(0, link.scrollX + dx);
  return dy;
}
