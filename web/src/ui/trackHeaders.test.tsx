import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TEST_SESSION, createHarness } from "../state/testHarness";
import { DawApp } from "./DawApp";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

async function mount(opts?: Parameters<typeof createHarness>[0]) {
  const h = createHarness(opts);
  const onRender = vi.fn();
  render(
    <Profiler id="app" onRender={onRender}>
      <DawApp controller={h.controller} session={TEST_SESSION} />
    </Profiler>,
  );
  await vi.waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  return { ...h, onRender };
}

describe("track headers (BEN-94)", () => {
  it("adds every kind of track from one menu", async () => {
    await mount();
    fireEvent.click(screen.getByRole("button", { name: "Add track" }));
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem").map((el) => el.textContent);
    expect(items).toEqual(["Add audio track", "Add synth", "Add piano", "Add drums", "Add bus"]);
  });

  it("sets the height of the tracks, and keeps the automation mode in reach in small ones", async () => {
    const { controller } = await mount();
    const pick = (name: string) => {
      fireEvent.click(screen.getByRole("button", { name: "Track height" }));
      fireEvent.click(screen.getByRole("menuitemcheckbox", { name }));
    };
    fireEvent.click(screen.getByRole("button", { name: "Track height" }));
    expect(screen.getByRole("menuitemcheckbox", { name: "Medium" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("button", { name: "Track height" }));
    pick("Small");
    expect(controller.getSnapshot().laneHeightMode).toBe("compact");
    expect(screen.queryByRole("slider", { name: "Drums Pan" })).toBeNull();
    expect(screen.getByRole("combobox", { name: "Drums automation mode" })).toBeEnabled();
    pick("Large");
    expect(screen.getByLabelText("Delete Drums")).toBeEnabled();
  });

  it("neither selects the track nor renders for its buttons and its pan knob", async () => {
    const { controller, track, onRender } = await mount();
    act(() => controller.selectTrack(track("Bass").id));
    const header = within(screen.getByTestId(`track-header-${track("Drums").id}`));
    for (const button of header.getAllByRole("button")) fireEvent.click(button);
    expect(controller.getSnapshot().selectedTrackId).toBe(track("Bass").id);

    const pan = header.getByRole("slider", { name: "Drums Pan" });
    fireEvent.pointerDown(pan, { button: 0, pointerId: 1, clientX: 0, clientY: 0 });
    onRender.mockClear();
    for (let x = 1; x <= 20; x += 1) fireEvent.pointerMove(pan, { pointerId: 1, clientX: x, clientY: 0 });
    expect(onRender).not.toHaveBeenCalled();
    expect(pan.getAttribute("aria-valuetext")).toMatch(/^R/);
    expect(screen.getByTestId(`header-pan-${track("Drums").id}-readout`)).toHaveTextContent(/^R/);
    fireEvent.pointerUp(pan, { pointerId: 1 });
  });

  it("offers no exact pan value to a listener", async () => {
    const { track } = await mount({ sync: { role: "viewer" } });
    fireEvent.contextMenu(screen.getByTestId(`header-pan-${track("Drums").id}`));
    expect(screen.queryByRole("menuitem", { name: "Set value…" })).toBeNull();
    expect(screen.getByTestId("add-track")).toBeDisabled();
  });
});
