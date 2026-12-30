import "@testing-library/jest-dom/vitest";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_PLUGINS, pluginParamKey } from "../../contracts";
import { createDemoSongState } from "../../state/demoSong";
import { TEST_SESSION, createHarness, type HarnessOptions } from "../../state/testHarness";
import { DawApp } from "../DawApp";
import { EQ4_GRAPH } from "./eq4Graph";
import { graphFor, hasStudioEditor } from "./PluginEditor";

const EQ = "01940000-0000-7000-8000-000000000101";
const COMP = "01940000-0000-7000-8000-000000000102";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function mount(opts: HarnessOptions = {}) {
  const h = createHarness(opts);
  render(
    <StrictMode>
      <DawApp controller={h.controller} session={TEST_SESSION} />
    </StrictMode>,
  );
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  fireEvent.keyDown(window, { key: "2" });
  const param = (plugin: string, id: number) => h.crdt.getSongState().plugin_params[pluginParamKey(plugin, id)];
  return { ...h, param };
}

const node = (plugin: string, id: string) => screen.getByTestId(`plugin-node-${plugin}-${id}`);
const curve = (plugin: string) =>
  screen.getByTestId(`plugin-graph-${plugin}`).querySelector('[data-part="curve"]')!.getAttribute("d");
const slider = (plugin: string, name: string) =>
  within(screen.getByTestId(`device-card-${plugin}`)).getByRole("slider", { name });

function drag(el: Element, dx: number, dy: number, init: MouseEventInit = {}) {
  fireEvent.pointerDown(el, { pointerId: 1, button: 0, clientX: 100, clientY: 100 });
  for (let i = 1; i <= 10; i += 1) {
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 100 + (dx * i) / 10, clientY: 100 + (dy * i) / 10, ...init });
  }
}
const release = (el: Element) => {
  fireEvent.pointerUp(el, { pointerId: 1 });
  fireEvent.lostPointerCapture(el, { pointerId: 1 });
};

describe("visual plugin editors", () => {
  it("commits a frequency + gain drag as one batch and one undo step, without rendering on the way", async () => {
    const { controller, sync, param } = await mount();
    const mid = node(EQ, "mid");
    const flat = curve(EQ);
    const rendered = vi.fn();
    const stop = controller.subscribe(rendered);
    drag(mid, 40, -30);
    expect(rendered).not.toHaveBeenCalled();
    stop();
    expect(sync.appliedBatches).toHaveLength(0);
    expect(curve(EQ)).not.toBe(flat);
    expect(slider(EQ, "Mid Gain")).toHaveAttribute("aria-valuetext", "+8.4 dB");
    release(mid);
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(1));
    expect(sync.appliedBatches[0]).toMatchObject({
      label: "Drums · Mid Freq 1.00 → 2.48 kHz, Mid Gain 0.0 → +8.4 dB",
    });
    expect(sync.appliedBatches[0].writes).toHaveLength(2);
    expect(param(EQ, 5)).toBeCloseTo(1000 * 10 ** ((40 / 304) * 3), 0);
    expect(param(EQ, 6)).toBeCloseTo((30 / 86) * 24, 3);
    await act(() => controller.undo());
    expect(curve(EQ)).toBe(flat);
    expect(slider(EQ, "Mid Freq")).toHaveAttribute("aria-valuetext", "1.00 kHz");
  });

  it("changes only Q with Alt+drag, and with the wheel once it rests", async () => {
    const { sync, param } = await mount();
    const mid = node(EQ, "mid");
    drag(mid, 40, -30, { altKey: true });
    release(mid);
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(1));
    expect(sync.appliedBatches[0].writes).toHaveLength(1);
    const dragged = param(EQ, 7);
    expect(dragged).toBeGreaterThan(1);
    for (let i = 0; i < 5; i += 1) fireEvent.wheel(mid, { deltaY: 40 });
    expect(sync.appliedBatches).toHaveLength(1);
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(2));
    expect(param(EQ, 7)).toBeLessThan(dragged);
  });

  it("resets a node on double-click in one batch, and does nothing at the defaults", async () => {
    const { sync, param } = await mount();
    const low = node(EQ, "low");
    fireEvent.doubleClick(low);
    drag(low, 20, 20);
    release(low);
    fireEvent.doubleClick(low);
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(2));
    expect([param(EQ, 3), param(EQ, 4)]).toEqual([100, 0]);
  });

  it("enables the high-pass on a click, which commits nothing else", async () => {
    const song = createDemoSongState();
    song.plugin_params[pluginParamKey(EQ, 1)] = 0;
    const { sync, param } = await mount({ song });
    const hpf = node(EQ, "hpf");
    fireEvent.pointerDown(hpf, { pointerId: 1, button: 0, clientX: 100, clientY: 100 });
    release(hpf);
    await waitFor(() => expect(param(EQ, 1)).toBe(1));
    expect(hpf).not.toHaveClass("daw-graph__node--off");
    fireEvent.pointerDown(hpf, { pointerId: 1, button: 0, clientX: 100, clientY: 100 });
    release(hpf);
    expect(sync.appliedBatches).toHaveLength(1);
  });

  it("follows remote previews, edits by others, and slider drags", async () => {
    const { controller, sync } = await mount();
    const start = curve(COMP);
    const threshold = { kind: "plugin_param", pluginId: COMP, paramId: 1 } as const;
    act(() => sync.emitRemoteLivePreview("peer", { target: threshold, value: -40 }));
    const previewed = curve(COMP);
    expect(previewed).not.toBe(start);
    await act(() => controller.setPluginParam(COMP, 1, -40));
    expect(curve(COMP)).toBe(previewed);
    fireEvent.keyDown(slider(COMP, "Ratio"), { key: "ArrowUp" });
    expect(curve(COMP)).not.toBe(previewed);
  });

  it("moves the ratio node with the pointer", async () => {
    const { param, sync } = await mount();
    const ratio = node(COMP, "ratio");
    const y = () => Number(/ ([\d.]+)\)/.exec(ratio.getAttribute("transform")!)![1]);
    const before = y();
    drag(ratio, 0, -10);
    expect(y()).toBeCloseTo(before - 10, 1);
    drag(ratio, 0, -100);
    release(ratio);
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(1));
    expect(param(COMP, 2)).toBeLessThan(4);
  });

  it("commits what a drag reached when the dock closes under it", async () => {
    const { sync } = await mount();
    drag(node(EQ, "mid"), 10, 10);
    fireEvent.keyDown(window, { key: "2" });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(1));
  });

  it("puts the node back when the server refuses the batch", async () => {
    const { audio } = await mount({ sync: { shouldRejectBatch: true } });
    const mid = node(EQ, "mid");
    const before = curve(EQ);
    drag(mid, 40, -30);
    release(mid);
    await waitFor(() => expect(curve(EQ)).toBe(before));
    expect(audio.commands.filter((c) => c.kind === "clear_param_override")).toHaveLength(2);
  });

  it("is read-only for viewers", async () => {
    const { sync } = await mount({ sync: { role: "viewer" } });
    expect(screen.getByTestId(`plugin-graph-${EQ}`)).toHaveClass("daw-graph--disabled");
    const mid = node(EQ, "mid");
    const before = curve(EQ);
    drag(mid, 40, 40);
    release(mid);
    fireEvent.doubleClick(mid);
    fireEvent.wheel(mid, { deltaY: 40 });
    fireEvent.pointerDown(node(EQ, "hpf"), { pointerId: 1, button: 0 });
    release(node(EQ, "hpf"));
    expect(curve(EQ)).toBe(before);
    expect(sync.appliedBatches).toHaveLength(0);
    for (const el of within(screen.getByTestId(`device-card-${EQ}`)).getAllByRole("slider")) {
      expect(el).toHaveAttribute("aria-disabled", "true");
    }
  });

  it("covers the built-in effects, and leaves descriptors it does not know to the generic card", () => {
    const effects = BUILTIN_PLUGINS.filter((d) => d.category !== "instrument" && d.params.length > 0);
    for (const descriptor of effects) expect(graphFor(descriptor), descriptor.uri).not.toBeNull();
    const spectrum = BUILTIN_PLUGINS.find((d) => d.uri === "daw://builtin/spectrum")!;
    expect(hasStudioEditor(spectrum)).toBe(true);
    const eq4 = BUILTIN_PLUGINS.find((d) => d.uri === "daw://builtin/eq4")!;
    expect(graphFor(eq4)).toBe(EQ4_GRAPH);
    expect(graphFor({ ...eq4, uri: "daw://builtin/eq5" })).toBeNull();
    expect(graphFor({ ...eq4, params: eq4.params.filter((p) => p.key !== "mid_q") })).toBeNull();
    expect(graphFor(null)).toBeNull();
  });

  it("renders the bespoke Synth editor with Engine switch, live waveform, filter/ADSR graphs, and knobs", async () => {
    const { controller, sync, param } = await mount();
    await act(() => controller.addTrack("synth"));
    const synthPlugin = Object.values(controller.getSnapshot().song.plugins).find(
      (p) => !p.deleted && p.plugin_uri === "daw://builtin/synth",
    )!;
    expect(screen.getByTestId(`synth-editor-${synthPlugin.id}`)).toBeInTheDocument();
    expect(screen.getByTestId(`synth-wave-${synthPlugin.id}`)).toBeInTheDocument();

    // Switch engine to FM (index 1) via segmented button
    fireEvent.click(screen.getByTestId(`synth-engine-${synthPlugin.id}-1`));
    await waitFor(() => expect(param(synthPlugin.id, 1)).toBe(1));
    expect(sync.appliedBatches.length).toBeGreaterThanOrEqual(2);

    // Drag cutoff rotary knob via keyboard ArrowUp
    const cutoff = slider(synthPlugin.id, "Cutoff");
    fireEvent.keyDown(cutoff, { key: "ArrowUp" });
    fireEvent.keyUp(cutoff);
    await waitFor(() => expect(param(synthPlugin.id, 9)).toBeGreaterThan(8000));
  });

  it("renders the bespoke Drum Machine editor with playable 4x4 velocity pads and voice knobs", async () => {
    const { audio, controller } = await mount();
    await act(() => controller.addTrack("drums"));
    const drumPlugin = Object.values(controller.getSnapshot().song.plugins).find(
      (p) => !p.deleted && p.plugin_uri === "daw://builtin/drums",
    )!;
    expect(screen.getByTestId(`drum-editor-${drumPlugin.id}`)).toBeInTheDocument();

    // 16 pads exist (MIDI 36..51); pressing Kick (36) fires live_note on & off
    const kickPad = screen.getByTestId(`drum-pad-${drumPlugin.id}-36`);
    audio.commands.length = 0;
    fireEvent.pointerDown(kickPad, { pointerId: 1, button: 0, clientY: 10 });
    expect(audio.commands.some((c) => c.kind === "live_note" && c.pitch === 36 && c.velocity > 0)).toBe(true);
    fireEvent.pointerUp(kickPad, { pointerId: 1 });
    expect(audio.commands.some((c) => c.kind === "live_note" && c.pitch === 36 && c.velocity === 0)).toBe(true);
  });
});
