import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canvasCalls } from "../../vitest.setup";
import type { AudioQuantizePreview } from "../state/audioQuantize";
import { TEST_SESSION, bootHarness, createHarness, type HarnessOptions } from "../state/testHarness";
import { DawApp } from "./DawApp";
import { clipMenuItems } from "./menus";
import { drawQuantizeMarkers } from "./quantizeMarkers";
import { EMPTY_DRAFT, createView, layoutClips } from "./timelineView";

const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve)));

beforeEach(() => {
  globalThis.DOMRect ??= class {
    constructor(readonly x: number, readonly y: number, readonly width: number, readonly height: number) {}
  } as unknown as typeof DOMRect;
});
afterEach(cleanup);

async function open(opts?: HarnessOptions) {
  const h = createHarness(opts);
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await screen.findByTestId("transport-bar");
  await settle();
  const clip = Object.values(h.crdt.getSongState().clips).find((c) => c.name === "Kit Loop A")!;
  act(() => h.controller.selectClip(clip.id));
  const count = () => Object.values(h.crdt.getSongState().clips).filter((c) => !c.deleted).length;
  return { ...h, clip, count };
}

describe("audio quantize panel", () => {
  it("opens in the Clip tab with Q, changes the threshold, applies with Enter and undoes once", async () => {
    const h = await open();
    const before = h.count();
    fireEvent.keyDown(document.body, { key: "q" });
    const dock = screen.getByTestId("bottom-dock");
    expect(within(dock).getByTestId("audio-clip-editor")).toBeTruthy();
    const panel = within(dock).getByTestId("audio-quantize");
    expect(panel.textContent).toContain("Analyzing");
    await settle();
    expect(within(panel).getByTestId("audio-quantize-status").textContent).toContain("16 slices");
    const threshold = within(panel).getByRole("slider", { name: "Threshold" });
    for (const key of [...Array(4).fill("PageUp"), ...Array(5).fill("ArrowUp")]) fireEvent.keyDown(threshold, { key });
    fireEvent.keyUp(threshold);
    await settle();
    expect(panel.textContent).toContain("60%");
    expect(within(panel).getByTestId("audio-quantize-status").textContent).toContain("8 slices");
    fireEvent.keyDown(within(panel).getByLabelText("Threshold"), { key: "Enter" });
    await settle();
    expect(screen.queryByTestId("audio-quantize")).toBeNull();
    expect(h.count()).toBe(before + 7);
    fireEvent.keyDown(document.body, { key: "z", metaKey: true });
    await settle();
    expect(h.count()).toBe(before);
  });

  it("closes on Escape and changes nothing", async () => {
    const h = await open();
    const batches = h.sync.appliedBatches.length;
    fireEvent.keyDown(document.body, { key: "q" });
    await settle();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByTestId("audio-quantize")).toBeNull();
    expect(h.sync.appliedBatches).toHaveLength(batches);
  });

  it("offers a retry when a chunk is missing", async () => {
    const h = await open();
    h.audio.analysisError = "Missing audio chunk — retry";
    fireEvent.keyDown(document.body, { key: "q" });
    await settle();
    const panel = screen.getByTestId("audio-quantize");
    expect(within(panel).getByRole("alert").textContent).toContain("Missing audio chunk — retry");
    expect(within(panel).queryByText("Apply")).toBeNull();
    h.audio.analysisError = null;
    fireEvent.click(within(panel).getByText("Retry"));
    await settle();
    expect(within(panel).getByText<HTMLButtonElement>("Apply").disabled).toBe(false);
  });

  it("is in the menu of audio clips, disabled for viewers", async () => {
    for (const role of ["editor", "viewer"] as const) {
      const h = await bootHarness({ sync: { role } });
      const snap = h.controller.getSnapshot();
      const clip = Object.values(snap.song.clips)[0];
      const items = clipMenuItems(h.controller, snap, clip, () => undefined);
      const item = items.find((i) => "label" in i && i.label === "Quantize audio…");
      expect(item).toMatchObject({ shortcut: "Q", disabled: role === "viewer" });
    }
  });

  it("draws a head where the clip will be cut, and a line at every transient", async () => {
    const h = await bootHarness();
    const snap = h.controller.getSnapshot();
    const view = createView({ widthPx: 800, heightPx: 400 }, { x: 0, y: 0 }, snap, h.crdt);
    const [box] = layoutClips(view, snap.song, EMPTY_DRAFT);
    const canvas = document.createElement("canvas");
    const preview = { onsets: [24_000, 24_500, 48_000], cuts: new Set([0, 24_000, 48_000]) } as unknown as AudioQuantizePreview;
    drawQuantizeMarkers(canvas.getContext("2d")!, view, box, preview);
    const ops = canvasCalls(canvas).map((c) => c.op);
    expect(ops.filter((op) => op === "fillRect")).toHaveLength(4);
    expect(ops.filter((op) => op === "fill")).toHaveLength(3);
  });
});
