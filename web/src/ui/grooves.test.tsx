import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PPQ } from "../contracts";
import { trackNotes } from "../state/notes";
import { TEST_SESSION, createHarness, type HarnessOptions } from "../state/testHarness";
import { canvasCalls } from "../../vitest.setup";
import { DawApp } from "./DawApp";
import { createRollView, pitchToY, scrollYFor, tickToX } from "./pianoRollView";

afterEach(cleanup);

const SWING = "MPC 16 Swing 58";
const LATE_TICKS = 40;
const nextFrame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0))));

async function mount(opts: HarnessOptions = {}) {
  const h = createHarness(opts);
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  if (!h.controller.getSnapshot().browserOpen) act(() => h.controller.toggleBrowser());
  const song = () => h.crdt.getSongState();
  const row = (name: string) => within(screen.getByRole("tree")).getByRole("treeitem", { name: new RegExp(`^${name}`) });
  const openGrooves = () => {
    fireEvent.click(row("Grooves"));
    fireEvent.click(row("MPC"));
  };
  const addSynth = async () => {
    await act(() => h.controller.addTrack("synth"));
    return h.controller.getSnapshot().selectedTrackId!;
  };
  return { ...h, song, row, openGrooves, addSynth };
}

describe("groove browser and pool", () => {
  it("gives a groove to the selected track or to the song, and shows what is used", async () => {
    const h = await mount();
    expect(screen.queryByTestId("groove-amount")).toBeNull();
    expect(screen.queryByTestId("groove-pool")).toBeNull();
    const trackId = await h.addSynth();
    h.openGrooves();
    fireEvent.click(h.row(SWING));
    const [groove] = Object.values(h.song().grooves);
    expect(h.song().tracks[trackId].groove_mode).toEqual({ type: "custom", value: groove.id });
    expect(h.row(SWING)).toHaveAttribute("aria-current", "true");
    expect(screen.getByTestId("preset-target")).toHaveTextContent(h.song().tracks[trackId].name);
    expect(screen.getByTestId("groove-amount")).toHaveTextContent("Grv100%");
    // Its settings are open, ready to be changed.
    const pool = within(screen.getByTestId("groove-pool"));
    expect(pool.getByRole("slider", { name: "Timing" })).toHaveAttribute("aria-valuenow", "100");
    expect(pool.getByText("1 track")).toBeInTheDocument();

    fireEvent.click(pool.getByRole("button", { name: "Song" }));
    fireEvent.click(h.row(SWING));
    expect(h.song().meta.default_groove_id).toBe(groove.id);
    expect(Object.keys(h.song().grooves)).toHaveLength(1);
    expect(pool.getByText("Song · 1 track")).toBeInTheDocument();
  });

  it("changes a groove with one undo step for each slider", async () => {
    const h = await mount();
    await h.addSynth();
    h.openGrooves();
    fireEvent.click(h.row(SWING));
    const groove = () => Object.values(h.song().grooves)[0];
    const slider = screen.getByRole("slider", { name: "Velocity" });
    const batches = h.sync.appliedBatches.length;
    for (let i = 0; i < 5; i += 1) fireEvent.keyDown(slider, { key: "ArrowDown", repeat: i > 0 });
    fireEvent.keyUp(slider, { key: "ArrowDown" });
    expect(h.sync.appliedBatches).toHaveLength(batches + 1);
    expect(groove().velocity_bp).toBe(9_000); // Two percent a press, as it goes from -100 to 100.
    expect(h.sync.appliedBatches.at(-1)!.label).toBe(`${SWING} · Velocity 90%`);

    const amount = screen.getByTestId("groove-amount");
    fireEvent.keyDown(amount, { key: "End" });
    fireEvent.keyUp(amount, { key: "End" });
    expect(h.song().meta.groove_amount_bp).toBe(13_000);
    fireEvent.doubleClick(amount);
    expect(h.song().meta.groove_amount_bp).toBe(10_000);

    fireEvent.click(screen.getByRole("button", { name: `${SWING} menu` }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const input = screen.getByRole("textbox", { name: `Rename ${SWING}` });
    fireEvent.change(input, { target: { value: "Pocket" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(groove().name).toBe("Pocket");
    fireEvent.click(screen.getByRole("button", { name: "Pocket menu" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(groove().deleted).toBe(true);
    expect(screen.queryByTestId("groove-amount")).toBeNull();
    await act(() => h.controller.undo());
    expect(screen.getByTestId("groove-amount")).toBeInTheDocument();
  });

  it("is dropped on instrument tracks only", async () => {
    const h = await mount();
    const trackId = await h.addSynth();
    h.openGrooves();
    const audio = Object.values(h.song().tracks).find((t) => t.kind === "audio")!;
    for (const [id, takes] of [[audio.id, false], [trackId, true]] as const) {
      const data = new Map<string, string>();
      const dataTransfer = {
        effectAllowed: "none",
        dropEffect: "none",
        setData: (type: string, value: string) => void data.set(type, value),
        getData: (type: string) => data.get(type) ?? "",
      };
      const header = screen.getByTestId(`track-header-${id}`);
      const batches = h.sync.appliedBatches.length;
      fireEvent.dragStart(h.row(SWING), { dataTransfer });
      fireEvent.dragOver(header, { dataTransfer });
      expect(header.className).toContain(takes ? "daw-drop-target" : "daw-drop-invalid");
      fireEvent.drop(header, { dataTransfer });
      expect(h.sync.appliedBatches).toHaveLength(batches + (takes ? 1 : 0));
    }
    expect(h.song().tracks[trackId].groove_mode.type).toBe("custom");
  });

  it("shows viewers everything and lets them change nothing", async () => {
    const editor = await mount();
    const trackId = await editor.addSynth();
    editor.openGrooves();
    fireEvent.click(editor.row(SWING));
    const song = editor.song();
    cleanup();

    const h = await mount({ song, sync: { role: "viewer" } });
    act(() => {
      h.controller.selectTrack(trackId);
      h.controller.showDockTab("notes");
    });
    expect(screen.getByTestId("groove-amount")).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByTestId("track-groove")).toBeDisabled();
    expect(screen.getByTestId("track-groove")).toHaveTextContent(SWING);
    expect(screen.getByRole("button", { name: "Commit groove" })).toBeDisabled();
    const pool = within(screen.getByTestId("groove-pool"));
    fireEvent.click(pool.getByRole("button", { name: SWING }));
    expect(pool.getByRole("slider", { name: "Timing" })).toHaveAttribute("aria-disabled", "true");
    expect(pool.getByRole("combobox", { name: "Base" })).toBeDisabled();
    h.openGrooves();
    fireEvent.click(h.row("MPC 16 Swing 70"));
    fireEvent.keyDown(screen.getByTestId("groove-amount"), { key: "Home" });
    expect(h.sync.appliedBatches).toHaveLength(0);
  });
});

describe("groove in the piano roll", () => {
  it("marks where notes sound, and edits them where they are written", async () => {
    const h = await mount();
    const trackId = await h.addSynth();
    // The timing is Rust's; here every note is late by the same amount.
    const straight = h.crdt.groovedNotes.bind(h.crdt);
    vi.spyOn(h.crdt, "groovedNotes").mockImplementation((id) => {
      const notes = straight(id);
      return notes && Object.fromEntries(Object.entries(notes).map(([k, [tick, v]]) => [k, [tick + LATE_TICKS, v] as const]));
    });
    act(() => {
      h.controller.setSnapGrid("1/16");
      h.controller.showDockTab("notes");
    });
    await nextFrame();
    const canvas = screen.getByTestId("piano-roll") as HTMLCanvasElement;
    const at = (y: number) =>
      createRollView(
        { widthPx: 800, heightPx: 300 },
        { x: 0, y },
        h.controller.getSnapshot().zoomPxPerBeat / PPQ,
        { low: 0, high: 127 },
      );
    const view = at(scrollYFor(at(0), 62));
    const point = (tick: number, pitch: number) => ({ clientX: tickToX(view, tick) + 2, clientY: pitchToY(view, pitch) + view.rowH / 2 });
    const marks = async () => {
      canvasCalls(canvas).length = 0;
      await nextFrame();
      const calls = canvasCalls(canvas);
      const from = calls.findIndex((c) => c.op === "beginPath" && c === calls.find((d, i) => d.op === "beginPath" && calls[i + 1]?.op === "moveTo"));
      const end = calls.findIndex((c, i) => i > from && c.op === "setLineDash");
      return from < 0 ? [] : calls.slice(from, end).filter((c) => c.op === "moveTo").map((c) => c.args[0]);
    };
    const xOf = (tick: number) => Math.floor(tickToX(view, tick)) + 0.5;

    fireEvent.doubleClick(canvas, point(240, 60));
    expect(await marks()).toEqual([]);
    await act(() => h.controller.grooves.apply({ factoryName: SWING }, { kind: "track", trackId }));
    expect(await marks()).toEqual([xOf(240 + LATE_TICKS)]);

    fireEvent.pointerDown(canvas, { pointerId: 1, button: 0, ...point(240, 60) });
    fireEvent.pointerMove(canvas, { pointerId: 1, ...point(PPQ, 62) });
    // Nobody knows yet where it will sound.
    expect(await marks()).toEqual([]);
    fireEvent.pointerUp(canvas, { pointerId: 1, ...point(PPQ, 62) });
    const starts = () => trackNotes(h.song(), trackId, h.crdt).notes.map((n) => [n.startTick, n.note.pitch]);
    expect(starts()).toEqual([[PPQ, 62]]);
    expect(await marks()).toEqual([xOf(PPQ + LATE_TICKS)]);

    fireEvent.click(screen.getByRole("button", { name: "Commit groove" }));
    expect(starts()).toEqual([[PPQ + LATE_TICKS, 62]]);
    expect(screen.getByTestId("track-groove")).toHaveTextContent("None");
    expect(await marks()).toEqual([]);
    await act(() => h.controller.undo());
    expect(starts()).toEqual([[PPQ, 62]]);
    expect(screen.getByTestId("track-groove")).toHaveTextContent(SWING);
  });
});
