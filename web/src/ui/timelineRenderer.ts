/** Draws the timeline (ADR 0008 §2.2, §2.4.2). Pure: everything it needs is in `TimelineScene`. */

import {
  CANONICAL_SAMPLE_RATE_HZ,
  PPQ,
  type ActorId,
  type AssetHash,
  type CursorPosDto,
  type CursorSurface,
  type EntityId,
  type PeerStateDto,
  type PresenceDto,
  type SongStateDto,
  type TelemetryView,
} from "../contracts";
import type { AutomationIndex } from "../state/automation";
import type { Ride } from "../state/automationRecorder";
import { notesByClip } from "../state/clips";
import { ticksPerBar, ticksPerBeat, type DawUiSnapshot } from "../state/dawStore";
import type { TakenNote } from "../state/notes";
import { trackAudibility } from "../state/tracks";
import { drawAutomationLanes } from "./automationLane";
import type { LiveWaveform } from "./liveWaveform";
import type { TakeRow } from "./rowLayout";
import { formatDb } from "./meters";
import { drawCollapsedRulerMarkerTicks, drawMarkerLane, isMarkerLaneOpen } from "./markerLane";
import { drawQuantizeMarkers } from "./quantizeMarkers";
import { drawTempoLane } from "./tempoLane";
import {
  FADE_HANDLE_PX,
  LOOP_BRACE_HEIGHT_PX,
  TAKE_BADGE_W_PX,
  clipGainLineY,
  fadeHandleX,
  hasClipGainLine,
  hasFadeHandles,
  hasTakeBadge,
  layoutClips,
  layoutTakeRow,
  rowY,
  sampleToX,
  xToSample,
  type ClipBox,
  type TimelineDraft,
  type TimelineView,
} from "./timelineView";
import {
  ALPHAS,
  COLORS,
  LAYOUT,
  TRACK_PALETTE,
  TYPOGRAPHY,
  hexWithAlpha,
  mixRgb24WithAlpha,
  mixRgb24,
  rgb24ToHex,
  rgb24WithAlpha,
  type LegalAlpha,
} from "./tokens";

const SAMPLES_PER_BIN = 256;
const HATCH_SPACING_PX = 8;
const MIN_GRID_SPACING_PX = 8;
const MIN_BAR_LABEL_SPACING_PX = 36;
const FONT_NAME = `500 ${TYPOGRAPHY.caption.sizePx}px ${TYPOGRAPHY.fontSans}`;
/** How far the name of a clip goes from the track color to white, for `4.5:1` on the tint of any track. */
export const CLIP_NAME_INK_MIX = 0.4;
const FONT_RULER = `${TYPOGRAPHY.textXs.sizePx}px ${TYPOGRAPHY.fontMono}`;
const FONT_COUNT_IN = `${TYPOGRAPHY.textLcd.sizePx}px ${TYPOGRAPHY.fontMono}`;

/** Collaborator cursors stay fully visible for 8 s of inactivity, then fade out smoothly (PRD 0023 §2.2). */
export const CURSOR_IDLE_MS = 8_000;
export const CURSOR_FADE_MS = 1_500;
const CURSOR_LERP_RATE = 18;

export interface SmoothedCursor {
  x: number;
  y: number;
  lastMoveMs: number;
  targetSample: number;
  targetTrackId: EntityId | null;
  targetPitch?: number;
  targetSurface?: CursorSurface;
}

export function cursorFade(idleMs: number): number {
  if (idleMs <= CURSOR_IDLE_MS) return 1;
  if (idleMs >= CURSOR_IDLE_MS + CURSOR_FADE_MS) return 0;
  return 1 - (idleMs - CURSOR_IDLE_MS) / CURSOR_FADE_MS;
}

export function stepSmoothedCursor(
  states: Map<ActorId, SmoothedCursor> | undefined,
  actorId: ActorId,
  cursor: CursorPosDto,
  targetX: number,
  targetY: number,
  receivedAtMs: number,
  nowMs: number,
  dtSec: number,
): { x: number; y: number; fade: number } {
  if (!states) {
    return { x: targetX, y: targetY, fade: cursorFade(Math.max(0, nowMs - receivedAtMs)) };
  }
  const prev = states.get(actorId);
  if (!prev || prev.targetSurface !== cursor.surface) {
    states.set(actorId, {
      x: targetX,
      y: targetY,
      lastMoveMs: receivedAtMs,
      targetSample: cursor.sample,
      targetTrackId: cursor.track_id,
      targetPitch: cursor.pitch,
      targetSurface: cursor.surface,
    });
    return { x: targetX, y: targetY, fade: cursorFade(Math.max(0, nowMs - receivedAtMs)) };
  }
  if (
    prev.targetSample !== cursor.sample ||
    prev.targetTrackId !== cursor.track_id ||
    prev.targetPitch !== cursor.pitch
  ) {
    prev.targetSample = cursor.sample;
    prev.targetTrackId = cursor.track_id;
    prev.targetPitch = cursor.pitch;
    prev.lastMoveMs = receivedAtMs;
  }
  const alpha = dtSec > 0 ? 1 - Math.exp(-Math.min(0.1, dtSec) * CURSOR_LERP_RATE) : 1;
  prev.x += (targetX - prev.x) * alpha;
  prev.y += (targetY - prev.y) * alpha;
  return { x: prev.x, y: prev.y, fade: cursorFade(Math.max(0, nowMs - prev.lastMoveMs)) };
}

/** Draws a crisp Figma-style vector pointer arrow with a peer-colored name pill. */
export function drawPeerCursor(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  color: string,
  displayName: string,
  fade: number,
  maxX: number,
): void {
  if (fade <= 0) return;
  ctx.save();
  ctx.globalAlpha = ALPHAS.primary * fade;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x, y + 13);
  ctx.lineTo(x + 3.5, y + 9.8);
  ctx.lineTo(x + 6.2, y + 14.5);
  ctx.lineTo(x + 8.0, y + 13.5);
  ctx.lineTo(x + 5.3, y + 8.8);
  ctx.lineTo(x + 9.8, y + 8.8);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = COLORS.surface.bg0;
  ctx.stroke();

  const label = displayName.trim().slice(0, 18) || "Peer";
  ctx.font = FONT_NAME;
  const textW = Math.ceil(ctx.measureText(label).width);
  const pillW = textW + 8;
  const pillH = 14;
  const pillX = Math.max(2, Math.min(maxX - pillW - 2, Math.round(x + 10)));
  const pillY = Math.round(y + 10);
  ctx.fillStyle = color;
  ctx.fillRect(pillX, pillY, pillW, pillH);
  ctx.fillStyle = COLORS.surface.inkOnAccent;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(label, pillX + 4, pillY + pillH / 2 + 0.5);
  ctx.restore();
}

export interface TimelineScene {
  snap: DawUiSnapshot;
  view: TimelineView;
  draft: TimelineDraft;
  telemetry: TelemetryView;
  peaksByHash: ReadonlyMap<AssetHash, Int16Array>;
  live: LiveWaveform;
  /** Notes of the running take, for instrument tracks. */
  liveNotes: readonly TakenNote[];
  peerPresence: ReadonlyMap<ActorId, { presence: PresenceDto; receivedAtMs: number }>;
  hoveredClipId: string | null;
  hoveredMarkerId?: EntityId | null;
  hoveredTempoTick: number | null;
  hoveredAutomationPointId?: EntityId | null;
  automationIndex?: AutomationIndex;
  /** Automation being written, by lane key. */
  automationRides?: ReadonlyMap<string, Ride>;
  nowMs: number;
  dtSec?: number;
  cursorStates?: Map<ActorId, SmoothedCursor>;
}

/** Stable per actor. Red is left out: on the timeline it means recording. */
export function peerColor(peer: Pick<PeerStateDto, "actor_id" | "actor_kind">): string {
  if (peer.actor_kind === "agent") return COLORS.sem.agent;
  let hash = 0;
  for (const ch of peer.actor_id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return TRACK_PALETTE[1 + (hash % (TRACK_PALETTE.length - 2))].hex;
}

export function drawTimeline(ctx: CanvasRenderingContext2D, scene: TimelineScene): void {
  const { view, snap } = scene;
  const { widthPx: w, heightPx: h } = view;
  ctx.fillStyle = COLORS.surface.bg0;
  ctx.fillRect(0, 0, w, h);

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, view.lanesTopPx, w, h - view.lanesTopPx);
  ctx.clip();
  drawLanes(ctx, scene);
  drawGrid(ctx, scene, view.lanesTopPx, h);
  const samplesAtPx = sampleColumns(view);
  for (const box of layoutClips(view, snap.song, scene.draft)) drawClip(ctx, scene, box, samplesAtPx);
  for (const { subRows } of view.rows.tracks) {
    for (const row of subRows) if (row.kind === "take") drawTakeRow(ctx, scene, row, samplesAtPx);
  }
  drawLiveTake(ctx, scene, samplesAtPx);
  if (scene.automationIndex) {
    drawAutomationLanes(ctx, {
      view,
      index: scene.automationIndex,
      selectedIds: snap.selectedAutomationIds,
      draft: scene.draft.automation,
      hoveredPointId: scene.hoveredAutomationPointId ?? null,
      rides: scene.automationRides,
      playheadX: sampleToX(view, scene.telemetry.transportSample),
    });
  }
  drawPeers(ctx, scene);
  drawMarquee(ctx, scene);
  ctx.restore();

  if (view.tempoLaneTopPx > view.markerLaneTopPx) {
    ctx.fillStyle = COLORS.surface.bg1;
    ctx.fillRect(0, view.markerLaneTopPx, w, LAYOUT.markerLaneHeight);
    drawGrid(ctx, scene, view.markerLaneTopPx, view.tempoLaneTopPx);
    drawMarkerLane(ctx, view, snap.song, scene.draft.marker, scene.hoveredMarkerId ?? null);
    ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.border);
    ctx.fillRect(0, view.tempoLaneTopPx - 1, w, 1);
  }
  if (view.lanesTopPx > view.tempoLaneTopPx) {
    ctx.fillStyle = COLORS.surface.bg1;
    ctx.fillRect(0, view.tempoLaneTopPx, w, LAYOUT.tempoLaneHeight);
    drawGrid(ctx, scene, view.tempoLaneTopPx, view.lanesTopPx);
    drawTempoLane(ctx, view, snap.song, scene.draft.tempo, scene.hoveredTempoTick, view.tempoLaneTopPx);
    ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.border);
    ctx.fillRect(0, view.lanesTopPx - 1, w, 1);
  }
  drawRuler(ctx, scene);
  drawPlayhead(ctx, scene);
  if (scene.telemetry.captureState === 1) drawCountIn(ctx, scene);
}

/** Sample at each pixel boundary; follows tempo changes inside a clip. */
function sampleColumns(view: TimelineView): Float64Array {
  const columns = new Float64Array(Math.ceil(view.widthPx) + 1);
  for (let px = 0; px < columns.length; px += 1) columns[px] = xToSample(view, px);
  return columns;
}

function vline(ctx: CanvasRenderingContext2D, x: number, y1: number, y2: number): void {
  const px = Math.floor(x) + 0.5;
  ctx.beginPath();
  ctx.moveTo(px, y1);
  ctx.lineTo(px, y2);
  ctx.stroke();
}

function drawLanes(ctx: CanvasRenderingContext2D, { view }: TimelineScene): void {
  for (const { index, topPx, heightPx, bottomPx, subRows } of view.rows.tracks) {
    const y = rowY(view, topPx);
    if (rowY(view, bottomPx) < view.lanesTopPx || y > view.heightPx) continue;
    ctx.fillStyle = COLORS.surface.bg1;
    ctx.fillRect(0, y, view.widthPx, heightPx);
    if (index % 2 === 1) {
      ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.hairline);
      ctx.fillRect(0, y, view.widthPx, heightPx);
    }
    ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.border);
    ctx.fillRect(0, Math.floor(y + heightPx) - 1, view.widthPx, 1);
    for (const row of subRows) {
      const rowTop = rowY(view, row.topPx);
      ctx.fillStyle = COLORS.surface.bg0;
      ctx.fillRect(0, rowTop, view.widthPx, row.heightPx);
      ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.border);
      ctx.fillRect(0, Math.floor(rowTop + row.heightPx) - 1, view.widthPx, 1);
    }
  }
}

/** The visible grid lines, stronger on beats and bars. */
export function gridLines(
  song: SongStateDto,
  view: Pick<TimelineView, "scrollX" | "widthPx" | "pxPerTick">,
): Array<{ tick: number; alpha: LegalAlpha }> {
  const beat = ticksPerBeat(song);
  const bar = ticksPerBar(song);
  const subBeat = PPQ / 4;
  // The finest of sub-beat, beat and bar that still leaves room between lines.
  const step = [subBeat, beat, bar].find((t) => t * view.pxPerTick >= MIN_GRID_SPACING_PX) ?? bar * 4;
  const firstTick = Math.floor(view.scrollX / view.pxPerTick / step) * step;
  const lines: Array<{ tick: number; alpha: LegalAlpha }> = [];
  for (let tick = firstTick; tick * view.pxPerTick - view.scrollX <= view.widthPx; tick += step) {
    const alpha = tick % bar === 0 ? ALPHAS.borderStrong : tick % beat === 0 ? ALPHAS.border : ALPHAS.hairline;
    lines.push({ tick, alpha });
  }
  return lines;
}

function drawGrid(ctx: CanvasRenderingContext2D, { view, snap }: TimelineScene, top: number, bottom: number): void {
  ctx.lineWidth = 1;
  for (const { tick, alpha } of gridLines(snap.song, view)) {
    ctx.strokeStyle = hexWithAlpha(COLORS.surface.inkBright, alpha);
    vline(ctx, tick * view.pxPerTick - view.scrollX, top, bottom);
  }
}

function drawClip(
  ctx: CanvasRenderingContext2D,
  scene: TimelineScene,
  box: ClipBox,
  samplesAtPx: Float64Array,
): void {
  const { snap } = scene;
  const { clip, track, x, y, w, h, bodyY, bodyH } = box;
  const isSelected = snap.selectedClipIds.has(clip.id);
  const soloDimmed = trackAudibility(snap.song).soloDimmedByTrackId.get(track.id) ?? false;

  ctx.save();
  if (box.take && !clip.mute) {
    // Clips are translucent; the takes underneath must not show through the chosen one.
    ctx.fillStyle = COLORS.surface.bg1;
    ctx.fillRect(x, y, w, h);
  }
  if (clip.mute || soloDimmed) ctx.globalAlpha = ALPHAS.muted;
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();

  // One flat tint. The pixel left free at the end keeps two clips in a row apart.
  ctx.fillStyle = rgb24WithAlpha(track.color_rgb, ALPHAS.tint);
  ctx.fillRect(x, y, Math.max(1, w - 1), h);

  const asset = clip.kind === "audio" ? snap.song.audio_assets[clip.asset_hash] : undefined;
  const peaks = asset && scene.peaksByHash.get(asset.peaks_hash);
  if (clip.kind === "midi" && bodyH > 4) {
    ctx.fillStyle = mixRgb24WithAlpha(track.color_rgb, COLORS.surface.inkBright, 0.25, ALPHAS.primary);
    const endTick = clip.offset_ticks + clip.length_ticks;
    const notes = (notesByClip(snap.song).get(clip.id) ?? [])
      .filter((n) => n.start_tick >= clip.offset_ticks && n.start_tick < endTick)
      .map((n) => ({
        pitch: n.pitch,
        x: x + (n.start_tick - clip.offset_ticks) * scene.view.pxPerTick,
        w: Math.min(n.length_ticks, endTick - n.start_tick) * scene.view.pxPerTick,
      }));
    drawNotes(ctx, box, notes);
  }
  if (clip.kind === "audio" && asset && peaks && bodyH > 4) {
    ctx.fillStyle = mixRgb24WithAlpha(track.color_rgb, COLORS.surface.inkBright, 0.25, ALPHAS.primary);
    const gainLin = box.gainDb <= -96 ? 0 : Math.pow(10, box.gainDb / 20);
    drawPeaks(ctx, peaks, asset.channels, samplesAtPx, box, box.assetOffsetSamples - box.startSample, gainLin);
  }
  if (bodyH > 2) {
    drawFade(ctx, x, box.fadeInX, bodyY, bodyH);
    drawFade(ctx, x + w, box.fadeOutX, bodyY, bodyH);
  }
  if (
    hasClipGainLine(box) &&
    (isSelected || scene.hoveredClipId === clip.id || Math.abs(box.gainDb) > 0.05 || scene.draft.clipGain?.clipId === clip.id)
  ) {
    const gy = Math.floor(clipGainLineY(box)) + 0.5;
    const isDraggingGain = scene.draft.clipGain?.clipId === clip.id;
    ctx.strokeStyle = isDraggingGain
      ? COLORS.surface.inkBright
      : hexWithAlpha(COLORS.surface.inkBright, isSelected || scene.hoveredClipId === clip.id ? ALPHAS.secondary : ALPHAS.muted);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x + 2, gy);
    ctx.lineTo(x + w - 2, gy);
    ctx.stroke();
    if (isDraggingGain) {
      const label = formatDb(box.gainDb);
      ctx.font = FONT_RULER;
      const bw = Math.ceil(ctx.measureText(label).width) + 8;
      const bx = Math.max(x + 4, Math.min(x + w - bw - 4, x + w / 2 - bw / 2));
      const by = Math.max(bodyY + 2, Math.min(bodyY + bodyH - 16, gy - 16));
      ctx.fillStyle = COLORS.surface.bg0;
      ctx.fillRect(bx, by, bw, 14);
      ctx.fillStyle = COLORS.surface.inkBright;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(label, bx + bw / 2, by + 7.5);
    }
  }
  if (clip.kind === "audio" && snap.unhydratedAssets.has(clip.asset_hash)) drawHatch(ctx, box);

  // Keep the name readable while the start of a long clip is scrolled out of view.
  const nameX = Math.max(x, 0) + 6;
  const hasOverrun = snap.overrunClipIds.has(clip.id);
  const badgesX = x + w - (hasTakeBadge(box) ? TAKE_BADGE_W_PX : 0);
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, Math.max(0, badgesX - x - (hasOverrun ? 18 : 4)), bodyY - y);
  ctx.clip();
  ctx.fillStyle = mixRgb24(track.color_rgb, COLORS.surface.inkBright, CLIP_NAME_INK_MIX);
  ctx.font = FONT_NAME;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(clip.name, nameX, (y + bodyY) / 2 + 1);
  ctx.restore();
  if (hasOverrun) {
    ctx.fillStyle = COLORS.sem.record;
    ctx.fillRect(badgesX - 15, y + 3, 12, 12);
    ctx.fillStyle = COLORS.surface.inkOnAccent;
    ctx.font = FONT_NAME;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("!", badgesX - 9, y + 9.5);
  }
  if (box.take && hasTakeBadge(box)) {
    ctx.fillStyle = COLORS.surface.bg0;
    ctx.fillRect(badgesX, y + 3, TAKE_BADGE_W_PX - 3, 12);
    ctx.fillStyle = COLORS.surface.inkBright;
    ctx.font = FONT_RULER;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(`${box.take.number}/${box.take.count}▾`, badgesX + (TAKE_BADGE_W_PX - 3) / 2, y + 9.5);
  }

  // Every cut of a comp has a fade of 8 ms, which needs no handle until you point at it.
  const hasVisibleFade = box.fadeInX > x + 2 || box.fadeOutX < x + w - 2;
  const canFade = snap.role === "editor" && hasFadeHandles(box);
  if (canFade && (isSelected || scene.hoveredClipId === clip.id || hasVisibleFade)) {
    const handles = fadeHandleX(box);
    ctx.fillStyle = COLORS.surface.inkBright;
    ctx.fillRect(handles.in, bodyY, FADE_HANDLE_PX, FADE_HANDLE_PX);
    ctx.fillRect(handles.out, bodyY, FADE_HANDLE_PX, FADE_HANDLE_PX);
  }

  if (snap.audioQuantize?.clipId === clip.id && bodyH > 4) drawQuantizeMarkers(ctx, scene.view, box, snap.audioQuantize);

  if (isSelected) {
    ctx.lineWidth = 1;
    ctx.strokeStyle = COLORS.sem.mute;
    ctx.strokeRect(Math.floor(x) + 0.5, Math.floor(y) + 0.5, Math.max(1, Math.floor(w) - 1), h - 1);
  }
  ctx.restore();
}

/** A take's own row: all of its material, bright where it is the one that is heard. */
function drawTakeRow(
  ctx: CanvasRenderingContext2D,
  scene: TimelineScene,
  row: TakeRow,
  samplesAtPx: Float64Array,
): void {
  const { snap, view, draft } = scene;
  const top = rowY(view, row.topPx);
  if (top + row.heightPx < view.lanesTopPx || top > view.heightPx) return;
  const color = row.track.color_rgb;
  const [y, h] = [top + 2, row.heightPx - 5];
  const boxes = layoutTakeRow(view, snap.song, row, draft);
  const notes = notesByClip(snap.song);
  const notesOf = (clipId: string) => notes.get(clipId) ?? [];
  const pitches = pitchRange(boxes.flatMap(({ piece }) => notesOf(piece.clip.id)));

  for (const { piece, startSample, x, w } of boxes) {
    const { clip } = piece;
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    if (!clip.mute) {
      ctx.fillStyle = rgb24WithAlpha(color, ALPHAS.muted);
      ctx.fillRect(x, y, w, h);
      ctx.fillStyle = rgb24ToHex(color);
      ctx.fillRect(x, y, w, 2);
    }
    ctx.fillStyle = mixRgb24WithAlpha(color, COLORS.surface.inkBright, 0.25, clip.mute ? ALPHAS.muted : ALPHAS.primary);
    if (clip.kind === "midi") {
      const from = clip.offset_ticks;
      const to = from + clip.length_ticks;
      const visible = notesOf(clip.id)
        .filter((n) => n.start_tick >= from && n.start_tick < to)
        .map((n) => ({
          pitch: n.pitch,
          x: x + (n.start_tick - from) * view.pxPerTick,
          w: Math.min(n.length_ticks, to - n.start_tick) * view.pxPerTick,
        }));
      drawNotes(ctx, { bodyY: y, bodyH: h }, visible, pitches);
    } else {
      const asset = snap.song.audio_assets[clip.asset_hash];
      const peaks = asset && scene.peaksByHash.get(asset.peaks_hash);
      const gainLin = clip.gain_db <= -96 ? 0 : Math.pow(10, clip.gain_db / 20);
      const box = { x, w, bodyY: y, bodyH: h };
      if (peaks) drawPeaks(ctx, peaks, asset.channels, samplesAtPx, box, clip.asset_offset_samples - startSample, gainLin);
    }
    ctx.restore();
    ctx.lineWidth = 1;
    ctx.strokeStyle = snap.selectedClipIds.has(clip.id)
      ? COLORS.sem.mute
      : hexWithAlpha(COLORS.surface.inkBright, ALPHAS.borderStrong);
    ctx.strokeRect(Math.floor(x) + 0.5, Math.floor(y) + 0.5, Math.max(1, Math.floor(w) - 1), h - 1);
  }

  const { swipe } = draft;
  if (!swipe || swipe.row.track.id !== row.track.id || swipe.row.key !== row.key) return;
  const x = sampleToX(view, swipe.startSample);
  const w = Math.max(1, sampleToX(view, swipe.endSample) - x);
  ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.tint);
  ctx.fillRect(x, y, w, h);
  ctx.lineWidth = 1;
  ctx.strokeStyle = COLORS.surface.inkBright;
  ctx.strokeRect(Math.floor(x) + 0.5, Math.floor(y) + 0.5, Math.max(1, Math.floor(w) - 1), h - 1);
}

function pitchRange(notes: ReadonlyArray<{ pitch: number }>): { low: number; high: number } {
  let low = 127;
  let high = 0;
  for (const { pitch } of notes) {
    low = Math.min(low, pitch);
    high = Math.max(high, pitch);
  }
  return { low, high };
}

/** One bar per note, with the pitch range spread over the height. */
function drawNotes(
  ctx: CanvasRenderingContext2D,
  box: { bodyY: number; bodyH: number },
  notes: ReadonlyArray<{ pitch: number; x: number; w: number }>,
  { low, high } = pitchRange(notes),
): void {
  // At least an octave, so that a single note is not a full-height block.
  const rows = Math.max(12, high - low + 1);
  const rowH = (box.bodyH - 4) / rows;
  const top = (low + high) / 2 + rows / 2 - 0.5;
  for (const { pitch, x, w } of notes) {
    ctx.fillRect(x, box.bodyY + 2 + (top - pitch) * rowH, Math.max(1.5, w - 0.5), Math.max(1.5, rowH));
  }
}

/** One column per pixel, spanning the extremes of every bin and channel under it. */
function drawPeaks(
  ctx: CanvasRenderingContext2D,
  peaks: Int16Array,
  channels: number,
  samplesAtPx: Float64Array,
  box: { x: number; w: number; bodyY: number; bodyH: number },
  sampleToAssetOffset: number,
  gainLinear = 1,
): void {
  const valuesPerBin = channels * 2;
  const binCount = Math.floor(peaks.length / valuesPerBin);
  const midY = box.bodyY + box.bodyH / 2;
  const scale = ((box.bodyH * 0.44) / 32_768) * gainLinear;
  const minY = box.bodyY;
  const maxY = box.bodyY + box.bodyH;
  const lastPx = Math.min(samplesAtPx.length - 2, Math.ceil(box.x + box.w) - 1);
  for (let px = Math.max(0, Math.floor(box.x)); px <= lastPx; px += 1) {
    const first = Math.max(0, Math.floor((samplesAtPx[px] + sampleToAssetOffset) / SAMPLES_PER_BIN));
    if (first >= binCount) return;
    const next = Math.ceil((samplesAtPx[px + 1] + sampleToAssetOffset) / SAMPLES_PER_BIN);
    const end = Math.min(binCount, Math.max(first + 1, next)) * valuesPerBin;
    let min = 0;
    let max = 0;
    for (let i = first * valuesPerBin; i < end; i += 2) {
      if (peaks[i] < min) min = peaks[i];
      if (peaks[i + 1] > max) max = peaks[i + 1];
    }
    const top = Math.max(minY, midY - max * scale);
    const bottom = Math.min(maxY, midY - min * scale);
    ctx.fillRect(px, top, 1, Math.max(1, bottom - top));
  }
}

/** Shades what an equal-power fade removes. `edgeX` is the clip edge, `innerX` full level. */
function drawFade(ctx: CanvasRenderingContext2D, edgeX: number, innerX: number, y: number, h: number): void {
  const w = innerX - edgeX;
  if (Math.abs(w) < 0.5) return;
  const steps = Math.max(4, Math.min(48, Math.ceil(Math.abs(w) / 3)));
  ctx.fillStyle = hexWithAlpha(COLORS.surface.bg0, ALPHAS.muted);
  ctx.beginPath();
  ctx.moveTo(edgeX, y);
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    ctx.lineTo(edgeX + t * w, y + (1 - Math.sin((t * Math.PI) / 2)) * h);
  }
  ctx.closePath();
  ctx.fill();
}

function drawHatch(ctx: CanvasRenderingContext2D, { x, y, w, h }: ClipBox): void {
  ctx.strokeStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.borderStrong);
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let hx = x - h; hx < x + w; hx += HATCH_SPACING_PX) {
    ctx.moveTo(hx, y + h);
    ctx.lineTo(hx + h, y);
  }
  ctx.stroke();
}

function recordingBox(
  { view }: TimelineScene,
  trackId: string,
  startSample: number,
  endSample: number,
): { x: number; y: number; w: number; h: number } | null {
  const row = view.rows.tracks.find((r) => r.track.id === trackId);
  if (!row) return null;
  const x = sampleToX(view, startSample);
  return {
    x,
    y: rowY(view, row.topPx) + 2,
    w: Math.max(2, sampleToX(view, endSample) - x),
    h: row.heightPx - 4,
  };
}

function drawLiveTake(ctx: CanvasRenderingContext2D, scene: TimelineScene, samplesAtPx: Float64Array): void {
  const { snap, live, telemetry } = scene;
  if (!snap.liveTakeTrackId || telemetry.captureState === 1) return;
  const capturedEnd = live.startSample + live.lengthSamples;
  // After a wrap, the playhead may be before the punch-in.
  const wrapped = snap.takeLoop !== null && telemetry.transportSample < snap.punchInSample;
  const passStart = wrapped ? snap.takeLoop!.startSample : snap.punchInSample;
  const start = live.lengthSamples > 0 ? live.startSample : passStart;
  const end = snap.recordingPhase === "recording" ? Math.max(capturedEnd, telemetry.transportSample) : capturedEnd;
  if (end <= start) return;
  const box = recordingBox(scene, snap.liveTakeTrackId, start, end);
  if (!box) return;
  ctx.fillStyle = hexWithAlpha(COLORS.sem.record, ALPHAS.tint);
  ctx.fillRect(box.x, box.y, box.w, box.h);
  ctx.fillStyle = COLORS.sem.record;
  const { pxPerTick, scrollX } = scene.view;
  drawNotes(
    ctx,
    { bodyY: box.y, bodyH: box.h },
    scene.liveNotes.map((n) => ({ pitch: n.pitch, x: n.startTick * pxPerTick - scrollX, w: n.lengthTicks * pxPerTick })),
  );
  drawPeaks(ctx, live.peaks, live.channels, samplesAtPx, { ...box, bodyY: box.y, bodyH: box.h }, -live.startSample);
  ctx.strokeStyle = COLORS.sem.record;
  ctx.lineWidth = 1;
  ctx.strokeRect(Math.floor(box.x) + 0.5, Math.floor(box.y) + 0.5, box.w, box.h - 1);
}

function drawPeers(ctx: CanvasRenderingContext2D, scene: TimelineScene): void {
  const { snap, view, peerPresence, nowMs, cursorStates } = scene;
  const dtSec = scene.dtSec ?? 0;
  const activeCursorActors = new Set<ActorId>();

  for (const peer of snap.peers) {
    if (peer.actor_id === snap.assignedActorId) continue;
    const known = peerPresence.get(peer.actor_id);
    if (!known) continue;
    const { presence, receivedAtMs } = known;
    const color = peerColor(peer);
    // Presence comes about twice a second; keep the playhead moving in between.
    const elapsed = presence.is_playing ? ((nowMs - receivedAtMs) / 1000) * CANONICAL_SAMPLE_RATE_HZ : 0;
    const x = sampleToX(view, presence.playhead_sample + elapsed);
    if (x >= 0 && x <= view.widthPx) {
      ctx.strokeStyle = hexWithAlpha(color, ALPHAS.secondary);
      ctx.lineWidth = 1;
      vline(ctx, x, view.lanesTopPx, view.heightPx);
      if (presence.is_playing) {
        const tag = peer.display_name.trim().slice(0, 14) || "Peer";
        ctx.font = FONT_NAME;
        const flagW = Math.ceil(ctx.measureText(tag).width) + 6;
        const flagX = Math.max(0, Math.min(view.widthPx - flagW, Math.floor(x) + 1));
        ctx.fillStyle = hexWithAlpha(color, ALPHAS.primary);
        ctx.fillRect(flagX, view.lanesTopPx, flagW, 13);
        ctx.fillStyle = COLORS.surface.inkOnAccent;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(tag, flagX + 3, view.lanesTopPx + 7);
      }
    }
    if (presence.is_recording && presence.armed_track_id && presence.recording_range) {
      const [start, end] = presence.recording_range;
      const box = recordingBox(scene, presence.armed_track_id, start, end + elapsed);
      if (box) {
        ctx.save();
        ctx.fillStyle = hexWithAlpha(COLORS.sem.record, ALPHAS.tint);
        ctx.fillRect(box.x, box.y, box.w, box.h);
        ctx.setLineDash([4, 3]);
        ctx.lineWidth = 1;
        ctx.strokeStyle = hexWithAlpha(COLORS.sem.record, ALPHAS.secondary);
        ctx.strokeRect(Math.floor(box.x) + 0.5, Math.floor(box.y) + 0.5, box.w, box.h - 1);
        ctx.restore();
      }
    }

    if (snap.showPeerCursors && presence.cursor && presence.cursor.surface !== "piano_roll") {
      activeCursorActors.add(peer.actor_id);
      const targetX = sampleToX(view, presence.cursor.sample);
      const row = presence.cursor.track_id
        ? view.rows.tracks.find((r) => r.track.id === presence.cursor!.track_id)
        : undefined;
      const targetY = row
        ? rowY(view, row.topPx) + Math.min(24, row.heightPx * 0.45)
        : view.lanesTopPx + 14;
      const smooth = stepSmoothedCursor(
        cursorStates,
        peer.actor_id,
        presence.cursor,
        targetX,
        targetY,
        receivedAtMs,
        nowMs,
        dtSec,
      );
      if (
        smooth.x >= -16 &&
        smooth.x <= view.widthPx + 16 &&
        smooth.y >= view.lanesTopPx - 16 &&
        smooth.y <= view.heightPx + 16
      ) {
        drawPeerCursor(ctx, smooth.x, smooth.y, color, peer.display_name, smooth.fade, view.widthPx);
      }
    }
  }

  if (cursorStates) {
    for (const actorId of cursorStates.keys()) {
      if (!activeCursorActors.has(actorId)) cursorStates.delete(actorId);
    }
  }
}

function drawMarquee(ctx: CanvasRenderingContext2D, { draft }: TimelineScene): void {
  if (!draft.marquee) return;
  const { x1, y1, x2, y2 } = draft.marquee;
  const x = Math.min(x1, x2);
  const y = Math.min(y1, y2);
  ctx.fillStyle = hexWithAlpha(COLORS.sem.mute, ALPHAS.tint);
  ctx.fillRect(x, y, Math.abs(x2 - x1), Math.abs(y2 - y1));
  ctx.strokeStyle = COLORS.sem.mute;
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, y + 0.5, Math.abs(x2 - x1), Math.abs(y2 - y1));
}

function drawRuler(ctx: CanvasRenderingContext2D, { view, snap, draft }: TimelineScene): void {
  const h = LAYOUT.rulerHeight;
  ctx.fillStyle = COLORS.surface.bg2;
  ctx.fillRect(0, 0, view.widthPx, h);

  const loop = draft.loop ?? { startSample: snap.loopStartSample, endSample: snap.loopEndSample };
  const loopX = sampleToX(view, loop.startSample);
  ctx.fillStyle = snap.loopEnabled
    ? COLORS.sem.solo
    : hexWithAlpha(COLORS.surface.inkBright, ALPHAS.borderStrong);
  ctx.fillRect(loopX, 0, Math.max(1, sampleToX(view, loop.endSample) - loopX), LOOP_BRACE_HEIGHT_PX);

  const beat = ticksPerBeat(snap.song);
  const bar = ticksPerBar(snap.song);
  const barPx = bar * view.pxPerTick;
  let labelEvery = 1;
  while (barPx * labelEvery < MIN_BAR_LABEL_SPACING_PX) labelEvery *= 2;
  const showBeats = beat * view.pxPerTick >= MIN_GRID_SPACING_PX;
  ctx.font = FONT_RULER;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.lineWidth = 1;
  for (let index = Math.floor(view.scrollX / barPx); index * barPx - view.scrollX <= view.widthPx; index += 1) {
    const x = index * barPx - view.scrollX;
    if (index % labelEvery === 0) {
      ctx.strokeStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.muted);
      vline(ctx, x, LOOP_BRACE_HEIGHT_PX + 2, h);
      ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.secondary);
      ctx.fillText(String(index + 1), Math.floor(x) + 4, 16);
    }
    if (!showBeats) continue;
    ctx.strokeStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.borderStrong);
    for (let tick = beat; tick < bar; tick += beat) vline(ctx, x + tick * view.pxPerTick, h - 4, h);
  }
  if (!isMarkerLaneOpen(snap)) {
    drawCollapsedRulerMarkerTicks(ctx, view, snap.song);
  }
  ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.border);
  ctx.fillRect(0, h - 1, view.widthPx, 1);
}

function drawPlayhead(ctx: CanvasRenderingContext2D, { view, telemetry }: TimelineScene): void {
  const x = Math.floor(sampleToX(view, Math.max(0, telemetry.transportSample))) + 0.5;
  if (x < 0 || x > view.widthPx) return;
  ctx.fillStyle = COLORS.sem.playhead;
  ctx.beginPath();
  ctx.moveTo(x - 5, 0);
  ctx.lineTo(x + 5, 0);
  ctx.lineTo(x, LOOP_BRACE_HEIGHT_PX);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = COLORS.sem.playhead;
  ctx.lineWidth = 1;
  vline(ctx, x, LOOP_BRACE_HEIGHT_PX, view.heightPx);
}

/** 1-based beat of the bar that is counted now, `ticksToPunchIn` before recording starts. */
export function countInBeat(ticksToPunchIn: number, beatTicks: number, beatsPerBar: number): number {
  const beatsLeft = Math.max(1, Math.ceil(ticksToPunchIn / beatTicks));
  return beatsPerBar - ((beatsLeft - 1) % beatsPerBar);
}

function drawCountIn(ctx: CanvasRenderingContext2D, { view, snap, telemetry }: TimelineScene): void {
  const beats = Math.max(1, snap.song.meta.time_sig_num);
  const { sampleToTick } = view.tempo;
  const toPunchIn =
    sampleToTick.call(view.tempo, snap.punchInSample) - sampleToTick.call(view.tempo, telemetry.transportSample);
  const active = countInBeat(toPunchIn, ticksPerBeat(snap.song), beats);

  const stepPx = 32;
  const w = beats * stepPx + 16;
  const h = 48;
  const x = Math.floor((view.widthPx - w) / 2);
  const y = Math.floor((view.heightPx - h) / 2);
  ctx.fillStyle = COLORS.surface.bg0;
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = COLORS.sem.record;
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
  ctx.font = FONT_COUNT_IN;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (let beat = 1; beat <= beats; beat += 1) {
    const cx = x + 8 + (beat - 0.5) * stepPx;
    const isActive = beat === active;
    if (isActive) {
      ctx.fillStyle = COLORS.sem.record;
      ctx.fillRect(cx - 10, y + 12, 20, 24);
    }
    ctx.fillStyle = isActive ? COLORS.surface.inkOnAccent : hexWithAlpha(COLORS.surface.inkBright, ALPHAS.secondary);
    ctx.fillText(String(beat), cx, y + h / 2);
    if (beat < beats) {
      ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.muted);
      ctx.fillText("—", cx + stepPx / 2, y + h / 2);
    }
  }
}
