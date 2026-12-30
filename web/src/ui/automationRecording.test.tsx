import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canvasCalls } from "../../vitest.setup";
import { BUILTIN_PLUGINS, PPQ, type PreviewTarget } from "../contracts";
import type { Ride } from "../state/automationRecorder";
import { TEST_SESSION, createHarness } from "../state/testHarness";
import { drawAutomationLanes, valueToLaneY, visibleAutomationLanes } from "./automationLane";
import { chooseOption } from "./controls/testing";
import { DawApp } from "./DawApp";
import { createView } from "./timelineView";
import { COLORS } from "./tokens";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

async function mount(opts?: Parameters<typeof createHarness>[0]) {
  const h = createHarness(opts);
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await vi.waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  const drums = h.track("Drums").id;
  const gain: PreviewTarget = { kind: "track_gain", trackId: drums };
  const view = () =>
    createView({ widthPx: 800, heightPx: 400 }, { x: 0, y: 0 }, h.controller.getSnapshot(), h.crdt);
  const points = () => Object.values(h.crdt.getSongState().automation_points).filter((p) => !p.deleted);
  return { ...h, drums, gain, view, points };
}

describe("automation recording in the UI (PRD 0012 §3.5)", () => {
  it("sets the mode in the track header, and shows what is being written", async () => {
    const m = await mount();
    const key = `track_gain:${m.drums}`;
    const mode = screen.getByRole("combobox", { name: "Drums automation mode" });
    const other = screen.getByRole("combobox", { name: "Guitar automation mode" });
    const arm = screen.getByRole("button", { name: "Automation Arm" });
    const look = (select: HTMLElement) => select.closest("[data-state]")!.getAttribute("data-state");
    expect(mode).toHaveTextContent("Read");
    const selected = m.controller.getSnapshot().selectedTrackId;
    chooseOption(mode, "Touch");
    chooseOption(other, "Latch");
    chooseOption(other, "Read");
    expect(m.controller.getSnapshot().selectedTrackId).toBe(selected);
    expect([look(mode), look(other)]).toEqual(["on", "read"]);
    expect(m.controller.getSnapshot().automationModeByTrack[m.drums]).toBe("touch");

    act(() => {
      m.controller.showAutomationLane(m.gain);
      m.controller.togglePlayStop();
      m.controller.beginParamDrag(m.gain);
      m.controller.updateParamDrag(m.gain, -12);
    });
    expect(screen.getByTestId(`auto-lane-writing-${key}`)).toBeInTheDocument();
    expect([look(mode), look(other)]).toEqual(["writing", "read"]);
    expect(arm).toHaveAttribute("data-tone", "record");

    await act(() => m.controller.endParamDrag(m.gain));
    expect(screen.queryByTestId(`auto-lane-writing-${key}`)).toBeNull();
    expect(look(mode)).toBe("on");
    expect(arm).not.toHaveAttribute("data-tone");
    expect(m.points().length).toBeGreaterThan(0);
  });

  it("arms and disarms automation in the top bar, but not for a listener", async () => {
    await mount();
    const arm = screen.getByRole("button", { name: "Automation Arm" });
    expect(arm).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(arm);
    expect(arm).toHaveAttribute("aria-pressed", "false");
    cleanup();
    await mount({ sync: { role: "viewer" } });
    expect(screen.getByRole("button", { name: "Automation Arm" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Drums automation mode" })).toBeDisabled();
  });

  it("draws the ride up to the playhead, in steps for a switch", async () => {
    const m = await mount();
    act(() => m.controller.showAutomationLane(m.gain));
    const view = m.view();
    const index = m.controller.getAutomationIndex();
    const [{ meta, topPx, heightPx }] = visibleAutomationLanes(view, index, null);
    const draw = (stepped: boolean, playheadX: number) => {
      const ride = {
        lane: { stepped },
        startTick: PPQ,
        samples: [{ tick: PPQ, value: -12 }, { tick: PPQ * 2, value: 0 }],
      } as unknown as Ride;
      const canvas = document.createElement("canvas");
      drawAutomationLanes(canvas.getContext("2d")!, {
        view,
        index,
        selectedIds: new Set(),
        draft: null,
        hoveredPointId: null,
        rides: new Map([[meta.key, ride]]),
        playheadX,
      });
      const calls = canvasCalls(canvas);
      expect(calls.some((c) => c.op === "stroke" && c.strokeStyle === COLORS.sem.record)).toBe(true);
      return calls.filter((c) => c.op === "lineTo").slice(-(stepped ? 5 : 3)).map((c) => c.args);
    };
    const y = (value: number) => valueToLaneY(topPx, heightPx, meta.taper, value);
    const beatPx = PPQ * view.pxPerTick;
    expect(draw(false, beatPx * 3)).toEqual([[beatPx, y(-12)], [beatPx * 2, y(0)], [beatPx * 3, y(0)]]);
    expect(draw(true, 0).slice(-3)).toEqual([[beatPx * 2, y(-12)], [beatPx * 2, y(0)], [beatPx * 2, y(0)]]);
  });

  it("types a value for the selected points of a lane", async () => {
    const m = await mount();
    // Room for every row, so that showing a lane does not scroll.
    Object.defineProperty(screen.getByTestId("track-headers-scroll"), "clientHeight", { value: 400 });
    await act(async () => {
      m.controller.showAutomationLane(m.gain);
      await m.controller.addAutomationPoint({ type: "track_gain", value: m.drums }, PPQ * 4, -12);
    });
    act(() => m.controller.selectAutomationPoints(m.points().map((p) => p.id)));
    const point = m.points().find((p) => p.tick === PPQ * 4)!;
    const [{ meta, topPx, heightPx }] = visibleAutomationLanes(m.view(), m.controller.getAutomationIndex(), null);
    const at = {
      clientX: point.tick * m.view().pxPerTick,
      clientY: valueToLaneY(topPx, heightPx, meta.taper, point.value),
    };
    const type = (text: string) => {
      fireEvent.contextMenu(screen.getByTestId("timeline-canvas"), at);
      fireEvent.click(screen.getByRole("menuitem", { name: "Set value…" }));
      const input = screen.getByRole("textbox", { name: "Gain value" });
      fireEvent.change(input, { target: { value: text } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(screen.queryByRole("textbox", { name: "Gain value" })).toBeNull();
    };
    const batches = m.sync.appliedBatches.length;
    type("loud");
    expect(m.sync.appliedBatches).toHaveLength(batches);
    type("-3.5 dB");
    await vi.waitFor(() => expect(m.points().map((p) => p.value)).toEqual([-3.5, -3.5]));
    expect(m.sync.appliedBatches).toHaveLength(batches + 1);
  });

  it("flips a switch from what is heard, not from the static value", async () => {
    const m = await mount();
    const cab = BUILTIN_PLUGINS.flatMap((d) => d.params.map((param) => ({ uri: d.uri, param }))).find(
      ({ param }) => param.key === "cab_sim",
    )!;
    await act(() => m.controller.addPlugin(m.drums, cab.uri));
    const plugin = Object.values(m.crdt.getSongState().plugins).find((p) => p.plugin_uri === cab.uri)!;
    fireEvent.keyDown(window, { key: "2" });
    const card = within(screen.getByTestId(`device-card-${plugin.id}`));
    const flipped = 1 - Math.round(cab.param.default);
    vi.spyOn(m.controller, "liveParamValue").mockReturnValue(flipped);
    const set = vi.spyOn(m.controller, "setPluginParam");
    fireEvent.click(card.getByRole("button", { name: cab.param.name }));
    expect(set).toHaveBeenCalledWith(plugin.id, cab.param.param_id, 1 - flipped);
  });
});
