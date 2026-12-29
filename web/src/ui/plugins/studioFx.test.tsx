import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BUILTIN_PLUGINS, pluginParamKey } from "../../contracts";
import { TEST_SESSION, createHarness } from "../../state/testHarness";
import { isOnLowLatencyPath } from "../../state/tracks";
import { DawApp } from "../DawApp";
import { createParamTaper } from "../tapers";
import { formatParamValue } from "../meters";
import { PRESETS } from "./presets";

const uri = (name: string) => `daw://builtin/${name}`;
const descriptor = (name: string) => BUILTIN_PLUGINS.find((d) => d.uri === uri(name))!;
const paramId = (plugin: string, key: string) => descriptor(plugin).params.find((p) => p.key === key)!.param_id;

afterEach(cleanup);

async function mount() {
  const h = createHarness();
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  fireEvent.keyDown(window, { key: "2" });
  const audio = Object.values(h.crdt.getSongState().tracks).find((t) => t.kind === "audio" && !t.deleted)!;
  /** Adds a plugin and returns its id and card. */
  const add = async (name: string, trackId = audio.id) => {
    await act(async () => {
      h.controller.selectTrack(trackId);
      await h.controller.addPlugin(trackId, uri(name));
    });
    const plugin = Object.values(h.crdt.getSongState().plugins).find(
      (p) => p.plugin_uri === uri(name) && p.track_id === trackId && !p.deleted,
    )!;
    return { id: plugin.id, card: within(screen.getByTestId(`device-card-${plugin.id}`)) };
  };
  const param = (id: string, n: number) => h.crdt.getSongState().plugin_params[pluginParamKey(id, n)];
  return { ...h, audio, add, param };
}

describe("studio effects", () => {
  it("has valid presets, for every effect of the phase", () => {
    expect(Object.keys(PRESETS).sort()).toEqual(["drive", "gate", "limiter", "mod", "utility"].map(uri));
    for (const [pluginUri, presets] of Object.entries(PRESETS)) {
      const { params } = BUILTIN_PLUGINS.find((d) => d.uri === pluginUri)!;
      expect(new Set(presets.map((p) => p.name)).size).toBe(presets.length);
      for (const preset of presets) {
        for (const [key, value] of Object.entries(preset.params)) {
          const param = params.find((p) => p.key === key);
          expect(param, `${preset.name}: ${key}`).toBeDefined();
          expect(value, `${preset.name}: ${key}`).toBeGreaterThanOrEqual(param!.min);
          expect(value, `${preset.name}: ${key}`).toBeLessThanOrEqual(param!.max);
          if (param!.unit === "enum") expect(param!.enum_labels?.[value]).toBeDefined();
        }
      }
    }
  });

  it("applies a preset over all parameters as one batch and one undo step", async () => {
    const { add, param, sync, controller } = await mount();
    const { id, card } = await add("drive");
    const [model, drive, tone] = ["model", "drive_db", "tone_hz"].map((key) => paramId("drive", key));
    await act(() => controller.setPluginParam(id, tone, 900));
    await act(() => controller.setPluginParam(id, paramId("drive", "output_db"), -20));
    const before = sync.appliedBatches.length;
    fireEvent.change(card.getByRole("combobox", { name: "Preset" }), { target: { value: "Edge of Breakup" } });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(before + 1));
    expect(sync.appliedBatches[before]).toMatchObject({ label: "Preset Edge of Breakup" });
    expect([param(id, model), param(id, drive), param(id, tone)]).toEqual([0, 14, 7000]);
    expect(param(id, paramId("drive", "output_db"))).toBe(0);
    await act(() => controller.undo());
    expect(param(id, tone)).toBe(900);
    expect(param(id, paramId("drive", "output_db"))).toBe(-20);
    expect(param(id, drive)).toBeUndefined();
  });

  it("shows choices by name, and redraws the graph for them", async () => {
    const { add, param } = await mount();
    const { id, card } = await add("drive");
    const model = within(card.getByRole("radiogroup", { name: "Model" }));
    const choice = (name: string) => model.getByRole("radio", { name });
    expect(model.getAllByRole("radio").map((o) => o.textContent)).toEqual(["Clean", "Crunch", "Tube", "Fuzz"]);
    expect(choice("Crunch")).toBeChecked();
    const curve = () => screen.getByTestId(`plugin-graph-${id}`).querySelector('[data-part="curve"]')!.getAttribute("d");
    const crunch = curve();
    fireEvent.click(choice("Fuzz"));
    await waitFor(() => expect(param(id, paramId("drive", "model"))).toBe(3));
    expect(choice("Fuzz")).toBeChecked();
    expect(curve()).not.toBe(crunch);

    const engine = descriptor("synth").params.find((p) => p.key === "engine")!;
    expect(engine.enum_labels).toEqual(["Analog", "FM", "Waveshaper", "Strings"]);
    expect(formatParamValue(engine.unit, 2, engine.enum_labels)).toBe("Waveshaper");
    expect([0, 0.3, 0.5, 1].map(createParamTaper(engine).uToValue)).toEqual([0, 1, 2, 3]);
  });

  it.each(["limiter", "gate", "drive", "mod", "utility"])("draws %s at the ends of every range", async (name) => {
    const { add, controller } = await mount();
    const { id } = await add(name);
    const graph = screen.getByTestId(`device-card-${id}`);
    for (const p of descriptor(name).params) {
      for (const value of [p.min, p.max]) {
        await act(() => controller.setPluginParam(id, p.param_id, value));
        expect(graph.innerHTML, `${p.key} ${value}`).not.toMatch(/NaN|Infinity/);
      }
    }
  });

  it.each([
    ["limiter", "ceiling", 0, 30, "ceiling_db"],
    ["limiter", "gain", -30, 0, "gain_db"],
    ["gate", "threshold", 30, 0, "threshold_db"],
    ["gate", "range", 0, -30, "range_db"],
    ["drive", "drive", -20, 0, "drive_db"],
    ["mod", "lfo", 20, 0, "rate_hz"],
    ["utility", "width", 0, 20, "width_pct"],
    ["utility", "mono", 50, 0, "mono_below_hz"],
  ])("moves the %s node %s with the pointer", async (name, node, dx, dy, key) => {
    const { add, param } = await mount();
    const { id } = await add(name);
    const el = screen.getByTestId(`plugin-node-${id}-${node}`);
    const at = () => /\(([-\d.]+) ([-\d.]+)\)/.exec(el.getAttribute("transform")!)!.slice(1).map(Number);
    const [x, y] = at();
    fireEvent.pointerDown(el, { pointerId: 1, button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 100 + dx, clientY: 100 + dy });
    fireEvent.pointerUp(el, { pointerId: 1 });
    await waitFor(() => expect(param(id, paramId(name, key))).toBeDefined());
    // The mono node waits 6 px inside the left edge while it is off.
    if (dx) expect(Math.abs(at()[0] - x - dx)).toBeLessThanOrEqual(node === "mono" ? 6 : 0.1);
    if (dy) expect(at()[1] - y).toBeCloseTo(dy, 0);
  });

  it("marks a latent plugin on the armed path while low-latency mode has it off", async () => {
    const { add, controller, crdt, audio } = await mount();
    const master = crdt.getSongState().meta.master_track_id;
    const { id } = await add("limiter", master);
    const badge = () => screen.queryByTestId(`plugin-ll-${id}`);
    expect(badge()).toBeNull();
    await act(() => controller.toggleArmTrack(audio.id));
    act(() => controller.selectTrack(master));
    expect(badge()).toBeNull();
    act(() => controller.toggleLowLatencyMode());
    expect(badge()).toHaveTextContent("LL");
    await act(() => controller.togglePluginBypass(id));
    expect(badge()).toBeNull();
    // The path is only the armed track's way to Master.
    const song = crdt.getSongState();
    const other = Object.values(song.tracks).find((t) => t.kind === "audio" && !t.deleted && t.id !== audio.id)!;
    const on = { lowLatencyMode: true, armedTrackId: audio.id };
    expect(isOnLowLatencyPath(song, on, audio.id)).toBe(true);
    expect(isOnLowLatencyPath(song, on, other.id)).toBe(false);
    expect(isOnLowLatencyPath(song, { ...on, armedTrackId: null }, master)).toBe(false);
  });
});
