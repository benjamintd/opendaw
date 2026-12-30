/** Draws the piano roll (ADR 0009 §2.6). Pure: everything it needs is in `RollScene`. */

import type { ActorId, EntityId, PeerStateDto, PresenceDto, SongStateDto } from "../contracts";
import { PAD_NAMES, FIRST_PAD_PITCH, isBlackKey, pitchName, type TakenNote, type TrackNotes } from "../state/notes";
import { drawPeerCursor, gridLines, peerColor, stepSmoothedCursor, type SmoothedCursor } from "./timelineRenderer";
import {
  KEYS_W_PX,
  noteBox,
  pitchToY,
  shapeOf,
  tickToX,
  velocityToY,
  type NoteShape,
  type RollView,
} from "./pianoRollView";
import { ALPHAS, COLORS, TYPOGRAPHY, hexWithAlpha, mixRgb24WithAlpha, rgb24ToHex } from "./tokens";

const FONT = `${TYPOGRAPHY.textXs.sizePx}px ${TYPOGRAPHY.fontSans}`;
const MIN_LABEL_W_PX = 26;

/** Uncommitted edits shown while a pointer is down. */
export interface RollDraft {
  shapes: ReadonlyMap<EntityId, NoteShape>;
  /** The originals stay while copies are dragged away from them. */
  copying: boolean;
  marquee: { x1: number; y1: number; x2: number; y2: number } | null;
}

export const EMPTY_ROLL_DRAFT: RollDraft = { shapes: new Map(), copying: false, marquee: null };

export interface RollScene {
  view: RollView;
  song: SongStateDto;
  colorRgb: number;
  isDrums: boolean;
  content: TrackNotes;
  selected: ReadonlySet<EntityId>;
  draft: RollDraft;
  /** Notes of the running take. */
  live: readonly TakenNote[];
  heldPitches: ReadonlySet<number>;
  playheadTick: number;
  trackId?: EntityId;
  peers?: readonly PeerStateDto[];
  assignedActorId?: ActorId | null;
  peerPresence?: ReadonlyMap<ActorId, { presence: PresenceDto; receivedAtMs: number }>;
  showPeerCursors?: boolean;
  sampleToTick?: (sample: number) => number;
  nowMs?: number;
  dtSec?: number;
  cursorStates?: Map<ActorId, SmoothedCursor>;
}

export function drawPianoRoll(ctx: CanvasRenderingContext2D, scene: RollScene): void {
  const { view, content, selected, draft } = scene;
  const { widthPx: w, heightPx: h, notesH } = view;
  ctx.fillStyle = COLORS.surface.bg0;
  ctx.fillRect(0, 0, w, h);

  ctx.save();
  ctx.beginPath();
  ctx.rect(KEYS_W_PX, 0, w - KEYS_W_PX, h);
  ctx.clip();
  // Only the clips are lit: notes elsewhere need a new clip.
  for (const clip of content.clips) {
    const x = tickToX(view, clip.startTick);
    ctx.fillStyle = COLORS.surface.bg2;
    ctx.fillRect(x, 0, tickToX(view, clip.endTick) - x, h);
  }
  drawRows(ctx, scene);
  for (const { tick, alpha } of gridLines(scene.song, view)) {
    ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, alpha);
    ctx.fillRect(Math.floor(tickToX(view, tick)), 0, 1, h);
  }
  for (const clip of content.clips) {
    ctx.fillStyle = rgb24ToHex(scene.colorRgb);
    ctx.fillRect(Math.floor(tickToX(view, clip.startTick)), 0, 1, h);
    ctx.fillRect(Math.floor(tickToX(view, clip.endTick)) - 1, 0, 1, h);
  }

  const shapes: Array<{ shape: NoteShape; isSelected: boolean }> = [];
  for (const placed of content.notes) {
    const moved = draft.shapes.get(placed.note.id);
    const isSelected = selected.has(placed.note.id);
    if (!moved || draft.copying) shapes.push({ shape: shapeOf(placed), isSelected: isSelected && !moved });
    if (moved) shapes.push({ shape: moved, isSelected: true });
  }
  shapes.sort((a, b) => Number(a.isSelected) - Number(b.isSelected));

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, w, notesH);
  ctx.clip();
  const color = mixRgb24WithAlpha(scene.colorRgb, COLORS.surface.inkBright, 0.1, ALPHAS.primary);
  for (const { shape, isSelected } of shapes) {
    drawNote(ctx, scene, shape, isSelected ? COLORS.surface.inkBright : color);
  }
  for (const note of scene.live) {
    drawNote(ctx, scene, { ...note, endTick: note.startTick + note.lengthTicks }, COLORS.sem.record);
  }
  ctx.restore();

  ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.borderStrong);
  ctx.fillRect(0, Math.floor(notesH), w, 1);
  for (const { shape, isSelected } of shapes) {
    const x = Math.floor(tickToX(view, shape.startTick));
    const y = velocityToY(view, shape.velocity);
    ctx.fillStyle = isSelected ? COLORS.surface.inkBright : color;
    ctx.fillRect(x, y, 1, h - y);
    ctx.fillRect(x - 2, y - 2, 5, 5);
  }

  if (draft.marquee) {
    const { x1, y1, x2, y2 } = draft.marquee;
    const box = [Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1)] as const;
    ctx.fillStyle = hexWithAlpha(COLORS.sem.mute, ALPHAS.tint);
    ctx.fillRect(...box);
    ctx.strokeStyle = COLORS.sem.mute;
    ctx.lineWidth = 1;
    ctx.strokeRect(...box);
  }
  ctx.fillStyle = COLORS.sem.playhead;
  ctx.fillRect(Math.floor(tickToX(view, scene.playheadTick)), 0, 1, h);
  drawRollPeerCursors(ctx, scene);
  ctx.restore();

  drawKeys(ctx, scene);
}

function drawRollPeerCursors(ctx: CanvasRenderingContext2D, scene: RollScene): void {
  const { view, peers, peerPresence, trackId, sampleToTick, cursorStates } = scene;
  if (scene.showPeerCursors === false || !peers || !peerPresence || !trackId || !sampleToTick) {
    cursorStates?.clear();
    return;
  }
  const nowMs = scene.nowMs ?? performance.now();
  const dtSec = scene.dtSec ?? 0;
  const activeActors = new Set<ActorId>();

  for (const peer of peers) {
    if (peer.actor_id === scene.assignedActorId) continue;
    const known = peerPresence.get(peer.actor_id);
    const cursor = known?.presence.cursor;
    if (!known || !cursor || cursor.surface !== "piano_roll" || cursor.track_id !== trackId || cursor.pitch === undefined) {
      continue;
    }
    activeActors.add(peer.actor_id);
    const targetX = tickToX(view, sampleToTick(cursor.sample));
    const targetY = pitchToY(view, cursor.pitch) + view.rowH * 0.5;
    const smooth = stepSmoothedCursor(
      cursorStates,
      peer.actor_id,
      cursor,
      targetX,
      targetY,
      known.receivedAtMs,
      nowMs,
      dtSec,
    );
    if (smooth.x >= KEYS_W_PX - 16 && smooth.x <= view.widthPx + 16 && smooth.y >= -16 && smooth.y <= view.notesH + 16) {
      drawPeerCursor(ctx, smooth.x, smooth.y, peerColor(peer), peer.display_name, smooth.fade, view.widthPx);
    }
  }

  if (cursorStates) {
    for (const actorId of cursorStates.keys()) {
      if (!activeActors.has(actorId)) cursorStates.delete(actorId);
    }
  }
}

function visiblePitches(view: RollView): number[] {
  const pitches: number[] = [];
  for (let pitch = view.range.high; pitch >= view.range.low; pitch -= 1) {
    const y = pitchToY(view, pitch);
    if (y + view.rowH > 0 && y < view.notesH) pitches.push(pitch);
  }
  return pitches;
}

function drawRows(ctx: CanvasRenderingContext2D, { view, isDrums }: RollScene): void {
  for (const pitch of visiblePitches(view)) {
    const y = pitchToY(view, pitch);
    const height = Math.min(view.rowH, view.notesH - y);
    if (isDrums ? pitch % 2 === 0 : isBlackKey(pitch)) {
      ctx.fillStyle = hexWithAlpha(COLORS.surface.bg0, ALPHAS.muted);
      ctx.fillRect(KEYS_W_PX, y, view.widthPx - KEYS_W_PX, height);
    }
    if (!isDrums && pitch % 12 === 0) {
      ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.border);
      ctx.fillRect(KEYS_W_PX, Math.floor(y + height) - 1, view.widthPx - KEYS_W_PX, 1);
    }
  }
}

function drawNote(ctx: CanvasRenderingContext2D, scene: RollScene, shape: NoteShape, fill: string): void {
  const { x, y, w, h } = noteBox(scene.view, shape);
  if (x + w < KEYS_W_PX || x > scene.view.widthPx) return;
  ctx.fillStyle = fill;
  ctx.fillRect(x, y, w, h);
  if (w < MIN_LABEL_W_PX || scene.isDrums) return;
  ctx.fillStyle = COLORS.surface.inkOnAccent;
  ctx.font = FONT;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(pitchName(shape.pitch), x + 3, y + h / 2 + 0.5);
}

function drawKeys(ctx: CanvasRenderingContext2D, { view, isDrums, heldPitches }: RollScene): void {
  const w = KEYS_W_PX;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, w, view.notesH);
  ctx.clip();
  ctx.fillStyle = COLORS.surface.bg3;
  ctx.fillRect(0, 0, w, view.notesH);
  ctx.font = FONT;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  for (const pitch of visiblePitches(view)) {
    const y = pitchToY(view, pitch);
    if (!isDrums && isBlackKey(pitch)) {
      ctx.fillStyle = COLORS.surface.bg0;
      ctx.fillRect(w * 0.45, y, w * 0.55, view.rowH);
    }
    if (heldPitches.has(pitch)) {
      ctx.fillStyle = COLORS.sem.healthy;
      ctx.fillRect(0, y, w, view.rowH - 1);
    }
    const label = isDrums ? PAD_NAMES[pitch - FIRST_PAD_PITCH] : pitch % 12 === 0 ? pitchName(pitch) : null;
    if (label) {
      ctx.fillStyle = heldPitches.has(pitch) ? COLORS.surface.inkOnAccent : COLORS.surface.inkBright;
      ctx.fillText(label, 6, y + view.rowH / 2 + 0.5);
    }
    ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.border);
    ctx.fillRect(0, Math.floor(y + view.rowH) - 1, w, 1);
  }
  ctx.restore();
  ctx.fillStyle = COLORS.surface.bg1;
  ctx.fillRect(0, view.notesH, w, view.heightPx - view.notesH);
  ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.secondary);
  ctx.font = FONT;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText("Velocity", 6, view.notesH + (view.heightPx - view.notesH) / 2);
  ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.borderStrong);
  ctx.fillRect(w - 1, 0, 1, view.heightPx);
}
