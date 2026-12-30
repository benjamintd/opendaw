import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TEST_SESSION, createHarness } from "../state/testHarness";
import { chooseOption, optionLabels } from "./controls/testing";
import { DawApp } from "./DawApp";

afterEach(cleanup);

async function mount() {
  const h = createHarness();
  const onRender = vi.fn();
  render(
    <Profiler id="app" onRender={onRender}>
      <DawApp controller={h.controller} session={TEST_SESSION} />
    </Profiler>,
  );
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  const select = (name: string) =>
    act(() => h.controller.selectTrack(Object.values(h.crdt.getSongState().tracks).find((t) => t.name === name)!.id));
  select("Guitar");
  fireEvent.keyDown(window, { key: "2" });
  const addList = () => screen.getByRole("combobox", { name: "Add Plugin" });
  const card = () => within(screen.getByRole("article"));
  return { ...h, onRender, select, addList, card };
}

describe("device cards", () => {
  it("switches the views of the lower panel, and names the track beside them", async () => {
    await mount();
    const views = within(screen.getByRole("group", { name: "Lower panel" }));
    expect(views.getByRole("button", { name: "Effects" })).toHaveAttribute("aria-pressed", "true");
    expect(within(screen.getByTestId("bottom-dock")).getByText("Guitar")).toBeInTheDocument();
    fireEvent.click(views.getByRole("button", { name: "Mixer" }));
    expect(screen.queryByTestId("fx-device-chain")).toBeNull();
    expect(screen.getByTestId("mixer-strips")).toBeInTheDocument();
  });

  it("adds an effect from the tile, and instruments only on an instrument track", async () => {
    const { addList, card, controller, select } = await mount();
    expect(addList()).toHaveTextContent("Add effect");
    expect(optionLabels(addList())).not.toContain("Synth");
    chooseOption(addList(), "Utility");
    await waitFor(() => expect(card().getByText("Utility")).toBeInTheDocument());

    await act(() => controller.addTrack("synth"));
    select("Synth 1");
    expect(addList()).toHaveTextContent("Add device");
    expect(optionLabels(addList())).toEqual(expect.arrayContaining(["Synth", "Utility"]));
  });

  it("shows the loaded preset, marks it as edited, and loads it afresh on a second choice", async () => {
    const { addList, card, controller } = await mount();
    chooseOption(addList(), "Amp & Drive");
    const preset = await waitFor(() => card().getByRole("combobox", { name: "Preset" }));
    const name = optionLabels(preset)[1];
    chooseOption(preset, name);
    await waitFor(() => expect(preset).toHaveTextContent(new RegExp(`^${name}$`)));

    const drive = card().getByRole("slider", { name: "Drive" });
    fireEvent.keyDown(drive, { key: "ArrowUp" });
    await act(async () => void fireEvent.keyUp(drive, { key: "ArrowUp" }));
    expect(preset).toHaveTextContent(`${name}edited`);
    fireEvent.click(preset);
    expect(within(screen.getByRole("listbox", { name: "Preset" })).getByRole("option", { selected: true })).toHaveTextContent(name);
    fireEvent.click(preset);

    chooseOption(preset, name);
    await waitFor(() => expect(preset).not.toHaveTextContent("edited"));
    await act(() => controller.undo());
    expect(preset).toHaveTextContent("edited");
  });

  it("keeps the less used actions in its menu", async () => {
    const { addList, card } = await mount();
    chooseOption(addList(), "Utility");
    await waitFor(() => expect(card().getByText("Utility")).toBeInTheDocument());
    const pick = (name: string) => {
      fireEvent.click(card().getByRole("button", { name: "Utility menu" }));
      fireEvent.click(screen.getByRole("menuitem", { name }));
    };
    pick("Save preset…");
    expect(screen.getByRole("dialog", { name: "Save preset" })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Save preset" })).toBeNull();
    pick("Remove plugin");
    await waitFor(() => expect(screen.queryByRole("article")).toBeNull());
  });

  it("turns a knob without a render", async () => {
    const { addList, card, onRender } = await mount();
    chooseOption(addList(), "Utility");
    await waitFor(() => expect(card().getByText("Utility")).toBeInTheDocument());
    const gain = card().getByRole("slider", { name: "Gain" });
    fireEvent.pointerDown(gain, { button: 0, pointerId: 1, clientY: 100 });
    onRender.mockClear();
    for (let y = 99; y > 60; y -= 1) fireEvent.pointerMove(gain, { pointerId: 1, clientY: y });
    expect(gain).not.toHaveAttribute("aria-valuetext", "0.0 dB");
    expect(onRender).not.toHaveBeenCalled();
    fireEvent.pointerUp(gain, { pointerId: 1 });
  });
});
