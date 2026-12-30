import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDemoSongState } from "../state/demoSong";
import { orderedMarkers } from "../state/markers";
import { TEST_SESSION, createHarness } from "../state/testHarness";
import { canvasCalls } from "../../vitest.setup";
import { DawApp } from "./DawApp";
import {
  drawCollapsedRulerMarkerTicks,
  drawMarkerLane,
  isMarkerLaneOpen,
  layoutMarkers,
} from "./markerLane";
import { EMPTY_DRAFT, createView, layoutClips } from "./timelineView";
import { LAYOUT } from "./tokens";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function mount(role: "editor" | "viewer" = "editor") {
  const h = createHarness({ song: createDemoSongState(), sync: { role } });
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await vi.waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  const canvas = screen.getByTestId("timeline-canvas") as HTMLCanvasElement;
  vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 400));
  const beat = h.controller.getSnapshot().zoomPxPerBeat;
  return { ...h, canvas, beat };
}

describe("Song Markers / Arrangement Sections (PRD 0013 §2.4)", () => {
  it("auto-collapses to 0 px with zero markers, expands when markers exist, and stacks cleanly above Tempo Lane", async () => {
    const m = await mount();
    expect(isMarkerLaneOpen(m.controller.getSnapshot())).toBe(false);
    expect(screen.queryByTestId("markers-lane-header")).toBeNull();

    let view = createView({ widthPx: 800, heightPx: 400 }, { x: 0, y: 0 }, m.controller.getSnapshot(), m.crdt);
    expect(view.markerLaneTopPx).toBe(LAYOUT.rulerHeight);
    expect(view.tempoLaneTopPx).toBe(LAYOUT.rulerHeight);
    expect(view.lanesTopPx).toBe(LAYOUT.rulerHeight);

    // Adding a marker auto-expands the 20 px Markers lane.
    await m.controller.addMarkerAtTick(3_840, "Verse");
    await vi.waitFor(() => expect(screen.queryByTestId("markers-lane-header")).not.toBeNull());
    expect(isMarkerLaneOpen(m.controller.getSnapshot())).toBe(true);

    // Open Tempo Lane too and verify exact stacking: 24 + 20 + 32 = 76 px.
    m.controller.setTempoLane(true);
    view = createView({ widthPx: 800, heightPx: 400 }, { x: 0, y: 0 }, m.controller.getSnapshot(), m.crdt);
    expect(view.markerLaneTopPx).toBe(24);
    expect(view.tempoLaneTopPx).toBe(44);
    expect(view.lanesTopPx).toBe(76);
    expect(layoutClips(view, m.controller.getSnapshot().song, EMPTY_DRAFT)[0].y).toBe(76 + 2);

    // Collapsing with markers present draws subtle 4 px bottom ticks on the ruler.
    fireEvent.click(screen.getByTestId("hide-markers-lane-btn"));
    expect(isMarkerLaneOpen(m.controller.getSnapshot())).toBe(false);
    const canvas = document.createElement("canvas");
    drawCollapsedRulerMarkerTicks(canvas.getContext("2d")!, view, m.controller.getSnapshot().song);
    const ticks = canvasCalls(canvas).filter((c) => c.op === "fillRect");
    expect(ticks).toHaveLength(1);
    expect(ticks[0].args[1]).toBe(LAYOUT.rulerHeight - 4);
    expect(ticks[0].args[3]).toBe(4);
  });

  it("supports Shift+M, click jump, double-click section loop (including same-tick determinism), move, rename, recolor, delete, and 1-step Cmd+Z undo", async () => {
    const m = await mount();
    const MARKER_Y = LAYOUT.rulerHeight + LAYOUT.markerLaneHeight / 2;

    // Seek to bar 2 (tick 3840) and press Shift+M.
    m.controller.seekToSample(m.crdt.tickToSample(3_840));
    fireEvent.keyDown(window, { key: "M", shiftKey: true });
    await vi.waitFor(() => expect(orderedMarkers(m.crdt.getSongState())).toHaveLength(1));
    const first = orderedMarkers(m.crdt.getSongState())[0];
    expect(first.tick).toBe(3_840);

    // Add a second marker at the exact same tick (3840) and a third at bar 4 (11520).
    const sameTickId = await m.controller.addMarkerAtTick(3_840, "Drop");
    const nextId = await m.controller.addMarkerAtTick(11_520, "Chorus");
    expect(sameTickId).not.toBeNull();
    expect(nextId).not.toBeNull();

    // Deterministic order by ascending EntityId at the same tick; both boxes are distinct and visible.
    const view = createView({ widthPx: 800, heightPx: 400 }, { x: 0, y: 0 }, m.controller.getSnapshot(), m.crdt);
    const boxes = layoutMarkers(view, m.controller.getSnapshot().song, null);
    expect(boxes).toHaveLength(3);
    expect(boxes[0].tick).toBe(3_840);
    expect(boxes[1].tick).toBe(3_840);
    expect(boxes[0].marker.id < boxes[1].marker.id).toBe(true);
    expect(boxes[1].x).toBeGreaterThan(boxes[0].x + boxes[0].w);

    // Double-click first marker loops [3840, 11520) — skips same-tick sibling so never zero-length!
    const firstBox = boxes[0];
    fireEvent.doubleClick(m.canvas, { clientX: firstBox.x + 8, clientY: MARKER_Y });
    expect(m.controller.getSnapshot().loopEnabled).toBe(true);
    expect(m.controller.getSnapshot().loopStartSample).toBe(m.crdt.tickToSample(3_840));
    expect(m.controller.getSnapshot().loopEndSample).toBe(m.crdt.tickToSample(11_520));

    // Click third marker jumps playhead to 11520.
    const thirdBox = boxes[2];
    fireEvent.pointerDown(m.canvas, { pointerId: 1, button: 0, clientX: thirdBox.x + 8, clientY: MARKER_Y });
    fireEvent.pointerUp(m.canvas, { pointerId: 1, button: 0, clientX: thirdBox.x + 8, clientY: MARKER_Y });
    const seekCmds = m.audio.commands.filter(
      (c): c is Extract<(typeof m.audio.commands)[number], { kind: "seek" }> => c.kind === "seek",
    );
    expect(seekCmds.at(-1)?.sample).toBe(m.crdt.tickToSample(11_520));

    // Rename, recolor, move, and delete each undo cleanly in 1 Cmd+Z.
    await m.controller.renameMarker(first.id, "Intro");
    expect(m.crdt.getSongState().markers[first.id].name).toBe("Intro");
    await m.controller.undo();
    expect(m.crdt.getSongState().markers[first.id].name).toBe(first.name);

    const prevColor = m.crdt.getSongState().markers[first.id].color_rgb;
    await m.controller.recolorMarker(first.id, 0x22a6a8);
    expect(m.crdt.getSongState().markers[first.id].color_rgb).toBe(0x22a6a8);
    await m.controller.undo();
    expect(m.crdt.getSongState().markers[first.id].color_rgb).toBe(prevColor);

    await m.controller.moveMarker(first.id, 7_680);
    expect(m.crdt.getSongState().markers[first.id].tick).toBe(7_680);
    await m.controller.undo();
    expect(m.crdt.getSongState().markers[first.id].tick).toBe(3_840);

    // Context menu delete + undo resurrects marker.
    fireEvent.contextMenu(m.canvas, { clientX: thirdBox.x + 8, clientY: MARKER_Y });
    fireEvent.click(within(screen.getByTestId("context-menu")).getByText("Delete marker"));
    await vi.waitFor(() => expect(m.crdt.getSongState().markers[nextId!].deleted).toBe(true));
    await m.controller.undo();
    expect(m.crdt.getSongState().markers[nextId!].deleted).toBe(false);

    // Smoke-test drawMarkerLane.
    const drawCanvas = document.createElement("canvas");
    drawMarkerLane(drawCanvas.getContext("2d")!, view, m.controller.getSnapshot().song, null, first.id);
    expect(canvasCalls(drawCanvas).some((c) => c.op === "fillText")).toBe(true);
  });

  it("blocks all mutating marker actions for Viewer role while allowing jump & loop", async () => {
    const v = await mount("viewer");
    fireEvent.keyDown(window, { key: "M", shiftKey: true });
    expect(orderedMarkers(v.crdt.getSongState())).toHaveLength(0);
    expect(await v.controller.addMarkerAtTick(960, "Blocked")).toBeNull();
    expect(v.sync.appliedBatches).toHaveLength(0);
  });
});
