import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PPQ } from "../contracts";
import { trackNotes } from "../state/notes";
import { TEST_SESSION, createHarness } from "../state/testHarness";
import { canvasCalls } from "../../vitest.setup";
import { PENCIL_CURSOR } from "./drawMode";
import { DawApp } from "./DawApp";
import { KEYS_W_PX, createRollView, noteBox, pitchToY, scrollYFor, tickToX, velocityToY } from "./pianoRollView";

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

const nextFrame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0))));

async function openRoll(kind: "synth" | "drums" = "synth") {
  const h = createHarness();
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await vi.waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  await act(() => h.controller.addTrack(kind));
  act(() => {
    h.controller.setSnapGrid("1/16");
    h.controller.showDockTab("notes");
  });
  await nextFrame();
  const canvas = screen.getByTestId("piano-roll") as HTMLCanvasElement;
  const trackId = h.controller.getSnapshot().selectedTrackId!;
  const range = kind === "drums" ? { low: 36, high: 51 } : { low: 0, high: 127 };
  const at = (y: number) =>
    createRollView(
      { widthPx: 800, heightPx: 300 },
      { x: 0, y },
      h.controller.getSnapshot().zoomPxPerBeat / PPQ,
      range,
    );
  // The roll opens on the middle of the keyboard, and stays there.
  const view = () => at(scrollYFor(at(0), 62));
  const point = (tick: number, pitch: number): [number, number] => [
    tickToX(view(), tick) + 2,
    pitchToY(view(), pitch) + view().rowH / 2,
  ];
  const shape = () =>
    trackNotes(h.crdt.getSongState(), trackId, h.crdt)
      .notes.map((n) => [n.startTick, n.note.length_ticks, n.note.pitch, n.note.velocity])
      .sort((a, b) => a[0] - b[0]);
  const drag = (from: [number, number], to: [number, number], init: object = {}) => {
    fireEvent.pointerDown(canvas, { pointerId: 1, button: 0, clientX: from[0], clientY: from[1], ...init });
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: to[0], clientY: to[1] });
    fireEvent.pointerUp(canvas, { pointerId: 1, clientX: to[0], clientY: to[1] });
  };
  const doubleClick = ([clientX, clientY]: [number, number]) => fireEvent.doubleClick(canvas, { clientX, clientY });
  const played = () => h.audio.commands.flatMap((c) => (c.kind === "live_note" ? [[c.pitch, c.velocity]] : []));
  return { ...h, canvas, trackId, view, point, shape, drag, doubleClick, played };
}

describe("piano roll", () => {
  it("adds with a double click, and moves, copies and stretches by dragging", async () => {
    const r = await openRoll();
    r.doubleClick(r.point(0, 60));
    expect(r.shape()).toEqual([[0, 240, 60, 100]]);
    r.drag(r.point(0, 60), r.point(PPQ, 64));
    expect(r.shape()).toEqual([[PPQ, 240, 64, 100]]);
    r.drag(r.point(PPQ, 64), r.point(2 * PPQ, 62), { altKey: true });
    expect(r.shape()).toEqual([[PPQ, 240, 64, 100], [2 * PPQ, 240, 62, 100]]);

    const box = noteBox(r.view(), { startTick: PPQ, endTick: PPQ + 240, pitch: 64, velocity: 100 });
    const y = box.y + box.h / 2;
    r.drag([box.x + box.w - 1, y], [tickToX(r.view(), 2 * PPQ) - 1, y]);
    expect(r.shape()[0]).toEqual([PPQ, PPQ, 64, 100]);
    // Moved notes are heard, and end with the drag.
    expect(r.played().filter(([, velocity]) => velocity > 0).length).toBeGreaterThan(2);
    expect(r.played().at(-1)![1]).toBe(0);

    r.doubleClick(r.point(PPQ, 64));
    expect(r.shape()).toHaveLength(1);
  });

  it("selects with a marquee and deletes only notes", async () => {
    const r = await openRoll();
    for (const pitch of [58, 60, 66]) r.doubleClick(r.point(0, pitch));
    r.drag([tickToX(r.view(), 960), pitchToY(r.view(), 61)], [KEYS_W_PX + 1, pitchToY(r.view(), 57)]);
    expect(r.controller.getSnapshot().selectedNoteIds.size).toBe(2);
    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp" });
    expect(r.shape().map((n) => n[2]).sort()).toEqual([59, 61, 66]);
    fireEvent.keyDown(window, { key: "Backspace", code: "Backspace" });
    expect(r.shape().map((n) => n[2])).toEqual([66]);
    expect(trackNotes(r.crdt.getSongState(), r.trackId, r.crdt).clips).toHaveLength(1);
  });

  it("changes the velocity in the lane below", async () => {
    const r = await openRoll();
    r.doubleClick(r.point(480, 60));
    const x = tickToX(r.view(), 480);
    r.drag([x, velocityToY(r.view(), 100)], [x, velocityToY(r.view(), 40)]);
    expect(r.shape()[0][3]).toBeGreaterThanOrEqual(38);
    expect(r.shape()[0][3]).toBeLessThanOrEqual(42);
  });

  it("names the pads and plays them from the left edge", async () => {
    const r = await openRoll("drums");
    await nextFrame();
    const labels = canvasCalls(r.canvas).filter((c) => c.op === "fillText").map((c) => c.args[0]);
    expect(labels).toEqual(expect.arrayContaining(["Kick", "Snare", "Closed hat", "Velocity"]));
    const y = pitchToY(r.view(), 38) + 3;
    fireEvent.pointerDown(r.canvas, { pointerId: 1, button: 0, clientX: 10, clientY: y });
    fireEvent.pointerUp(r.canvas, { pointerId: 1, clientX: 10, clientY: y });
    expect(r.played()).toEqual([[38, 100], [38, 0]]);
  });

  it("plays the computer keys, except while typing", async () => {
    const r = await openRoll();
    fireEvent.keyDown(window, { key: "K", code: "KeyK", shiftKey: true });
    fireEvent.keyDown(window, { key: "q", code: "KeyA" }); // AZERTY
    fireEvent.keyUp(window, { key: "q", code: "KeyA" });
    expect(r.played()).toEqual([[60, 100], [60, 0]]);
    const input = document.body.appendChild(document.createElement("input"));
    fireEvent.keyDown(input, { key: "a", code: "KeyA" });
    expect(r.played()).toHaveLength(2);
    input.remove();
    fireEvent.keyDown(window, { key: "s", code: "KeyS" });
    fireEvent.blur(window);
    expect(r.played().at(-1)).toEqual([62, 0]);
  });

  it("adds and auditions a note on Cmd+Click without starting a marquee, and ignores Cmd+dblclick", async () => {
    const r = await openRoll();
    vi.useFakeTimers();

    const p0 = r.point(0, 60);
    const p1 = r.point(PPQ, 64);
    fireEvent.pointerDown(r.canvas, { pointerId: 1, button: 0, clientX: p0[0], clientY: p0[1], metaKey: true });
    // Moving while still down must NOT start a marquee selection.
    fireEvent.pointerMove(r.canvas, { pointerId: 1, clientX: p1[0], clientY: p1[1], metaKey: true });
    fireEvent.pointerUp(r.canvas, { pointerId: 1, clientX: p1[0], clientY: p1[1], metaKey: true });

    expect(r.shape()).toEqual([[0, 240, 60, 100]]);
    expect(r.played()).toEqual([[60, 100]]);

    // Auto-releases cleanly after the short audition gate.
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(r.played()).toEqual([[60, 100], [60, 0]]);
    expect(r.controller.noteInput.heldPitches(r.trackId).size).toBe(0);

    // Rapid Cmd+Click triggering a double-click event must not double-fire.
    fireEvent.doubleClick(r.canvas, { clientX: p0[0], clientY: p0[1], metaKey: true });
    expect(r.shape()).toEqual([[0, 240, 60, 100]]);
  });

  it("deletes an existing note on Cmd+Click (without dragging past threshold), and ignores viewers", async () => {
    const r = await openRoll();
    r.doubleClick(r.point(0, 60));
    r.doubleClick(r.point(PPQ, 64));
    expect(r.shape()).toHaveLength(2);

    const p = r.point(0, 60);
    // Tiny pointer jitter (< 3 px) still counts as a click and deletes on pointer release.
    fireEvent.pointerDown(r.canvas, { pointerId: 1, button: 0, clientX: p[0], clientY: p[1], metaKey: true });
    expect(r.shape()).toHaveLength(2); // Does not delete before pointer release.
    fireEvent.pointerMove(r.canvas, { pointerId: 1, clientX: p[0] + 1, clientY: p[1], metaKey: true });
    fireEvent.pointerUp(r.canvas, { pointerId: 1, clientX: p[0] + 1, clientY: p[1], metaKey: true });

    expect(r.shape()).toEqual([[PPQ, 240, 64, 100]]);

    // Read-only viewer cannot add or delete with Cmd+Click.
    const songWithNote = r.crdt.getSongState();
    cleanup();
    const viewer = createHarness({ song: songWithNote, sync: { role: "viewer" } });
    render(<DawApp controller={viewer.controller} session={TEST_SESSION} />);
    await vi.waitFor(() => expect(viewer.controller.getSnapshot().booted).toBe(true));
    act(() => {
      viewer.controller.selectTrack(r.trackId);
      viewer.controller.setSnapGrid("1/16");
      viewer.controller.showDockTab("notes");
    });
    await nextFrame();
    const viewerCanvas = screen.getByTestId("piano-roll") as HTMLCanvasElement;
    const p2 = r.point(PPQ, 64);
    fireEvent.pointerDown(viewerCanvas, { pointerId: 2, button: 0, clientX: p2[0], clientY: p2[1], metaKey: true });
    fireEvent.pointerUp(viewerCanvas, { pointerId: 2, clientX: p2[0], clientY: p2[1], metaKey: true });
    fireEvent.pointerDown(viewerCanvas, { pointerId: 3, button: 0, clientX: p[0], clientY: p[1], metaKey: true });
    fireEvent.pointerUp(viewerCanvas, { pointerId: 3, clientX: p[0], clientY: p[1], metaKey: true });
    expect(
      trackNotes(viewer.crdt.getSongState(), r.trackId, viewer.crdt).notes.map((n) => [
        n.startTick,
        n.note.length_ticks,
        n.note.pitch,
        n.note.velocity,
      ]),
    ).toEqual([[PPQ, 240, 64, 100]]);
  });

  it("moves notes off-grid with Cmd held, toggles Cmd mid-drag, clamps to clip bounds, and undoes in one step", async () => {
    const r = await openRoll();
    act(() => r.controller.setSnapGrid("1/4"));
    r.doubleClick(r.point(0, 60));
    expect(r.shape()).toEqual([[0, PPQ, 60, 100]]);

    // Hold Cmd from start: 17 px @ 20 ticks/px = 340 ticks (off 1/4 and 1/16 grid), never deletes.
    const from = r.point(0, 60);
    const batchesBefore = r.sync.appliedBatches.length;
    fireEvent.pointerDown(r.canvas, { pointerId: 1, button: 0, clientX: from[0], clientY: from[1], metaKey: true });
    fireEvent.pointerMove(r.canvas, { pointerId: 1, clientX: from[0] + 17, clientY: from[1], metaKey: true });
    fireEvent.pointerUp(r.canvas, { pointerId: 1, clientX: from[0] + 17, clientY: from[1], metaKey: true });

    expect(r.shape()).toEqual([[340, PPQ, 60, 100]]);
    expect(r.sync.appliedBatches).toHaveLength(batchesBefore + 1);
    await r.controller.undo();
    expect(r.shape()).toEqual([[0, PPQ, 60, 100]]);

    // Press Cmd mid-drag -> frees; release Cmd -> snaps; press Cmd again -> frees again.
    const beforeMid = r.sync.appliedBatches.length;
    fireEvent.pointerDown(r.canvas, { pointerId: 2, button: 0, clientX: from[0], clientY: from[1] });
    fireEvent.pointerMove(r.canvas, { pointerId: 2, clientX: from[0] + 17, clientY: from[1], metaKey: true });
    fireEvent.pointerMove(r.canvas, { pointerId: 2, clientX: from[0] + 55, clientY: from[1], metaKey: false });
    fireEvent.pointerMove(r.canvas, { pointerId: 2, clientX: from[0] + 55, clientY: from[1], metaKey: true });
    fireEvent.pointerUp(r.canvas, { pointerId: 2, clientX: from[0] + 55, clientY: from[1], metaKey: true });
    expect(r.shape()).toEqual([[1100, PPQ, 60, 100]]);
    expect(r.sync.appliedBatches).toHaveLength(beforeMid + 1);
    await r.controller.undo();
    expect(r.shape()).toEqual([[0, PPQ, 60, 100]]);

    // Releasing Cmd mid-drag snaps back to the 1/4 grid (55 px = 1100 ticks -> snaps to 960).
    fireEvent.pointerDown(r.canvas, { pointerId: 3, button: 0, clientX: from[0], clientY: from[1], metaKey: true });
    fireEvent.pointerMove(r.canvas, { pointerId: 3, clientX: from[0] + 55, clientY: from[1], metaKey: true });
    fireEvent.pointerMove(r.canvas, { pointerId: 3, clientX: from[0] + 55, clientY: from[1], metaKey: false });
    fireEvent.pointerUp(r.canvas, { pointerId: 3, clientX: from[0] + 55, clientY: from[1], metaKey: false });
    expect(r.shape()).toEqual([[PPQ, PPQ, 60, 100]]);

    // Clamped to legal clip bounds [0, 3839] when dragged past left or right edge with Cmd held.
    const atBeat2 = r.point(PPQ, 60);
    fireEvent.pointerDown(r.canvas, { pointerId: 4, button: 0, clientX: atBeat2[0], clientY: atBeat2[1], metaKey: true });
    fireEvent.pointerMove(r.canvas, { pointerId: 4, clientX: KEYS_W_PX, clientY: atBeat2[1], metaKey: true });
    fireEvent.pointerUp(r.canvas, { pointerId: 4, clientX: KEYS_W_PX, clientY: atBeat2[1], metaKey: true });
    expect(r.shape()).toEqual([[0, PPQ, 60, 100]]);

    fireEvent.pointerDown(r.canvas, { pointerId: 5, button: 0, clientX: from[0], clientY: from[1], metaKey: true });
    fireEvent.pointerMove(r.canvas, { pointerId: 5, clientX: tickToX(r.view(), 5000), clientY: from[1], metaKey: true });
    fireEvent.pointerUp(r.canvas, { pointerId: 5, clientX: tickToX(r.view(), 5000), clientY: from[1], metaKey: true });
    expect(r.shape()).toEqual([[3839, PPQ, 60, 100]]);
  });

  it("never deletes a note once Cmd+Drag passes the threshold, even if returned to start", async () => {
    const r = await openRoll();
    r.doubleClick(r.point(0, 60));
    const from = r.point(0, 60);
    const batchesBefore = r.sync.appliedBatches.length;

    fireEvent.pointerDown(r.canvas, { pointerId: 1, button: 0, clientX: from[0], clientY: from[1], metaKey: true });
    fireEvent.pointerMove(r.canvas, { pointerId: 1, clientX: from[0] + 20, clientY: from[1], metaKey: true });
    fireEvent.pointerMove(r.canvas, { pointerId: 1, clientX: from[0], clientY: from[1], metaKey: true });
    fireEvent.pointerUp(r.canvas, { pointerId: 1, clientX: from[0], clientY: from[1], metaKey: true });

    expect(r.shape()).toEqual([[0, 240, 60, 100]]);
    expect(r.sync.appliedBatches).toHaveLength(batchesBefore);
  });

  it("resizes notes off-grid with Cmd held, toggles mid-drag, clamps min length, and undoes in one step", async () => {
    const r = await openRoll();
    act(() => r.controller.setSnapGrid("1/4"));
    r.doubleClick(r.point(PPQ, 60));
    expect(r.shape()).toEqual([[PPQ, PPQ, 60, 100]]);

    const box = noteBox(r.view(), { startTick: PPQ, endTick: 2 * PPQ, pitch: 60, velocity: 100 });
    const startX = box.x + box.w - 1;
    const y = box.y + box.h / 2;
    const batchesBefore = r.sync.appliedBatches.length;

    // Start without Cmd, press Cmd mid-drag -> +19 px = +380 ticks (length 960 + 380 = 1340).
    fireEvent.pointerDown(r.canvas, { pointerId: 1, button: 0, clientX: startX, clientY: y });
    fireEvent.pointerMove(r.canvas, { pointerId: 1, clientX: startX + 19, clientY: y, metaKey: false });
    fireEvent.pointerMove(r.canvas, { pointerId: 1, clientX: startX + 19, clientY: y, metaKey: true });
    fireEvent.pointerUp(r.canvas, { pointerId: 1, clientX: startX + 19, clientY: y, metaKey: true });

    expect(r.shape()).toEqual([[PPQ, PPQ + 380, 60, 100]]);
    expect(r.sync.appliedBatches).toHaveLength(batchesBefore + 1);
    await r.controller.undo();
    expect(r.shape()).toEqual([[PPQ, PPQ, 60, 100]]);

    // Resizing past the note start with Cmd held clamps length to 1 tick.
    fireEvent.pointerDown(r.canvas, { pointerId: 2, button: 0, clientX: startX, clientY: y, metaKey: true });
    fireEvent.pointerMove(r.canvas, { pointerId: 2, clientX: KEYS_W_PX, clientY: y, metaKey: true });
    fireEvent.pointerUp(r.canvas, { pointerId: 2, clientX: KEYS_W_PX, clientY: y, metaKey: true });
    expect(r.shape()).toEqual([[PPQ, 1, 60, 100]]);
  });

  it("copies notes off-grid on Alt+Cmd+Drag in one undo step and keeps Ctrl+Drag and arrow nudging working", async () => {
    const r = await openRoll();
    act(() => r.controller.setSnapGrid("1/4"));
    r.doubleClick(r.point(0, 60));

    // Alt+Cmd+Drag copies off-grid without deleting the original.
    const from = r.point(0, 60);
    const batchesBefore = r.sync.appliedBatches.length;
    fireEvent.pointerDown(r.canvas, {
      pointerId: 1,
      button: 0,
      clientX: from[0],
      clientY: from[1],
      altKey: true,
      metaKey: true,
    });
    fireEvent.pointerMove(r.canvas, {
      pointerId: 1,
      clientX: from[0] + 17,
      clientY: from[1],
      altKey: true,
      metaKey: true,
    });
    fireEvent.pointerUp(r.canvas, {
      pointerId: 1,
      clientX: from[0] + 17,
      clientY: from[1],
      altKey: true,
      metaKey: true,
    });

    expect(r.shape()).toEqual([
      [0, PPQ, 60, 100],
      [340, PPQ, 60, 100],
    ]);
    expect(r.sync.appliedBatches).toHaveLength(batchesBefore + 1);
    await r.controller.undo();
    expect(r.shape()).toEqual([[0, PPQ, 60, 100]]);

    // Ctrl+Drag (Windows/Linux primary modifier) also moves off-grid.
    fireEvent.pointerDown(r.canvas, { pointerId: 2, button: 0, clientX: from[0], clientY: from[1], ctrlKey: true });
    fireEvent.pointerMove(r.canvas, { pointerId: 2, clientX: from[0] + 17, clientY: from[1], ctrlKey: true });
    fireEvent.pointerUp(r.canvas, { pointerId: 2, clientX: from[0] + 17, clientY: from[1], ctrlKey: true });
    expect(r.shape()).toEqual([[340, PPQ, 60, 100]]);

    // Arrow-key nudging stays snapped to the grid step (unchanged).
    fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight" });
    expect(r.shape()).toEqual([[340 + PPQ, PPQ, 60, 100]]);
  });

  it("auditions chord pitches polyphonically on Shift+Click and marquee selection and releases cleanly", async () => {
    const r = await openRoll();
    vi.useFakeTimers();

    for (const pitch of [60, 64, 67]) r.doubleClick(r.point(0, pitch));
    r.audio.commands.length = 0;

    const noteOnSpy = vi.spyOn(r.controller.noteInput, "noteOn");
    const noteOffSpy = vi.spyOn(r.controller.noteInput, "noteOff");

    // Click C4 -> single pitch audition.
    const c4 = r.point(0, 60);
    fireEvent.pointerDown(r.canvas, { pointerId: 1, button: 0, clientX: c4[0], clientY: c4[1] });
    expect([...r.controller.noteInput.heldPitches(r.trackId)]).toEqual([60]);
    fireEvent.pointerUp(r.canvas, { pointerId: 1, clientX: c4[0], clientY: c4[1] });
    expect(r.controller.noteInput.heldPitches(r.trackId).size).toBe(0);

    // Shift+Click E4 -> auditions [60, 64] simultaneously with distinct per-pitch keys.
    noteOnSpy.mockClear();
    noteOffSpy.mockClear();
    const e4 = r.point(0, 64);
    fireEvent.pointerDown(r.canvas, { pointerId: 2, button: 0, clientX: e4[0], clientY: e4[1], shiftKey: true });
    expect(noteOnSpy.mock.calls.map(([key, pitch]) => [key, pitch])).toEqual([
      ["pointer:60", 60],
      ["pointer:64", 64],
    ]);
    expect([...r.controller.noteInput.heldPitches(r.trackId)].sort((a, b) => a - b)).toEqual([60, 64]);
    fireEvent.pointerUp(r.canvas, { pointerId: 2, clientX: e4[0], clientY: e4[1], shiftKey: true });
    expect(noteOffSpy.mock.calls.map(([key]) => key).sort()).toEqual(["pointer:60", "pointer:64"]);
    expect(r.controller.noteInput.heldPitches(r.trackId).size).toBe(0);

    // Marquee-select all 3 chord notes -> auditions [60, 64, 67] on release and auto-releases after gate.
    noteOnSpy.mockClear();
    noteOffSpy.mockClear();
    r.audio.commands.length = 0;
    r.drag([tickToX(r.view(), 960), pitchToY(r.view(), 68)], [KEYS_W_PX + 1, pitchToY(r.view(), 59)]);
    expect(r.controller.getSnapshot().selectedNoteIds.size).toBe(3);
    expect(noteOnSpy.mock.calls.map(([key, pitch]) => [key, pitch])).toEqual([
      ["pointer:60", 60],
      ["pointer:64", 64],
      ["pointer:67", 67],
    ]);
    expect(r.played()).toEqual([
      [60, 100],
      [64, 100],
      [67, 100],
    ]);

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(noteOffSpy.mock.calls.map(([key]) => key).sort()).toEqual(["pointer:60", "pointer:64", "pointer:67"]);
    expect(r.controller.noteInput.heldPitches(r.trackId).size).toBe(0);
  });

  it("auditions only the earliest chord when marquee-selecting a multi-bar phrase", async () => {
    const r = await openRoll();
    vi.useFakeTimers();

    // Chord at tick 0: [60, 64]; later notes at tick PPQ and 2*PPQ: [62, 65, 69].
    r.doubleClick(r.point(0, 60));
    r.doubleClick(r.point(0, 64));
    r.doubleClick(r.point(PPQ, 62));
    r.doubleClick(r.point(PPQ, 65));
    r.doubleClick(r.point(2 * PPQ, 69));
    r.audio.commands.length = 0;

    r.drag([tickToX(r.view(), 3 * PPQ), pitchToY(r.view(), 70)], [KEYS_W_PX + 1, pitchToY(r.view(), 59)]);
    expect(r.controller.getSnapshot().selectedNoteIds.size).toBe(5);
    // Only the earliest chord [60, 64] sounds, not a chromatic cluster across all ticks.
    expect(r.played()).toEqual([
      [60, 100],
      [64, 100],
    ]);

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(r.controller.noteInput.heldPitches(r.trackId).size).toBe(0);
  });

  it("caps simultaneous audition voices to 12 distinct pitches", async () => {
    const r = await openRoll();
    vi.useFakeTimers();

    // 15 distinct pitches at tick 0 (pitches 55..69, all inside the initial viewport).
    for (let pitch = 55; pitch <= 69; pitch++) r.doubleClick(r.point(0, pitch));
    r.audio.commands.length = 0;

    r.drag([tickToX(r.view(), 960), pitchToY(r.view(), 70)], [KEYS_W_PX + 1, pitchToY(r.view(), 54)]);
    expect(r.controller.getSnapshot().selectedNoteIds.size).toBe(15);
    expect(r.played()).toHaveLength(12);
    expect(r.played().every(([, velocity]) => velocity > 0)).toBe(true);

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(r.played().filter(([, velocity]) => velocity === 0)).toHaveLength(12);
    expect(r.controller.noteInput.heldPitches(r.trackId).size).toBe(0);
  });

  it("auditions all transposed pitches together on vertical chord drag and toolbar/keyboard transpose", async () => {
    const r = await openRoll();
    vi.useFakeTimers();

    for (const pitch of [60, 64, 67]) r.doubleClick(r.point(0, pitch));
    // Select all 3 chord notes via marquee and let its audition gate finish.
    r.drag([tickToX(r.view(), 960), pitchToY(r.view(), 68)], [KEYS_W_PX + 1, pitchToY(r.view(), 59)]);
    act(() => {
      vi.advanceTimersByTime(300);
    });
    r.audio.commands.length = 0;

    // Drag the selected chord up by +2 semitones: [60, 64, 67] -> [62, 66, 69].
    const from = r.point(0, 60);
    const to = r.point(0, 62);
    fireEvent.pointerDown(r.canvas, { pointerId: 1, button: 0, clientX: from[0], clientY: from[1] });
    expect([...r.controller.noteInput.heldPitches(r.trackId)].sort((a, b) => a - b)).toEqual([60, 64, 67]);

    r.audio.commands.length = 0;
    fireEvent.pointerMove(r.canvas, { pointerId: 1, clientX: to[0], clientY: to[1] });
    expect([...r.controller.noteInput.heldPitches(r.trackId)].sort((a, b) => a - b)).toEqual([62, 66, 69]);
    // Previous pitches released, new transposed chord pitches started.
    expect(r.played()).toEqual([
      [60, 0],
      [64, 0],
      [67, 0],
      [62, 100],
      [66, 100],
      [69, 100],
    ]);

    r.audio.commands.length = 0;
    fireEvent.pointerUp(r.canvas, { pointerId: 1, clientX: to[0], clientY: to[1] });
    expect(r.played()).toEqual([
      [62, 0],
      [66, 0],
      [69, 0],
    ]);
    expect(r.controller.noteInput.heldPitches(r.trackId).size).toBe(0);

    // Transpose toolbar button (+1) auditions [63, 67, 70] and auto-releases.
    r.audio.commands.length = 0;
    fireEvent.click(screen.getByRole("button", { name: "Transpose +1" }));
    expect(r.played()).toEqual([
      [63, 100],
      [67, 100],
      [70, 100],
    ]);
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(r.controller.noteInput.heldPitches(r.trackId).size).toBe(0);

    // Keyboard transpose (ArrowUp) auditions [64, 68, 71] and auto-releases.
    r.audio.commands.length = 0;
    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp" });
    expect(r.played()).toEqual([
      [64, 100],
      [68, 100],
      [71, 100],
    ]);
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(r.controller.noteInput.heldPitches(r.trackId).size).toBe(0);
  });

  it("never auditions while recording is active", async () => {
    const r = await openRoll();
    r.doubleClick(r.point(0, 60));
    await act(() => r.controller.toggleArmTrack(r.trackId));
    await act(() => r.controller.toggleRecord());
    expect(r.controller.getSnapshot().recordingPhase).not.toBe("idle");

    r.audio.commands.length = 0;
    const empty = r.point(PPQ, 64);
    fireEvent.pointerDown(r.canvas, { pointerId: 1, button: 0, clientX: empty[0], clientY: empty[1], metaKey: true });
    expect(r.played()).toEqual([]);
  });

  it("paints a full bar of 1/16 hi-hats in one stroke, erases in one stroke, and undoes each in 1 step", async () => {
    const r = await openRoll("drums");
    // Toggle draw mode via tap B
    fireEvent.keyDown(window, { key: "b", code: "KeyB" });
    fireEvent.keyUp(window, { key: "b", code: "KeyB" });
    expect(r.controller.getSnapshot().drawMode).toBe(true);
    expect(screen.getByTestId("transport-draw-mode-btn").getAttribute("aria-pressed")).toBe("true");

    // Hovering note grid shows the pencil
    const startPt = r.point(0, 42); // Closed hat (pitch 42)
    const endPt = r.point(15 * 240, 42); // 16th step of bar 1
    fireEvent.pointerMove(r.canvas, { pointerId: 1, clientX: startPt[0], clientY: startPt[1] });
    expect(r.canvas.style.cursor).toBe(PENCIL_CURSOR);

    // Paint all 16 1/16th notes in a single stroke
    const batchesBefore = r.sync.appliedBatches.length;
    r.drag(startPt, endPt);
    expect(r.sync.appliedBatches).toHaveLength(batchesBefore + 1);
    expect(r.shape()).toEqual(Array.from({ length: 16 }, (_, i) => [i * 240, 240, 42, 100]));

    // 1-step undo removes all 16 notes and the created clip cleanly
    await r.controller.undo();
    expect(r.shape()).toEqual([]);
    await r.controller.redo();
    expect(r.shape()).toHaveLength(16);

    // Erase the entire bar in a single stroke starting on the first note
    const batchesBeforeErase = r.sync.appliedBatches.length;
    r.drag(startPt, endPt);
    expect(r.sync.appliedBatches).toHaveLength(batchesBeforeErase + 1);
    expect(r.shape()).toEqual([]);

    // 1-step undo restores all 16 notes
    await r.controller.undo();
    expect(r.shape()).toHaveLength(16);

    // Plain click on a single note in draw mode deletes just that note
    const clickPt = r.point(0, 42);
    fireEvent.pointerDown(r.canvas, { pointerId: 2, button: 0, clientX: clickPt[0], clientY: clickPt[1] });
    fireEvent.pointerUp(r.canvas, { pointerId: 2, clientX: clickPt[0], clientY: clickPt[1] });
    expect(r.shape()).toHaveLength(15);
  });

  it("locks pitch during paint stroke, adjusts velocity vertically for crescendo, shows readout, and auditions cleanly", async () => {
    const r = await openRoll();
    vi.useFakeTimers();
    act(() => r.controller.setDrawMode(true));
    r.audio.commands.length = 0;

    const p0 = r.point(0, 60);
    const x1 = r.point(240, 60)[0];
    const x2 = r.point(480, 60)[0];
    const x3 = r.point(720, 60)[0];

    // Step 0 at startY (vel 100) -> move down 50px on step 0 (vel 50) -> move right & up for crescendo!
    fireEvent.pointerDown(r.canvas, { pointerId: 1, button: 0, clientX: p0[0], clientY: p0[1] });
    act(() => {
      vi.advanceTimersByTime(80);
    });
    fireEvent.pointerMove(r.canvas, { pointerId: 1, clientX: p0[0], clientY: p0[1] + 50 });
    act(() => {
      vi.advanceTimersByTime(80);
    });
    fireEvent.pointerMove(r.canvas, { pointerId: 1, clientX: x1, clientY: p0[1] + 20 });
    act(() => {
      vi.advanceTimersByTime(80);
    });
    fireEvent.pointerMove(r.canvas, { pointerId: 1, clientX: x2, clientY: p0[1] - 10 });
    act(() => {
      vi.advanceTimersByTime(80);
    });
    fireEvent.pointerMove(r.canvas, { pointerId: 1, clientX: x3, clientY: p0[1] - 40 });
    fireEvent.pointerUp(r.canvas, { pointerId: 1, clientX: x3, clientY: p0[1] - 40 });

    // All 4 notes stay locked on pitch 60, with monotonically increasing velocities clamped to 127!
    expect(r.shape()).toEqual([
      [0, 240, 60, 50],
      [240, 240, 60, 80],
      [480, 240, 60, 110],
      [720, 240, 60, 127],
    ]);

    // Auditioned pitch 60 at varying velocities, the last one in full, and left zero hanging notes
    const ons = r.played().filter(([, v]) => v > 0);
    expect(ons.at(-1)).toEqual([60, 127]);
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(ons.every(([pitch]) => pitch === 60)).toBe(true);
    expect(new Set(ons.map(([, v]) => v)).size).toBeGreaterThanOrEqual(3);
    expect(r.controller.noteInput.heldPitches(r.trackId).size).toBe(0);

    // Rate-limiting: rapid vertical jiggles within < 70ms do not spam noteOn
    r.audio.commands.length = 0;
    const pNew = r.point(PPQ, 64);
    fireEvent.pointerDown(r.canvas, { pointerId: 2, button: 0, clientX: pNew[0], clientY: pNew[1] });
    for (let dy = 5; dy <= 50; dy += 5) {
      fireEvent.pointerMove(r.canvas, { pointerId: 2, clientX: pNew[0], clientY: pNew[1] + dy });
    }
    expect(r.played().filter(([, v]) => v > 0)).toHaveLength(1);
    // Pointer cancel releases audition and does not commit the note
    fireEvent.pointerCancel(r.canvas, { pointerId: 2 });
    expect(r.controller.noteInput.heldPitches(r.trackId).size).toBe(0);
    expect(r.shape()).toHaveLength(4);
  });

  it("sweeps velocity lane in draw mode and auditions velocity drags with draw mode both ON and OFF", async () => {
    const r = await openRoll();
    vi.useFakeTimers();

    // Seed 3 notes at ticks 0, 240, 480 (pitches 60, 62, 64)
    r.doubleClick(r.point(0, 60));
    r.doubleClick(r.point(240, 62));
    r.doubleClick(r.point(480, 64));

    // 1. Draw mode OFF: dragging a velocity stem now auditions the note at its new velocity and releases cleanly
    r.audio.commands.length = 0;
    const x0 = tickToX(r.view(), 0);
    fireEvent.pointerDown(r.canvas, { pointerId: 1, button: 0, clientX: x0, clientY: velocityToY(r.view(), 100) });
    fireEvent.pointerMove(r.canvas, { pointerId: 1, clientX: x0, clientY: velocityToY(r.view(), 45) });
    expect(r.played().some(([pitch, vel]) => pitch === 60 && vel >= 43 && vel <= 47)).toBe(true);
    // Within the rate limit, so it is heard on release: a preview never ends on an old velocity.
    fireEvent.pointerMove(r.canvas, { pointerId: 1, clientX: x0, clientY: velocityToY(r.view(), 80) });
    fireEvent.pointerUp(r.canvas, { pointerId: 1, clientX: x0, clientY: velocityToY(r.view(), 80) });
    expect(r.played().filter(([, vel]) => vel > 0).at(-1)).toEqual([60, r.shape()[0][3]]);
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(r.controller.noteInput.heldPitches(r.trackId).size).toBe(0);

    // 2. Draw mode ON: sweeping across the velocity lane ramps all 3 notes in one batch + auditions
    act(() => r.controller.setDrawMode(true));
    r.audio.commands.length = 0;
    const batchesBefore = r.sync.appliedBatches.length;
    const x2 = tickToX(r.view(), 480);
    fireEvent.pointerDown(r.canvas, { pointerId: 2, button: 0, clientX: x0, clientY: velocityToY(r.view(), 30) });
    act(() => {
      vi.advanceTimersByTime(80);
    });
    fireEvent.pointerMove(r.canvas, { pointerId: 2, clientX: x2, clientY: velocityToY(r.view(), 120) });
    fireEvent.pointerUp(r.canvas, { pointerId: 2, clientX: x2, clientY: velocityToY(r.view(), 120) });

    expect(r.sync.appliedBatches).toHaveLength(batchesBefore + 1);
    const vels = r.shape().map((n) => n[3]);
    expect(vels[0]).toBeLessThan(vels[1]);
    expect(vels[1]).toBeLessThan(vels[2]);
    expect(r.played().filter(([, vel]) => vel > 0).at(-1)).toEqual([64, vels[2]]);
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(r.controller.noteInput.heldPitches(r.trackId).size).toBe(0);

    await r.controller.undo();
    expect(r.shape()[2][3]).toBe(100);
  });

  it("leaves no preview behind on blur or unmount, not even one held back by the rate limit", async () => {
    const r = await openRoll();
    vi.useFakeTimers();
    act(() => r.controller.setDrawMode(true));
    const held = () => r.controller.noteInput.heldPitches(r.trackId).size;
    const [x, y] = r.point(0, 60);
    const press = () => {
      fireEvent.pointerDown(r.canvas, { pointerId: 1, button: 0, clientX: x, clientY: y });
      fireEvent.pointerMove(r.canvas, { pointerId: 1, clientX: x, clientY: y + 20 });
      expect(held()).toBe(1);
      r.audio.commands.length = 0;
    };
    const silent = () => {
      expect(held()).toBe(0);
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(r.played().filter(([, velocity]) => velocity > 0)).toEqual([]);
    };
    press();
    fireEvent.blur(window);
    silent();
    fireEvent.pointerCancel(r.canvas, { pointerId: 1 });
    press();
    cleanup();
    silent();
  });

  it("paints around notes in its row, keeps earlier velocities, and starts with a clip that is off the grid", async () => {
    const r = await openRoll();
    r.doubleClick(r.point(720, 60));
    act(() => r.controller.setDrawMode(true));
    r.drag(r.point(480, 60), r.point(960, 60));
    expect(r.shape().map((n) => n[0])).toEqual([480, 720, 960]);

    // Right, then back onto the first note and down: it keeps its velocity, the next one is softer.
    const [x0, y0] = r.point(0, 65);
    const at = (tick: number, dy: number) =>
      fireEvent.pointerMove(r.canvas, { pointerId: 1, clientX: r.point(tick, 65)[0], clientY: y0 + dy });
    fireEvent.pointerDown(r.canvas, { pointerId: 1, button: 0, clientX: x0, clientY: y0 });
    at(240, 0);
    at(0, 0);
    at(0, 30);
    at(480, 30);
    fireEvent.pointerUp(r.canvas, { pointerId: 1, clientX: x0, clientY: y0 });
    expect(r.shape().filter((n) => n[2] === 65)).toEqual([[0, 240, 65, 100], [240, 240, 65, 100], [480, 240, 65, 70]]);

    const { noteEditor } = r.controller;
    await act(() => noteEditor.addClip(r.trackId, 4 * PPQ));
    const { clip } = trackNotes(r.crdt.getSongState(), r.trackId, r.crdt).clips.at(-1)!;
    await act(() =>
      r.controller.moveClips([{ clipId: clip.id, trackId: r.trackId, start: { type: "ticks", value: 4 * PPQ + 100 } }]),
    );
    await noteEditor.paintNotes(r.trackId, [{ startTick: 4 * PPQ, lengthTicks: 240, pitch: 70, velocity: 90 }]);
    expect(r.shape().find((n) => n[2] === 70)).toEqual([4 * PPQ + 100, 140, 70, 90]);
    expect(trackNotes(r.crdt.getSongState(), r.trackId, r.crdt).clips).toHaveLength(2);
  });

  it("supports tap vs hold B (including momentary draw while held) and blocks viewer role", async () => {
    const r = await openRoll();
    vi.useFakeTimers();

    // Tap B (< 200ms) -> stays ON
    fireEvent.keyDown(window, { key: "b", code: "KeyB" });
    expect(r.controller.getSnapshot().drawMode).toBe(true);
    act(() => {
      vi.advanceTimersByTime(80);
    });
    fireEvent.keyUp(window, { key: "b", code: "KeyB" });
    expect(r.controller.getSnapshot().drawMode).toBe(true);

    // Tap B again -> turns OFF
    fireEvent.keyDown(window, { key: "b", code: "KeyB" });
    act(() => {
      vi.advanceTimersByTime(50);
    });
    fireEvent.keyUp(window, { key: "b", code: "KeyB" });
    expect(r.controller.getSnapshot().drawMode).toBe(false);

    // Hold B (>= 200ms) with repeat events -> active while held, reverts to OFF on keyUp
    fireEvent.keyDown(window, { key: "b", code: "KeyB" });
    expect(r.controller.getSnapshot().drawMode).toBe(true);
    fireEvent.keyDown(window, { key: "b", code: "KeyB", repeat: true });
    expect(r.controller.getSnapshot().drawMode).toBe(true);
    act(() => {
      vi.advanceTimersByTime(250);
    });
    fireEvent.keyUp(window, { key: "b", code: "KeyB" });
    expect(r.controller.getSnapshot().drawMode).toBe(false);

    // Hold B + quick paint stroke (< 200ms) -> paints note and reverts to OFF on keyUp!
    fireEvent.keyDown(window, { key: "b", code: "KeyB" });
    expect(r.controller.getSnapshot().drawMode).toBe(true);
    r.drag(r.point(0, 60), r.point(240, 60));
    expect(r.shape()).toHaveLength(2);
    act(() => {
      vi.advanceTimersByTime(50);
    });
    fireEvent.keyUp(window, { key: "b", code: "KeyB" });
    expect(r.controller.getSnapshot().drawMode).toBe(false);

    // macOS never reports B released while Cmd is down; Cmd going up ends the hold.
    fireEvent.keyDown(window, { key: "b", code: "KeyB" });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    fireEvent.keyDown(window, { key: "Meta", code: "MetaLeft", metaKey: true });
    fireEvent.keyUp(window, { key: "Meta", code: "MetaLeft" });
    expect(r.controller.getSnapshot().drawMode).toBe(false);

    // Viewer role: button disabled, B is no-op
    const song = r.crdt.getSongState();
    cleanup();
    const viewer = createHarness({ song, sync: { role: "viewer" } });
    render(<DawApp controller={viewer.controller} session={TEST_SESSION} />);
    await vi.waitFor(() => expect(viewer.controller.getSnapshot().booted).toBe(true));
    const drawBtn = screen.getByTestId("transport-draw-mode-btn") as HTMLButtonElement;
    expect(drawBtn.disabled).toBe(true);
    fireEvent.keyDown(window, { key: "b", code: "KeyB" });
    expect(viewer.controller.getSnapshot().drawMode).toBe(false);
  });
});
