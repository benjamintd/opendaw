import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TEST_SESSION, createHarness, type HarnessOptions } from "../state/testHarness";
import { chooseOption } from "./controls/testing";
import { DawApp } from "./DawApp";

afterEach(cleanup);

async function mount(opts: HarnessOptions = {}) {
  const h = createHarness(opts);
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  return { ...h, snap: () => h.controller.getSnapshot() };
}

const button = (name: string) => screen.getByRole("button", { name });
const inBar = () => within(screen.getByTestId("transport-bar"));

describe("top bar", () => {
  it("closes the bottom panel and brings it back on the same tab", async () => {
    const { snap } = await mount();
    fireEvent.keyDown(window, { key: "2" });
    expect(button("Bottom panel")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(button("Bottom panel"));
    expect(button("Bottom panel")).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByTestId("bottom-dock")).toBeNull();
    fireEvent.click(button("Bottom panel"));
    expect(snap()).toMatchObject({ dockOpen: true, dockTab: "fx" });
  });

  it("opens the right panel on the tab it was closed on", async () => {
    const { snap } = await mount();
    fireEvent.click(button("Export (Cmd+Shift+E)"));
    expect(button("Right panel")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(button("Right panel"));
    expect(snap().rightDrawerOpen).toBe(false);
    fireEvent.click(button("Right panel"));
    expect(snap()).toMatchObject({ rightDrawerOpen: true, rightDrawerTab: "export" });
  });

  it("gives a viewer the right panel, but no export", async () => {
    const { snap } = await mount({ sync: { role: "viewer" } });
    expect(screen.queryByRole("button", { name: "Export (Cmd+Shift+E)" })).toBeNull();
    fireEvent.click(button("Right panel"));
    expect(snap()).toMatchObject({ rightDrawerOpen: true, rightDrawerTab: "activity" });
  });

  it("holds the metronome volume and the count-in in one menu", async () => {
    const { snap } = await mount();
    fireEvent.click(button("Metronome Settings"));
    const menu = within(screen.getByRole("dialog", { name: "Metronome Settings" }));
    const volume = menu.getByRole("slider", { name: "Metronome Gain" });
    fireEvent.keyDown(volume, { key: "ArrowUp" });
    fireEvent.keyUp(volume, { key: "ArrowUp" });
    expect(snap().metronomeGain).toBeCloseTo(0.51);
    expect(menu.getByRole("button", { name: "1 bar" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(menu.getByRole("button", { name: "2 bars" }));
    expect(snap().countInBars).toBe(2);
    fireEvent.click(menu.getByRole("button", { name: "Off" }));
    expect(snap().countInBars).toBe(0);
  });

  it("shows the octave of the laptop keys while they are on", async () => {
    const { controller } = await mount();
    const keys = button("Computer keys");
    expect(keys).toHaveAttribute("data-tip", "Play with laptop keys (Shift+K)");
    expect(keys).toHaveTextContent("Keys");
    fireEvent.click(keys);
    expect(keys).toHaveAttribute("aria-pressed", "true");
    expect(keys).toHaveTextContent("C4");
    act(() => controller.noteInput.setKeysOctave(2));
    expect(keys).toHaveTextContent("C2");

    fireEvent.click(button("Keys Settings"));
    const octave = screen.getByRole("slider", { name: "Keys octave" });
    fireEvent.keyDown(octave, { key: "ArrowUp" });
    fireEvent.keyUp(octave, { key: "ArrowUp" });
    expect(keys).toHaveTextContent("C3");
    expect(screen.getByRole("slider", { name: "Keys velocity" })).toHaveAttribute("aria-valuenow", "100");
  });

  it("keeps low latency in the menu, and in view while it is on", async () => {
    const { snap } = await mount();
    const name = "Low-Latency Record Mode";
    expect(inBar().queryByRole("button", { name })).toBeNull();
    fireEvent.click(button("More"));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name }));
    expect(snap().lowLatencyMode).toBe(true);
    fireEvent.click(inBar().getByRole("button", { name }));
    expect(snap().lowLatencyMode).toBe(false);
  });

  it("opens audio setup from the menu", async () => {
    const { snap } = await mount();
    fireEvent.click(button("More"));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Audio Setup" }));
    expect(snap()).toMatchObject({ rightDrawerOpen: true, rightDrawerTab: "audio" });
  });

  it("picks the snap grid", async () => {
    const { snap } = await mount();
    chooseOption(screen.getByRole("combobox", { name: "Snap grid" }), "1 bar");
    expect(snap().snapGrid).toBe("1bar");
  });
});
