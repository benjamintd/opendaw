/** Timeline geometry: sample/tick/pixel mapping, clip boxes and hit testing. No drawing. */

import {
  MAX_ASSET_SAMPLES,
  MAX_SONG_SAMPLES,
  PPQ,
  type ClipDto,
  type EntityId,
  type MarkerDto,
  type SongStateDto,
  type TrackDto,
} from "../contracts";
import type { DawUiSnapshot, LaneHeightMode } from "../state/dawStore";
import type { TempoChange } from "../state/tempoChanges";
import { clipEndSample, clipStartSample } from "../state/clips";
import { clampEffectiveFades } from "../state/sip";
import { takeGroups, type TakePiece } from "../state/takes";
import { layoutRows, rowAt, takesInRow, type AutomationRow, type RowLayout, type SubRow, type TakeRow } from "./rowLayout";
import { createFaderTaper } from "./tapers";
import { isMarkerLaneOpen, markerAt, type MarkerBox, type MarkerDraft } from "./markerLane";
import { isTempoLaneOpen, tempoTickAt } from "./tempoLane";
import type { AutomationDraft } from "./automationLane";
import { LAYOUT } from "./tokens";

export const CLIP_GAIN_TAPER = createFaderTaper("clip");

export const LANE_HEIGHT_PX: Record<LaneHeightMode, number> = {
  compact: LAYOUT.laneHeightCompact,
  default: LAYOUT.laneHeightDefault,
  expanded: LAYOUT.laneHeightExpanded,
};

export const FADE_HANDLE_PX = 6;
export const LOOP_BRACE_HEIGHT_PX = 8;
export const TAKE_BADGE_W_PX = 34;
/** Leaves room for some of the name. */
const MIN_TAKE_BADGE_CLIP_PX = 56;
const CLIP_INSET_PX = 2;
const LOOP_EDGE_GRAB_PX = 5;
const CLIP_END_GRAB_PX = 5;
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
  /** Of the row with the clips; tracks can have more rows. */
  laneHeightPx: number;
  rows: RowLayout;
  /** Top of the Markers lane (right below the ruler). */
  markerLaneTopPx: number;
  /** Top of the Tempo lane (below the ruler and optional Markers lane). */
  tempoLaneTopPx: number;
  /** Top of the track lanes, below the ruler, optional Markers lane, and optional Tempo lane. */
  lanesTopPx: number;
  pxPerTick: number;
  tempo: TempoLookup;
}

/** Uncommitted edits shown while a pointer is down. */
export interface TimelineDraft {
  clips: ReadonlyMap<EntityId, { startSample: number; trackId: EntityId }>;
  fade: { clipId: EntityId; edge: "in" | "out"; samples: number } | null;
  loop: { startSample: number; endSample: number } | null;
  /** End of a MIDI clip that is being resized. */
  clipEnd: { clipId: EntityId; endSample: number } | null;
  /** Audio clip edge trim preview. */
  audioTrim: {
    clipId: EntityId;
    startSample: number;
    endSample: number;
    assetOffsetSamples: number;
    fadeInSamples: number;
    fadeOutSamples: number;
  } | null;
  /** Audio clip slip-edit preview (`Alt+Shift+Drag`). */
  clipSlip: { clipId: EntityId; assetOffsetSamples: number } | null;
  /** Audio clip gain drag preview. */
  clipGain: { clipId: EntityId; gainDb: number } | null;
  marquee: { x1: number; y1: number; x2: number; y2: number } | null;
  /** Part of a take that is being chosen. */
  swipe: { row: TakeRow; startSample: number; endSample: number } | null;
  marker: MarkerDraft | null;
  tempo: TempoChange | null;
  automation: AutomationDraft | null;
}

export const EMPTY_DRAFT: TimelineDraft = {
  clips: new Map(),
  fade: null,
  loop: null,
  clipEnd: null,
  audioTrim: null,
  clipSlip: null,
  clipGain: null,
  marquee: null,
  swipe: null,
  marker: null,
  tempo: null,
  automation: null,
};

export function createView(
  size: { widthPx: number; heightPx: number },
  scroll: { x: number; y: number },
  snap: Pick<DawUiSnapshot, "zoomPxPerBeat" | "laneHeightMode" | "takeLaneTrackIds" | "automationLanes" | "tempoLane" | "song"> & {
    markersLane?: boolean | null;
  },
  tempo: TempoLookup,
): TimelineView {
  const laneHeightPx = LANE_HEIGHT_PX[snap.laneHeightMode];
  const markerLaneTopPx = LAYOUT.rulerHeight;
  const tempoLaneTopPx = markerLaneTopPx + (isMarkerLaneOpen(snap) ? LAYOUT.markerLaneHeight : 0);
  const lanesTopPx = tempoLaneTopPx + (isTempoLaneOpen(snap) ? LAYOUT.tempoLaneHeight : 0);
  return {
    ...size,
    scrollX: scroll.x,
    scrollY: scroll.y,
    laneHeightPx,
    rows: layoutRows(snap.song, tempo, {
      laneHeightPx,
      takeLaneTrackIds: snap.takeLaneTrackIds,
      automationLanes: snap.automationLanes,
    }),
    markerLaneTopPx,
    tempoLaneTopPx,
    lanesTopPx,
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

/** Where a position in the row layout is on the canvas. */
export function rowY(view: TimelineView, topPx: number): number {
  return view.lanesTopPx + topPx - view.scrollY;
}

export function laneTop(view: TimelineView, laneIndex: number): number {
  return rowY(view, view.rows.tracks[laneIndex].topPx);
}

function rowAtY(view: TimelineView, y: number): ReturnType<typeof rowAt> {
  return y < view.lanesTopPx ? null : rowAt(view.rows, y - view.lanesTopPx + view.scrollY);
}

/** The rows under a track count as the track. */
export function trackAtY(view: TimelineView, y: number): TrackDto | null {
  return rowAtY(view, y)?.row.track ?? null;
}

/** The row under a track at `y`, if it is not the track's own. */
export function subRowAtY(view: TimelineView, y: number): SubRow | null {
  return rowAtY(view, y)?.subRow ?? null;
}

export interface TakeBox {
  piece: TakePiece;
  startSample: number;
  x: number;
  w: number;
}

/** The visible fragments of the takes in a row, where a drag has them now. */
export function layoutTakeRow(view: TimelineView, song: SongStateDto, row: TakeRow, draft: TimelineDraft): TakeBox[] {
  return takesInRow(song, view.tempo, row).flatMap(({ stack, lane }) =>
    lane.pieces.flatMap((piece) => {
      const toSample = (at: number) => (stack.kind === "audio" ? at : view.tempo.tickToSample(at));
      const from = toSample(piece.start);
      const startSample = draft.clips.get(piece.clip.id)?.startSample ?? from;
      const x = sampleToX(view, startSample);
      const w = Math.max(1, sampleToX(view, startSample + toSample(piece.end) - from) - x);
      return x + w < 0 || x > view.widthPx ? [] : [{ piece, startSample, x, w }];
    }),
  );
}

export interface ClipBox {
  clip: ClipDto;
  track: TrackDto;
  startSample: number;
  assetOffsetSamples: number;
  gainDb: number;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Below the header; where the waveform and fades are. */
  bodyY: number;
  bodyH: number;
  fadeInX: number;
  fadeOutX: number;
  /** Position among the takes of the same part, if there are others. */
  take: { number: number; count: number } | null;
}

/** Boxes of all clips that are at least partly visible, in drawing order. */
export function layoutClips(view: TimelineView, song: SongStateDto, draft: TimelineDraft): ClipBox[] {
  const lanes = new Map(view.rows.tracks.map((row) => [row.track.id, row]));
  const boxes: ClipBox[] = [];
  const groups = takeGroups(song, view.tempo);
  // Muted clips go underneath, so that the chosen take is the one you see and grab.
  const clips = Object.values(song.clips).sort((a, b) => Number(b.mute) - Number(a.mute));
  for (const clip of clips) {
    if (clip.deleted) continue;
    const moved = draft.clips.get(clip.id);
    const lane = lanes.get(moved?.trackId ?? clip.track_id);
    if (!lane) continue;
    const y = rowY(view, lane.topPx) + CLIP_INSET_PX;
    const h = view.laneHeightPx - 2 * CLIP_INSET_PX;
    if (y + h < view.lanesTopPx || y > view.heightPx) continue;
    const trimDraft = draft.audioTrim?.clipId === clip.id ? draft.audioTrim : null;
    const startSample = trimDraft?.startSample ?? moved?.startSample ?? clipStartSample(clip, view.tempo);
    // A MIDI clip keeps its length in ticks, so it may change in samples where it is dragged to.
    const endSample =
      trimDraft?.endSample ??
      (draft.clipEnd?.clipId === clip.id
        ? draft.clipEnd.endSample
        : clip.kind === "audio"
          ? startSample + clip.length_samples
          : clipEndSample({ ...clip, start: { type: "samples", value: startSample } }, view.tempo));
    const x = sampleToX(view, startSample);
    const w = Math.max(2, sampleToX(view, endSample) - x);
    if (x + w < 0 || x > view.widthPx) continue;

    const fadeDraft = draft.fade?.clipId === clip.id ? draft.fade : null;
    const effLen = Math.max(1, endSample - startSample);
    const { fadeIn, fadeOut } =
      clip.kind === "audio"
        ? clampEffectiveFades(
            trimDraft?.fadeInSamples ?? (fadeDraft?.edge === "in" ? fadeDraft.samples : clip.fade_in_samples),
            trimDraft?.fadeOutSamples ?? (fadeDraft?.edge === "out" ? fadeDraft.samples : clip.fade_out_samples),
            effLen,
          )
        : { fadeIn: 0, fadeOut: 0 };
    const assetOffsetSamples =
      clip.kind === "audio"
        ? (trimDraft?.assetOffsetSamples ??
            (draft.clipSlip?.clipId === clip.id ? draft.clipSlip.assetOffsetSamples : clip.asset_offset_samples))
        : 0;
    const gainDb =
      clip.kind === "audio"
        ? (draft.clipGain?.clipId === clip.id ? draft.clipGain.gainDb : clip.gain_db)
        : 0;
    const headerH = Math.min(LAYOUT.clipHeaderHeight, h);
    const group = groups.get(clip.id);
    boxes.push({
      clip,
      take: group ? { number: group.number, count: group.count } : null,
      track: lane.track,
      startSample,
      assetOffsetSamples,
      gainDb,
      x,
      y,
      w,
      h,
      bodyY: y + headerH,
      bodyH: h - headerH,
      fadeInX: fadeIn > 0 ? sampleToX(view, startSample + fadeIn) : x,
      fadeOutX: fadeOut > 0 ? sampleToX(view, endSample - fadeOut) : x + w,
    });
  }
  return boxes;
}

export function hasTakeBadge(box: ClipBox): boolean {
  return box.take !== null && box.w >= MIN_TAKE_BADGE_CLIP_PX;
}

export function hasFadeHandles(box: ClipBox): boolean {
  return box.clip.kind === "audio" && box.w >= MIN_FADE_HANDLE_CLIP_PX && box.bodyH > FADE_HANDLE_PX;
}

/** Left edges of the two handles, kept inside the clip. */
export function fadeHandleX(box: ClipBox): { in: number; out: number } {
  const maxX = box.x + box.w - FADE_HANDLE_PX;
  return {
    in: Math.min(maxX, Math.max(box.x, box.fadeInX - FADE_HANDLE_PX / 2)),
    out: Math.min(maxX, Math.max(box.x, box.fadeOutX - FADE_HANDLE_PX / 2)),
  };
}

/** Y-coordinate of the clip gain line inside an audio clip's body. */
export function clipGainLineY(box: Pick<ClipBox, "bodyY" | "bodyH" | "gainDb">): number {
  const pad = 4;
  const span = Math.max(1, box.bodyH - pad * 2);
  return box.bodyY + pad + (1 - CLIP_GAIN_TAPER.valueToU(box.gainDb)) * span;
}

export function hasClipGainLine(box: ClipBox): boolean {
  return box.clip.kind === "audio" && box.w >= MIN_FADE_HANDLE_CLIP_PX && box.bodyH >= 20;
}

/** Clamped right-trim length helper shared between draft preview and commit. */
export function maxAudioTrimLength(assetTotalSamples: number, assetOffsetSamples: number, startSample: number): number {
  return Math.min(
    Math.max(1, assetTotalSamples - assetOffsetSamples),
    MAX_ASSET_SAMPLES,
    Math.max(1, MAX_SONG_SAMPLES - startSample),
  );
}

export type TimelineHit =
  | { kind: "loop"; part: "start" | "end" | "body" | "none" }
  | { kind: "ruler" }
  /** `marker` & `box` are set when a marker flag is under the pointer. */
  | { kind: "marker"; marker: MarkerDto | null; box: MarkerBox | null }
  /** `tick` is that of the change under the pointer, if any. */
  | { kind: "tempo"; tick: number | null }
  | { kind: "fade"; box: ClipBox; edge: "in" | "out" }
  | { kind: "takes"; box: ClipBox }
  | { kind: "clip-end"; box: ClipBox }
  | { kind: "clip-trim"; box: ClipBox; edge: "left" | "right" }
  | { kind: "clip-gain"; box: ClipBox }
  | { kind: "clip"; box: ClipBox }
  | { kind: "take-lane"; row: TakeRow; piece: TakePiece | null }
  | { kind: "automation-lane"; row: AutomationRow }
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
  if (y < view.tempoLaneTopPx) {
    const box = markerAt(view, song, x);
    return { kind: "marker", marker: box?.marker ?? null, box };
  }
  if (y < view.lanesTopPx) return { kind: "tempo", tick: tempoTickAt(view, song, x) };

  const subRow = subRowAtY(view, y);
  if (subRow?.kind === "automation") return { kind: "automation-lane", row: subRow };
  if (subRow) {
    const box = layoutTakeRow(view, song, subRow, EMPTY_DRAFT).find((b) => x >= b.x && x < b.x + b.w);
    return { kind: "take-lane", row: subRow, piece: box?.piece ?? null };
  }

  // Topmost first: later boxes are drawn over earlier ones.
  for (const box of layoutClips(view, song, EMPTY_DRAFT).reverse()) {
    if (x < box.x || x > box.x + box.w || y < box.y || y > box.y + box.h) continue;
    if (hasTakeBadge(box) && y < box.bodyY && x >= box.x + box.w - TAKE_BADGE_W_PX) return { kind: "takes", box };
    if (hasFadeHandles(box) && y >= box.bodyY && y <= box.bodyY + FADE_HANDLE_PX + 2) {
      const handles = fadeHandleX(box);
      const grabs = (left: number) => x >= left - 2 && x <= left + FADE_HANDLE_PX + 2;
      if (grabs(handles.in)) return { kind: "fade", box, edge: "in" };
      if (grabs(handles.out)) return { kind: "fade", box, edge: "out" };
    }
    if (box.clip.kind === "audio" && box.w >= MIN_FADE_HANDLE_CLIP_PX && song.audio_assets[box.clip.asset_hash]) {
      if (x <= box.x + CLIP_END_GRAB_PX) return { kind: "clip-trim", box, edge: "left" };
      if (x >= box.x + box.w - CLIP_END_GRAB_PX) return { kind: "clip-trim", box, edge: "right" };
      if (hasClipGainLine(box) && y >= box.bodyY + FADE_HANDLE_PX + 2) {
        const gainY = clipGainLineY(box);
        if (Math.abs(y - gainY) <= 3.5) return { kind: "clip-gain", box };
      }
    }
    const hasEnd = box.clip.kind === "midi" && box.w >= MIN_FADE_HANDLE_CLIP_PX;
    if (hasEnd && x >= box.x + box.w - CLIP_END_GRAB_PX) return { kind: "clip-end", box };
    return { kind: "clip", box };
  }
  return { kind: "lane", track: trackAtY(view, y) };
}
