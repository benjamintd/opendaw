import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTIN_PLUGINS,
  FACTORY_PRESETS,
  MAX_PLUGINS_PER_TRACK,
  pluginParamKey,
  type EntityId,
  type PluginInstanceDto,
} from "../contracts";
import {
  MIME_BROWSER_ITEM,
  MIME_PLUGIN,
  MIME_TRACK,
  canDropInChain,
  canDropOnTrack,
  canDropToSpawnTrack,
  endDrag,
  getDragPayload,
  planInsertRank,
} from "../state/dragSession";
import { compareByRankAndId } from "../state/id";
import { DRUMS_URI, SYNTH_URI } from "../state/notes";
import { zoneSlot } from "../state/pluginZones";
import { isPresetLoaded } from "../state/presets";
import { TEST_SESSION, createHarness, type HarnessOptions } from "../state/testHarness";
import { DawApp } from "./DawApp";

afterEach(() => {
  endDrag();
  cleanup();
});

const ARP_URI = "daw://builtin/arp";
const COMP_URI = "daw://builtin/comp";
const DRIVE_URI = "daw://builtin/drive";
const REVERB_URI = "daw://builtin/reverb";
const DELAY_URI = "daw://builtin/delay";

const descriptor = (uri: string) => BUILTIN_PLUGINS.find((d) => d.uri === uri)!;
const factoryPreset = (name: string) => FACTORY_PRESETS.find((p) => p.name === name)!;

function makeDataTransfer() {
  const store = new Map<string, string>();
  return {
    dropEffect: "none",
    effectAllowed: "all",
    files: [] as unknown as FileList,
    types: [] as string[],
    setData(type: string, value: string) {
      store.set(type, value);
      if (!this.types.includes(type)) this.types.push(type);
    },
    getData(type: string) {
      return store.get(type) ?? "";
    },
    clearData() {
      store.clear();
      this.types = [];
    },
  };
}

function mockRect(el: Element, { left = 0, top = 0, width = 200, height = 80 } = {}) {
  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height,
      x: left,
      y: top,
      toJSON: () => ({}),
    }),
  });
}

async function mount(opts: HarnessOptions = {}) {
  const h = createHarness(opts);
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  if (!h.controller.getSnapshot().browserOpen) {
    act(() => h.controller.toggleBrowser());
  }
  const song = () => h.crdt.getSongState();
  const chainOf = (trackId: EntityId): PluginInstanceDto[] =>
    Object.values(song().plugins)
      .filter((p) => !p.deleted && p.track_id === trackId)
      .sort((a, b) => compareByRankAndId({ rank: a.slot_rank, id: a.id }, { rank: b.slot_rank, id: b.id }));
  const tree = () => screen.getByRole("tree");
  const browserRow = (name: string) => within(tree()).getByRole("treeitem", { name: new RegExp(`^${name}`) });
  return { ...h, song, chainOf, tree, browserRow };
}

describe("DragSession pure validation & rank planning (PRD 0018)", () => {
  it("validates viewer role, instrument compatibility, 8-slot cap, and same-URI preset exception", async () => {
    const h = createHarness();
    await h.controller.boot(TEST_SESSION);
    await h.controller.addTrack("synth");
    const song = () => h.crdt.getSongState();
    const audioTrack = h.track("Drums");
    const busTrack = h.track("Room Bus");
    const masterTrack = h.track("Master");
    const midiTrack = Object.values(song().tracks).find((t) => !t.deleted && t.kind === "midi")!;

    const synthPresetPayload = {
      kind: "browser_item" as const,
      pluginUri: SYNTH_URI,
      category: "instrument" as const,
      presetParams: factoryPreset("Sub Sine").params,
      presetName: "Sub Sine",
    };
    const drivePayload = {
      kind: "browser_item" as const,
      pluginUri: DRIVE_URI,
      category: "utility" as const,
    };

    // Viewer blocked
    expect(canDropOnTrack(song(), drivePayload, audioTrack.id, false, "viewer")).toEqual({
      ok: false,
      reason: "read_only",
    });

    // Instrument rejected on audio, bus, master
    for (const t of [audioTrack, busTrack, masterTrack]) {
      expect(canDropOnTrack(song(), synthPresetPayload, t.id, false, "editor")).toEqual({
        ok: false,
        reason: "incompatible_track",
      });
    }

    // Fill midiTrack to 8/8 plugins (1 synth + 7 effects)
    for (let i = 0; i < MAX_PLUGINS_PER_TRACK - 1; i += 1) {
      await h.controller.addPlugin(midiTrack.id, DRIVE_URI);
    }
    expect(
      Object.values(song().plugins).filter((p) => !p.deleted && p.track_id === midiTrack.id),
    ).toHaveLength(MAX_PLUGINS_PER_TRACK);

    // Effect rejected on full 8/8 track
    expect(canDropOnTrack(song(), drivePayload, midiTrack.id, false, "editor")).toEqual({
      ok: false,
      reason: "track_full",
    });

    // Same-URI instrument preset STILL allowed on full 8/8 MIDI track (applies preset in place!)
    const res = canDropOnTrack(song(), synthPresetPayload, midiTrack.id, false, "editor");
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.action).toBe("apply_preset");
      expect(res.existingPluginId).toBeDefined();
    }
  });

  it("keeps MIDI effects before the instruments, and off tracks without notes", async () => {
    const h = createHarness();
    await h.controller.boot(TEST_SESSION);
    await h.controller.addTrack("synth");
    const song = () => h.crdt.getSongState();
    const midiTrack = Object.values(song().tracks).find((t) => !t.deleted && t.kind === "midi")!;
    const chain = () =>
      Object.values(song().plugins)
        .filter((p) => !p.deleted && p.track_id === midiTrack.id)
        .sort((a, b) => compareByRankAndId({ rank: a.slot_rank, id: a.id }, { rank: b.slot_rank, id: b.id }));
    const uris = () => chain().map((p) => p.plugin_uri);

    const payload = { kind: "browser_item" as const, pluginUri: ARP_URI, category: "midi_effect" as const };
    for (const t of [h.track("Drums"), h.track("Room Bus"), h.track("Master")]) {
      const refused = { ok: false, reason: "incompatible_track" };
      expect(canDropOnTrack(song(), payload, t.id, false, "editor")).toEqual(refused);
      expect(canDropInChain(song(), payload, t.id, false, "editor")).toEqual(refused);
      expect(await h.controller.insertPluginAt(t.id, ARP_URI)).toBeNull();
    }
    expect(canDropToSpawnTrack(song(), payload)).toBe(false);

    await h.controller.addPlugin(midiTrack.id, DRIVE_URI);
    await h.controller.addPlugin(midiTrack.id, ARP_URI);
    expect(uris()).toEqual([ARP_URI, SYNTH_URI, DRIVE_URI]);
    // Dropped at the end, or dragged there: it stays in its zone.
    const second = await h.controller.insertPluginAt(midiTrack.id, ARP_URI, 3);
    expect(uris()).toEqual([ARP_URI, ARP_URI, SYNTH_URI, DRIVE_URI]);
    const [first] = chain();
    await h.controller.reorderPlugin(first.id, 3);
    expect(chain().slice(0, 2).map((p) => p.id)).toEqual([second, first.id]);
    await h.controller.reorderPlugin(chain()[2].id, 0);
    expect(uris()).toEqual([ARP_URI, ARP_URI, SYNTH_URI, DRIVE_URI]);
    expect(await h.controller.movePluginToTrack(first.id, h.track("Drums").id)).toBe(false);
    expect(await h.controller.copyPlugin(first.id, h.track("Drums").id)).toBeNull();
  });

  it("finds the slot of a plugin even in a chain that is out of order", () => {
    expect(zoneSlot([], "midi_effect")).toBe(0);
    expect(zoneSlot(["instrument", "eq"], "midi_effect", 2)).toBe(0);
    expect(zoneSlot(["midi_effect", "instrument", "eq"], "instrument", 0)).toBe(1);
    expect(zoneSlot(["midi_effect", "instrument", "eq"], "delay", 0)).toBe(2);
    expect(zoneSlot(["eq", "instrument"], "instrument")).toBe(0);
    expect(zoneSlot(["eq", "instrument"], "midi_effect")).toBe(0);
    expect(zoneSlot(["eq", "instrument"], undefined, 0)).toBe(2);
  });

  it("rebalances concurrent duplicate ranks cleanly in planInsertRank", () => {
    const tied = [
      { id: "00000000-0000-7000-8000-000000000001", rank: "V" },
      { id: "00000000-0000-7000-8000-000000000002", rank: "V" },
    ];
    const { slotRank, siblingUpdates } = planInsertRank(tied, "00000000-0000-7000-8000-000000000003", 1);
    expect(siblingUpdates.length).toBeGreaterThanOrEqual(1);
    const map = new Map(tied.map((x) => [x.id, x.rank]));
    for (const u of siblingUpdates) map.set(u.id, u.rank);
    map.set("00000000-0000-7000-8000-000000000003", slotRank);
    const sorted = [...map.entries()]
      .map(([id, rank]) => ({ id, rank }))
      .sort(compareByRankAndId);
    expect(sorted.map((x) => x.id)).toEqual([
      "00000000-0000-7000-8000-000000000001",
      "00000000-0000-7000-8000-000000000003",
      "00000000-0000-7000-8000-000000000002",
    ]);
  });
});

describe("FX Drag-and-Drop Integration (PRD 0018 Phases 1 & 2)", () => {
  it("drags a preset from LeftPane into a specific slot gap in DeviceChain with 1-step undo", async () => {
    const { controller, sync, track, chainOf, browserRow, song } = await mount();
    const drums = track("Drums");
    act(() => {
      controller.selectTrack(drums.id);
      controller.showDockTab("fx");
    });

    // Ensure Drums has at least 2 plugins: [first, second]
    await act(async () => {
      await controller.addPlugin(drums.id, REVERB_URI);
    });
    const beforeChain = chainOf(drums.id);
    expect(beforeChain.length).toBeGreaterThanOrEqual(2);
    const first = beforeChain[0];
    const second = beforeChain[1];

    // Search for a Drive preset in LeftPane
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "edge of breakup" } });
    const presetEl = browserRow("Edge of Breakup");
    expect(presetEl).toHaveAttribute("draggable", "true");

    const secondCard = screen.getByTestId(`device-card-${second.id}`);
    mockRect(secondCard, { left: 220, width: 200 });

    const dt = makeDataTransfer();
    const batchesBefore = sync.appliedBatches.length;

    fireEvent.dragStart(presetEl, { dataTransfer: dt });
    expect(dt.getData(MIME_BROWSER_ITEM)).toContain(DRIVE_URI);
    expect(getDragPayload()?.kind).toBe("browser_item");

    // Hover left half of `secondCard` -> shows `daw-drop-left`
    fireEvent.dragOver(secondCard, { dataTransfer: dt, clientX: 240 });
    expect(secondCard).toHaveClass("daw-drop-left");
    expect(dt.dropEffect).toBe("copy");

    // Drop before `secondCard`
    fireEvent.drop(secondCard, { dataTransfer: dt, clientX: 240 });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(batchesBefore + 1));

    const afterChain = chainOf(drums.id);
    expect(afterChain).toHaveLength(beforeChain.length + 1);
    const inserted = afterChain[1];
    expect(inserted.plugin_uri).toBe(DRIVE_URI);
    expect(first.slot_rank < inserted.slot_rank && inserted.slot_rank < second.slot_rank).toBe(true);
    expect(
      isPresetLoaded(song(), inserted.id, descriptor(DRIVE_URI), factoryPreset("Edge of Breakup").params),
    ).toBe(true);
    expect(controller.getSnapshot().focusedPluginId).toBe(inserted.id);

    // 1 Cmd+Z removes the inserted plugin and its preset params atomically
    await act(async () => {
      await controller.undo();
    });
    expect(chainOf(drums.id).map((p) => p.id)).toEqual(beforeChain.map((p) => p.id));
  });

  it("clamps audio effect drop into [Audio FX] zone on MIDI tracks and supports empty FX chain drops", async () => {
    const { controller, sync, chainOf, browserRow, song, track } = await mount();

    // 1. MIDI track zone clamping
    await act(async () => {
      await controller.addTrack("synth");
    });
    const midiTrack = Object.values(song().tracks).find((t) => !t.deleted && t.kind === "midi")!;
    await act(async () => {
      await controller.addPlugin(midiTrack.id, REVERB_URI);
    });
    act(() => {
      controller.selectTrack(midiTrack.id);
      controller.showDockTab("fx");
    });

    const [synth, reverb] = chainOf(midiTrack.id);
    const synthCard = screen.getByTestId(`device-card-${synth.id}`);
    const reverbCard = screen.getByTestId(`device-card-${reverb.id}`);
    mockRect(synthCard, { left: 0, width: 200 });
    mockRect(reverbCard, { left: 220, width: 200 });

    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "edge of breakup" } });
    const presetEl = browserRow("Edge of Breakup");
    const dt = makeDataTransfer();
    const batchesBefore = sync.appliedBatches.length;

    fireEvent.dragStart(presetEl, { dataTransfer: dt });
    // Hover left half of Synth (slot 0) -> clamps to start of [Audio FX] zone (before Reverb = daw-drop-left on Reverb!)
    fireEvent.dragOver(synthCard, { dataTransfer: dt, clientX: 20 });
    expect(synthCard).not.toHaveClass("daw-drop-left");
    expect(reverbCard).toHaveClass("daw-drop-left");

    fireEvent.drop(synthCard, { dataTransfer: dt, clientX: 20 });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(batchesBefore + 1));
    expect(chainOf(midiTrack.id).map((p) => p.plugin_uri)).toEqual([SYNTH_URI, DRIVE_URI, REVERB_URI]);

    // 2. Drop onto empty FX chain (fresh audio track with 0 plugins)
    await act(async () => {
      await controller.addTrack("audio");
    });
    const emptyTrack = Object.values(song().tracks).find(
      (t) => !t.deleted && t.kind === "audio" && chainOf(t.id).length === 0,
    )!;
    act(() => {
      controller.selectTrack(emptyTrack.id);
      controller.showDockTab("fx");
    });
    const chainEl = screen.getByTestId("fx-device-chain");
    const dt2 = makeDataTransfer();
    const batches2 = sync.appliedBatches.length;
    fireEvent.dragStart(presetEl, { dataTransfer: dt2 });
    fireEvent.dragOver(chainEl, { dataTransfer: dt2 });
    expect(chainEl).toHaveClass("daw-drop-target");
    fireEvent.drop(chainEl, { dataTransfer: dt2 });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(batches2 + 1));
    expect(chainOf(emptyTrack.id).map((p) => p.plugin_uri)).toEqual([DRIVE_URI]);

    // 3. Also verify dragging a plugin folder header (without presetParams) works on a track
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "delay" } });
    const delayFolder = browserRow("Stereo Delay");
    expect(delayFolder).toHaveAttribute("draggable", "true");
    const dt3 = makeDataTransfer();
    const batches3 = sync.appliedBatches.length;
    fireEvent.dragStart(delayFolder, { dataTransfer: dt3 });
    const bassHeader = screen.getByTestId(`track-header-${track("Bass").id}`);
    fireEvent.dragOver(bassHeader, { dataTransfer: dt3 });
    expect(bassHeader).toHaveClass("daw-drop-target");
    fireEvent.drop(bassHeader, { dataTransfer: dt3 });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(batches3 + 1));
    expect(chainOf(track("Bass").id).some((p) => p.plugin_uri === DELAY_URI)).toBe(true);
  });

  it("drops LeftPane items onto TrackHeader and MixerStrip, enforces 8/8 full & Instrument-on-Audio rejection", async () => {
    const { controller, sync, track, chainOf, browserRow, song } = await mount();
    const bass = track("Bass");
    const guitar = track("Guitar");

    // Start on Mixer tab so we can verify both TrackHeader & MixerStrip drops open FX tab & select track
    act(() => controller.showDockTab("mixer"));

    // 1. Drop effect preset onto Bass TrackHeader -> appends, selects Bass, opens FX tab
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "edge of breakup" } });
    const drivePreset = browserRow("Edge of Breakup");
    const bassHeader = screen.getByTestId(`track-header-${bass.id}`);
    const dt1 = makeDataTransfer();
    const batches1 = sync.appliedBatches.length;

    fireEvent.dragStart(drivePreset, { dataTransfer: dt1 });
    fireEvent.dragOver(bassHeader, { dataTransfer: dt1 });
    expect(bassHeader).toHaveClass("daw-drop-target");
    fireEvent.drop(bassHeader, { dataTransfer: dt1 });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(batches1 + 1));

    expect(controller.getSnapshot().selectedTrackId).toBe(bass.id);
    expect(controller.getSnapshot().dockTab).toBe("fx");
    expect(chainOf(bass.id).at(-1)!.plugin_uri).toBe(DRIVE_URI);

    // 2. Switch back to Mixer and drop onto Guitar MixerStrip
    act(() => controller.showDockTab("mixer"));
    const guitarStrip = screen.getByTestId(`mixer-strip-${guitar.id}`);
    const dt2 = makeDataTransfer();
    const batches2 = sync.appliedBatches.length;

    fireEvent.dragStart(drivePreset, { dataTransfer: dt2 });
    fireEvent.dragOver(guitarStrip, { dataTransfer: dt2 });
    expect(guitarStrip).toHaveClass("daw-drop-target");
    fireEvent.drop(guitarStrip, { dataTransfer: dt2 });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(batches2 + 1));

    expect(controller.getSnapshot().selectedTrackId).toBe(guitar.id);
    expect(controller.getSnapshot().dockTab).toBe("fx");
    expect(chainOf(guitar.id).at(-1)!.plugin_uri).toBe(DRIVE_URI);

    // 3. Reject Instrument preset on Audio TrackHeader AND Audio MixerStrip
    act(() => controller.showDockTab("mixer"));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "sub sine" } });
    const synthPreset = browserRow("Sub Sine");
    const dt3 = makeDataTransfer();
    const batches3 = sync.appliedBatches.length;

    fireEvent.dragStart(synthPreset, { dataTransfer: dt3 });
    fireEvent.dragOver(bassHeader, { dataTransfer: dt3 });
    expect(bassHeader).toHaveClass("daw-drop-invalid");
    expect(dt3.dropEffect).toBe("none");
    fireEvent.drop(bassHeader, { dataTransfer: dt3 });
    expect(sync.appliedBatches).toHaveLength(batches3);

    const dt3b = makeDataTransfer();
    fireEvent.dragStart(synthPreset, { dataTransfer: dt3b });
    fireEvent.dragOver(screen.getByTestId(`mixer-strip-${bass.id}`), { dataTransfer: dt3b });
    expect(screen.getByTestId(`mixer-strip-${bass.id}`)).toHaveClass("daw-drop-invalid");
    expect(dt3b.dropEffect).toBe("none");
    fireEvent.drop(screen.getByTestId(`mixer-strip-${bass.id}`), { dataTransfer: dt3b });
    expect(sync.appliedBatches).toHaveLength(batches3);

    // 4. Reject effect on 8/8 full TrackHeader & MixerStrip with inline cue
    while (chainOf(bass.id).length < MAX_PLUGINS_PER_TRACK) {
      await act(async () => {
        await controller.addPlugin(bass.id, REVERB_URI);
      });
    }
    expect(chainOf(bass.id)).toHaveLength(MAX_PLUGINS_PER_TRACK);

    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "edge of breakup" } });
    const dt4 = makeDataTransfer();
    const batches4 = sync.appliedBatches.length;
    fireEvent.dragStart(browserRow("Edge of Breakup"), { dataTransfer: dt4 });
    fireEvent.dragOver(bassHeader, { dataTransfer: dt4 });
    expect(bassHeader).toHaveClass("daw-drop-invalid");
    expect(screen.getByTestId(`track-drop-cue-${bass.id}`)).toHaveTextContent("8/8 slots full");
    expect(dt4.dropEffect).toBe("none");
    fireEvent.drop(bassHeader, { dataTransfer: dt4 });
    expect(sync.appliedBatches).toHaveLength(batches4);

    // 5. Drop Instrument preset onto empty space below track headers -> spawns new Midi track with preset
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "sub sine" } });
    const trackCountBefore = Object.values(song().tracks).filter((t) => !t.deleted).length;
    const batches5 = sync.appliedBatches.length;
    const dt5 = makeDataTransfer();
    const scrollArea = screen.getByTestId("track-headers-scroll");
    fireEvent.dragStart(browserRow("Sub Sine"), { dataTransfer: dt5 });
    fireEvent.dragOver(scrollArea, { dataTransfer: dt5 });
    expect(screen.getByTestId("track-drop-spawn")).toBeInTheDocument();
    fireEvent.drop(scrollArea, { dataTransfer: dt5 });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(batches5 + 1));

    const tracksAfter = Object.values(song().tracks).filter((t) => !t.deleted);
    expect(tracksAfter).toHaveLength(trackCountBefore + 1);
    const spawned = song().tracks[controller.getSnapshot().selectedTrackId!];
    expect(spawned.kind).toBe("midi");
    const [spawnedSynth] = chainOf(spawned.id);
    expect(spawnedSynth.plugin_uri).toBe(SYNTH_URI);
    expect(isPresetLoaded(song(), spawnedSynth.id, descriptor(SYNTH_URI), factoryPreset("Sub Sine").params)).toBe(true);
  });

  it("moves a DeviceCard across tracks preserving PluginParams, clearing self-sidechain, with 1-step undo", async () => {
    const { controller, sync, track, chainOf, song } = await mount();
    const drums = track("Drums");
    const bass = track("Bass");
    const guitar = track("Guitar");

    // Add Comp on Bass, tweak threshold param, and sidechain from Drums
    await act(async () => {
      await controller.addPlugin(bass.id, COMP_URI);
    });
    const comp = chainOf(bass.id).find((p) => p.plugin_uri === COMP_URI)!;
    const threshParam = descriptor(COMP_URI).params.find((p) => p.key === "threshold_db")!;
    await act(async () => {
      await controller.setPluginParam(comp.id, threshParam.param_id, -28);
      await controller.setPluginSidechain(comp.id, drums.id);
    });
    expect(song().plugins[comp.id].sidechain_track_id).toBe(drums.id);

    act(() => {
      controller.selectTrack(bass.id);
      controller.showDockTab("fx");
    });

    const card = screen.getByTestId(`device-card-${comp.id}`);
    const header = card.querySelector(".daw-device-card__header")!;
    const drumsHeader = screen.getByTestId(`track-header-${drums.id}`);

    // Dragging inside PluginEditor body is blocked (PRD 0016 §2.1b invariant)
    const pluginBody = card.querySelector(".daw-plugin")!;
    const bodyDt = makeDataTransfer();
    fireEvent.dragStart(pluginBody, { dataTransfer: bodyDt });
    expect(getDragPayload()).toBeNull();

    // Dragging from card header moves Comp onto Drums (its own sidechain source!) -> clears self-sidechain!
    const dt = makeDataTransfer();
    const batchesBefore = sync.appliedBatches.length;
    fireEvent.dragStart(header, { dataTransfer: dt });
    expect(dt.getData(MIME_PLUGIN)).toContain(comp.id);

    fireEvent.dragOver(drumsHeader, { dataTransfer: dt });
    expect(drumsHeader).toHaveClass("daw-drop-target");
    expect(dt.dropEffect).toBe("move");

    fireEvent.drop(drumsHeader, { dataTransfer: dt });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(batchesBefore + 1));

    const moved = song().plugins[comp.id];
    expect(moved.track_id).toBe(drums.id);
    expect(moved.sidechain_track_id).toBeNull();
    expect(song().plugin_params[pluginParamKey(comp.id, threshParam.param_id)]).toBeCloseTo(-28, 3);
    expect(controller.getSnapshot().selectedTrackId).toBe(drums.id);

    // 1 Cmd+Z restores Comp to Bass AND restores its sidechain_track_id to Drums!
    await act(async () => {
      await controller.undo();
    });
    expect(song().plugins[comp.id].track_id).toBe(bass.id);
    expect(song().plugins[comp.id].sidechain_track_id).toBe(drums.id);

    // Moving Comp to Guitar (NOT its sidechain source) preserves sidechain_track_id = Drums!
    act(() => {
      controller.selectTrack(bass.id);
      controller.showDockTab("fx");
    });
    const guitarHeader = screen.getByTestId(`track-header-${guitar.id}`);
    const dt2 = makeDataTransfer();
    const batches2 = sync.appliedBatches.length;
    fireEvent.dragStart(screen.getByTestId(`device-card-${comp.id}`).querySelector(".daw-device-card__header")!, {
      dataTransfer: dt2,
    });
    fireEvent.dragOver(guitarHeader, { dataTransfer: dt2 });
    fireEvent.drop(guitarHeader, { dataTransfer: dt2 });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(batches2 + 1));
    expect(song().plugins[comp.id].track_id).toBe(guitar.id);
    expect(song().plugins[comp.id].sidechain_track_id).toBe(drums.id);
  });

  it("duplicates a DeviceCard via Alt+Drag within the same track and across tracks with 1-step undo", async () => {
    const { controller, sync, track, chainOf, song } = await mount();
    const drums = track("Drums");
    const bass = track("Bass");

    // Add Drive on Bass with a custom param value
    await act(async () => {
      await controller.addPlugin(bass.id, DRIVE_URI);
      await controller.addPlugin(bass.id, REVERB_URI);
    });
    const [drive, reverb] = chainOf(bass.id).slice(-2);
    const driveParam = descriptor(DRIVE_URI).params.find((p) => p.key === "drive_db")!;
    await act(async () => {
      await controller.setPluginParam(drive.id, driveParam.param_id, 18);
    });

    act(() => {
      controller.selectTrack(bass.id);
      controller.showDockTab("fx");
    });

    // 1. Alt+Drag Drive after Reverb in same DeviceChain
    const driveCard = screen.getByTestId(`device-card-${drive.id}`);
    const reverbCard = screen.getByTestId(`device-card-${reverb.id}`);
    mockRect(reverbCard, { left: 220, width: 200 });

    const dt1 = makeDataTransfer();
    const batches1 = sync.appliedBatches.length;
    const countBefore = chainOf(bass.id).length;

    fireEvent.dragStart(driveCard.querySelector(".daw-device-card__header")!, { dataTransfer: dt1 });
    fireEvent.dragOver(reverbCard, { dataTransfer: dt1, clientX: 390, altKey: true });
    expect(reverbCard).toHaveClass("daw-drop-right");
    expect(dt1.dropEffect).toBe("copy");

    fireEvent.drop(reverbCard, { dataTransfer: dt1, clientX: 390, altKey: true });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(batches1 + 1));

    const bassChainAfter = chainOf(bass.id);
    expect(bassChainAfter).toHaveLength(countBefore + 1);
    const copySameTrack = bassChainAfter.at(-1)!;
    expect(copySameTrack.id).not.toBe(drive.id);
    expect(copySameTrack.plugin_uri).toBe(DRIVE_URI);
    expect(reverb.slot_rank < copySameTrack.slot_rank).toBe(true);
    expect(song().plugin_params[pluginParamKey(copySameTrack.id, driveParam.param_id)]).toBeCloseTo(18, 3);

    // 1 Cmd+Z removes the duplicate cleanly
    await act(async () => {
      await controller.undo();
    });
    expect(chainOf(bass.id)).toHaveLength(countBefore);
    expect(song().plugins[copySameTrack.id]?.deleted).toBe(true);

    // 2. Alt+Drag Drive onto Drums TrackHeader (cross-track copy!)
    const drumsHeader = screen.getByTestId(`track-header-${drums.id}`);
    const drumsCountBefore = chainOf(drums.id).length;
    const batches2 = sync.appliedBatches.length;
    const dt2 = makeDataTransfer();

    fireEvent.dragStart(screen.getByTestId(`device-card-${drive.id}`).querySelector(".daw-device-card__header")!, {
      dataTransfer: dt2,
    });
    fireEvent.dragOver(drumsHeader, { dataTransfer: dt2, altKey: true });
    expect(drumsHeader).toHaveClass("daw-drop-target");
    expect(dt2.dropEffect).toBe("copy");

    fireEvent.drop(drumsHeader, { dataTransfer: dt2, altKey: true });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(batches2 + 1));

    // Original stays on Bass, copy appears on Drums with param preserved!
    expect(song().plugins[drive.id].track_id).toBe(bass.id);
    expect(chainOf(drums.id)).toHaveLength(drumsCountBefore + 1);
    const copyCrossTrack = chainOf(drums.id).at(-1)!;
    expect(copyCrossTrack.id).not.toBe(drive.id);
    expect(copyCrossTrack.plugin_uri).toBe(DRIVE_URI);
    expect(song().plugin_params[pluginParamKey(copyCrossTrack.id, driveParam.param_id)]).toBeCloseTo(18, 3);

    // 1 Cmd+Z removes the cross-track copy
    await act(async () => {
      await controller.undo();
    });
    expect(chainOf(drums.id)).toHaveLength(drumsCountBefore);
  });

  it("distinguishes track-reorder drags from plugin drags and disables DnD for viewers", async () => {
    // 1. Track reorder still uses top/bottom indicators and typed MIME_TRACK
    const { sync, track } = await mount();
    const drums = track("Drums");
    const bass = track("Bass");
    const drumsHeader = screen.getByTestId(`track-header-${drums.id}`);
    const bassHeader = screen.getByTestId(`track-header-${bass.id}`);
    mockRect(bassHeader, { top: 80, height: 72 });

    const dt = makeDataTransfer();
    const batchesBefore = sync.appliedBatches.length;
    fireEvent.dragStart(drumsHeader, { dataTransfer: dt });
    expect(dt.getData(MIME_TRACK)).toContain(drums.id);
    fireEvent.dragOver(bassHeader, { dataTransfer: dt, clientY: 140 });
    expect(bassHeader).toHaveClass("daw-drop-bottom");
    expect(bassHeader).not.toHaveClass("daw-drop-target");
    fireEvent.drop(bassHeader, { dataTransfer: dt, clientY: 140 });
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(batchesBefore + 1));

    cleanup();

    // 2. Viewer cannot drag presets or cards
    const viewer = await mount({ sync: { role: "viewer" } });
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "edge of breakup" } });
    expect(viewer.browserRow("Edge of Breakup")).toHaveAttribute("draggable", "false");
    act(() => viewer.controller.showDockTab("fx"));
    const firstPlugin = Object.values(viewer.song().plugins).find((p) => !p.deleted && p.track_id === viewer.track("Drums").id);
    if (firstPlugin) {
      expect(screen.getByTestId(`device-card-${firstPlugin.id}`)).toHaveAttribute("draggable", "false");
    }
  });

  it("copies PadSample entries when Alt+Dragging a drum machine between MIDI tracks", async () => {
    const { controller, song, chainOf } = await mount();
    await act(async () => {
      await controller.addTrack("drums");
      await controller.addTrack("synth");
    });
    const midiTracks = Object.values(song().tracks).filter((t) => !t.deleted && t.kind === "midi");
    const [drumsTrack, synthTrack] = midiTracks;
    const drumPlugin = chainOf(drumsTrack.id).find((p) => p.plugin_uri === DRUMS_URI)!;
    const sampleHash = Object.keys(song().audio_assets)[0];

    // Seed a pad sample on pad 0 via CRDT directly to test copyPlugin preserves pad_samples
    const padKey = `${drumPlugin.id}:0`;
    const seededSong = controller.crdt.getSongState();
    seededSong.pad_samples[padKey] = sampleHash;

    // Copy drum plugin onto synthTrack
    let copiedId: EntityId | null = null;
    await act(async () => {
      copiedId = await controller.copyPlugin(drumPlugin.id, synthTrack.id);
    });
    expect(copiedId).not.toBeNull();
    expect(song().pad_samples[`${copiedId}:0`]).toBe(sampleHash);
    expect(song().plugins[copiedId!].track_id).toBe(synthTrack.id);

    // 1 Cmd+Z tombstones the copied plugin atomically, and Redo restores it with its pad sample intact
    await act(async () => {
      await controller.undo();
    });
    expect(song().plugins[copiedId!]?.deleted).toBe(true);
    await act(async () => {
      await controller.redo();
    });
    expect(song().plugins[copiedId!]?.deleted).toBe(false);
    expect(song().pad_samples[`${copiedId}:0`]).toBe(sampleHash);
  });
});
