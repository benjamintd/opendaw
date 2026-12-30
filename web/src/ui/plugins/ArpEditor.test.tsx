import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BUILTIN_PLUGINS, pluginParamKey } from "../../contracts";
import { TEST_SESSION, createHarness } from "../../state/testHarness";
import { DawApp } from "../DawApp";
import { arpPattern } from "./arpGraph";

const ARP = "daw://builtin/arp";
const paramId = (key: string) =>
  BUILTIN_PLUGINS.find((d) => d.uri === ARP)!.params.find((p) => p.key === key)!.param_id;

afterEach(cleanup);

async function mount() {
  const h = createHarness();
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  fireEvent.keyDown(window, { key: "2" });
  await act(() => h.controller.addTrack("synth"));
  const track = h.controller.getSnapshot().selectedTrackId!;
  await act(() => h.controller.addPlugin(track, ARP));
  const { id } = Object.values(h.crdt.getSongState().plugins).find((p) => p.plugin_uri === ARP && !p.deleted)!;
  const card = within(screen.getByTestId(`device-card-${id}`));
  const param = (key: string) => h.crdt.getSongState().plugin_params[pluginParamKey(id, paramId(key))];
  const notes = () => screen.getByTestId(`plugin-graph-${id}`).querySelector('[data-part="loud"]')!.getAttribute("d");
  return { ...h, id, card, param, notes };
}

describe("arpeggiator", () => {
  it("sits before the instrument, behind a line of its own", async () => {
    const { id } = await mount();
    const chain = screen.getByTestId("fx-device-chain");
    const cards = [...chain.querySelectorAll("article")].map((el) => el.getAttribute("data-testid"));
    expect(cards[0]).toBe(`device-card-${id}`);
    expect(within(chain).getByTestId("fx-midi-separator")).toBeInTheDocument();
  });

  it("changes the pattern, and shows it", async () => {
    const { card, param, notes, sync } = await mount();
    const before = sync.appliedBatches.length;
    const up = notes();
    fireEvent.click(within(card.getByRole("radiogroup", { name: "Style" })).getByRole("radio", { name: "Down" }));
    await waitFor(() => expect(param("style")).toBe(1));
    expect(notes()).not.toBe(up);
    fireEvent.click(within(card.getByRole("radiogroup", { name: "Rate" })).getByRole("radio", { name: "1/8" }));
    await waitFor(() => expect(param("rate")).toBe(3));
    fireEvent.click(card.getByRole("button", { name: "Latch" }));
    await waitFor(() => expect(param("latch")).toBe(1));
    expect(sync.appliedBatches).toHaveLength(before + 3);
  });

  it("uses the fixed velocity only in that mode", async () => {
    const { card, param } = await mount();
    const velocity = () => card.getByRole("slider", { name: /Fixed Velocity/ });
    expect(velocity()).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(within(card.getByRole("radiogroup", { name: "Velocity Mode" })).getByRole("radio", { name: "Fixed" }));
    await waitFor(() => expect(param("velocity_mode")).toBe(1));
    expect(velocity()).toHaveAttribute("aria-disabled", "false");
  });

  it("draws what the engine plays", () => {
    const pitches = (style: number, octaves: number) => arpPattern(style, octaves).map((s) => s.pitches);
    expect(pitches(0, 1).flat()).toEqual([0, 4, 7, 0, 4, 7, 0, 4]);
    expect(pitches(1, 1).flat()).toEqual([7, 4, 0, 7, 4, 0, 7, 4]);
    expect(pitches(2, 1).flat()).toEqual([0, 4, 7, 4, 0, 4, 7, 4]);
    expect(pitches(3, 1).flat()).toEqual([7, 4, 0, 4, 7, 4, 0, 4]);
    expect(pitches(4, 2).flat()).toEqual([0, 7, 4, 12, 19, 16, 0, 7]);
    expect(pitches(6, 2).slice(0, 3)).toEqual([[0, 4, 7], [12, 16, 19], [0, 4, 7]]);
  });
});
