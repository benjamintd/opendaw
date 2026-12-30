import "@testing-library/jest-dom/vitest";
import React, { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pluginParamKey } from "../contracts";
import { orderedTracks } from "../state/tracks";
import { TEST_SESSION, createHarness, type HarnessOptions } from "../state/testHarness";
import { chooseOption, optionLabels } from "./controls/testing";
import { DawApp } from "./DawApp";
import { FaderControl } from "./FaderControl";
import { formatDb } from "./meters";
import { KnobControl } from "./plugins/KnobControl";
import { TRACK_FADER_TAPER } from "./trackControls";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const EQ_ID = "01940000-0000-7000-8000-000000000101";

async function mount(opts: HarnessOptions = {}) {
  const h = createHarness(opts);
  render(
    <StrictMode>
      <DawApp controller={h.controller} session={TEST_SESSION} />
    </StrictMode>,
  );
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  return h;
}

function makeDataTransfer() {
  const store = new Map<string, string>();
  return {
    effectAllowed: "none",
    dropEffect: "none",
    setData: (k: string, v: string) => store.set(k, v),
    getData: (k: string) => store.get(k) ?? "",
    types: [] as string[],
    files: [] as unknown as FileList,
  };
}

describe("BEN-77: Fader drags never trigger HTML5 track reorder", () => {
  it("blocks HTML5 dragstart on track header volume and pan faders while header drag still reorders", async () => {
    const { controller, track } = await mount();
    const drumsId = track("Drums").id;
    const bassId = track("Bass").id;
    const reorderSpy = vi.spyOn(controller, "reorderTrack");

    const gainSlider = screen.getByTestId(`header-gain-${drumsId}`);
    const panSlider = screen.getByTestId(`header-pan-${drumsId}`);
    const gainReadout = screen.getByTestId(`header-gain-${drumsId}-readout`);
    const bassHeader = screen.getByTestId(`track-header-${bassId}`);

    for (const el of [gainSlider, panSlider, gainReadout, screen.getByLabelText("Mute Drums")]) {
      const dt = makeDataTransfer();
      const notPrevented = fireEvent.dragStart(el, { dataTransfer: dt });
      expect(notPrevented).toBe(false);
      expect(dt.getData("text/plain")).toBe("");
      fireEvent.dragOver(bassHeader, { clientY: 0, dataTransfer: dt });
      fireEvent.drop(bassHeader, { clientY: 0, dataTransfer: dt });
    }
    expect(reorderSpy).not.toHaveBeenCalled();

    // Dragging the track header itself still reorders tracks cleanly.
    const drumsHeader = screen.getByTestId(`track-header-${drumsId}`);
    const dt = makeDataTransfer();
    const notPrevented = fireEvent.dragStart(drumsHeader, { dataTransfer: dt });
    expect(notPrevented).toBe(true);
    expect(dt.getData("text/plain")).toBe(drumsId);
    fireEvent.dragOver(bassHeader, { clientY: 999, dataTransfer: dt });
    fireEvent.drop(bassHeader, { clientY: 999, dataTransfer: dt });
    await waitFor(() => expect(reorderSpy).toHaveBeenCalledWith(drumsId, 1));
    await waitFor(() => {
      const names = orderedTracks(controller.getSnapshot().song)
        .filter((t) => t.kind !== "master")
        .map((t) => t.name);
      expect(names[0]).toBe("Bass");
      expect(names[1]).toBe("Drums");
    });
  });

  it("blocks HTML5 dragstart on mixer strip volume/pan faders and readout while strip drag still reorders", async () => {
    const { controller, track } = await mount();
    const drumsId = track("Drums").id;
    const bassId = track("Bass").id;
    const reorderSpy = vi.spyOn(controller, "reorderTrack");

    const mixerGain = screen.getByTestId(`mixer-gain-${drumsId}`);
    const mixerPan = screen.getByTestId(`mixer-pan-${drumsId}`);
    const mixerReadout = screen.getByTestId(`mixer-gain-${drumsId}-readout`);
    const bassStrip = screen.getByTestId(`mixer-strip-${bassId}`);

    for (const el of [mixerGain, mixerPan, mixerReadout]) {
      const dt = makeDataTransfer();
      const notPrevented = fireEvent.dragStart(el, { dataTransfer: dt });
      expect(notPrevented).toBe(false);
      expect(dt.getData("text/plain")).toBe("");
      fireEvent.dragOver(bassStrip, { clientX: 999, dataTransfer: dt });
      fireEvent.drop(bassStrip, { clientX: 999, dataTransfer: dt });
    }
    expect(reorderSpy).not.toHaveBeenCalled();

    // Dragging the mixer strip body itself still reorders tracks.
    const drumsStrip = screen.getByTestId(`mixer-strip-${drumsId}`);
    const dt = makeDataTransfer();
    expect(fireEvent.dragStart(drumsStrip, { dataTransfer: dt })).toBe(true);
    expect(dt.getData("text/plain")).toBe(drumsId);
    fireEvent.dragOver(bassStrip, { clientX: 999, dataTransfer: dt });
    fireEvent.drop(bassStrip, { clientX: 999, dataTransfer: dt });
    await waitFor(() => expect(reorderSpy).toHaveBeenCalledWith(drumsId, 1));
  });
});

describe("BEN-78: Click-to-type inline editing on numeric readouts", () => {
  it("edits track header gain and pan readouts with Enter/blur, clamps range, and commits single atomic batches", async () => {
    const { sync, track } = await mount();
    const drumsId = track("Drums").id;

    // Gain readout: click -> type "-6.5 dB" + Enter
    fireEvent.click(screen.getByTestId(`header-gain-${drumsId}-readout`));
    const gainInput = screen.getByTestId(`header-gain-${drumsId}-readout-input`) as HTMLInputElement;
    expect(gainInput).toHaveFocus();
    expect(gainInput.value).toBe("-2.5");
    fireEvent.change(gainInput, { target: { value: "-6.5 dB" } });
    fireEvent.keyDown(gainInput, { key: "Enter" });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(1));
    expect(track("Drums").gain_db).toBe(-6.5);
    expect(screen.getByTestId(`header-gain-${drumsId}-readout`)).toHaveTextContent("-6.5");

    // Gain clamping: "+25" clamps to +12 dB, "-inf" maps to -96 dB
    fireEvent.click(screen.getByTestId(`header-gain-${drumsId}-readout`));
    const clampInput = screen.getByTestId(`header-gain-${drumsId}-readout-input`) as HTMLInputElement;
    fireEvent.change(clampInput, { target: { value: "+25" } });
    fireEvent.blur(clampInput);
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(2));
    expect(track("Drums").gain_db).toBe(12);

    fireEvent.click(screen.getByTestId(`header-gain-${drumsId}-readout`));
    const infInput = screen.getByTestId(`header-gain-${drumsId}-readout-input`) as HTMLInputElement;
    fireEvent.change(infInput, { target: { value: "-inf" } });
    fireEvent.keyDown(infInput, { key: "Enter" });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(3));
    expect(track("Drums").gain_db).toBe(-96);
    expect(screen.getByTestId(`header-gain-${drumsId}-readout`)).toHaveTextContent("-∞");

    // Pan readout: "25L" -> -0.25 ("L25"), "50R" -> +0.5 ("R50"), "C" -> 0 ("C")
    // The value only floats over the knob, so the menu opens the field.
    fireEvent.contextMenu(screen.getByTestId(`header-pan-${drumsId}`));
    fireEvent.click(screen.getByRole("menuitem", { name: "Set value…" }));
    const panInput1 = screen.getByTestId(`header-pan-${drumsId}-readout-input`) as HTMLInputElement;
    fireEvent.change(panInput1, { target: { value: "25L" } });
    fireEvent.keyDown(panInput1, { key: "Enter" });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(4));
    expect(track("Drums").pan).toBeCloseTo(-0.25, 5);
    expect(screen.getByTestId(`header-pan-${drumsId}-readout`)).toHaveTextContent("L25");

    fireEvent.click(screen.getByTestId(`header-pan-${drumsId}-readout`));
    const panInput2 = screen.getByTestId(`header-pan-${drumsId}-readout-input`) as HTMLInputElement;
    fireEvent.change(panInput2, { target: { value: "50R" } });
    fireEvent.blur(panInput2);
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(5));
    expect(track("Drums").pan).toBeCloseTo(0.5, 5);
    expect(screen.getByTestId(`header-pan-${drumsId}-readout`)).toHaveTextContent("R50");

    fireEvent.click(screen.getByTestId(`header-pan-${drumsId}-readout`));
    const panInput3 = screen.getByTestId(`header-pan-${drumsId}-readout-input`) as HTMLInputElement;
    fireEvent.change(panInput3, { target: { value: "C" } });
    fireEvent.keyDown(panInput3, { key: "Enter" });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(6));
    expect(track("Drums").pan).toBe(0);
    expect(screen.getByTestId(`header-pan-${drumsId}-readout`)).toHaveTextContent("C");
  });

  it("edits mixer strip ParamReadout and automation lane ParamReadout (disabling non-numeric lanes)", async () => {
    const { controller, sync, track } = await mount();
    const drumsId = track("Drums").id;

    // Mixer gain ParamReadout
    fireEvent.click(screen.getByTestId(`mixer-gain-${drumsId}-readout`));
    const mixerInput = screen.getByTestId(`mixer-gain-${drumsId}-readout-input`) as HTMLInputElement;
    fireEvent.change(mixerInput, { target: { value: "-3" } });
    fireEvent.keyDown(mixerInput, { key: "Enter" });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(1));
    expect(track("Drums").gain_db).toBe(-3);
    expect(screen.getByTestId(`header-gain-${drumsId}-readout`)).toHaveTextContent("-3.0");

    // Automation lane ParamReadout (Gain lane)
    fireEvent.click(screen.getByTestId("toggle-automation"));
    const autoReadout = screen.getByTestId(`auto-lane-readout-track_gain:${drumsId}`);
    fireEvent.click(autoReadout);
    const autoInput = screen.getByTestId(`auto-lane-readout-track_gain:${drumsId}-input`) as HTMLInputElement;
    fireEvent.change(autoInput, { target: { value: "-4.5" } });
    fireEvent.keyDown(autoInput, { key: "Enter" });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(2));
    expect(track("Drums").gain_db).toBe(-4.5);

    // Switch automation lane to a bool parameter (EQ4 HPF On) -> clicking readout does NOT open an input
    const select = screen.getByTestId(`auto-lane-select-track_gain:${drumsId}`);
    chooseOption(select, optionLabels(select).find((label) => label.includes("High-Pass On"))!);
    const [{ key }] = controller.getSnapshot().automationLanes.get(drumsId)!;
    const readoutId = `auto-lane-readout-${key}`;
    fireEvent.click(screen.getByTestId(readoutId));
    expect(screen.queryByTestId(`${readoutId}-input`)).toBeNull();
  });

  it("edits plugin KnobControl readouts with unit parsing and blocks tempo-synced (ruledBy) knobs", async () => {
    const { controller, sync, track } = await mount();
    // Open FX tab for Drums (has EQ4)
    fireEvent.keyDown(window, { key: "2" });
    const eqCard = screen.getByTestId(`device-card-${EQ_ID}`);

    // Click Mid Freq readout (default 1.00 kHz) and type "2.5k"
    const midFreqSlider = within(eqCard).getByRole("slider", { name: "Mid Freq" });
    const midFreqReadout = midFreqSlider.parentElement!.querySelector(".daw-knob__value")!;
    fireEvent.click(midFreqReadout);
    const midFreqInput = within(eqCard).getByLabelText("Mid Freq value") as HTMLInputElement;
    expect(midFreqInput).toHaveFocus();
    fireEvent.change(midFreqInput, { target: { value: "2.5k" } });
    fireEvent.keyDown(midFreqInput, { key: "Enter" });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(1));
    expect(controller.getSnapshot().song.plugin_params[pluginParamKey(EQ_ID, 5)]).toBe(2500);
    expect(midFreqSlider).toHaveAttribute("aria-valuetext", "2.50 kHz");

    // Add Delay plugin and enable Tempo Sync (sync = 1) -> Time L/R knobs are ruledBy tempo and non-editable
    await act(async () => {
      await controller.addPlugin(track("Drums").id, "daw://builtin/delay");
    });
    const delayPlugin = Object.values(controller.getSnapshot().song.plugins).find(
      (p) => !p.deleted && p.plugin_uri === "daw://builtin/delay",
    )!;
    const delayCard = screen.getByTestId(`device-card-${delayPlugin.id}`);
    // Before sync: Time L is editable
    const timeLSlider = within(delayCard).getByRole("slider", { name: "Left Time" });
    fireEvent.click(timeLSlider.parentElement!.querySelector(".daw-knob__value")!);
    const timeLInput = within(delayCard).getByLabelText("Left Time value") as HTMLInputElement;
    fireEvent.change(timeLInput, { target: { value: "0.5s" } });
    fireEvent.keyDown(timeLInput, { key: "Enter" });
    await waitFor(() =>
      expect(controller.getSnapshot().song.plugin_params[pluginParamKey(delayPlugin.id, 1)]).toBe(500),
    );

    // Enable tempo sync (choose "1/4" radio)
    fireEvent.click(within(delayCard).getByRole("radio", { name: "1/4" }));
    await waitFor(() => expect(timeLSlider).toHaveAttribute("aria-disabled", "true"));
    fireEvent.click(timeLSlider.parentElement!.querySelector(".daw-knob__value")!);
    expect(within(delayCard).queryByLabelText("Left Time value")).toBeNull();
  });

  it("cancels on Escape, ignores invalid or unchanged text, blocks DAW hotkeys, and respects viewer role", async () => {
    const { controller, sync, track } = await mount();
    const drumsId = track("Drums").id;

    // Escape cancels without committing
    fireEvent.click(screen.getByTestId(`header-gain-${drumsId}-readout`));
    const escInput = screen.getByTestId(`header-gain-${drumsId}-readout-input`) as HTMLInputElement;
    fireEvent.change(escInput, { target: { value: "-10" } });
    fireEvent.keyDown(escInput, { key: "Escape" });
    expect(screen.queryByTestId(`header-gain-${drumsId}-readout-input`)).toBeNull();
    expect(sync.appliedBatches).toHaveLength(0);
    expect(track("Drums").gain_db).toBe(-2.5);

    // Unparseable text reverts cleanly without committing
    fireEvent.click(screen.getByTestId(`header-gain-${drumsId}-readout`));
    const badInput = screen.getByTestId(`header-gain-${drumsId}-readout-input`) as HTMLInputElement;
    fireEvent.change(badInput, { target: { value: "banana" } });
    fireEvent.keyDown(badInput, { key: "Enter" });
    expect(screen.queryByTestId(`header-gain-${drumsId}-readout-input`)).toBeNull();
    expect(sync.appliedBatches).toHaveLength(0);
    expect(track("Drums").gain_db).toBe(-2.5);

    // Unchanged Enter does not create a no-op batch
    fireEvent.click(screen.getByTestId(`header-gain-${drumsId}-readout`));
    const sameInput = screen.getByTestId(`header-gain-${drumsId}-readout-input`) as HTMLInputElement;
    fireEvent.keyDown(sameInput, { key: "Enter" });
    expect(sync.appliedBatches).toHaveLength(0);

    // Hotkeys (Space, M, S, A) do NOT fire while editing
    fireEvent.click(screen.getByTestId(`header-gain-${drumsId}-readout`));
    const hotkeyInput = screen.getByTestId(`header-gain-${drumsId}-readout-input`) as HTMLInputElement;
    for (const key of [" ", "m", "s", "a"]) {
      fireEvent.keyDown(hotkeyInput, { key });
    }
    expect(controller.getSnapshot().isPlaying).toBe(false);
    expect(track("Drums").mute).toBe(false);
    expect(track("Drums").solo).toBe(false);
    expect(controller.getSnapshot().automationLanes.size).toBe(0);
    fireEvent.keyDown(hotkeyInput, { key: "Escape" });

    // Viewer role cannot open inline editors
    cleanup();
    const viewer = await mount({ sync: { role: "viewer" } });
    const vDrumsId = viewer.track("Drums").id;
    fireEvent.click(screen.getByTestId(`header-gain-${vDrumsId}-readout`));
    expect(screen.queryByTestId(`header-gain-${vDrumsId}-readout-input`)).toBeNull();
    fireEvent.click(screen.getByTestId(`mixer-gain-${vDrumsId}-readout`));
    expect(screen.queryByTestId(`mixer-gain-${vDrumsId}-readout-input`)).toBeNull();
    fireEvent.keyDown(window, { key: "2" });
    const vEqCard = screen.getByTestId(`device-card-${EQ_ID}`);
    const vMidFreq = within(vEqCard).getByRole("slider", { name: "Mid Freq" });
    fireEvent.click(vMidFreq.parentElement!.querySelector(".daw-knob__value")!);
    expect(within(vEqCard).queryByLabelText("Mid Freq value")).toBeNull();
  });

  it("causes zero React re-renders during 60 Hz preview updates when not editing", async () => {
    const h = createHarness();
    await h.controller.boot(TEST_SESSION);
    const drumsId = h.track("Drums").id;
    const gainTarget = { kind: "track_gain" as const, trackId: drumsId };
    const eqParam = h.controller.crdt.getBuiltinPlugins().find((d) => d.uri === "daw://builtin/eq4")!.params[4];

    let faderRenders = 0;
    let knobRenders = 0;
    const FaderSpy: React.FC = () => {
      faderRenders += 1;
      return (
        <FaderControl
          controller={h.controller}
          target={gainTarget}
          taper={TRACK_FADER_TAPER}
          value={-2.5}
          defaultValue={0}
          formatValue={formatDb}
          ariaLabel="Spy Gain"
          testId="spy-gain"
        />
      );
    };
    const KnobSpy: React.FC = () => {
      knobRenders += 1;
      return (
        <KnobControl
          controller={h.controller}
          pluginId={EQ_ID}
          param={eqParam}
          value={1000}
          disabled={false}
        />
      );
    };

    render(
      <>
        <FaderSpy />
        <KnobSpy />
      </>,
    );
    const initialFaderRenders = faderRenders;
    const initialKnobRenders = knobRenders;

    // Simulate 30 rapid preview frames via controller drag API
    h.controller.beginParamDrag(gainTarget);
    h.controller.beginParamDrag({ kind: "plugin_param", pluginId: EQ_ID, paramId: eqParam.param_id });
    for (let i = 1; i <= 30; i += 1) {
      h.controller.updateParamDrag(gainTarget, -2.5 - i * 0.2);
      h.controller.updateParamDrag({ kind: "plugin_param", pluginId: EQ_ID, paramId: eqParam.param_id }, 1000 + i * 20);
    }

    expect(faderRenders).toBe(initialFaderRenders);
    expect(knobRenders).toBe(initialKnobRenders);
    expect(screen.getByTestId("spy-gain-readout")).toHaveTextContent("-8.5 dB");
  });

  it("snaps typed values to step when step is set and undoes an inline edit in one step", async () => {
    const h = createHarness();
    await h.controller.boot(TEST_SESSION);
    const drumsId = h.track("Drums").id;
    const gainTarget = { kind: "track_gain" as const, trackId: drumsId };

    render(
      <FaderControl
        controller={h.controller}
        target={gainTarget}
        taper={TRACK_FADER_TAPER}
        value={h.track("Drums").gain_db}
        defaultValue={0}
        formatValue={formatDb}
        step={2}
        ariaLabel="Stepped Gain"
        testId="stepped-gain"
      />,
    );

    fireEvent.click(screen.getByTestId("stepped-gain-readout"));
    const input = screen.getByTestId("stepped-gain-readout-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "-5.2" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(h.sync.appliedBatches).toHaveLength(1));
    // min = -96, step = 2 -> nearest step to -5.2 is -6
    expect(h.track("Drums").gain_db).toBe(-6);

    // Single undo reverts cleanly back to -2.5 dB
    await act(async () => {
      await h.controller.undo();
    });
    expect(h.track("Drums").gain_db).toBe(-2.5);
  });
});
