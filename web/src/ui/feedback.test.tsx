import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TEST_SESSION, createHarness, type HarnessOptions } from "../state/testHarness";
import { DawApp } from "./DawApp";
import { tappedBpmMilli } from "./TempoControls";

afterEach(cleanup);

async function open(opts?: HarnessOptions) {
  const h = createHarness(opts);
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await screen.findByTestId("transport-bar");
  await new Promise((r) => setTimeout(r));
  return h;
}

describe("renaming", () => {
  it("renames a track by clicking its name", async () => {
    const h = await open();
    const { id } = h.track("Guitar");
    const header = screen.getByTestId(`track-header-${id}`);
    fireEvent.click(within(header).getByText("Guitar"));
    const input = within(header).getByLabelText("Rename Guitar");
    fireEvent.change(input, { target: { value: "Lead" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(h.crdt.getSongState().tracks[id].name).toBe("Lead");
    expect(within(header).queryByRole("textbox")).toBeNull();
  });

  it("drops the edit on Escape", async () => {
    const h = await open();
    const { id } = h.track("Guitar");
    const header = screen.getByTestId(`track-header-${id}`);
    fireEvent.click(within(header).getByText("Guitar"));
    const input = within(header).getByRole("textbox");
    fireEvent.change(input, { target: { value: "Lead" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(h.crdt.getSongState().tracks[id].name).toBe("Guitar");
  });
});

describe("context menus", () => {
  it("replaces the browser's menu, except on text fields", async () => {
    const h = await open();
    expect(fireEvent.contextMenu(screen.getByTestId("transport-bar"))).toBe(false);
    const header = screen.getByTestId(`track-header-${h.track("Guitar").id}`);
    fireEvent.click(within(header).getByText("Guitar"));
    expect(fireEvent.contextMenu(within(header).getByRole("textbox"))).toBe(true);
    expect(screen.queryByTestId("context-menu")).toBeNull();
  });

  it("mutes from the track menu, and closes", async () => {
    const h = await open();
    const { id } = h.track("Guitar");
    fireEvent.contextMenu(screen.getByTestId(`track-header-${id}`));
    fireEvent.click(within(screen.getByTestId("context-menu")).getByText("Mute"));
    expect(h.crdt.getSongState().tracks[id].mute).toBe(true);
    expect(screen.queryByTestId("context-menu")).toBeNull();
  });

  it("renames from a mixer strip, and bypasses from a plugin card", async () => {
    const h = await open();
    const { id } = h.track("Guitar");
    fireEvent.contextMenu(screen.getByTestId(`mixer-strip-${id}`));
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const input = screen.getByLabelText("Mixer rename Guitar");
    fireEvent.change(input, { target: { value: "Lead" } });
    fireEvent.blur(input);
    expect(h.crdt.getSongState().tracks[id].name).toBe("Lead");

    await act(() => h.controller.addPlugin(id, "daw://builtin/eq4"));
    act(() => h.controller.toggleDockTab("fx"));
    const plugin = Object.values(h.crdt.getSongState().plugins).find((p) => p.track_id === id && !p.deleted)!;
    fireEvent.contextMenu(screen.getByTestId(`device-card-${plugin.id}`));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Bypass/ }));
    expect(h.crdt.getSongState().plugins[plugin.id].bypass).toBe(!plugin.bypass);
  });

  it("keeps its keys from the global shortcuts", async () => {
    const h = await open();
    fireEvent.contextMenu(screen.getByTestId(`track-header-${h.track("Guitar").id}`));
    const menu = screen.getByTestId("context-menu");
    fireEvent.keyDown(menu, { key: "l" });
    expect(h.controller.getSnapshot().loopEnabled).toBe(false);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement?.textContent).toContain("Rename");
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByTestId("context-menu")).toBeNull();
  });
});

describe("tempo and time signature pickers", () => {
  it("commits a typed tempo when the popover is dismissed", async () => {
    const h = await open();
    fireEvent.click(screen.getByTestId("tempo-picker"));
    fireEvent.change(screen.getByLabelText("Tempo BPM"), { target: { value: "97.5" } });
    fireEvent.pointerDown(document.body);
    expect(Object.values(h.crdt.getSongState().tempo_events).map((e) => e.bpm_milli)).toContain(97_500);
    expect(screen.getByTestId("tempo-picker").textContent).toBe("97.50");
  });

  it("averages taps", () => {
    expect(tappedBpmMilli([0])).toBeNull();
    expect(tappedBpmMilli([0, 505, 995, 1_500])).toBe(120_000);
  });

  it("picks a common time signature", async () => {
    const h = await open();
    fireEvent.click(screen.getByTestId("time-signature-picker"));
    fireEvent.click(screen.getByText("6/8"));
    expect(h.crdt.getSongState().meta).toMatchObject({ time_sig_num: 6, time_sig_den: 8 });
  });

  it("are plain readouts for a viewer", async () => {
    await open({ sync: { role: "viewer" } });
    expect(screen.queryByTestId("tempo-picker")).toBeNull();
  });
});

describe("loop bar", () => {
  it("toggles on a click, and turns on when a range is drawn", async () => {
    const h = await open();
    const canvas = screen.getByTestId("timeline-canvas");
    const press = (from: number, to: number) => {
      fireEvent.pointerDown(canvas, { button: 0, pointerId: 1, clientX: from, clientY: 4 });
      fireEvent.pointerMove(canvas, { pointerId: 1, clientX: to, clientY: 4 });
      fireEvent.pointerUp(canvas, { pointerId: 1, clientX: to, clientY: 4 });
    };
    press(100, 100);
    expect(h.controller.getSnapshot().loopEnabled).toBe(true);
    press(100, 100);
    expect(h.controller.getSnapshot().loopEnabled).toBe(false);
    act(() => h.controller.setLoopRange(0, 24_000));
    press(200, 400);
    expect(h.controller.getSnapshot().loopEnabled).toBe(true);
  });
});
