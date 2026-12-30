import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BUILTIN_PLUGINS, pluginParamKey } from "../../contracts";
import { TEST_SESSION, createHarness } from "../../state/testHarness";
import { DawApp } from "../DawApp";
import { chordShifts } from "./chordGraph";
import { syncedLengthMs } from "./noteLengthGraph";

afterEach(cleanup);

async function mount(name: string) {
  const uri = `daw://builtin/${name}`;
  const h = createHarness();
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  fireEvent.keyDown(window, { key: "2" });
  await act(() => h.controller.addTrack("synth"));
  await act(() => h.controller.addPlugin(h.controller.getSnapshot().selectedTrackId!, uri));
  const { id } = Object.values(h.crdt.getSongState().plugins).find((p) => p.plugin_uri === uri && !p.deleted)!;
  const params = BUILTIN_PLUGINS.find((d) => d.uri === uri)!.params;
  const param = (key: string) =>
    h.crdt.getSongState().plugin_params[pluginParamKey(id, params.find((p) => p.key === key)!.param_id)];
  const graph = screen.getByTestId(`plugin-graph-${id}`);
  const part = (name: string) => graph.querySelector(`[data-part="${name}"]`)!;
  return { ...h, id, card: within(screen.getByTestId(`device-card-${id}`)), param, part };
}

type Card = Awaited<ReturnType<typeof mount>>["card"];
const choose = (card: Card, group: string, choice: string) =>
  fireEvent.click(within(card.getByRole("radiogroup", { name: group })).getByRole("radio", { name: choice }));

describe("the editors of the MIDI effects", () => {
  it("has a knob for every voice of a chord, and none for a voice that is off", async () => {
    const { id, card, param, part } = await mount("chord");
    const first = screen.getByTestId("fx-device-chain").querySelector("article");
    expect(first).toHaveAttribute("data-testid", `device-card-${id}`);
    expect(part("hud")).toHaveTextContent("+4 +7");
    expect(card.getByRole("slider", { name: /Voice 3/ })).toHaveAttribute("aria-valuetext", "Off");
    const voice = card.getByRole("slider", { name: /Voice 3/ });
    fireEvent.keyDown(voice, { key: "End" });
    fireEvent.keyUp(voice, { key: "End" });
    await waitFor(() => expect(param("shift_3")).toBe(24));
    expect(part("hud")).toHaveTextContent("+4 +7 +24");
    expect(chordShifts({ shift_1: 7, shift_2: 0, shift_3: 7, shift_4: -12, shift_5: 0 })).toEqual([7, -12]);
  });

  it("shows where a scale puts the notes", async () => {
    const { card, param, part } = await mount("scale");
    const moved = part("moved").getAttribute("d");
    choose(card, "Mode", "Filter");
    await waitFor(() => expect(param("mode")).toBe(3));
    expect(moved).not.toBe("");
    expect(part("moved")).toHaveAttribute("d", "");
    choose(card, "Root", "A");
    await waitFor(() => expect(param("root")).toBe(9));
    choose(card, "Scale", "Pent Min");
    await waitFor(() => expect(param("scale")).toBe(7));
    expect(part("hud")).toHaveTextContent("5 notes");
  });

  it("gives every note one velocity in fixed mode", async () => {
    const { card, param, part } = await mount("velocity");
    expect(part("hud")).toHaveTextContent("1–127");
    fireEvent.click(card.getByRole("button", { name: "Fixed" }));
    await waitFor(() => expect(param("fixed_mode")).toBe(1));
    expect(card.getByRole("slider", { name: /Lowest Velocity/ })).toHaveAttribute("aria-disabled", "true");
    expect(card.getByRole("slider", { name: /Highest Velocity/ })).toHaveAttribute("aria-disabled", "false");
    expect(part("hud")).toHaveTextContent(/^127$/);
  });

  it("takes the length of a note from the tempo or in ms", async () => {
    const { card, param, part } = await mount("note_length");
    const length = () => card.getByRole("slider", { name: /^Length/ });
    expect(length()).toHaveAttribute("aria-disabled", "true");
    expect(part("hud")).toHaveTextContent("1/8 · 250");
    fireEvent.click(card.getByRole("button", { name: "Sync" }));
    await waitFor(() => expect(param("sync")).toBe(0));
    expect(length()).toHaveAttribute("aria-disabled", "false");
    choose(card, "Trigger", "Note Off");
    await waitFor(() => expect(param("trigger")).toBe(1));
    expect(syncedLengthMs(3, 60)).toBe(1_000);
  });
});
