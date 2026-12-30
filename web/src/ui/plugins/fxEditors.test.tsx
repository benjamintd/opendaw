import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BUILTIN_PLUGINS, createTelemetryView, type PluginDescriptorDto } from "../../contracts";
import { SAMPLE_PACKS } from "../../audio/shared/packs";
import { TEST_SESSION, bootHarness, createHarness, type HarnessOptions } from "../../state/testHarness";
import { sidechainSources } from "../../state/tracks";
import { DawApp } from "../DawApp";
import { diagnosticLabel } from "../diagnostics";
import { createTimelineLink } from "../timelineLink";
import { keyAt, pitchesAt } from "./MiniKeyboard";
import { hasStudioEditor } from "./PluginEditor";
import { PACK_PARAM_KEY, SamplerEditor } from "./SamplerEditor";
import { chooseOption, optionLabels } from "../controls/testing";

const uri = (name: string) => `daw://builtin/${name}`;
const descriptor = (name: string) => BUILTIN_PLUGINS.find((d) => d.uri === uri(name))!;
const paramId = (plugin: string, key: string) => descriptor(plugin).params.find((p) => p.key === key)!.param_id;
const EFFECTS = ["limiter", "gate", "drive", "mod", "utility", "comp", "delay", "filter", "tape"];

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

  const nodeX = (id: string, node: string) =>
    Number(/\(([-\d.]+)/.exec(screen.getByTestId(`plugin-node-${id}-${node}`).getAttribute("transform")!)![1]);
  const dragX = (id: string, node: string) => {
    const el = screen.getByTestId(`plugin-node-${id}-${node}`);
    fireEvent.pointerDown(el, { pointerId: 1, button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 130, clientY: 100 });
    fireEvent.pointerUp(el, { pointerId: 1 });
    fireEvent.doubleClick(el);
  };

  it("shows the synced time of the delay on a grid of beats, and follows the tempo", async () => {
    const { card, controller, id, sync } = await mountEffect("delay");
    await act(() => controller.setTempo(120_000));
    const time = card.getByRole("slider", { name: "Left Time" });
    const graph = screen.getByTestId(`plugin-graph-${id}`);
    const beats = () => graph.querySelector('[data-part="beats"]')!.getAttribute("d");
    expect(beats()).toBe("");
    fireEvent.click(card.getByRole("radio", { name: "1/8D" }));
    await waitFor(() => expect(time).toHaveAttribute("aria-valuetext", "375 ms"));
    expect(time).toHaveAttribute("aria-disabled", "true");
    expect(nodeX(id, "left")).toBeCloseTo(nodeX(id, "right"));
    expect(beats()!.match(/M/g)).toHaveLength(4);
    expect(graph.querySelector('[data-part="mark-3"]')).toHaveTextContent("3");
    const at = nodeX(id, "left");
    await act(() => controller.setTempo(90_000));
    expect(time).toHaveAttribute("aria-valuetext", "500 ms");
    expect(nodeX(id, "left")).toBeGreaterThan(at);
    // The tempo rules now, so neither a drag nor a double-click changes the free time.
    const before = sync.appliedBatches.length;
    dragX(id, "left");
    await act(async () => {});
    expect(sync.appliedBatches).toHaveLength(before);
    fireEvent.click(card.getByRole("radio", { name: "Free" }));
    await waitFor(() => expect(time).toHaveAttribute("aria-disabled", "false"));
    dragX(id, "left");
    await waitFor(() => expect(sync.appliedBatches.length).toBeGreaterThan(before + 1));
  });

  it("shows the synced rate of the modulation, and still sets the depth", async () => {
    const { card, controller, crdt, id } = await mountEffect("mod");
    await act(() => controller.setTempo(120_000));
    fireEvent.click(card.getByRole("radio", { name: "1/8" }));
    const rate = card.getByRole("slider", { name: "Rate" });
    await waitFor(() => expect(rate).toHaveAttribute("aria-valuetext", "4.00 Hz"));
    const el = screen.getByTestId(`plugin-node-${id}-lfo`);
    fireEvent.pointerDown(el, { pointerId: 1, button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 140, clientY: 80 });
    fireEvent.pointerUp(el, { pointerId: 1 });
    const params = () => crdt.getSongState().plugin_params;
    await waitFor(() => expect(params()[`${id}:${paramId("mod", "depth_pct")}`]).toBeGreaterThan(0));
    expect(params()[`${id}:${paramId("mod", "rate_hz")}`]).toBeUndefined();
  });

  it.each(["comp", "gate"])("sets what the detector of %s listens to", async (name) => {
    const { card, controller, crdt, id } = await mountEffect(name);
    const plugin = () => crdt.getSongState().plugins[id];
    const own = plugin().track_id;
    const master = crdt.getSongState().meta.master_track_id;
    await act(() => controller.addTrack("audio"));
    const kick = controller.getSnapshot().selectedTrackId!;
    act(() => controller.selectTrack(own));
    const select = () => within(screen.getByTestId(`device-card-${id}`)).getByRole("combobox", { name: "Sidechain Source" });
    const pre = () => within(screen.getByTestId(`device-card-${id}`)).getByRole("button", { name: "Sidechain Pre-fader" });
    expect(select()).toHaveTextContent("Internal");
    expect(pre()).toBeDisabled();
    const { tracks } = controller.getSnapshot().song;
    const labels = optionLabels(select());
    expect(labels).toContain(tracks[kick].name);
    expect(labels).not.toContain(tracks[own].name);
    expect(labels).not.toContain(tracks[master].name);
    chooseOption(select(), tracks[kick].name);
    await waitFor(() => expect(plugin().sidechain_track_id).toBe(kick));
    fireEvent.click(pre());
    await waitFor(() => expect(plugin().sidechain_pre_fader).toBe(true));
    expect(pre()).toHaveAttribute("aria-pressed", "true");
    // The kick may not listen back.
    expect(sidechainSources(crdt.getSongState(), kick, "other").map((t) => t.id)).not.toContain(own);
    await act(() => controller.deleteTrack(kick));
    expect(select()).toHaveTextContent("Deleted track");
    chooseOption(select(), "Internal");
    await waitFor(() => expect(plugin().sidechain_track_id).toBeNull());
    expect(card.getByRole("slider", { name: "Detector Low Cut" })).toHaveAttribute("aria-valuetext", "Off");
  });

  it("does not let viewers choose the sidechain", async () => {
    const { card } = await mountEffect("comp", { sync: { role: "viewer" } });
    expect(card.getByRole("combobox", { name: "Sidechain Source" })).toBeDisabled();
  });

  it("says what is wrong with a sidechain", async () => {
    const { crdt, id } = await mountEffect("comp");
    const song = crdt.getSongState();
    const label = (kind: "CycleSuppressed" | "InvalidRouteTarget", entityId: string) =>
      diagnosticLabel(song, { kind, entityId, message: "" });
    expect(label("CycleSuppressed", id)).toMatch(/^Sidechain loop/);
    expect(label("InvalidRouteTarget", id)).toMatch(/^Sidechain source/);
    expect(label("CycleSuppressed", "a-track")).toBe("Routing loop");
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
        autoAccent="#fff"
        packProgress={{}}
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

  it("offers every pack of the table", async () => {
    const sampler = descriptor("sampler");
    const packs = [SAMPLE_PACKS[0], { ...SAMPLE_PACKS[0], key: "ep", name: "Electric Piano", credit: "Someone, CC0" }];
    const select = () => screen.getByRole("combobox", { name: "Pack" });
    const pack = { ...sampler.params.find((p) => p.key === PACK_PARAM_KEY)!, max: 1, default: 1, enum_labels: ["Grand Piano", "Electric Piano"] };
    const others = sampler.params.filter((p) => p !== sampler.params.find((q) => q.key === PACK_PARAM_KEY));
    const { controller } = await mountSampler({ packs, descriptor: { ...sampler, params: [...others, pack] } });
    expect(select()).toBeEnabled();
    expect(select()).toHaveTextContent("Electric Piano");
    expect(screen.getByText("Someone, CC0")).toBeVisible();
    const set: unknown[] = [];
    controller.setPluginParam = async (...args) => void set.push(args);
    chooseOption(select(), "Grand Piano");
    expect(set).toEqual([["p", 6, 0]]);
  });
});
