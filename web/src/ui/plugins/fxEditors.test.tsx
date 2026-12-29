import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BUILTIN_PLUGINS, createTelemetryView, type PluginDescriptorDto } from "../../contracts";
import { SAMPLE_PACKS } from "../../audio/shared/packs";
import { TEST_SESSION, bootHarness, createHarness, type HarnessOptions } from "../../state/testHarness";
import { DawApp } from "../DawApp";
import { createTimelineLink } from "../timelineLink";
import { keyAt, pitchesAt } from "./MiniKeyboard";
import { hasStudioEditor } from "./PluginEditor";
import { PACK_PARAM_KEY, SamplerEditor } from "./SamplerEditor";

const uri = (name: string) => `daw://builtin/${name}`;
const descriptor = (name: string) => BUILTIN_PLUGINS.find((d) => d.uri === uri(name))!;
const paramId = (plugin: string, key: string) => descriptor(plugin).params.find((p) => p.key === key)!.param_id;
const EFFECTS = ["limiter", "gate", "drive", "mod", "utility"];

afterEach(cleanup);

/** The app with one effect on an audio track. A viewer finds it there already. */
async function mountEffect(name: string, opts: HarnessOptions = {}) {
  const maker = await bootHarness();
  const audio = Object.values(maker.crdt.getSongState().tracks).find((t) => t.kind === "audio" && !t.deleted)!;
  await maker.controller.addPlugin(audio.id, uri(name));
  const h = createHarness({ song: structuredClone(maker.crdt.getSongState()), ...opts });
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  fireEvent.keyDown(window, { key: "2" });
  act(() => h.controller.selectTrack(audio.id));
  const plugin = Object.values(h.crdt.getSongState().plugins).find((p) => p.plugin_uri === uri(name) && !p.deleted)!;
  return { ...h, id: plugin.id, card: within(screen.getByTestId(`device-card-${plugin.id}`)) };
}

describe("studio editors", () => {
  it("covers every built-in plugin", () => {
    for (const d of BUILTIN_PLUGINS) expect(hasStudioEditor(d), d.uri).toBe(true);
  });

  it.each(EFFECTS)("gives every parameter of %s a control with its name", async (name) => {
    const { card } = await mountEffect(name);
    for (const p of descriptor(name).params) {
      const role = { bool: "button", enum: "radiogroup" }[p.unit as string] ?? "slider";
      expect(card.getByRole(role, { name: p.name }), p.key).toBeInTheDocument();
    }
  });

  it.each(EFFECTS)("shows %s to viewers, who cannot change it", async (name) => {
    const { card, sync } = await mountEffect(name, { sync: { role: "viewer" } });
    for (const el of card.queryAllByRole("slider")) {
      expect(el).toHaveAttribute("aria-disabled", "true");
      fireEvent.keyDown(el, { key: "ArrowUp" });
    }
    for (const el of card.queryAllByRole("radio")) {
      expect(el).toBeDisabled();
      fireEvent.click(el);
    }
    for (const p of descriptor(name).params.filter((p) => p.unit === "bool")) {
      expect(card.getByRole("button", { name: p.name })).toBeDisabled();
    }
    expect(sync.appliedBatches).toHaveLength(0);
  });

  it("chooses a mode with the arrow keys, and goes round at the end", async () => {
    const { card, crdt, id, sync } = await mountEffect("mod");
    const radio = (name: string) => card.getByRole("radio", { name });
    const mode = () => crdt.getSongState().plugin_params[`${id}:${paramId("mod", "mode")}`];
    expect(radio("Chorus")).toHaveAttribute("tabindex", "0");
    expect(radio("Tremolo")).toHaveAttribute("tabindex", "-1");
    radio("Chorus").focus();
    fireEvent.keyDown(radio("Chorus"), { key: "ArrowRight" });
    expect(radio("Flanger")).toHaveFocus();
    // Before the first one is in the song.
    fireEvent.keyDown(radio("Flanger"), { key: "ArrowRight" });
    await waitFor(() => expect(radio("Tremolo")).toBeChecked());
    fireEvent.keyDown(radio("Tremolo"), { key: "ArrowRight" });
    await waitFor(() => expect(radio("Chorus")).toBeChecked());
    expect(mode()).toBe(0);
    const before = sync.appliedBatches.length;
    fireEvent.click(radio("Chorus"));
    expect(sync.appliedBatches).toHaveLength(before);
  });

  it("follows previews and automation with switches and choices", async () => {
    const { card, controller, id, sync } = await mountEffect("drive");
    const show = (key: string, value: number) =>
      act(() =>
        sync.emitRemoteLivePreview("peer", {
          target: { kind: "plugin_param", pluginId: id, paramId: paramId("drive", key) },
          value,
        }),
      );
    const cab = card.getByRole("button", { name: "Cabinet" });
    const tone = () =>
      screen.getByTestId(`plugin-graph-${id}-tone`).querySelector('[data-part="curve"]')!.getAttribute("d");
    const open = tone();
    show("cab_sim", 1);
    expect(cab).toHaveAttribute("aria-pressed", "true");
    expect(tone()).not.toBe(open);
    show("model", 2);
    expect(card.getByRole("radio", { name: "Tube" })).toBeChecked();
    await act(() => controller.setPluginParam(id, paramId("drive", "cab_sim"), 1));
    fireEvent.click(cab);
    await waitFor(() => expect(cab).toHaveAttribute("aria-pressed", "false"));
  });

  it("shows slow rates with their decimals", async () => {
    const { card } = await mountEffect("mod");
    expect(card.getByRole("slider", { name: "Rate" })).toHaveAttribute("aria-valuetext", "0.80 Hz");
  });

  it("says when the mono bass of the utility is off", async () => {
    const { card, controller, id } = await mountEffect("utility");
    const mono = card.getByRole("slider", { name: "Mono Below" });
    expect(mono).toHaveAttribute("aria-valuetext", "Off");
    await act(() => controller.setPluginParam(id, paramId("utility", "mono_below_hz"), 120));
    expect(mono).toHaveAttribute("aria-valuetext", "120 Hz");
  });
});

describe("sampler editor", () => {
  async function mountSampler(changes: { packs?: typeof SAMPLE_PACKS; descriptor?: PluginDescriptorDto } = {}) {
    const h = await bootHarness();
    await h.controller.addTrack("piano");
    const trackId = h.controller.getSnapshot().selectedTrackId!;
    const timeline = createTimelineLink();
    const editor = render(
      <SamplerEditor
        controller={h.controller}
        trackId={trackId}
        pluginId="p"
        descriptor={changes.descriptor ?? descriptor("sampler")}
        valueOf={(p) => p.default}
        isEditor
        autoAccent={null}
        packProgress={null}
        timeline={timeline}
        packs={changes.packs}
      />,
    );
    const frame = (telemetry = {}) =>
      act(() => timeline.frameListeners.forEach((f) => f({ ...createTelemetryView(), ...telemetry })));
    const notes = () => h.audio.commands.flatMap((c) => (c.kind === "live_note" ? [[c.pitch, c.velocity]] : []));
    const key = (name: string) => screen.getByRole("button", { name });
    return { ...h, trackId, timeline, frame, notes, key, board: screen.getByRole("group", { name: "Piano keys" }), ...editor };
  }

  it("finds the key and the velocity under the pointer", () => {
    expect(keyAt(0, 108)).toEqual({ pitch: 21, velocity: 127 });
    expect(keyAt(9999, 0).pitch).toBe(108);
    // Between A0 and B0 lies A#0, above the lower part of the white keys.
    expect(keyAt(9, 10).pitch).toBe(22);
    expect(keyAt(9, 100).pitch).toBe(23);
    expect(keyAt(3, 5).velocity).toBeLessThan(keyAt(3, 90).velocity);
  });

  it("plays, slides, and lets go of keys", async () => {
    const { board, notes, key, unmount } = await mountSampler();
    fireEvent.pointerDown(board, { pointerId: 1, button: 0, clientX: 4, clientY: 108 });
    expect(key("A0")).toHaveAttribute("data-lit", "live");
    fireEvent.pointerMove(board, { pointerId: 1, clientX: 5, clientY: 108 });
    fireEvent.pointerMove(board, { pointerId: 1, clientX: 13, clientY: 108 });
    expect(key("A0")).not.toHaveAttribute("data-lit");
    expect(notes()).toEqual([[21, 127], [21, 0], [23, 127]]);
    // A second finger.
    fireEvent.pointerDown(board, { pointerId: 2, button: 0, clientX: 22, clientY: 108 });
    fireEvent.pointerUp(board, { pointerId: 1 });
    expect(notes().slice(3)).toEqual([[24, 127], [23, 0]]);
    unmount();
    expect(notes().at(-1)).toEqual([24, 0]);
  });

  it("plays from the keyboard, with one stop for Tab", async () => {
    const { board, notes, key, controller } = await mountSampler();
    expect(within(board).getAllByRole("button").filter((k) => k.tabIndex === 0)).toEqual([key("C4")]);
    key("C4").focus();
    fireEvent.keyDown(key("C4"), { key: "ArrowUp" });
    fireEvent.keyDown(key("C5"), { key: "ArrowRight" });
    expect(key("C♯5")).toHaveFocus();
    fireEvent.keyDown(key("C♯5"), { key: " " });
    fireEvent.keyDown(key("C♯5"), { key: " ", repeat: true });
    fireEvent.keyUp(key("C♯5"), { key: " " });
    expect(notes()).toEqual([[73, controller.getSnapshot().keysVelocity], [73, 0]]);
    expect(controller.getSnapshot().isPlaying).toBe(false);
  });

  it("lights up incoming notes and those of the clips, and rests when nothing changes", async () => {
    const { controller, trackId, frame, key, timeline, unmount } = await mountSampler();
    controller.noteInput.noteOn("midi", 64, 90, 0, trackId);
    frame();
    expect(key("E4")).toHaveAttribute("data-lit", "live");
    let writes = 0;
    const observer = new MutationObserver((records) => (writes += records.length));
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    frame();
    frame();
    await Promise.resolve();
    observer.disconnect();
    expect(writes).toBe(0);
    controller.noteInput.noteOff("midi", 1);
    frame();
    expect(key("E4")).not.toHaveAttribute("data-lit");

    const note = (startTick: number, endTick: number, pitch: number) => ({ startTick, endTick, note: { pitch } });
    const notes = [note(0, 10, 60), note(5, 10, 64), note(10, 20, 67)] as never;
    expect([...pitchesAt({ clips: [], notes }, 5)]).toEqual([60, 64]);
    expect([...pitchesAt({ clips: [], notes }, 10)]).toEqual([67]);

    await controller.noteEditor.addNote(trackId, 0, 67);
    frame({ isPlaying: true, transportSample: 100 });
    expect(key("G4")).toHaveAttribute("data-lit", "song");
    controller.noteInput.noteOn("midi", 67, 90, 2, trackId);
    frame({ isPlaying: true, transportSample: 200 });
    expect(key("G4")).toHaveAttribute("data-lit", "live");
    controller.noteInput.noteOff("midi", 3);
    frame({ isPlaying: true, transportSample: 96_000 });
    expect(key("G4")).not.toHaveAttribute("data-lit");
    frame({ isPlaying: true, transportSample: 100 });
    frame({ isPlaying: false, transportSample: 100 });
    expect(key("G4")).not.toHaveAttribute("data-lit");
    unmount();
    expect(timeline.frameListeners.size).toBe(0);
  });

  it("offers every pack of the table once there is a parameter for it", async () => {
    const sampler = descriptor("sampler");
    const packs = [SAMPLE_PACKS[0], { ...SAMPLE_PACKS[0], key: "ep", name: "Electric Piano", credit: "Someone, CC0" }];
    const first = await mountSampler({ packs });
    const select = () => screen.getByRole("combobox", { name: "Sample pack" });
    expect(select()).toBeDisabled();
    first.unmount();

    const pack = { ...descriptor("drive").params[0], param_id: 6, key: PACK_PARAM_KEY, max: 1, default: 1, enum_labels: ["Grand Piano", "Electric Piano"] };
    const { controller } = await mountSampler({ packs, descriptor: { ...sampler, params: [...sampler.params, pack] } });
    expect(select()).toBeEnabled();
    expect(select()).toHaveDisplayValue("Electric Piano");
    expect(screen.getByText("Someone, CC0")).toBeVisible();
    const set: unknown[] = [];
    controller.setPluginParam = async (...args) => void set.push(args);
    fireEvent.change(select(), { target: { value: "0" } });
    expect(set).toEqual([["p", 6, 0]]);
  });
});
