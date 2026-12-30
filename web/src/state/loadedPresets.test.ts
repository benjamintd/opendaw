import { describe, expect, it } from "vitest";
import { TableId, findBuiltinPlugin } from "../contracts";
import { LocalPresetStore } from "./presetStore";
import { presetValues, presetsOf } from "./presets";
import { bootHarness } from "./testHarness";
import { generateUuidV7 } from "./id";
import { cellWrite } from "./writes";

const SYNTH = "daw://builtin/synth";
const memoryStorage = () => {
  const data = new Map<string, string>();
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
};
const synth = findBuiltinPlugin(SYNTH)!;
const cutoff = synth.params.find((p) => p.key === "cutoff_hz")!.param_id;
const factory = presetsOf(SYNTH, []);
const [A, B] = factory;

async function mount() {
  const storage = memoryStorage();
  const h = await bootHarness({ controller: { storage, presetStore: new LocalPresetStore(storage) } });
  const { controller } = h;
  await controller.addTrack("synth");
  const live = () => Object.values(controller.getSnapshot().song.plugins).filter((p) => !p.deleted && p.plugin_uri === SYNTH);
  const id = live()[0].id;
  const load = ({ key, name, params } = A) => controller.applyPluginPreset(id, name, params, key);
  const shown = (of = id) => {
    const preset = controller.loadedPreset(of);
    return preset && `${preset.name}${preset.edited ? " *" : ""}`;
  };
  const cut = (hz: number) => controller.setPluginParam(id, cutoff, hz);
  /** Values that do not come from this controller, as from another user. */
  const remote = (values: ReadonlyArray<{ paramId: number; value: number }>) =>
    h.sync.applyBatch({
      batch_id: generateUuidV7(),
      hlc: { wall_ms: 0, counter: 0, actor_id: "" },
      label: "Remote",
      assets: [],
      writes: values.map(({ paramId, value }) =>
        cellWrite(TableId.PluginParam, id, paramId, { type: "finite_f32", value: Math.fround(value) }),
      ),
    });
  return { ...h, id, load, shown, cut, live, remote };
}

describe("the preset that a plugin has", () => {
  it("is unknown at first, named after a load, edited after a change, and clean again after undo", async () => {
    const { controller, load, shown, cut } = await mount();
    expect(shown()).toBeNull();
    await cut(777);
    expect(shown()).toBeNull();
    await load(A);
    expect(shown()).toBe(A.name);
    await load(B);
    await cut(777);
    expect(shown()).toBe(`${B.name} *`);
    await controller.undo();
    expect(shown()).toBe(B.name);
    await controller.undo();
    expect(shown()).toBe(A.name);
    await controller.undo();
    expect(shown()).toBeNull();
    await controller.redo();
    expect(shown()).toBe(A.name);
  });

  it("goes back to the edited preset when the load of another is undone", async () => {
    const { controller, load, shown, cut } = await mount();
    await load(A);
    await cut(777);
    await load(B);
    await controller.undo();
    expect(shown()).toBe(`${A.name} *`);
  });

  it("recognizes what another user loads, and then their edits, on a track that is not on screen", async () => {
    const { controller, load, shown, remote, track } = await mount();
    await load(A);
    controller.selectTrack(track("Drums").id);
    await remote(presetValues(synth, B.params));
    await remote([{ paramId: cutoff, value: 777 }]);
    expect(shown()).toBe(`${B.name} *`);
  });

  it("does not take automation for an edit", async () => {
    const { controller, id, load, shown } = await mount();
    await load(A);
    await controller.addAutomationPoint({ type: "plugin_param", value: { plugin_id: id, param_id: cutoff } }, 0, 777);
    expect(Object.values(controller.getSnapshot().song.automation_points).some((p) => !p.deleted)).toBe(true);
    expect(shown()).toBe(A.name);
  });

  it("takes the name a sound is saved under, follows its new name, and forgets it once deleted", async () => {
    const { controller, id, load, shown, cut } = await mount();
    await load(A);
    await cut(777);
    await controller.savePluginPreset(id, "Mine");
    expect(shown()).toBe("Mine");
    const [mine] = controller.presetStore.getAll();
    await controller.renamePreset(mine.id, "Ours");
    expect(shown()).toBe("Ours");
    await cut(888);
    expect(shown()).toBe("Ours *");
    await controller.deletePreset(mine.id);
    expect(shown()).toBeNull();
    await load(A);
    expect(shown()).toBe(A.name);
  });

  it("tells apart two presets that sound the same by which one was loaded or saved", async () => {
    const { controller, id, load, shown } = await mount();
    await load(A);
    await controller.savePluginPreset(id, "Copy");
    expect(shown()).toBe("Copy");
    await load(A);
    expect(shown()).toBe(A.name);
    const copy = presetsOf(SYNTH, controller.presetStore.getAll()).find((p) => p.name === "Copy")!;
    await controller.loadPreset(copy);
    expect(shown()).toBe("Copy");
  });

  it("shows nothing for a removed plugin, and the same as before when it comes back", async () => {
    const { controller, id, load, shown, cut } = await mount();
    await load(A);
    await cut(777);
    await controller.removePlugin(id);
    expect(shown()).toBeNull();
    expect(controller.loadedPreset("no such plugin")).toBeNull();
    await controller.undo();
    expect(shown()).toBe(`${A.name} *`);
  });

  it("keeps the same object while nothing about it changes", async () => {
    const { controller, id, load, cut } = await mount();
    await load(A);
    await cut(777);
    const before = controller.loadedPreset(id);
    await cut(778);
    await controller.setTempo(90_000);
    expect(controller.loadedPreset(id)).toBe(before);
  });
});
