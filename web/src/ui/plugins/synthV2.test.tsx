import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BUILTIN_PLUGINS, FACTORY_PRESETS, pluginParamKey } from "../../contracts";
import { TEST_SESSION, createHarness, type HarnessOptions } from "../../state/testHarness";
import { DawApp } from "../DawApp";

const SYNTH_URI = "daw://builtin/synth";
const synthDesc = () => BUILTIN_PLUGINS.find((d) => d.uri === SYNTH_URI)!;
const synthParamId = (key: string) => synthDesc().params.find((p) => p.key === key)!.param_id;

afterEach(cleanup);

async function mountSynth(opts: HarnessOptions = {}) {
  const h = createHarness(opts);
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  fireEvent.keyDown(window, { key: "2" });
  if (opts.sync?.role !== "viewer") {
    await act(() => h.controller.addTrack("synth"));
  }
  const synth = Object.values(h.crdt.getSongState().plugins).find(
    (p) => !p.deleted && p.plugin_uri === SYNTH_URI,
  )!;
  const card = within(screen.getByTestId(`device-card-${synth.id}`));
  const param = (key: string) => h.crdt.getSongState().plugin_params[pluginParamKey(synth.id, synthParamId(key))];
  return { ...h, id: synth.id, card, param };
}

describe("Synth v2 editor & presets (PRD 0024 Phase 2)", () => {
  it("exposes all 22 parameters of daw://builtin/synth as accessible controls", async () => {
    const { card } = await mountSynth();
    const desc = synthDesc();
    expect(desc.params).toHaveLength(22);
    for (const p of desc.params) {
      if (p.key === "engine") {
        expect(card.getByRole("radiogroup", { name: "Synth Engine" })).toBeInTheDocument();
        continue;
      }
      const role = p.unit === "enum" ? "radiogroup" : "slider";
      expect(card.getByRole(role, { name: p.name }), p.key).toBeInTheDocument();
    }
  });

  it("switches to Noise and Supersaw engines and updates the waveform scope cleanly", async () => {
    const { id, param } = await mountSynth();
    const waveCurve = () =>
      screen.getByTestId(`synth-wave-${id}`).querySelector(".daw-graph__curve")!.getAttribute("d")!;
    const analogD = waveCurve();

    fireEvent.click(screen.getByTestId(`synth-engine-${id}-4`)); // Noise
    await waitFor(() => expect(param("engine")).toBe(4));
    const noiseD = waveCurve();
    expect(noiseD).not.toBe(analogD);
    expect(noiseD).not.toMatch(/NaN|Infinity/);

    fireEvent.click(screen.getByTestId(`synth-engine-${id}-5`)); // Supersaw
    await waitFor(() => expect(param("engine")).toBe(5));
    const superD = waveCurve();
    expect(superD).not.toBe(noiseD);
    expect(superD).not.toMatch(/NaN|Infinity/);
  });

  it("controls Voice Mode (Poly/Mono/Legato) and tempo-synced LFO rate", async () => {
    const { card, controller, param } = await mountSynth();
    await act(() => controller.setTempo(120_000));

    const voiceGroup = within(card.getByRole("radiogroup", { name: "Voice Mode" }));
    fireEvent.click(voiceGroup.getByRole("radio", { name: "Legato" }));
    await waitFor(() => expect(param("voice_mode")).toBe(2));

    const lfoSyncGroup = within(card.getByRole("radiogroup", { name: "LFO Sync" }));
    const lfoRate = card.getByRole("slider", { name: "LFO Rate" });
    expect(lfoRate).toHaveAttribute("aria-disabled", "false");
    fireEvent.click(lfoSyncGroup.getByRole("radio", { name: "1/8" }));
    await waitFor(() => expect(param("lfo_sync")).toBe(2));
    await waitFor(() => expect(lfoRate).toHaveAttribute("aria-valuetext", "4.00 Hz"));
    expect(lfoRate).toHaveAttribute("aria-disabled", "true");

    await act(() => controller.setTempo(90_000));
    expect(lfoRate).toHaveAttribute("aria-valuetext", "3.00 Hz");
  });

  it("ships 100+ synth factory presets including White Noise and Supersaw Anthem", () => {
    const synthPresets = FACTORY_PRESETS.filter((p) => p.plugin_uri === SYNTH_URI);
    expect(synthPresets.length).toBeGreaterThanOrEqual(100);
    expect(synthPresets.some((p) => p.name === "White Noise")).toBe(true);
    expect(synthPresets.some((p) => p.name === "Supersaw Anthem")).toBe(true);
    expect(synthPresets.some((p) => p.name === "808 Glide Sub")).toBe(true);
  });
});
