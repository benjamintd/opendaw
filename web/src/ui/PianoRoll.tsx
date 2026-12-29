/** The `Notes` tab: edits the notes of the selected instrument track (ADR 0009 §2.6). */

import React, { useEffect, useRef } from "react";
import { PPQ, type EntityId, type TelemetryView, type TrackDto } from "../contracts";
import type { DawController, DawUiSnapshot } from "../state/dawStore";
import { clampShift, isDrumTrack, pitchRangeOf, trackNotes, type PlacedNote } from "../state/notes";
import { useContextMenu } from "./ContextMenu";
import { noteMenuItems } from "./menus";
import { formatPercent } from "./meters";
import { EMPTY_ROLL_DRAFT, drawPianoRoll, type RollDraft } from "./pianoRollRenderer";
import {
  KEYS_W_PX,
  createRollView,
  hitRoll,
  noteBox,
  scrollYFor,
  shapeOf,
  xToTick,
  yToPitch,
  yToVelocity,
  type RollHit,
  type RollView,
} from "./pianoRollView";
import { wheelTimeline, type TimelineLink } from "./timelineLink";

const DRAG_THRESHOLD_PX = 3;
/** Key under which clicked keys and notes sound. */
const POINTER = "pointer";
const AUDITION_VELOCITY = 100;
const DEFAULT_CENTER_PITCH = 62;

interface RollDrag {
  pointerId: number;
  startX: number;
  startY: number;
  moved: boolean;
  move(x: number, y: number): void;
  end(moved: boolean): void;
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

  const content = () => trackNotes(crdt.getSongState(), latest.current.track.id, crdt);
  const range = () => pitchRangeOf(crdt.getSongState(), latest.current.track.id);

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
    return () => noteInput.noteOff(POINTER, performance.now());
  }, [track.id, noteInput]);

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
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawPianoRoll(ctx, {
        view,
        song: snap.song,
        colorRgb: trk.color_rgb,
        isDrums: isDrumTrack(snap.song, trk.id),
        content: content(),
        selected: snap.selectedNoteIds,
        draft: draftRef.current,
        live: snap.liveTakeTrackId === trk.id ? noteInput.liveNotes() : [],
        heldPitches: noteInput.heldPitches(trk.id),
        playheadTick: crdt.sampleToTick(Math.max(0, telemetry.transportSample)),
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

  /** Lets a pitch be heard, unless that would add it to a take. */
  const audition = (pitch: number, velocity: number, timeMs: number) => {
    if (controller.getSnapshot().recordingPhase === "idle") noteInput.noteOn(POINTER, pitch, velocity, timeMs, track.id);
  };

  const setDraft = (partial: Partial<RollDraft>) => {
    draftRef.current = { ...EMPTY_ROLL_DRAFT, ...partial };
  };

  type Gesture = Pick<RollDrag, "move" | "end">;

  const beginMove = (grabbed: PlacedNote, notes: PlacedNote[], startX: number, startY: number, copying: boolean): Gesture => {
    let by = { ticks: 0, semitones: 0 };
    const [grabTick, grabPitch] = [xToTick(currentView(), startX), yToPitch(currentView(), startY)];
    const move = (x: number, y: number) => {
      const view = currentView();
      const ticks = controller.snapTick(grabbed.startTick + xToTick(view, x) - grabTick) - grabbed.startTick;
      // A small vertical wobble must not leave the grid because of an unquantized note.
      const sideways = Math.abs(x - startX) < DRAG_THRESHOLD_PX;
      const next = clampShift(notes, range(), sideways ? 0 : ticks, yToPitch(view, y) - grabPitch);
      if (next.semitones !== by.semitones) {
        audition(grabbed.note.pitch + next.semitones, grabbed.note.velocity, performance.now());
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
    const move = (x: number) => {
      const end = controller.snapTick(grabbed.endTick + xToTick(currentView(), x) - grabTick);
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
    let velocities = new Map<EntityId, number>();
    const move = (_x: number, y: number) => {
      const by = yToVelocity(currentView(), y) - grabbed.note.velocity;
      velocities = new Map(notes.map((p) => [p.note.id, Math.max(1, Math.min(127, p.note.velocity + by))]));
      setDraft({
        shapes: new Map(notes.map((p) => [p.note.id, { ...shapeOf(p), velocity: velocities.get(p.note.id)! }])),
      });
    };
    return { move, end: (moved) => void (moved && noteEditor.setVelocities(velocities, notes)) };
  };

  const beginMarquee = (startX: number, startY: number, additive: boolean): Gesture => {
    const before = additive ? [...snapshot.selectedNoteIds] : [];
    if (!additive) noteEditor.select([]);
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
      if (next.size !== selectedNoteIds.size || [...next].some((id) => !selectedNoteIds.has(id))) noteEditor.select(next);
    };
    return { move, end: () => undefined };
  };

  const beginDrag = (hit: RollHit, x: number, y: number, e: React.PointerEvent): Gesture => {
    const nothing: Gesture = { move: () => undefined, end: () => undefined };
    if (hit.kind === "key") {
      let playing = hit.pitch;
      noteInput.noteOn(POINTER, playing, AUDITION_VELOCITY, e.timeStamp, track.id);
      const move = (_x: number, py: number) => {
        const pitch = yToPitch(currentView(), py);
        if (pitch === playing) return;
        playing = pitch;
        noteInput.noteOn(POINTER, pitch, AUDITION_VELOCITY, performance.now(), track.id);
      };
      return { move, end: () => undefined };
    }
    if (hit.kind === "empty") return beginMarquee(x, y, e.shiftKey);
    const { placed } = hit;
    if (!placed) return nothing;

    const { selectedNoteIds, role } = controller.getSnapshot();
    const wasSelected = selectedNoteIds.has(placed.note.id);
    if (e.shiftKey && wasSelected) {
      noteEditor.select([...selectedNoteIds].filter((id) => id !== placed.note.id));
      return nothing;
    }
    if (!wasSelected) noteEditor.select([...(e.shiftKey ? selectedNoteIds : []), placed.note.id]);
    if (role !== "editor") return nothing;
    const notes = noteEditor.selected();
    if (hit.kind === "velocity") return beginVelocity(placed, notes);
    audition(placed.note.pitch, placed.note.velocity, e.timeStamp);
    const gesture =
      hit.part === "end" ? beginResize(placed, notes, x) : beginMove(placed, notes, x, y, e.altKey);
    return {
      move: gesture.move,
      end: (moved) => {
        if (moved) gesture.end(true);
        else if (wasSelected && !e.shiftKey) noteEditor.select([placed.note.id]);
      },
    };
  };

  const finishDrag = (e: React.PointerEvent, commit: boolean) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    dragRef.current = null;
    noteInput.noteOff(POINTER, e.timeStamp);
    if (commit) drag.end(drag.moved);
    draftRef.current = EMPTY_ROLL_DRAFT;
  };

  const isEditor = snapshot.role === "editor";
  const canChange = isEditor && noteEditor.targets().length > 0;
  return (
    <div className="daw-notes">
      <div className="daw-notes__tools" style={{ width: snapshot.headerWidthPx - KEYS_W_PX }}>
        <button
          type="button"
          className="daw-btn"
          data-tip="Quantize (Q)"
          disabled={!canChange}
          onClick={() => void noteEditor.quantize()}
        >
          Quantize
        </button>
        <label className="daw-row" data-tip="Quantize strength">
          <input
            type="range"
            min={0}
            max={100}
            step={5}
            aria-label="Quantize strength"
            value={snapshot.quantizeStrengthPct}
            onChange={(e) => noteEditor.setQuantizeStrength(Number(e.target.value))}
          />
          <span className="daw-mono daw-readout-percent">{formatPercent(snapshot.quantizeStrengthPct)}</span>
        </label>
        <div className="daw-group" role="group" aria-label="Transpose">
          {([[-12, "−12"], [-1, "−1"], [1, "+1"], [12, "+12"]] as const).map(([semitones, label]) => (
            <button
              key={semitones}
              type="button"
              className="daw-btn daw-btn--sm daw-mono"
              data-tip={`Transpose ${label}`}
              aria-label={`Transpose ${label}`}
              disabled={!canChange}
              onClick={() => void noteEditor.transpose(semitones)}
            >
              {label}
            </button>
          ))}
        </div>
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
          if (!isEditor) return;
          const hit = hitAt(...localPoint(e));
          if (hit.kind === "empty") void noteEditor.addNote(track.id, hit.tick, hit.pitch);
          else if (hit.kind === "note") void noteEditor.delete([hit.placed]);
        }}
        onPointerDown={(e) => {
          // On a Mac, Ctrl+click is a right click.
          if (e.button !== 0 || e.ctrlKey || dragRef.current) return;
          const [x, y] = localPoint(e);
          const gesture = beginDrag(hitAt(x, y), x, y, e);
          dragRef.current = { pointerId: e.pointerId, startX: x, startY: y, moved: false, ...gesture };
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // The pointer is already gone; `pointerup` still comes.
          }
        }}
        onPointerMove={(e) => {
          const [x, y] = localPoint(e);
          const drag = dragRef.current;
          if (!drag) {
            e.currentTarget.style.cursor = cursorFor(hitAt(x, y), isEditor);
            return;
          }
          if (e.pointerId !== drag.pointerId) return;
          drag.moved ||= Math.hypot(x - drag.startX, y - drag.startY) >= DRAG_THRESHOLD_PX;
          if (drag.moved) drag.move(x, y);
        }}
        onPointerUp={(e) => finishDrag(e, true)}
        onPointerCancel={(e) => finishDrag(e, false)}
        onLostPointerCapture={(e) => finishDrag(e, false)}
      />
    </div>
  );
};

function cursorFor(hit: RollHit, isEditor: boolean): string {
  if (hit.kind === "key") return "pointer";
  if (!isEditor) return "default";
  if (hit.kind === "note") return hit.part === "end" ? "ew-resize" : "grab";
  return hit.kind === "velocity" && hit.placed ? "ns-resize" : "default";
}
