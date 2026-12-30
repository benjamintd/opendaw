import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTIN_PLUGINS,
  FACTORY_PATCHES,
  FACTORY_PRESETS,
  MAX_PLUGINS_PER_TRACK,
  MAX_WRITES_PER_BATCH,
  type PluginDescriptorDto,
} from "../contracts";
import { chainOf, isPatchLoaded } from "../state/patches";
import { LocalPatchStore } from "../state/patchStore";
import { SOUND_CATEGORIES, buildCategoryTree, presetCategory } from "../state/soundCategories";
import { TEST_SESSION, createHarness, type HarnessOptions } from "../state/testHarness";
import { DawApp } from "./DawApp";

afterEach(cleanup);

const plugin = (uri: string) => BUILTIN_PLUGINS.find((d) => d.uri === uri)!;
const patch = (name: string) => FACTORY_PATCHES.find((p) => p.name === name)!;
const patchesOf = (category: string) => FACTORY_PATCHES.filter((p) => p.category === category);

function memoryStorage() {
  const data = new Map<string, string>();
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
}

async function mount(opts: HarnessOptions = {}, storage = memoryStorage()) {
  const h = createHarness({ ...opts, controller: { storage, ...opts.controller } });
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  if (!h.controller.getSnapshot().browserOpen) act(() => h.controller.toggleBrowser());
  const tree = () => screen.getByRole("tree");
  const row = (name: string) => within(tree()).getByRole("treeitem", { name: new RegExp(`^${name}`) });
  const key = (k: string, init = {}) => fireEvent.keyDown(tree(), { key: k, ...init });
  const selected = () => h.controller.getSnapshot().selectedTrackId!;
  const isLoaded = (trackId: string, name: string) =>
    isPatchLoaded(h.crdt.getSongState(), trackId, patch(name).devices, BUILTIN_PLUGINS);
  /** An instrument track that has something to be replaced. */
  const addTrack = async () => {
    await act(() => h.controller.addTrack("synth"));
    await act(() => h.controller.addPlugin(selected(), "daw://builtin/eq4"));
    return selected();
  };
  return { ...h, storage, tree, row, key, selected, isLoaded, addTrack };
}

describe("categories", () => {
  const rows = (plugins: readonly PluginDescriptorDto[] = BUILTIN_PLUGINS) =>
    buildCategoryTree(plugins, [], []).map((f) => f.label);

  it("sorts every sound, and shows no category that has none", () => {
    expect(rows()).toEqual([...SOUND_CATEGORIES.filter((c) => c !== "MIDI Effects" && c !== "Grooves"), "User Presets"]);
    for (const preset of FACTORY_PRESETS) expect(presetCategory(plugin(preset.plugin_uri), preset), preset.name).not.toBeNull();
    for (const { category, name } of FACTORY_PATCHES) expect(SOUND_CATEGORIES, name).toContain(category);
    const items = buildCategoryTree(BUILTIN_PLUGINS, [], []).flatMap((f) => [...f.items, ...f.folders.flatMap((c) => c.items)]);
    expect(items).toHaveLength(FACTORY_PRESETS.length + FACTORY_PATCHES.length);
  });

  it("leaves out patches that this version has a plugin too few for", () => {
    const without = BUILTIN_PLUGINS.filter((d) => d.uri !== "daw://builtin/tape");
    const names = buildCategoryTree(without, [], []).flatMap((f) => f.items.map((i) => i.name));
    expect(names).not.toContain("Dusty Lo-Fi Rhodes");
    expect(names).toContain("Ballad Grand");
  });

  it("has a place for MIDI effects as soon as there are any", () => {
    const arp = { ...plugin("daw://builtin/eq4"), uri: "daw://builtin/arp", category: "midi_effect" as never };
    expect(presetCategory(arp, { name: "Up" })).toBe("MIDI Effects");
  });
});

describe("sound browser", () => {
  it("shows categories, and everything by plugin instead when asked", async () => {
    const { row, tree } = await mount();
    fireEvent.click(row("Keys"));
    expect(row("Dusty Lo-Fi Rhodes")).toHaveTextContent("Patch");
    fireEvent.click(screen.getByRole("button", { name: "By Plugin" }));
    expect(row("Synth")).toBeInTheDocument();
    expect(within(tree()).queryByRole("treeitem", { name: /^Dusty Lo-Fi Rhodes/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Category" }));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "patch rhodes" } });
    expect(row("Dusty Lo-Fi Rhodes")).toBeInTheDocument();
  });

  it("replaces the chain of the selected track in one step, and undoes it in one", async () => {
    const { controller, crdt, sync, row, isLoaded, addTrack } = await mount();
    const trackId = await addTrack();
    const chain = () => chainOf(crdt.getSongState(), trackId);
    const before = chain();
    expect(before).toHaveLength(2);
    const batches = sync.appliedBatches.length;
    fireEvent.click(row("Keys"));
    fireEvent.click(row("Dusty Lo-Fi Rhodes"));
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(batches + 1));
    expect(isLoaded(trackId, "Dusty Lo-Fi Rhodes")).toBe(true);
    expect(row("Dusty Lo-Fi Rhodes")).toHaveAttribute("aria-current", "true");
    expect(controller.getSnapshot().focusedPluginId).toBe(chain()[0].id);
    // Again changes nothing.
    fireEvent.click(row("Dusty Lo-Fi Rhodes"));
    expect(sync.appliedBatches).toHaveLength(batches + 1);
    await act(() => controller.undo());
    expect(chain()).toEqual(before);
    await act(() => controller.redo());
    expect(isLoaded(trackId, "Dusty Lo-Fi Rhodes")).toBe(true);
  });

  it("makes a track when no instrument track is selected", async () => {
    const { controller, crdt, sync, track, row, selected, isLoaded } = await mount();
    act(() => controller.selectTrack(track("Drums").id));
    const batches = sync.appliedBatches.length;
    fireEvent.click(row("Bass"));
    fireEvent.click(row("Trunk Rattler"));
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(batches + 1));
    expect(crdt.getSongState().tracks[selected()]).toMatchObject({ kind: "midi", name: "Trunk Rattler 1" });
    expect(isLoaded(selected(), "Trunk Rattler")).toBe(true);
    await act(() => controller.undo());
    expect(Object.values(crdt.getSongState().tracks).some((t) => !t.deleted && t.name === "Trunk Rattler 1")).toBe(false);
  });

  it("is dropped on tracks, the chain, and the empty space for a new track, but not on audio tracks", async () => {
    const { controller, crdt, sync, track, row, isLoaded, addTrack, selected } = await mount();
    const trackId = await addTrack();
    act(() => controller.showDockTab("mixer"));
    const drop = async (name: string, target: HTMLElement, loads: boolean) => {
      const batches = sync.appliedBatches.length;
      const data = new Map<string, string>();
      const dataTransfer = {
        effectAllowed: "none",
        dropEffect: "none",
        get types() {
          return [...data.keys()];
        },
        setData: (type: string, value: string) => void data.set(type, value),
        getData: (type: string) => data.get(type) ?? "",
      };
      fireEvent.change(screen.getByRole("searchbox"), { target: { value: name } });
      fireEvent.dragStart(row(name), { dataTransfer });
      fireEvent.dragOver(target, { dataTransfer });
      fireEvent.drop(target, { dataTransfer });
      fireEvent.dragEnd(row(name), { dataTransfer });
      await waitFor(() => expect(sync.appliedBatches).toHaveLength(batches + (loads ? 1 : 0)));
    };
    await drop("Ballad Grand", screen.getByTestId(`track-header-${track("Bass").id}`), false);
    await drop("Ballad Grand", screen.getByTestId(`track-header-${trackId}`), true);
    expect(isLoaded(trackId, "Ballad Grand")).toBe(true);
    expect(controller.getSnapshot().dockTab).toBe("fx");
    await drop("Midnight Juno", screen.getByTestId(`device-card-${chainOf(crdt.getSongState(), trackId)[1].id}`), true);
    expect(isLoaded(trackId, "Midnight Juno")).toBe(true);
    act(() => controller.showDockTab("mixer"));
    await drop("Neon Solo", screen.getByTestId(`mixer-strip-${trackId}`), true);
    expect(isLoaded(trackId, "Neon Solo")).toBe(true);
    await drop("Festival Lead", screen.getByTestId("track-headers-scroll"), true);
    expect(selected()).not.toBe(trackId);
    expect(isLoaded(selected(), "Festival Lead")).toBe(true);
  });

  it("keeps a chain as a patch, and loads, renames and deletes it", async () => {
    const { controller, crdt, storage, row, tree, addTrack, selected } = await mount();
    const trackId = await addTrack();
    fireEvent.keyDown(window, { key: "2" });
    const eq = chainOf(crdt.getSongState(), trackId)[1];
    await act(() => controller.togglePluginBypass(eq.id));
    fireEvent.click(screen.getByRole("button", { name: "Save Patch…" }));
    fireEvent.change(screen.getByLabelText("Patch name"), { target: { value: " Mine " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByLabelText("Patch name")).toBeNull());
    const [saved] = new LocalPatchStore(storage).getAll();
    expect(saved).toMatchObject({ name: "Mine", devices: [{ bypass: false }, { plugin_uri: eq.plugin_uri, bypass: true }] });

    await act(() => controller.addTrack("audio"));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "mine" } });
    fireEvent.click(row("Mine"));
    await waitFor(() => expect(selected()).not.toBe(trackId));
    expect(isPatchLoaded(crdt.getSongState(), selected(), saved.devices, BUILTIN_PLUGINS)).toBe(true);

    fireEvent.keyDown(tree(), { key: "F2" });
    const input = screen.getByLabelText("Rename Mine");
    fireEvent.change(input, { target: { value: "Mine 2" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(row("Mine 2")).toBeInTheDocument());
    fireEvent.contextMenu(row("Mine 2"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: /Delete/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    await waitFor(() => expect(new LocalPatchStore(storage).getAll()).toEqual([]));
  });

  it("only offers to save a chain that has an instrument", async () => {
    const { controller, addTrack, crdt } = await mount();
    const trackId = await addTrack();
    fireEvent.keyDown(window, { key: "2" });
    expect(screen.getByRole("button", { name: "Save Patch…" })).toBeEnabled();
    await act(() => controller.removePlugin(chainOf(crdt.getSongState(), trackId)[0].id));
    expect(screen.getByRole("button", { name: "Save Patch…" })).toBeDisabled();
  });
});

it("fits every patch in one batch on a full track", async () => {
  const { controller, crdt, sync } = createHarness();
  await controller.boot(TEST_SESSION);
  await controller.addTrack("synth");
  const trackId = controller.getSnapshot().selectedTrackId!;
  while (chainOf(crdt.getSongState(), trackId).length < MAX_PLUGINS_PER_TRACK) {
    await controller.addPlugin(trackId, "daw://builtin/eq4");
  }
  for (const { name, devices } of FACTORY_PATCHES) {
    const batches = sync.appliedBatches.length;
    await controller.patches.load({ name, devices }, trackId);
    expect(sync.appliedBatches, name).toHaveLength(batches + 1);
    expect(sync.appliedBatches.at(-1)!.writes.length).toBeLessThanOrEqual(MAX_WRITES_PER_BATCH);
    expect(isPatchLoaded(crdt.getSongState(), trackId, devices, BUILTIN_PLUGINS), name).toBe(true);
  }
  controller.dispose();
});

describe("audition", () => {
  it("plays what is picked, apart from the song", async () => {
    const { audio, controller, crdt, sync, row, key, addTrack } = await mount();
    await addTrack();
    const [batches, state] = [sync.appliedBatches.length, JSON.stringify(crdt.getSongState())];
    fireEvent.click(row("Leads"));
    key("ArrowDown"); // onto a patch, which stepping does not load
    expect(audio.auditions).toHaveLength(1);
    const { song, trackId, lengthSamples } = audio.sounding!;
    expect(chainOf(song, trackId).map((p) => p.plugin_uri)).toEqual(patchesOf("Leads")[0].devices.map((d) => d.plugin_uri));
    expect(Object.keys(song.notes).length).toBeGreaterThan(0);
    expect(lengthSamples).toBeLessThan(48_000 * 5);
    expect(sync.appliedBatches).toHaveLength(batches);
    expect(JSON.stringify(crdt.getSongState())).toBe(state);
    key("Enter");
    expect(audio.auditions).toHaveLength(2);
    expect(sync.appliedBatches).toHaveLength(batches + 1);
    act(() => controller.togglePlayStop());
    expect(audio.sounding).toBeNull();
  });

  it("stays silent while the song plays, when it is muted, and for effects", async () => {
    const storage = memoryStorage();
    const { audio, controller, row } = await mount({ sync: { role: "viewer" } }, storage);
    fireEvent.click(row("Bass"));
    act(() => controller.togglePlayStop());
    await waitFor(() => expect(controller.getSnapshot().isPlaying).toBe(true));
    fireEvent.click(row("Sub Sine"));
    expect(audio.auditions).toHaveLength(0);
    act(() => controller.togglePlayStop());
    await waitFor(() => expect(controller.getSnapshot().isPlaying).toBe(false));
    fireEvent.click(row("Sub Sine"));
    expect(audio.sounding).not.toBeNull();
    const toggle = screen.getByRole("button", { name: "Preview sounds" });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(audio.sounding).toBeNull();
    fireEvent.click(row("Sub Sine"));
    expect(audio.auditions).toHaveLength(1);
    expect(createHarness({ controller: { storage } }).controller.getSnapshot().auditionMuted).toBe(true);
    fireEvent.click(toggle);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "edge of breakup" } });
    fireEvent.click(row("Edge of Breakup"));
    expect(audio.auditions).toHaveLength(1);
  });
});
