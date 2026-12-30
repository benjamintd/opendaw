import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { BUILTIN_PLUGINS, FACTORY_PRESETS, pluginParamKey } from "../contracts";
import { LocalPresetStore, MAX_USER_PRESETS, PRESETS_STORAGE_KEY } from "../state/presetStore";
import { buildPresetTree, isPresetLoaded, presetRows, presetValues } from "../state/presets";
import { TEST_SESSION, createHarness, type HarnessOptions } from "../state/testHarness";
import { DawApp } from "./DawApp";

afterEach(cleanup);

const SYNTH = "daw://builtin/synth";
const DRIVE = "daw://builtin/drive";
const plugin = (uri: string) => BUILTIN_PLUGINS.find((d) => d.uri === uri)!;
const preset = (name: string) => FACTORY_PRESETS.find((p) => p.name === name)!;

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
}

async function mount(opts: HarnessOptions = {}, storage = memoryStorage()) {
  const h = createHarness({ ...opts, controller: { storage, ...opts.controller } });
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  const toggle = () => fireEvent.keyDown(window, { key: "∫", code: "KeyB", metaKey: true, altKey: true });
  if (!h.controller.getSnapshot().browserOpen) toggle();
  const tree = () => screen.getByRole("tree");
  const row = (name: string) => within(tree()).getByRole("treeitem", { name: new RegExp(`^${name}`) });
  const key = (k: string, init = {}) => fireEvent.keyDown(tree(), { key: k, ...init });
  const song = () => h.crdt.getSongState();
  const live = (uri: string) => Object.values(song().plugins).filter((p) => !p.deleted && p.plugin_uri === uri);
  const isLoaded = (id: string, name: string) =>
    isPresetLoaded(song(), id, plugin(preset(name).plugin_uri), preset(name).params);
  return { ...h, storage, toggle, tree, row, key, song, live, isLoaded };
}

describe("preset data", () => {
  it("groups every factory preset, and shows plugins that only the data knows", () => {
    const rows = presetRows(buildPresetTree(BUILTIN_PLUGINS, []), new Set(), "");
    expect(rows.map((r) => r.kind === "folder" && [r.label, r.count])).toEqual([
      ["Synth", FACTORY_PRESETS.filter((p) => p.plugin_uri === SYNTH).length],
      ["Drums", 5],
      ["Sampler", FACTORY_PRESETS.filter((p) => p.plugin_uri === "daw://builtin/sampler").length],
      ["MIDI Effects", FACTORY_PRESETS.filter((p) => plugin(p.plugin_uri).category === "midi_effect").length],
      ["Effects", FACTORY_PRESETS.filter((p) => !["instrument", "midi_effect"].includes(plugin(p.plugin_uri).category)).length],
      ["User Presets", 0],
    ]);
    const tape = { ...plugin(DRIVE), uri: "daw://builtin/tape", name: "Tape" };
    const factory = [{ plugin_uri: tape.uri, category: "", name: "Worn", params: {} }];
    const found = presetRows(buildPresetTree([tape], [], factory), new Set(), "tape worn");
    expect(found.map((r) => (r.kind === "folder" ? r.label : r.item.name))).toEqual(["Effects", "Tape", "Worn"]);
    // A preset of a plugin this build does not have is left out.
    expect(presetRows(buildPresetTree([], [], factory), new Set(), "worn")).toEqual([]);
  });

  it("sets every parameter, missing ones to their default, and none out of range", () => {
    const { params } = plugin(DRIVE);
    const values = presetValues(plugin(DRIVE), { drive_db: 9999, unknown: 1 });
    expect(values).toHaveLength(params.length);
    for (const p of params) {
      expect(values.find((v) => v.paramId === p.param_id)!.value).toBe(p.key === "drive_db" ? p.max : p.default);
    }
  });
});

describe("LocalPresetStore", () => {
  const params = { drive_db: 3 };

  it("keeps presets across reloads and replaces one of the same name", async () => {
    const storage = memoryStorage();
    const store = new LocalPresetStore(storage);
    const first = await store.save({ plugin_uri: DRIVE, name: "Mine", params });
    const again = await store.save({ plugin_uri: DRIVE, name: "mine", params: { drive_db: 4 } });
    expect(again.id).toBe(first.id);
    await store.save({ plugin_uri: SYNTH, name: "Mine", params: {} });
    expect(new LocalPresetStore(storage).getAll()).toEqual(store.getAll());
    expect(store.getAll()).toHaveLength(2);
    const other = await store.save({ plugin_uri: DRIVE, name: "Other", params });
    await expect(store.rename(other.id, "MINE")).rejects.toMatchObject({ problem: "name_taken" });
  });

  it("does not undo what another tab saved", async () => {
    const storage = memoryStorage();
    const [a, b] = [new LocalPresetStore(storage), new LocalPresetStore(storage)];
    let changes = 0;
    const unsubscribe = b.subscribe(() => (changes += 1));
    await a.save({ plugin_uri: DRIVE, name: "A", params });
    window.dispatchEvent(new StorageEvent("storage", { key: PRESETS_STORAGE_KEY }));
    expect([changes, b.getAll().length]).toEqual([1, 1]);
    unsubscribe();
    await a.save({ plugin_uri: DRIVE, name: "A2", params });
    await b.save({ plugin_uri: DRIVE, name: "B", params });
    expect(b.getAll().map((p) => p.name)).toEqual(["A", "A2", "B"]);
  });

  it("says why it cannot save, and then keeps what it had", async () => {
    const save = (store: LocalPresetStore) => store.save({ plugin_uri: DRIVE, name: "New", params });
    await expect(save(new LocalPresetStore(null))).rejects.toMatchObject({ problem: "unavailable" });
    const full = new LocalPresetStore({
      ...memoryStorage(),
      setItem: () => {
        throw new DOMException("full", "QuotaExceededError");
      },
    });
    await expect(save(full)).rejects.toMatchObject({ problem: "full" });
    expect(full.getAll()).toEqual([]);
    const many = Array.from({ length: MAX_USER_PRESETS }, (_, i) => ({
      id: String(i),
      plugin_uri: DRIVE,
      name: `P${i}`,
      params,
    }));
    const store = new LocalPresetStore(memoryStorage({ [PRESETS_STORAGE_KEY]: JSON.stringify(many) }));
    await expect(save(store)).rejects.toMatchObject({ problem: "too_many" });
    const broken = [null, 3, { id: "x" }, { ...many[0], params: { a: "b" } }, many[1]];
    for (const [raw, left] of [["{", 0], ["{}", 0], [JSON.stringify(broken), 1]] as const) {
      expect(new LocalPresetStore(memoryStorage({ [PRESETS_STORAGE_KEY]: raw })).getAll()).toHaveLength(left);
    }
  });
});

describe("preset browser", () => {
  it("is closed at first, and stays as it was left", async () => {
    const storage = memoryStorage();
    const { controller } = createHarness({ controller: { storage } });
    expect(controller.getSnapshot().browserOpen).toBe(false);
    const { toggle } = await mount({}, storage);
    expect(screen.getByTestId("preset-browser")).toBeInTheDocument();
    expect(createHarness({ controller: { storage } }).controller.getSnapshot().browserOpen).toBe(true);
    toggle();
    expect(screen.queryByTestId("preset-browser")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Presets" }));
    const search = screen.getByRole("searchbox");
    fireEvent.keyDown(search, { key: "∫", code: "KeyB", ctrlKey: true, altKey: true });
    expect(screen.queryByTestId("preset-browser")).toBeNull();
  });

  it("makes a track for an instrument, then swaps its sound, one undo step each", async () => {
    const { controller, sync, row, key, live, isLoaded, song } = await mount();
    const before = sync.appliedBatches.length;
    fireEvent.click(row("Bass"));
    fireEvent.click(row("Sub Sine"));
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(before + 1));
    const [synth] = live(SYNTH).filter((p) => p.id === controller.getSnapshot().focusedPluginId);
    expect(controller.getSnapshot().selectedTrackId).toBe(synth.track_id);
    expect(song().tracks[synth.track_id]).toMatchObject({ kind: "midi" });
    expect(isLoaded(synth.id, "Sub Sine")).toBe(true);
    expect(row("Sub Sine")).toHaveAttribute("aria-current", "true");
    // Again changes nothing.
    fireEvent.click(row("Sub Sine"));
    expect(sync.appliedBatches).toHaveLength(before + 1);

    const names = FACTORY_PRESETS.filter((p) => p.category === "Bass").map((p) => p.name);
    for (let i = 1; i < 4; i += 1) key("ArrowDown"); // without waiting
    key("ArrowUp");
    expect(isLoaded(synth.id, names[2])).toBe(true);
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(before + 5));
    const writes = plugin(SYNTH).params.length;
    for (const batch of sync.appliedBatches.slice(before + 1)) expect(batch.writes).toHaveLength(writes);
    for (const name of [names[3], names[2], names[1], names[0]]) {
      await act(() => controller.undo());
      expect(isLoaded(synth.id, name), name).toBe(true);
    }
    await act(() => controller.undo());
    expect(live(SYNTH).some((p) => p.id === synth.id)).toBe(false);
  });

  it("loads only where a held arrow key stops", async () => {
    const { controller, sync, row, key, tree, isLoaded } = await mount();
    fireEvent.click(row("Bass"));
    fireEvent.click(row("Sub Sine"));
    const id = controller.getSnapshot().focusedPluginId!;
    const before = sync.appliedBatches.length;
    for (let i = 0; i < 3; i += 1) key("ArrowDown", { repeat: true });
    expect(sync.appliedBatches).toHaveLength(before);
    fireEvent.keyUp(tree(), { key: "ArrowDown" });
    expect(sync.appliedBatches).toHaveLength(before + 1);
    expect(isLoaded(id, "Acid Pluck")).toBe(true);
  });

  it("adds an effect to the selected track with Enter, but not by stepping over it", async () => {
    const { controller, sync, track, row, key, live, isLoaded } = await mount();
    act(() => controller.selectTrack(track("Drums").id));
    const count = live(DRIVE).length;
    const before = sync.appliedBatches.length;
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "drive edge" } });
    fireEvent.keyDown(screen.getByRole("searchbox"), { key: "ArrowDown" });
    expect(row("Edge of Breakup")).toHaveAttribute("aria-selected", "true");
    key("ArrowUp");
    key("ArrowDown");
    expect(sync.appliedBatches).toHaveLength(before);
    expect(screen.getByTestId("preset-target")).toHaveTextContent(/^Adds .* to Drums$/);
    key("Enter");
    await waitFor(() => expect(sync.appliedBatches).toHaveLength(before + 1));
    expect(live(DRIVE)).toHaveLength(count + 1);
    const id = controller.getSnapshot().focusedPluginId!;
    expect(isLoaded(id, "Edge of Breakup")).toBe(true);
    expect(controller.getSnapshot().song.plugins[id].track_id).toBe(track("Drums").id);
  });

  it("searches all words, and unfolds and folds with the arrow keys", async () => {
    const { row, key, tree } = await mount();
    fireEvent.click(screen.getByRole("button", { name: "By Plugin" }));
    const names = () => within(tree()).queryAllByRole("treeitem").map((r) => r.querySelector(".daw-ellipsis")!.textContent);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "synth BELL tine" } });
    expect(names()).toEqual(["Synth", "Keys & Bells", "DX Tine Bell"]);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "zzz" } });
    expect(tree()).toHaveTextContent("No presets found");
    fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Escape" });
    key("Home");
    expect(row("Synth")).toHaveAttribute("aria-expanded", "true");
    key("ArrowLeft");
    expect(row("Synth")).toHaveAttribute("aria-expanded", "false");
    key("ArrowRight");
    key("ArrowRight");
    expect(row("Bass")).toHaveAttribute("aria-selected", "true");
    key("ArrowLeft");
    expect(row("Synth")).toHaveAttribute("aria-selected", "true");
    key("End");
    expect(row("User Presets")).toHaveAttribute("aria-selected", "true");
  });

  it("saves, loads, renames and deletes a user preset", async () => {
    const { controller, storage, track, row, tree, song, live } = await mount();
    act(() => controller.selectTrack(track("Drums").id));
    fireEvent.keyDown(window, { key: "2" });
    await act(() => controller.addPlugin(track("Drums").id, DRIVE));
    const id = live(DRIVE).find((p) => p.track_id === track("Drums").id)!.id;
    const drive = plugin(DRIVE).params.find((p) => p.key === "drive_db")!;
    await act(() => controller.setPluginParam(id, drive.param_id, 17));

    const card = within(screen.getByTestId(`device-card-${id}`));
    const openSave = () => {
      fireEvent.click(card.getByRole("button", { name: "Amp & Drive menu" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Save preset…" }));
    };
    openSave();
    fireEvent.change(card.getByLabelText("Preset name"), { target: { value: "  Dirt " } });
    fireEvent.click(card.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(card.queryByLabelText("Preset name")).toBeNull());
    expect(new LocalPresetStore(storage).getAll()[0]).toMatchObject({ name: "Dirt", plugin_uri: DRIVE });
    expect(Object.keys(new LocalPresetStore(storage).getAll()[0].params)).toHaveLength(plugin(DRIVE).params.length);
    openSave();
    fireEvent.change(card.getByLabelText("Preset name"), { target: { value: "dirt" } });
    expect(card.getByRole("button", { name: "Replace" })).toBeEnabled();
    fireEvent.keyDown(document, { key: "Escape" });

    await act(() => controller.setPluginParam(id, drive.param_id, 1));
    fireEvent.click(screen.getByTestId(`device-card-${id}`));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "dirt" } });
    fireEvent.click(row("Dirt"));
    expect(song().plugin_params[pluginParamKey(id, drive.param_id)]).toBe(17);

    fireEvent.keyDown(tree(), { key: "F2" });
    const input = screen.getByLabelText("Rename Dirt");
    fireEvent.change(input, { target: { value: "Dirt 2" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(row("Dirt 2")).toBeInTheDocument());

    fireEvent.contextMenu(row("Dirt 2"), { clientX: 5, clientY: 5 });
    fireEvent.click(screen.getByRole("menuitem", { name: /Delete/ }));
    expect(row("Dirt 2")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    await waitFor(() => expect(tree()).toHaveTextContent("No presets found"));
    expect(new LocalPresetStore(storage).getAll()).toEqual([]);
  });

  it("says so when the browser cannot store a preset", async () => {
    const storage = memoryStorage();
    storage.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    const { controller, live } = await mount({}, storage);
    const any = live("daw://builtin/eq4")[0];
    let saved: boolean | undefined;
    await act(async () => {
      saved = await controller.savePluginPreset(any.id, "Mine");
    });
    expect(saved).toBe(false);
    expect(screen.getByTestId("notice")).toHaveTextContent("Browser storage is full — not saved");
  });

  it("lets a viewer look around, but not load", async () => {
    const { sync, row, key } = await mount({ sync: { role: "viewer" } });
    fireEvent.click(row("Bass"));
    fireEvent.click(row("Sub Sine"));
    key("Enter");
    key("ArrowDown");
    expect(row("FM Donk Bass")).toHaveAttribute("aria-selected", "true");
    expect(sync.appliedBatches).toHaveLength(0);
    expect(screen.getByTestId("preset-target")).toHaveTextContent("View only");
  });
});
