import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PPQ } from "../contracts";
import { trackNotes } from "../state/notes";
import { TEST_SESSION, createHarness } from "../state/testHarness";
import { canvasCalls } from "../../vitest.setup";
import { DawApp } from "./DawApp";
import { KEYS_W_PX, createRollView, noteBox, pitchToY, scrollYFor, tickToX, velocityToY } from "./pianoRollView";

afterEach(cleanup);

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
});
