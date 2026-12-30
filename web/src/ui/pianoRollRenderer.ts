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
import { ALPHAS, COLORS, PIANO_KEYS, TYPOGRAPHY, hexWithAlpha, mixRgb24, rgb24WithAlpha } from "./tokens";

const FONT = `500 ${TYPOGRAPHY.textXs.sizePx}px ${TYPOGRAPHY.fontSans}`;
const LANE_FONT = `${TYPOGRAPHY.caption.sizePx}px ${TYPOGRAPHY.fontSans}`;
const MIN_LABEL_W_PX = 26;
const NOTE_RADIUS_PX = 2;
/** How much of its color the softest note loses. */
const SOFTEST_FADE = 0.5;
const VELOCITY_HEAD_RADIUS_PX = 3;
/** The black keys reach from the left edge to here. */
const BLACK_KEY_W_PX = 34;
const KEY_LABEL_PAD_PX = 3;
const ONSET_DASH_PX = [2, 2];

export interface VelocityReadout {
  readonly x: number;
  readonly y: number;
  readonly velocity: number;
}

/** Uncommitted edits shown while a pointer is down. */
export interface RollDraft {
  shapes: ReadonlyMap<EntityId, NoteShape>;
  /** Notes being painted during a draw-mode stroke (not yet committed). */
  painted: readonly NoteShape[];
  /** Existing notes being erased during a draw-mode stroke. */
  erasedIds: ReadonlySet<EntityId>;
  /** Floating velocity readout next to the pointer while drawing. */
  velocityReadout: VelocityReadout | null;
  /** The originals stay while copies are dragged away from them. */
  copying: boolean;
  marquee: { x1: number; y1: number; x2: number; y2: number } | null;
}

export const EMPTY_ROLL_DRAFT: RollDraft = {
  shapes: new Map(),
  painted: [],
  erasedIds: new Set(),
  velocityReadout: null,
  copying: false,
  marquee: null,
};

export interface RollScene {
  view: RollView;
  song: SongStateDto;
  colorRgb: number;
  isDrums: boolean;
  content: TrackNotes;
  /** Where the groove puts the notes of `content`, in their order. */
  onsets?: Float64Array | null;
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
  ctx.fillStyle = COLORS.surface.panel;
  ctx.fillRect(0, 0, w, h);

  ctx.save();
  ctx.beginPath();
  ctx.rect(KEYS_W_PX, 0, w - KEYS_W_PX, h);
  ctx.clip();
  drawRows(ctx, scene);
  // Only the clips are lit: notes elsewhere need a new clip.
  ctx.fillStyle = rgb24WithAlpha(scene.colorRgb, ALPHAS.hairline);
  for (const clip of content.clips) {
    const x = tickToX(view, clip.startTick);
    ctx.fillRect(x, 0, tickToX(view, clip.endTick) - x, h);
  }
  for (const { tick, alpha } of gridLines(scene.song, view)) {
    ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, alpha);
    ctx.fillRect(Math.floor(tickToX(view, tick)), 0, 1, h);
  }
  ctx.fillStyle = rgb24WithAlpha(scene.colorRgb, ALPHAS.secondary);
  for (const clip of content.clips) {
    ctx.fillRect(Math.floor(tickToX(view, clip.startTick)), 0, 1, h);
    ctx.fillRect(Math.floor(tickToX(view, clip.endTick)) - 1, 0, 1, h);
  }

  const shapes: Array<{ shape: NoteShape; isSelected: boolean }> = [];
  for (const placed of content.notes) {
    if (draft.erasedIds.has(placed.note.id)) continue;
    const moved = draft.shapes.get(placed.note.id);
    const isSelected = selected.has(placed.note.id);
    if (!moved || draft.copying) shapes.push({ shape: shapeOf(placed), isSelected: isSelected && !moved });
    if (moved) shapes.push({ shape: moved, isSelected: true });
  }
  for (const shape of draft.painted) {
    shapes.push({ shape, isSelected: true });
  }
  shapes.sort((a, b) => Number(a.isSelected) - Number(b.isSelected));

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, w, notesH);
  ctx.clip();
  const color = mixRgb24(scene.colorRgb, COLORS.text.primary, ALPHAS.border);
  for (const { shape, isSelected } of shapes) {
    const softness = 1 - shape.velocity / 127;
    const fill = mixRgb24(scene.colorRgb, COLORS.surface.panel, softness * SOFTEST_FADE, 0);
    drawNote(ctx, scene, shape, isSelected ? COLORS.text.primary : fill, isSelected);
  }
  drawOnsets(ctx, scene);
  for (const note of scene.live) {
    drawNote(ctx, scene, { ...note, endTick: note.startTick + note.lengthTicks }, COLORS.role.record, false);
  }
  ctx.restore();

  ctx.fillStyle = COLORS.edge.strong;
  ctx.fillRect(0, Math.floor(notesH), w, 1);
  for (const { shape, isSelected } of shapes) {
    const x = Math.floor(tickToX(view, shape.startTick));
    const y = velocityToY(view, shape.velocity);
    ctx.fillStyle = isSelected ? COLORS.text.primary : color;
    ctx.fillRect(x, y, 2, h - y);
    ctx.beginPath();
    ctx.arc(x + 1, y, VELOCITY_HEAD_RADIUS_PX, 0, 2 * Math.PI);
    ctx.fill();
  }

  if (draft.marquee) {
    const { x1, y1, x2, y2 } = draft.marquee;
    const box = [Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1)] as const;
    ctx.fillStyle = hexWithAlpha(COLORS.role.select, ALPHAS.tint);
    ctx.fillRect(...box);
    ctx.strokeStyle = COLORS.role.select;
    ctx.lineWidth = 1;
    ctx.strokeRect(...box);
  }
  ctx.fillStyle = COLORS.sem.playhead;
  ctx.fillRect(Math.floor(tickToX(view, scene.playheadTick)), 0, 1, h);
  if (draft.velocityReadout) {
    drawVelocityReadout(ctx, view, draft.velocityReadout);
  }
  drawRollPeerCursors(ctx, scene);
  ctx.restore();

  drawKeys(ctx, scene);
}

/** Marks where the groove makes notes sound. All in one path, as there may be thousands. */
function drawOnsets(ctx: CanvasRenderingContext2D, { view, content, draft, onsets }: RollScene): void {
  if (!onsets) return;
  ctx.beginPath();
  for (let i = 0; i < onsets.length; i += 1) {
    const { note, startTick } = content.notes[i];
    if (onsets[i] === startTick) continue;
    const x = Math.floor(tickToX(view, onsets[i])) + 0.5;
    if (x < KEYS_W_PX || x > view.widthPx) continue;
    const y = pitchToY(view, note.pitch);
    if (y + view.rowH < 0 || y > view.notesH || draft.erasedIds.has(note.id)) continue;
    // A note in the hand has no groove yet: it is moved by where it is written.
    const moved = draft.copying ? undefined : draft.shapes.get(note.id);
    if (moved && (moved.startTick !== startTick || moved.pitch !== note.pitch)) continue;
    ctx.moveTo(x, y);
    ctx.lineTo(x, y + view.rowH - 1);
  }
  ctx.save();
  // A dark edge, to be seen on a selected note too.
  ctx.lineWidth = 3;
  ctx.strokeStyle = COLORS.surface.canvas;
  ctx.stroke();
  ctx.setLineDash(ONSET_DASH_PX);
  ctx.lineWidth = 1;
  ctx.strokeStyle = COLORS.surface.inkBright;
  ctx.stroke();
  ctx.restore();
}

function drawVelocityReadout(ctx: CanvasRenderingContext2D, view: RollView, readout: VelocityReadout): void {
  const text = `Vel ${readout.velocity}`;
  ctx.font = FONT;
  const bw = Math.ceil(ctx.measureText(text).width) + 10;
  const bh = 18;
  const bx = Math.min(view.widthPx - bw - 2, Math.max(KEYS_W_PX + 2, Math.round(readout.x + 12)));
  const by = Math.min(view.heightPx - bh - 2, Math.max(2, Math.round(readout.y - bh - 6)));
  ctx.fillStyle = COLORS.surface.popover;
  ctx.beginPath();
  ctx.roundRect(bx, by, bw, bh, NOTE_RADIUS_PX);
  ctx.fill();
  ctx.strokeStyle = COLORS.edge.strong;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillStyle = COLORS.text.primary;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, bx + bw / 2, by + bh / 2 + 0.5);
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
      ctx.fillStyle = COLORS.surface.canvas;
      ctx.fillRect(KEYS_W_PX, y, view.widthPx - KEYS_W_PX, height);
    }
    if (!isDrums && pitch % 12 === 0) {
      ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.border);
      ctx.fillRect(KEYS_W_PX, Math.floor(y + height) - 1, view.widthPx - KEYS_W_PX, 1);
    }
  }
}

function drawNote(ctx: CanvasRenderingContext2D, scene: RollScene, shape: NoteShape, fill: string, isSelected: boolean): void {
  const { x, y, w, h } = noteBox(scene.view, shape);
  if (x + w < KEYS_W_PX || x > scene.view.widthPx) return;
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, NOTE_RADIUS_PX);
  ctx.fill();
  if (!isSelected || w < MIN_LABEL_W_PX || scene.isDrums) return;
  ctx.fillStyle = COLORS.surface.canvas;
  ctx.font = FONT;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(pitchName(shape.pitch), x + 3, y + h / 2 + 0.5);
}

function drawKeys(ctx: CanvasRenderingContext2D, scene: RollScene): void {
  const { view } = scene;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, KEYS_W_PX, view.notesH);
  ctx.clip();
  ctx.font = FONT;
  ctx.textBaseline = "middle";
  if (scene.isDrums) drawPadNames(ctx, scene);
  else drawPiano(ctx, scene);
  ctx.restore();

  ctx.fillStyle = COLORS.surface.panel;
  ctx.fillRect(0, view.notesH, KEYS_W_PX, view.heightPx - view.notesH);
  ctx.fillStyle = COLORS.text.secondary;
  ctx.font = LANE_FONT;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText("Velocity", 0, view.notesH + (view.heightPx - view.notesH) / 2);
}

function drawPadNames(ctx: CanvasRenderingContext2D, { view, heldPitches }: RollScene): void {
  ctx.fillStyle = COLORS.surface.control;
  ctx.fillRect(0, 0, KEYS_W_PX, view.notesH);
  ctx.textAlign = "left";
  for (const pitch of visiblePitches(view)) {
    const y = pitchToY(view, pitch);
    const isHeld = heldPitches.has(pitch);
    if (isHeld) {
      ctx.fillStyle = COLORS.role.signal;
      ctx.fillRect(0, y, KEYS_W_PX, view.rowH - 1);
    }
    ctx.fillStyle = isHeld ? COLORS.surface.canvas : COLORS.text.primary;
    ctx.fillText(PAD_NAMES[pitch - FIRST_PAD_PITCH], KEY_LABEL_PAD_PX, y + view.rowH / 2 + 0.5);
    ctx.fillStyle = COLORS.surface.panel;
    ctx.fillRect(0, Math.floor(y + view.rowH) - 1, KEYS_W_PX, 1);
  }
}

function drawPiano(ctx: CanvasRenderingContext2D, { view, heldPitches }: RollScene): void {
  ctx.fillStyle = PIANO_KEYS.white;
  ctx.fillRect(0, 0, KEYS_W_PX, view.notesH);
  ctx.textAlign = "right";
  for (const pitch of visiblePitches(view)) {
    const y = pitchToY(view, pitch);
    const isHeld = heldPitches.has(pitch);
    if (isBlackKey(pitch)) {
      // Behind a black key, two white ones meet.
      ctx.fillStyle = PIANO_KEYS.gap;
      ctx.fillRect(BLACK_KEY_W_PX, Math.floor(y + view.rowH / 2), KEYS_W_PX - BLACK_KEY_W_PX, 1);
      ctx.fillStyle = isHeld ? COLORS.role.signal : PIANO_KEYS.black;
      ctx.fillRect(0, y, BLACK_KEY_W_PX, view.rowH);
      continue;
    }
    if (isHeld) {
      ctx.fillStyle = COLORS.role.signal;
      ctx.fillRect(0, y, KEYS_W_PX, view.rowH);
    }
    if (pitch > 0 && !isBlackKey(pitch - 1)) {
      ctx.fillStyle = PIANO_KEYS.gap;
      ctx.fillRect(0, Math.floor(y + view.rowH) - 1, KEYS_W_PX, 1);
    }
    if (pitch % 12 === 0) {
      ctx.fillStyle = COLORS.surface.canvas;
      ctx.fillText(pitchName(pitch), KEYS_W_PX - KEY_LABEL_PAD_PX, y + view.rowH / 2 + 0.5);
    }
  }
}
