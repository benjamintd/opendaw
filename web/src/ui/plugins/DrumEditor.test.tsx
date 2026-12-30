import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { DRUM_PADS } from "../../audio/shared/drumPads";
import { ACOUSTIC_KIT, ALL_PACKS } from "../../audio/shared/packs";
import { findBuiltinPlugin } from "../../contracts";
import { instrumentOf } from "../../state/notes";
import { TEST_SESSION, createHarness } from "../../state/testHarness";
import { DawApp } from "../DawApp";
import { chooseOption } from "../controls/testing";

afterEach(cleanup);

async function mount() {
  const h = createHarness();
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  fireEvent.keyDown(window, { key: "2" });
  await act(() => h.controller.addTrack("drums"));
  const song = () => h.controller.getSnapshot().song;
  const plugin = instrumentOf(song(), h.controller.getSnapshot().selectedTrackId!)!.id;
  const pad = (i: number) => screen.getByTestId(`drum-pad-${plugin}-${36 + i}`);
  const drop = (i: number, name = "boom.wav") =>
    act(async () => {
      fireEvent.drop(pad(i), { dataTransfer: { files: [new File(["x"], name)], types: ["Files"] } });
      await Promise.resolve();
    });
  return { ...h, song, plugin, pad, drop };
}

it("switches the kit, and shows its credit, its progress and only the knobs that work", async () => {
  const { audio, song, plugin } = await mount();
  const kit = screen.getByRole("radiogroup", { name: "Kit" });
  expect(within(kit).getByRole("radio", { name: "Electronic" })).toBeChecked();
  expect(screen.getByRole("slider", { name: /Snare Snap/ })).toBeInTheDocument();
  await act(async () => fireEvent.click(within(kit).getByRole("radio", { name: "Acoustic" })));
  expect(song().plugin_params[`${plugin}:12`]).toBe(1);
  expect(within(kit).getByRole("radio", { name: "Acoustic" })).toBeChecked();
  expect(screen.queryByRole("slider", { name: /Snare Snap/ })).toBeNull();
  const title = screen.getByText("Drum Machine", { selector: ".daw-device-card__title" });
  expect(title).toHaveAttribute("data-tip", ALL_PACKS[ACOUSTIC_KIT].credit);
  act(() => audio.emitPackProgress({ pack: ACOUSTIC_KIT, loaded: 9, total: 36 }));
  expect(screen.getByText("Loading 25%")).toBeInTheDocument();
});

it("shows the settings of the pad that was hit", async () => {
  const { song, plugin, pad } = await mount();
  expect(screen.getByRole("slider", { name: /^Kick Gain/ })).toBeInTheDocument();
  fireEvent.pointerDown(pad(10), { button: 0, pointerId: 1 });
  fireEvent.pointerUp(pad(10), { pointerId: 1 });
  const choke = screen.getByRole("combobox", { name: "Open hat choke group" });
  expect(choke).toHaveTextContent("A");
  chooseOption(choke, "B");
  await act(async () => undefined);
  const param = findBuiltinPlugin("daw://builtin/drums")!.params.find((p) => p.key === "hat_open_choke")!;
  expect(song().plugin_params[`${plugin}:${param.param_id}`]).toBe(2);
});

it("puts a dropped file on its pad as one undoable step, and clears it", async () => {
  const { controller, song, sync, plugin, drop } = await mount();
  const before = sync.appliedBatches.length;
  await drop(2);
  const key = `${plugin}:2`;
  await waitFor(() => expect(song().pad_samples[key]).toBeDefined());
  expect(sync.appliedBatches).toHaveLength(before + 1);
  const batch = sync.appliedBatches[before];
  expect(batch.label).toBe("Sample on Snare");
  expect(batch.assets.map((a) => a.hash)).toEqual([song().pad_samples[key]]);
  expect(Object.keys(song().clips).filter((id) => !song().clips[id].deleted)).not.toContain(key);
  expect(screen.getByRole("button", { name: "Sample 4.00 s" })).toBeInTheDocument();
  await act(() => controller.undo());
  expect(song().pad_samples[key]).toBeUndefined();
  await act(() => controller.redo());
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Clear Snare sample" })));
  expect(song().pad_samples[key]).toBeUndefined();
  expect(screen.getByRole("button", { name: "Load sample" })).toBeInTheDocument();
});

it("refuses a file that is too long, and samples that do not fit in memory together", async () => {
  const { controller, audio, song, plugin, drop } = await mount();
  audio.importFrames = 192_001;
  await drop(0);
  await waitFor(() => expect(controller.getSnapshot().notice?.text).toBe("Pad samples can be 4 s at most"));
  expect(song().pad_samples).toEqual({});

  audio.importFrames = 192_000;
  // 16 stereo samples of 4 s take 23.4 MiB; the 17th is one too many.
  for (let i = 0; i < DRUM_PADS.length; i += 1) await act(() => controller.importPadSample(plugin, i, new File(["x"], `${i}.wav`)));
  expect(Object.keys(song().pad_samples)).toHaveLength(16);
  await act(() => controller.addTrack("drums"));
  const other = instrumentOf(song(), controller.getSnapshot().selectedTrackId!)!.id;
  await act(() => controller.importPadSample(other, 0, new File(["x"], "more.wav")));
  expect(Object.keys(song().pad_samples)).toHaveLength(16);
  // On a pad that has one already it only takes its place.
  await act(() => controller.importPadSample(plugin, 0, new File(["x"], "other.wav")));
  expect(Object.keys(song().pad_samples)).toHaveLength(16);
});
