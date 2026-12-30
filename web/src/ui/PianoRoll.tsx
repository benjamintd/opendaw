/** The `Notes` tab: edits the notes of the selected instrument track (ADR 0009 §2.6). */

import React, { useEffect, useRef } from "react";
import { MAX_WRITES_PER_BATCH, PPQ, type ActorId, type EntityId, type TelemetryView, type TrackDto } from "../contracts";
import type { DawController, DawUiSnapshot } from "../state/dawStore";
import { DEFAULT_GRID_TICKS, type PaintedNote } from "../state/noteEditor";
import { clampShift, isDrumTrack, pitchRangeOf, trackNotes, type PlacedNote } from "../state/notes";
import { useContextMenu } from "./ContextMenu";
import { AUDITION_THROTTLE_MS, PENCIL_CURSOR, paintVelocityForY, segmentIntersectsRect } from "./drawMode";
import { noteMenuItems } from "./menus";
import { formatPercent } from "./meters";
import { EMPTY_ROLL_DRAFT, drawPianoRoll, type RollDraft } from "./pianoRollRenderer";
import type { SmoothedCursor } from "./timelineRenderer";
import {
  KEYS_W_PX,
  createRollView,
  hitRoll,
  noteBox,
  scrollYFor,
  shapeOf,
  tickToX,
  xToTick,
  yToPitch,
  yToVelocity,
  type NoteShape,
  type RollHit,
  type RollView,
} from "./pianoRollView";
import { wheelTimeline, type TimelineLink } from "./timelineLink";
import { isTextInputTarget } from "./shortcuts";
import { isMacContextClick, isSnapBypassed, resolveDragTick } from "./snapBypass";
import { TrackGrooveTool } from "./GrooveControls";
import { Button } from "./controls/Button";
import { ButtonGroup } from "./controls/ButtonGroup";
import { Slider } from "./controls/Slider";
import "./notes.css";

const DRAG_THRESHOLD_PX = 3;
/** Key prefix under which clicked keys and auditioned notes sound. */
const POINTER = "pointer";
const AUDITION_VELOCITY = 100;
const AUDITION_GATE_MS = 220;
const MAX_AUDITION_VOICES = 12;
const VELOCITY_SWEEP_PAD_PX = 6;
/** Notes starting within this window of an anchor onset count as part of the same chord. */
const CHORD_TOLERANCE_TICKS = PPQ / 16;
const DEFAULT_CENTER_PITCH = 62;
/** What quantize uses while snap is off. */
const DEFAULT_GRID_LABEL = "1/16";

interface AuditionVoice {
  pitch: number;
  velocity: number;
}

function normalizeAuditionVoices(voices: readonly AuditionVoice[], maxVoices = MAX_AUDITION_VOICES): AuditionVoice[] {
  const byPitch = new Map<number, number>();
  for (const { pitch, velocity } of voices) {
    if (pitch < 0 || pitch > 127) continue;
    const prev = byPitch.get(pitch);
    if (prev === undefined || velocity > prev) byPitch.set(pitch, velocity);
  }
  return [...byPitch.entries()]
    .sort((a, b) => a[0] - b[0])
    .slice(0, maxVoices)
    .map(([pitch, velocity]) => ({ pitch, velocity }));
}

function chordAt(notes: readonly PlacedNote[], tick: number): PlacedNote[] {
  return notes.filter(
    (n) => (n.startTick <= tick && n.endTick > tick) || Math.abs(n.startTick - tick) <= CHORD_TOLERANCE_TICKS,
  );
}

function chordFromSelection(notes: readonly PlacedNote[]): PlacedNote[] {
  if (notes.length === 0) return [];
  let earliest = Infinity;
  for (const n of notes) if (n.startTick < earliest) earliest = n.startTick;
  return chordAt(notes, earliest);
}

interface RollDragMods {
  readonly bypassSnap: boolean;
}

interface RollDrag {
  pointerId: number;
  startX: number;
  startY: number;
  moved: boolean;
  /** Previews end by themselves, so the last one is heard in full after the pointer is up. */
  gatedAudition?: boolean;
  move(x: number, y: number, mods: RollDragMods): void;
  end(moved: boolean, timeMs: number): void;
}

export interface PianoRollProps {
  controller: DawController;
  snapshot: DawUiSnapshot;
  track: TrackDto;
  timeline: TimelineLink;
}

export const PianoRoll: React.FC<PianoRollProps> = ({ controller, snapshot, track, timeline }) => {
  const { noteEditor, noteInput, crdt } = controller;
  const openMenu = useContextMenu();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const latest = useRef({ snapshot, track });
  latest.current = { snapshot, track };
  /** `null` until the first frame of a track, which centres its notes. */
  const scrollYRef = useRef<number | null>(null);
  const draftRef = useRef<RollDraft>(EMPTY_ROLL_DRAFT);
  const dragRef = useRef<RollDrag | null>(null);
  const pianoKeyActiveRef = useRef(false);
  const auditionKeysRef = useRef<Set<string>>(new Set());
  const auditionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const auditionThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastAuditionMsRef = useRef(-Infinity);
  const lastAuditionSigRef = useRef("");
  const pendingAuditionRef = useRef<{ voices: AuditionVoice[]; gateMs: number } | null>(null);
  const lastPointerRef = useRef<[number, number] | null>(null);
  const peerCursorStatesRef = useRef(new Map<ActorId, SmoothedCursor>());
  const lastFrameMsRef = useRef(performance.now());

  const content = () => trackNotes(crdt.getSongState(), latest.current.track.id, crdt);
  const range = () => pitchRangeOf(crdt.getSongState(), latest.current.track.id);

  const clearAuditionTimer = () => {
    if (auditionTimerRef.current !== null) {
      clearTimeout(auditionTimerRef.current);
      auditionTimerRef.current = null;
    }
  };

  const clearAuditionThrottle = () => {
    if (auditionThrottleTimerRef.current !== null) {
      clearTimeout(auditionThrottleTimerRef.current);
      auditionThrottleTimerRef.current = null;
    }
    pendingAuditionRef.current = null;
  };

  const resetAuditionThrottle = () => {
    clearAuditionThrottle();
    lastAuditionMsRef.current = -Infinity;
    lastAuditionSigRef.current = "";
  };

  const releaseAudition = (timeMs = performance.now()) => {
    clearAuditionTimer();
    clearAuditionThrottle();
    if (auditionKeysRef.current.size === 0) return;
    for (const key of auditionKeysRef.current) noteInput.noteOff(key, timeMs);
    auditionKeysRef.current.clear();
  };

  /** Lets one or more pitches be heard polyphonically, unless that would add them to a take. */
  const auditionVoices = (voices: readonly AuditionVoice[], timeMs: number, gateMs?: number) => {
    releaseAudition(timeMs);
    if (controller.getSnapshot().recordingPhase !== "idle") return;
    const normalized = normalizeAuditionVoices(voices);
    if (normalized.length === 0) return;
    const trackId = latest.current.track.id;
    for (const { pitch, velocity } of normalized) {
      const key = `${POINTER}:${pitch}`;
      auditionKeysRef.current.add(key);
      noteInput.noteOn(key, pitch, velocity, timeMs, trackId);
    }
    if (gateMs !== undefined) {
      auditionTimerRef.current = setTimeout(() => {
        auditionTimerRef.current = null;
        releaseAudition(performance.now());
      }, gateMs);
    }
  };

  /**
   * Rate-limited audition for continuous drags (painting notes, vertical velocity drags,
   * velocity lane strokes). Leading + trailing throttle (~70 ms) with fixed gate note-off.
   */
  const auditionRateLimited = (
    voices: readonly AuditionVoice[],
    opts?: { allowSameValue?: boolean; gateMs?: number },
  ) => {
    const timeMs = performance.now();
    const normalized = normalizeAuditionVoices(voices);
    if (normalized.length === 0) return;
    const sig = normalized.map((v) => `${v.pitch}:${v.velocity}`).join(",");
    if (!opts?.allowSameValue && !pendingAuditionRef.current && sig === lastAuditionSigRef.current) return;
    const gateMs = opts?.gateMs ?? AUDITION_GATE_MS;
    const elapsed = timeMs - lastAuditionMsRef.current;
    if (elapsed >= AUDITION_THROTTLE_MS) {
      clearAuditionThrottle();
      lastAuditionMsRef.current = timeMs;
      lastAuditionSigRef.current = sig;
      auditionVoices(normalized, timeMs, gateMs);
      return;
    }
    pendingAuditionRef.current = { voices: normalized, gateMs };
    if (auditionThrottleTimerRef.current === null) {
      auditionThrottleTimerRef.current = setTimeout(flushAudition, Math.max(1, AUDITION_THROTTLE_MS - elapsed));
    }
  };

  /** Plays the preview that the rate limit holds back, if any. */
  const flushAudition = () => {
    const pending = pendingAuditionRef.current;
    clearAuditionThrottle();
    if (!pending) return;
    const now = performance.now();
    lastAuditionMsRef.current = now;
    lastAuditionSigRef.current = pending.voices.map((v) => `${v.pitch}:${v.velocity}`).join(",");
    auditionVoices(pending.voices, now, pending.gateMs);
  };

  const auditionChord = (
    notes: readonly PlacedNote[],
    timeMs: number,
    opts?: { semitones?: number; gateMs?: number },
  ) => {
    const semitones = opts?.semitones ?? 0;
    auditionVoices(
      notes.map((p) => ({ pitch: p.note.pitch + semitones, velocity: p.note.velocity })),
      timeMs,
      opts?.gateMs,
    );
  };

  const currentView = (): RollView => {
    const canvas = canvasRef.current;
    const size = { widthPx: canvas?.clientWidth || 800, heightPx: canvas?.clientHeight || 300 };
    const pxPerTick = latest.current.snapshot.zoomPxPerBeat / PPQ;
    const at = (y: number) => createRollView(size, { x: timeline.scrollX, y }, pxPerTick, range());
    if (scrollYRef.current === null) {
      const pitches = content().notes.map((p) => p.note.pitch).sort((a, b) => a - b);
      const center = pitches[Math.floor(pitches.length / 2)] ?? DEFAULT_CENTER_PITCH;
      scrollYRef.current = at(scrollYFor(at(0), center)).scrollY;
    }
    return at(scrollYRef.current);
  };

  useEffect(() => {
    scrollYRef.current = null;
    draftRef.current = EMPTY_ROLL_DRAFT;
    dragRef.current = null;
    return () => {
      if (pianoKeyActiveRef.current) {
        pianoKeyActiveRef.current = false;
        noteInput.noteOff(POINTER, performance.now());
      }
      releaseAudition(performance.now());
    };
  }, [track.id, noteInput]);

  useEffect(() => {
    if (snapshot.recordingPhase !== "idle") releaseAudition(performance.now());
  }, [snapshot.recordingPhase]);

  useEffect(() => {
    const onBlur = () => releaseAudition(performance.now());
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [noteInput]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const pt = lastPointerRef.current;
    if (!canvas || !pt || dragRef.current) return;
    const [x, y] = pt;
    const editor = snapshot.role === "editor";
    canvas.style.cursor = cursorFor(hitAt(x, y), editor, snapshot.drawMode && editor, x >= KEYS_W_PX);
  }, [snapshot.drawMode, snapshot.role]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTextInputTarget(e.target)) return;
      if (
        e.target instanceof Element &&
        e.target.closest('input, [role="slider"], [role="separator"], [role="menu"]') !== null
      ) {
        return;
      }
      const { role, selectedNoteIds } = controller.getSnapshot();
      if (role !== "editor" || selectedNoteIds.size === 0) return;
      const selected = noteEditor.selected();
      if (selected.length === 0) return;
      // DawApp's window listener normally runs first and commits the transpose synchronously;
      // if it hasn't yet, preview the clamped destination pitches directly.
      const delta = e.defaultPrevented
        ? 0
        : clampShift(selected, range(), 0, (e.key === "ArrowUp" ? 1 : -1) * (e.shiftKey ? 12 : 1)).semitones;
      auditionChord(chordFromSelection(selected), e.timeStamp, { semitones: delta, gateMs: AUDITION_GATE_MS });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [controller, noteEditor, noteInput]);

  useEffect(() => {
    const draw = (telemetry: TelemetryView) => {
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext("2d");
      if (!canvas || !ctx) return;
      const { snapshot: snap, track: trk } = latest.current;
      const view = currentView();
      const dpr = Math.max(1, globalThis.devicePixelRatio || 1);
      const [pxW, pxH] = [Math.round(view.widthPx * dpr), Math.round(view.heightPx * dpr)];
      if (canvas.width !== pxW || canvas.height !== pxH) {
        canvas.width = pxW;
        canvas.height = pxH;
      }
      const nowMs = performance.now();
      const dtSec = Math.max(0, (nowMs - lastFrameMsRef.current) / 1000);
      lastFrameMsRef.current = nowMs;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawPianoRoll(ctx, {
        view,
        song: snap.song,
        colorRgb: trk.color_rgb,
        isDrums: isDrumTrack(snap.song, trk.id),
        content: content(),
        onsets: controller.grooves.onsets(trk.id),
        selected: snap.selectedNoteIds,
        draft: draftRef.current,
        live: snap.liveTakeTrackId === trk.id ? noteInput.liveNotes() : [],
        heldPitches: noteInput.heldPitches(trk.id),
        playheadTick: crdt.sampleToTick(Math.max(0, telemetry.transportSample)),
        trackId: trk.id,
        peers: snap.peers,
        assignedActorId: snap.assignedActorId,
        peerPresence: controller.getPeerPresence(),
        showPeerCursors: snap.showPeerCursors,
        sampleToTick: (sample) => crdt.sampleToTick(sample),
        nowMs,
        dtSec,
        cursorStates: peerCursorStatesRef.current,
      });
    };
    timeline.frameListeners.add(draw);
    return () => void timeline.frameListeners.delete(draw);
    // `currentView` and `content` only read refs.
  }, [controller, timeline]);

  // React's wheel listeners are passive, and this one must stop the browser's own zoom.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      const anchorX = e.clientX - canvas.getBoundingClientRect().left - KEYS_W_PX;
      const dy = wheelTimeline(e, timeline, controller, anchorX);
      if (dy !== 0) {
        scrollYRef.current = currentView().scrollY + dy;
        scrollYRef.current = currentView().scrollY;
      }
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [controller, timeline]);

  const localPoint = (e: { clientX: number; clientY: number }): [number, number] => {
    const rect = canvasRef.current!.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  };
  const hitAt = (x: number, y: number): RollHit =>
    hitRoll(currentView(), content(), latest.current.snapshot.selectedNoteIds, x, y);

  const setDraft = (partial: Partial<RollDraft>) => {
    draftRef.current = { ...EMPTY_ROLL_DRAFT, ...partial };
  };

  type Gesture = Pick<RollDrag, "move" | "end" | "gatedAudition">;

  const beginMove = (grabbed: PlacedNote, notes: PlacedNote[], startX: number, startY: number, copying: boolean): Gesture => {
    let by = { ticks: 0, semitones: 0 };
    const dragChord = chordAt(notes, grabbed.startTick);
    const [grabTick, grabPitch] = [xToTick(currentView(), startX), yToPitch(currentView(), startY)];
    const move = (x: number, y: number, mods: RollDragMods) => {
      const view = currentView();
      const ticks =
        resolveDragTick(controller, grabbed.startTick + xToTick(view, x) - grabTick, mods.bypassSnap) - grabbed.startTick;
      // A small vertical wobble must not leave the grid because of an unquantized note.
      const sideways = Math.abs(x - startX) < DRAG_THRESHOLD_PX;
      const next = clampShift(notes, range(), sideways ? 0 : ticks, yToPitch(view, y) - grabPitch);
      if (next.semitones !== by.semitones) {
        auditionChord(dragChord, performance.now(), { semitones: next.semitones });
      }
      by = next;
      setDraft({
        copying,
        shapes: new Map(
          notes.map((p) => [
            p.note.id,
            {
              ...shapeOf(p),
              startTick: p.startTick + by.ticks,
              endTick: Math.min(p.home.endTick, p.startTick + p.note.length_ticks + by.ticks),
              pitch: p.note.pitch + by.semitones,
            },
          ]),
        ),
      });
    };
    return { move, end: () => void noteEditor.shift(notes, by.ticks, by.semitones, copying) };
  };

  const beginResize = (grabbed: PlacedNote, notes: PlacedNote[], startX: number): Gesture => {
    let ticks = 0;
    const grabTick = xToTick(currentView(), startX);
    const move = (x: number, _y: number, mods: RollDragMods) => {
      const end = resolveDragTick(controller, grabbed.endTick + xToTick(currentView(), x) - grabTick, mods.bypassSnap);
      ticks = Math.max(grabbed.startTick + 1, end) - grabbed.startTick - grabbed.note.length_ticks;
      setDraft({
        shapes: new Map(
          notes.map((p) => {
            const endTick = p.startTick + Math.max(1, p.note.length_ticks + ticks);
            return [p.note.id, { ...shapeOf(p), endTick: Math.min(p.home.endTick, endTick) }];
          }),
        ),
      });
    };
    return { move, end: () => void noteEditor.resize(notes, ticks) };
  };

  const beginVelocity = (grabbed: PlacedNote, notes: PlacedNote[]): Gesture => {
    resetAuditionThrottle();
    const auditionNotes = chordAt(notes, grabbed.startTick);
    let velocities = new Map<EntityId, number>();
    const move = (_x: number, y: number) => {
      const by = yToVelocity(currentView(), y) - grabbed.note.velocity;
      velocities = new Map(notes.map((p) => [p.note.id, Math.max(1, Math.min(127, p.note.velocity + by))]));
      setDraft({
        shapes: new Map(notes.map((p) => [p.note.id, { ...shapeOf(p), velocity: velocities.get(p.note.id)! }])),
      });
      auditionRateLimited(
        auditionNotes.map((p) => ({ pitch: p.note.pitch, velocity: velocities.get(p.note.id) ?? p.note.velocity })),
      );
    };
    return {
      gatedAudition: true,
      move,
      end: (moved) => void (moved && noteEditor.setVelocities(velocities, notes)),
    };
  };

  /**
   * Draw-mode paint stroke on empty space:
   * - Paints notes one snap-grid step long (or 1/16 if snap is Off).
   * - Pitch stays locked on the initial row for the whole stroke.
   * - Vertical motion adjusts velocity (up louder, down softer, 1..127) for the current
   *   and subsequent notes while earlier notes keep their velocities.
   */
  const beginPaintNotes = (
    hit: Extract<RollHit, { kind: "empty" }>,
    startX: number,
    startY: number,
  ): Gesture => {
    controller.markDrawModeUsed();
    resetAuditionThrottle();
    const stepTicks = controller.gridTicks() ?? DEFAULT_GRID_TICKS;
    const lockedPitch = hit.pitch;
    const inRow = content().notes.filter((n) => n.note.pitch === lockedPitch);
    const painted = new Map<number, PaintedNote>();
    let currentStep = Math.floor(Math.max(0, hit.tick) / stepTicks);
    let lastPainted = currentStep;
    let currentVelocity = AUDITION_VELOCITY;
    let prevY = startY;

    const addStep = (step: number, velocity: number): boolean => {
      if (step < 0 || painted.has(step)) return false;
      const startTick = step * stepTicks;
      if (inRow.some((n) => n.startTick <= startTick && startTick < n.endTick)) return false;
      if (painted.size >= MAX_WRITES_PER_BATCH) return false;
      painted.set(step, { startTick, lengthTicks: stepTicks, pitch: lockedPitch, velocity });
      lastPainted = step;
      return true;
    };

    const syncDraft = (px: number, py: number) => {
      const shapes: NoteShape[] = [...painted.values()]
        .sort((a, b) => a.startTick - b.startTick)
        .map((n) => ({
          startTick: n.startTick,
          endTick: n.startTick + n.lengthTicks,
          pitch: n.pitch,
          velocity: n.velocity,
        }));
      setDraft({
        painted: shapes,
        velocityReadout: { x: px, y: py, velocity: currentVelocity },
      });
    };

    addStep(currentStep, currentVelocity);
    syncDraft(startX, startY);
    auditionRateLimited([{ pitch: lockedPitch, velocity: currentVelocity }], { allowSameValue: true });

    const move = (x: number, y: number) => {
      const view = currentView();
      const targetStep = Math.max(0, Math.floor(xToTick(view, x) / stepTicks));
      const nextVel = paintVelocityForY(startY, y, AUDITION_VELOCITY);
      let addedNew = false;

      if (targetStep === currentStep) {
        currentVelocity = nextVel;
        // Back on an earlier note, the velocity is only for those to come.
        const cur = currentStep === lastPainted ? painted.get(currentStep) : undefined;
        if (cur && cur.velocity !== currentVelocity) {
          painted.set(currentStep, { ...cur, velocity: currentVelocity });
          auditionRateLimited([{ pitch: lockedPitch, velocity: currentVelocity }]);
        }
      } else {
        const dir = targetStep > currentStep ? 1 : -1;
        const total = Math.abs(targetStep - currentStep);
        for (let i = 1; i <= total; i += 1) {
          const step = currentStep + dir * i;
          const interpY = prevY + ((y - prevY) * i) / total;
          const stepVel = paintVelocityForY(startY, interpY, AUDITION_VELOCITY);
          if (addStep(step, stepVel)) addedNew = true;
        }
        currentStep = targetStep;
        currentVelocity = nextVel;
        if (addedNew) {
          auditionRateLimited([{ pitch: lockedPitch, velocity: currentVelocity }], {
            allowSameValue: true,
          });
        }
      }
      prevY = y;
      syncDraft(x, y);
    };

    return {
      gatedAudition: true,
      move,
      end: () => {
        if (painted.size > 0) void noteEditor.paintNotes(track.id, [...painted.values()]);
      },
    };
  };

  /** Draw-mode erase stroke starting on an existing note: deletes every crossed note in one batch. */
  const beginEraseNotes = (first: PlacedNote, startX: number, startY: number): Gesture => {
    controller.markDrawModeUsed();
    releaseAudition(performance.now());
    const erased = new Map<EntityId, PlacedNote>([[first.note.id, first]]);
    let prevX = startX;
    let prevY = startY;
    setDraft({ erasedIds: new Set(erased.keys()) });

    const move = (x: number, y: number) => {
      const view = currentView();
      let changed = false;
      for (const placed of content().notes) {
        if (erased.has(placed.note.id)) continue;
        if (erased.size >= MAX_WRITES_PER_BATCH) break;
        const box = noteBox(view, shapeOf(placed));
        // Only what can be seen: not under the keys, nor below the velocity lane.
        const [left, right] = [Math.max(KEYS_W_PX, box.x), Math.min(view.widthPx, box.x + box.w)];
        const [top, bottom] = [Math.max(0, box.y), Math.min(view.notesH, box.y + box.h)];
        if (left >= right || top >= bottom) continue;
        if (segmentIntersectsRect(prevX, prevY, x, y, left, top, right - left, bottom - top)) {
          erased.set(placed.note.id, placed);
          changed = true;
        }
      }
      prevX = x;
      prevY = y;
      if (changed) setDraft({ erasedIds: new Set(erased.keys()) });
    };

    return {
      move,
      end: () => {
        if (erased.size > 0) void noteEditor.delete([...erased.values()]);
      },
    };
  };

  /** Draw-mode velocity sweep across notes in the velocity lane: sets velocities & auditions. */
  const beginVelocityDraw = (startX: number, startY: number): Gesture => {
    controller.markDrawModeUsed();
    resetAuditionThrottle();
    const updates = new Map<EntityId, { placed: PlacedNote; velocity: number }>();
    let prevX = startX;
    let prevY = startY;

    const sweep = (x0: number, y0: number, x1: number, y1: number) => {
      const view = currentView();
      const loX = Math.min(x0, x1) - VELOCITY_SWEEP_PAD_PX;
      const hiX = Math.max(x0, x1) + VELOCITY_SWEEP_PAD_PX;
      const touched: Array<{ placed: PlacedNote; velocity: number; sx: number }> = [];
      for (const placed of content().notes) {
        const sx = tickToX(view, placed.startTick);
        if (sx < Math.max(loX, KEYS_W_PX) || sx > Math.min(hiX, view.widthPx)) continue;
        const sy = x1 === x0 ? y1 : y0 + Math.min(1, Math.max(0, (sx - x0) / (x1 - x0))) * (y1 - y0);
        const velocity = yToVelocity(view, sy);
        const prev = updates.get(placed.note.id);
        if (!prev && updates.size >= MAX_WRITES_PER_BATCH) continue;
        const prevVel = prev ? prev.velocity : placed.note.velocity;
        updates.set(placed.note.id, { placed, velocity });
        if (velocity !== prevVel || !prev) touched.push({ placed, velocity, sx });
      }
      const cursorVel = yToVelocity(view, y1);
      setDraft({
        shapes: new Map([...updates].map(([id, u]) => [id, { ...shapeOf(u.placed), velocity: u.velocity }])),
        velocityReadout: { x: x1, y: y1, velocity: cursorVel },
      });
      if (touched.length > 0) {
        // Audition the chord at the note nearest to the pointer head.
        touched.sort((a, b) => Math.abs(a.sx - x1) - Math.abs(b.sx - x1));
        const anchorTick = touched[0].placed.startTick;
        const voices = touched
          .filter((t) => Math.abs(t.placed.startTick - anchorTick) <= CHORD_TOLERANCE_TICKS)
          .map((t) => ({ pitch: t.placed.note.pitch, velocity: t.velocity }));
        auditionRateLimited(voices);
      }
    };

    sweep(startX, startY, startX, startY);

    const move = (x: number, y: number) => {
      sweep(prevX, prevY, x, y);
      prevX = x;
      prevY = y;
    };

    return {
      gatedAudition: true,
      move,
      end: () => {
        if (updates.size === 0) return;
        const velMap = new Map([...updates].map(([id, u]) => [id, u.velocity]));
        const notes = [...updates.values()].map((u) => u.placed);
        void noteEditor.setVelocities(velMap, notes);
      },
    };
  };

  const beginMarquee = (startX: number, startY: number, additive: boolean): Gesture => {
    const before = additive ? [...snapshot.selectedNoteIds] : [];
    if (!additive) noteEditor.select([]);
    let changed = false;
    const move = (x: number, y: number) => {
      setDraft({ marquee: { x1: startX, y1: startY, x2: x, y2: y } });
      const view = currentView();
      const [left, right] = [Math.min(startX, x), Math.max(startX, x)];
      const [top, bottom] = [Math.min(startY, y), Math.max(startY, y)];
      const inside = content().notes.filter((p) => {
        const box = noteBox(view, shapeOf(p));
        return box.x < right && box.x + box.w > left && box.y < bottom && box.y + box.h > top;
      });
      const next = new Set([...before, ...inside.map((p) => p.note.id)]);
      const { selectedNoteIds } = controller.getSnapshot();
      if (next.size !== selectedNoteIds.size || [...next].some((id) => !selectedNoteIds.has(id))) {
        changed = true;
        noteEditor.select(next);
      }
    };
    return {
      move,
      end: (moved, timeMs) => {
        if (!moved || !changed) return;
        const selected = noteEditor.selected();
        if (selected.length > 0) auditionChord(chordFromSelection(selected), timeMs, { gateMs: AUDITION_GATE_MS });
      },
    };
  };

  const beginDrag = (hit: RollHit, x: number, y: number, e: React.PointerEvent, deleteOnClick: boolean): Gesture => {
    const nothing: Gesture = { move: () => undefined, end: () => undefined };
    if (hit.kind === "key") {
      releaseAudition(e.timeStamp);
      let playing = hit.pitch;
      pianoKeyActiveRef.current = true;
      noteInput.noteOn(POINTER, playing, AUDITION_VELOCITY, e.timeStamp, track.id);
      const move = (_x: number, py: number) => {
        const pitch = yToPitch(currentView(), py);
        if (pitch === playing) return;
        playing = pitch;
        noteInput.noteOn(POINTER, pitch, AUDITION_VELOCITY, performance.now(), track.id);
      };
      return { move, end: () => undefined };
    }
    if (hit.kind === "empty") {
      releaseAudition(e.timeStamp);
      return beginMarquee(x, y, e.shiftKey);
    }
    const { placed } = hit;
    if (!placed) return nothing;

    const { selectedNoteIds, role } = controller.getSnapshot();
    const wasSelected = selectedNoteIds.has(placed.note.id);
    if (e.shiftKey && wasSelected) {
      releaseAudition(e.timeStamp);
      noteEditor.select([...selectedNoteIds].filter((id) => id !== placed.note.id));
      return nothing;
    }
    if (!wasSelected) noteEditor.select([...(e.shiftKey ? selectedNoteIds : []), placed.note.id]);
    const notes = noteEditor.selected();
    if (hit.kind === "velocity") {
      releaseAudition(e.timeStamp);
      return role === "editor" ? beginVelocity(placed, notes) : nothing;
    }
    if (deleteOnClick) releaseAudition(e.timeStamp);
    else auditionChord(chordAt(notes, placed.startTick), e.timeStamp);
    if (role !== "editor") {
      return {
        move: () => undefined,
        end: (moved) => {
          if (!moved && wasSelected && !e.shiftKey) noteEditor.select([placed.note.id]);
        },
      };
    }
    const gesture =
      hit.part === "end" ? beginResize(placed, notes, x) : beginMove(placed, notes, x, y, e.altKey);
    return {
      move: gesture.move,
      end: (moved, timeMs) => {
        if (moved) gesture.end(true, timeMs);
        else if (deleteOnClick) void noteEditor.delete([placed]);
        else if (wasSelected && !e.shiftKey) noteEditor.select([placed.note.id]);
      },
    };
  };

  const finishDrag = (e: React.PointerEvent, commit: boolean) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    dragRef.current = null;
    if (pianoKeyActiveRef.current) {
      pianoKeyActiveRef.current = false;
      noteInput.noteOff(POINTER, e.timeStamp);
    }
    if (commit && drag.gatedAudition) flushAudition();
    else releaseAudition(e.timeStamp);
    if (commit) drag.end(drag.moved, e.timeStamp);
    draftRef.current = EMPTY_ROLL_DRAFT;
  };

  const transposeAndAudition = (semitones: number, timeMs: number) => {
    const targets = noteEditor.targets();
    if (targets.length === 0) return;
    const by = clampShift(targets, range(), 0, semitones);
    void noteEditor.transpose(semitones);
    if (by.semitones === 0) return;
    auditionChord(chordFromSelection(targets), timeMs, { semitones: by.semitones, gateMs: AUDITION_GATE_MS });
  };

  const isEditor = snapshot.role === "editor";
  const canChange = isEditor && noteEditor.targets().length > 0;
  return (
    <div className="daw-notes">
      <div className="daw-notes__tools" style={{ width: snapshot.headerWidthPx - KEYS_W_PX }}>
        <div className="daw-notes__tool">
          <span>{`Quantize to ${snapshot.snapGrid === "off" ? DEFAULT_GRID_LABEL : snapshot.snapGrid}`}</span>
          <Button
            size="lg"
            className="daw-notes__quantize"
            tip="Quantize (Q)"
            aria-label="Quantize"
            disabled={!canChange}
            onClick={() => void noteEditor.quantize()}
          >
            Quantize <kbd>Q</kbd>
          </Button>
        </div>
        <div className="daw-notes__tool">
          <span>Strength</span>
          <Slider
            label="Quantize strength"
            min={0}
            max={100}
            step={5}
            defaultValue={100}
            value={snapshot.quantizeStrengthPct}
            onCommit={(percent) => noteEditor.setQuantizeStrength(percent)}
            formatValue={formatPercent}
            showValue
          />
        </div>
        <div className="daw-notes__tool">
          <span>Transpose</span>
          <ButtonGroup label="Transpose" size="lg" className="daw-notes__transpose">
            {([[-12, "−12"], [-1, "−1"], [1, "+1"], [12, "+12"]] as const).map(([semitones, label]) => (
              <Button
                key={semitones}
                size="lg"
                tip={`Transpose ${label}`}
                aria-label={`Transpose ${label}`}
                disabled={!canChange}
                onClick={(e) => transposeAndAudition(semitones, e.timeStamp)}
              >
                {label}
              </Button>
            ))}
          </ButtonGroup>
        </div>
        <TrackGrooveTool controller={controller} snapshot={snapshot} track={track} />
      </div>
      <canvas
        ref={canvasRef}
        className="daw-notes__canvas"
        data-testid="piano-roll"
        role="img"
        aria-label="Piano roll"
        onContextMenu={(e) => {
          e.preventDefault();
          if (dragRef.current) return;
          const hit = hitAt(...localPoint(e));
          if (hit.kind === "note" && !snapshot.selectedNoteIds.has(hit.placed.note.id)) {
            noteEditor.select([hit.placed.note.id]);
          }
          openMenu(e, noteMenuItems(controller, controller.getSnapshot()));
        }}
        onDoubleClick={(e) => {
          if (!isEditor || latest.current.snapshot.drawMode || isSnapBypassed(e)) return;
          const hit = hitAt(...localPoint(e));
          if (hit.kind === "empty") void noteEditor.addNote(track.id, hit.tick, hit.pitch);
          else if (hit.kind === "note") void noteEditor.delete([hit.placed]);
        }}
        onPointerDown={(e) => {
          if (e.button !== 0 || isMacContextClick(e) || dragRef.current) return;
          const [x, y] = localPoint(e);
          const hit = hitAt(x, y);
          const drawMode = latest.current.snapshot.drawMode && isEditor;
          if (drawMode && hit.kind !== "key") {
            let gesture: Gesture | null = null;
            if (hit.kind === "empty") {
              gesture = beginPaintNotes(hit, x, y);
            } else if (hit.kind === "note") {
              gesture = beginEraseNotes(hit.placed, x, y);
            } else if (hit.kind === "velocity" && x >= KEYS_W_PX) {
              gesture = beginVelocityDraw(x, y);
            }
            if (gesture) {
              dragRef.current = {
                pointerId: e.pointerId,
                startX: x,
                startY: y,
                moved: false,
                ...gesture,
              };
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                // The pointer is already gone; `pointerup` still comes.
              }
            }
            return;
          }
          const cmd = isSnapBypassed(e);
          if (cmd && hit.kind === "empty") {
            if (!isEditor) return;
            void noteEditor.addNote(track.id, hit.tick, hit.pitch);
            auditionVoices([{ pitch: hit.pitch, velocity: AUDITION_VELOCITY }], e.timeStamp, AUDITION_GATE_MS);
            return;
          }
          // Cmd+Click on an existing note deletes on pointer release only if it did not become a drag (BEN-83 / BEN-91).
          const deleteOnClick = isEditor && cmd && hit.kind === "note" && !e.altKey && !e.shiftKey;
          const gesture = beginDrag(hit, x, y, e, deleteOnClick);
          dragRef.current = { pointerId: e.pointerId, startX: x, startY: y, moved: false, ...gesture };
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // The pointer is already gone; `pointerup` still comes.
          }
        }}
        onPointerMove={(e) => {
          const [x, y] = localPoint(e);
          lastPointerRef.current = [x, y];
          const view = currentView();
          if (x >= KEYS_W_PX && y < view.notesH) {
            const sample = Math.max(0, Math.round(crdt.tickToSample(xToTick(view, x))));
            const pitch = yToPitch(view, y);
            controller.setLocalCursor({
              track_id: latest.current.track.id,
              sample,
              surface: "piano_roll",
              pitch,
            });
          } else {
            controller.clearLocalCursor("piano_roll");
          }
          const drag = dragRef.current;
          if (!drag) {
            const drawMode = latest.current.snapshot.drawMode && isEditor;
            e.currentTarget.style.cursor = cursorFor(hitAt(x, y), isEditor, drawMode, x >= KEYS_W_PX);
            return;
          }
          if (e.pointerId !== drag.pointerId) return;
          drag.moved ||= Math.hypot(x - drag.startX, y - drag.startY) >= DRAG_THRESHOLD_PX;
          if (drag.moved) drag.move(x, y, { bypassSnap: isSnapBypassed(e) });
        }}
        onPointerLeave={() => {
          lastPointerRef.current = null;
          controller.clearLocalCursor("piano_roll");
        }}
        onPointerUp={(e) => finishDrag(e, true)}
        onPointerCancel={(e) => finishDrag(e, false)}
        onLostPointerCapture={(e) => finishDrag(e, false)}
      />
    </div>
  );
};

function cursorFor(hit: RollHit, isEditor: boolean, drawMode: boolean, inVelocityLane: boolean): string {
  if (hit.kind === "key") return "pointer";
  if (!isEditor) return "default";
  if (drawMode) {
    if (hit.kind === "velocity") return inVelocityLane ? PENCIL_CURSOR : "default";
    return PENCIL_CURSOR;
  }
  if (hit.kind === "note") return hit.part === "end" ? "ew-resize" : "grab";
  return hit.kind === "velocity" && hit.placed ? "ns-resize" : "default";
}
