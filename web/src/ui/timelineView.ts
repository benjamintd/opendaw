/** Timeline geometry: sample/tick/pixel mapping, clip boxes and hit testing. No drawing. */

import { PPQ, type ClipDto, type EntityId, type SongStateDto, type TrackDto } from "../contracts";
import type { LaneHeightMode } from "../state/dawStore";
import { clampEffectiveFades } from "../state/sip";
import { orderedTracks } from "../state/tracks";
import { LAYOUT } from "./tokens";

export const LANE_HEIGHT_PX: Record<LaneHeightMode, number> = {
  compact: LAYOUT.laneHeightCompact,
  default: LAYOUT.laneHeightDefault,
  expanded: LAYOUT.laneHeightExpanded,
};

export const FADE_HANDLE_PX = 6;
export const LOOP_BRACE_HEIGHT_PX = 8;
const CLIP_INSET_PX = 2;
const LOOP_EDGE_GRAB_PX = 5;
/** Narrower clips have no room for two handles and something to drag in between. */
const MIN_FADE_HANDLE_CLIP_PX = 24;

export interface TempoLookup {
  tickToSample(tick: number): number;
  sampleToTick(sample: number): number;
}

export interface TimelineView {
  widthPx: number;
  heightPx: number;
  scrollX: number;
  scrollY: number;
  laneHeightPx: number;
  pxPerTick: number;
  tempo: TempoLookup;
}

/** Uncommitted edits shown while a pointer is down. */
export interface TimelineDraft {
  clips: ReadonlyMap<EntityId, { startSample: number; trackId: EntityId }>;
  fade: { clipId: EntityId; edge: "in" | "out"; samples: number } | null;
  loop: { startSample: number; endSample: number } | null;
  marquee: { x1: number; y1: number; x2: number; y2: number } | null;
}

export const EMPTY_DRAFT: TimelineDraft = { clips: new Map(), fade: null, loop: null, marquee: null };

export function createView(
  size: { widthPx: number; heightPx: number },
  scroll: { x: number; y: number },
  snap: { zoomPxPerBeat: number; laneHeightMode: LaneHeightMode },
  tempo: TempoLookup,
): TimelineView {
  return {
    ...size,
    scrollX: scroll.x,
    scrollY: scroll.y,
    laneHeightPx: LANE_HEIGHT_PX[snap.laneHeightMode],
    pxPerTick: snap.zoomPxPerBeat / PPQ,
    tempo,
  };
}

export function sampleToX(view: TimelineView, sample: number): number {
  return view.tempo.sampleToTick(sample) * view.pxPerTick - view.scrollX;
}

export function xToTick(view: TimelineView, x: number): number {
  return Math.max(0, (x + view.scrollX) / view.pxPerTick);
}

export function xToSample(view: TimelineView, x: number): number {
  return view.tempo.tickToSample(Math.round(xToTick(view, x)));
}

export function laneTop(view: TimelineView, laneIndex: number): number {
  return LAYOUT.rulerHeight + laneIndex * view.laneHeightPx - view.scrollY;
}

export function trackAtY(view: TimelineView, song: SongStateDto, y: number): TrackDto | null {
  if (y < LAYOUT.rulerHeight) return null;
  return orderedTracks(song)[Math.floor((y - LAYOUT.rulerHeight + view.scrollY) / view.laneHeightPx)] ?? null;
}

export interface ClipBox {
  clip: ClipDto;
  track: TrackDto;
  startSample: number;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Below the header; where the waveform and fades are. */
  bodyY: number;
  bodyH: number;
  fadeInX: number;
  fadeOutX: number;
}

/** Boxes of all clips that are at least partly visible, in drawing order. */
export function layoutClips(view: TimelineView, song: SongStateDto, draft: TimelineDraft): ClipBox[] {
  const lanes = new Map(orderedTracks(song).map((track, index) => [track.id, { track, index }]));
  const boxes: ClipBox[] = [];
  for (const clip of Object.values(song.clips)) {
    if (clip.deleted) continue;
    const moved = draft.clips.get(clip.id);
    const lane = lanes.get(moved?.trackId ?? clip.track_id);
    if (!lane) continue;
    const y = laneTop(view, lane.index) + CLIP_INSET_PX;
    const h = view.laneHeightPx - 2 * CLIP_INSET_PX;
    if (y + h < LAYOUT.rulerHeight || y > view.heightPx) continue;
    const startSample =
      moved?.startSample ??
      (clip.start.type === "samples" ? clip.start.value : view.tempo.tickToSample(clip.start.value));
    const x = sampleToX(view, startSample);
    const w = Math.max(2, sampleToX(view, startSample + clip.length_samples) - x);
    if (x + w < 0 || x > view.widthPx) continue;

    const fadeDraft = draft.fade?.clipId === clip.id ? draft.fade : null;
    const { fadeIn, fadeOut } = clampEffectiveFades(
      fadeDraft?.edge === "in" ? fadeDraft.samples : clip.fade_in_samples,
      fadeDraft?.edge === "out" ? fadeDraft.samples : clip.fade_out_samples,
      clip.length_samples,
    );
    const headerH = Math.min(LAYOUT.clipHeaderHeight, h);
    boxes.push({
      clip,
      track: lane.track,
      startSample,
      x,
      y,
      w,
      h,
      bodyY: y + headerH,
      bodyH: h - headerH,
      fadeInX: fadeIn > 0 ? sampleToX(view, startSample + fadeIn) : x,
      fadeOutX: fadeOut > 0 ? sampleToX(view, startSample + clip.length_samples - fadeOut) : x + w,
    });
  }
  return boxes;
}

export function hasFadeHandles(box: ClipBox): boolean {
  return box.w >= MIN_FADE_HANDLE_CLIP_PX && box.bodyH > FADE_HANDLE_PX;
}

/** Left edges of the two handles, kept inside the clip. */
export function fadeHandleX(box: ClipBox): { in: number; out: number } {
  const maxX = box.x + box.w - FADE_HANDLE_PX;
  return {
    in: Math.min(maxX, Math.max(box.x, box.fadeInX - FADE_HANDLE_PX / 2)),
    out: Math.min(maxX, Math.max(box.x, box.fadeOutX - FADE_HANDLE_PX / 2)),
  };
}

export type TimelineHit =
  | { kind: "loop"; part: "start" | "end" | "body" | "none" }
  | { kind: "ruler" }
  | { kind: "fade"; box: ClipBox; edge: "in" | "out" }
  | { kind: "clip"; box: ClipBox }
  | { kind: "lane"; track: TrackDto | null };

export function hitTest(
  view: TimelineView,
  song: SongStateDto,
  loop: { startSample: number; endSample: number },
  x: number,
  y: number,
): TimelineHit {
  if (y < LOOP_BRACE_HEIGHT_PX) {
    const x1 = sampleToX(view, loop.startSample);
    const x2 = sampleToX(view, loop.endSample);
    if (Math.abs(x - x2) <= LOOP_EDGE_GRAB_PX) return { kind: "loop", part: "end" };
    if (Math.abs(x - x1) <= LOOP_EDGE_GRAB_PX) return { kind: "loop", part: "start" };
    return { kind: "loop", part: x > x1 && x < x2 ? "body" : "none" };
  }
  if (y < LAYOUT.rulerHeight) return { kind: "ruler" };

  // Topmost first: later boxes are drawn over earlier ones.
  for (const box of layoutClips(view, song, EMPTY_DRAFT).reverse()) {
    if (x < box.x || x > box.x + box.w || y < box.y || y > box.y + box.h) continue;
    if (hasFadeHandles(box) && y >= box.bodyY && y <= box.bodyY + FADE_HANDLE_PX + 2) {
      const handles = fadeHandleX(box);
      const grabs = (left: number) => x >= left - 2 && x <= left + FADE_HANDLE_PX + 2;
      if (grabs(handles.in)) return { kind: "fade", box, edge: "in" };
      if (grabs(handles.out)) return { kind: "fade", box, edge: "out" };
    }
    return { kind: "clip", box };
  }
  return { kind: "lane", track: trackAtY(view, song, y) };
}
