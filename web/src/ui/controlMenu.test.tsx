import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TEST_SESSION, createHarness } from "../state/testHarness";
import { DawApp } from "./DawApp";

afterEach(cleanup);

async function mount(opts?: Parameters<typeof createHarness>[0]) {
  const h = createHarness(opts);
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await vi.waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  const drums = h.track("Drums").id;
  const lanes = () => h.controller.getSnapshot().automationLanes.get(drums)?.map((l) => l.label);
  const items = () =>
    within(screen.getByTestId("context-menu")).getAllByRole("menuitem").map((el) => el.textContent);
  const pick = (name: string) => fireEvent.click(screen.getByRole("menuitem", { name }));
  return { ...h, drums, lanes, items, pick };
}

describe("right-click on a control", () => {
  it("adds the lane of a fader, a pan and a knob", async () => {
    const m = await mount();
    fireEvent.contextMenu(screen.getByTestId(`header-gain-${m.drums}`));
    expect(m.items()).toEqual(["Add automation lane", "MIDI Learn"]);
    m.pick("Add automation lane");
    expect(m.lanes()).toEqual(["Gain"]);

    fireEvent.contextMenu(screen.getByTestId(`mixer-pan-${m.drums}`));
    m.pick("Add automation lane");
    fireEvent.keyDown(window, { key: "2" });
    fireEvent.contextMenu(screen.getByRole("slider", { name: "Mid Freq" }));
    m.pick("Add automation lane");
    expect(m.lanes()).toEqual(["Gain", "Pan", "4-Band EQ: Mid Freq"]);
  });

  it("shows and clears what is automated", async () => {
    const m = await mount();
    await m.controller.addAutomationPoint({ type: "track_gain", value: m.drums }, 960, -6);
    fireEvent.contextMenu(screen.getByTestId(`header-gain-${m.drums}`));
    expect(m.items()).toEqual(["Show automation", "Clear automation", "MIDI Learn"]);
    m.pick("Clear automation");
    await vi.waitFor(() => expect(m.controller.isTargetAutomated({ kind: "track_gain", trackId: m.drums })).toBe(false));
  });

  it("works on switches and choices, and lets a listener only look", async () => {
    const m = await mount();
    await m.controller.addPlugin(m.drums, "daw://builtin/filter");
    fireEvent.keyDown(window, { key: "2" });
    const card = screen.getAllByRole("article").at(-1)!;
    for (const control of [...within(card).getAllByRole("radiogroup"), ...card.querySelectorAll(".daw-led-toggle")]) {
      fireEvent.contextMenu(control);
      expect(m.items()).toEqual(["Add automation lane", "MIDI Learn"]);
    }
    cleanup();

    const song = m.crdt.getSongState();
    const viewer = await mount({ sync: { role: "viewer" }, song });
    fireEvent.contextMenu(screen.getByTestId(`header-gain-${viewer.drums}`));
    expect(viewer.items()).toEqual(["Add automation lane"]);
    viewer.pick("Add automation lane");
    expect(viewer.lanes()).toEqual(["Gain"]);
    expect(viewer.sync.appliedBatches).toHaveLength(0);
  });
});
