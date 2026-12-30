// @vitest-environment node
/** Grooves on the shipped `daw_client.wasm`: what is heard, what the piano roll shows, and Commit Groove. */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  FACTORY_GROOVES,
  MAX_WRITES_PER_BATCH,
  NIL_ENTITY_ID,
  TableId,
  type CellValueDto,
  type CellWriteDto,
  type EntityId,
} from "../contracts";
import { generateUuidV7 } from "./id";
import type { MockCrdtEngine } from "./mockCrdtEngine";
import { SYNTH_URI, trackNotes } from "./notes";
import { bootHarness, type HarnessOptions } from "./testHarness";
import { WasmCrdtEngine } from "./wasmCrdtEngine";
import { newMidiClipWrites, newPluginWrites, newTrackWrites, noteWrite } from "./writes";

const wasm = readFileSync(new URL("../wasm/daw_client/daw_client_bg.wasm", import.meta.url));
const SWING = "MPC 16 Swing 62";

/** A synth track with `count` notes, one every 250 ticks, so that they are off the grid. */
async function boot(count: number, sync: HarnessOptions["sync"] = {}) {
  const crdt = await WasmCrdtEngine.load(wasm);
  const [trackId, clipId, master] = [generateUuidV7(), generateUuidV7(), generateUuidV7()];
  const meta: CellValueDto[] = [
    { type: "str", value: "Song" },
    { type: "u32", value: 48_000 },
    { type: "u32", value: 960 },
    { type: "u8", value: 4 },
    { type: "u8", value: 4 },
    { type: "entity_id", value: master },
  ];
  const tempo: CellValueDto[] = [{ type: "u64", value: 0 }, { type: "u32", value: 120_000 }, { type: "bool", value: false }];
  const masterTrack = newTrackWrites(master, { name: "Master", kind: "audio", rank: "z", colorRgb: 0, outputTrackId: null }).map(
    ([key, value]): CellWriteDto => [key, value.type === "enum_tag" ? { type: "enum_tag", value: 2 } : value],
  );
  const writes: CellWriteDto[] = [
    ...meta.map((value, field_id): CellWriteDto => [{ table: TableId.SongMeta, entity_id: NIL_ENTITY_ID, field_id }, value]),
    ...tempo.map((value, field_id): CellWriteDto => [{ table: TableId.TempoEvent, entity_id: clipId, field_id }, value]),
    ...masterTrack,
    ...newTrackWrites(trackId, { name: "Keys", kind: "midi", rank: "V", colorRgb: 0, outputTrackId: master }),
    ...newPluginWrites(generateUuidV7(), { trackId, slotRank: "V", uri: SYNTH_URI }),
    ...newMidiClipWrites(clipId, { trackId, name: "Clip", startTick: 1_920, lengthTicks: (count + 1) * 250 }),
    ...Array.from({ length: count }, (_, i) =>
      noteWrite(generateUuidV7(), {
        clip_id: clipId,
        start_tick: i * 250,
        length_ticks: 200,
        pitch: 40 + (i % 30),
        velocity: 60 + (i % 50),
        deleted: false,
      }),
    ),
  ];
  const hlc = { wall_ms: 1, counter: 0, actor_id: NIL_ENTITY_ID };
  crdt.mergeDelta({ from_seq: 0, to_seq: 1, has_more: false, assets: [], cells: writes.map(([key, value]) => ({ key, value, hlc })) });
  const h = await bootHarness({ crdt: crdt as unknown as MockCrdtEngine, sync });
  const graph = () => Buffer.from(crdt.compileGraph({ lowLatencyArmedTrackId: null }).binaryGraph).toString("base64");
  const notes = () => Object.values(crdt.getSongState().notes).map((n) => [n.id, n.start_tick, n.velocity]);
  const onset = () => [...h.controller.grooves.onsets(trackId)!];
  return { ...h, crdt, trackId, graph, notes, onset, track: () => crdt.getSongState().tracks[trackId] };
}
type Booted = Awaited<ReturnType<typeof boot>>;
const onTrack = (h: Booted) => ({ kind: "track", trackId: h.trackId }) as const;

describe("grooves", () => {
  it("copies a factory groove once, and gives it to a track or to the song", async () => {
    const h = await boot(8);
    const { grooves } = h.controller;
    const id = await grooves.apply({ factoryName: SWING }, onTrack(h));
    expect(h.track().groove_mode).toEqual({ type: "custom", value: id });
    expect(h.sync.appliedBatches).toHaveLength(1);
    // A second click makes no undo step.
    expect(await grooves.apply({ factoryName: SWING }, onTrack(h))).toBe(id);
    expect(h.sync.appliedBatches).toHaveLength(1);
    expect(await grooves.apply({ factoryName: SWING }, { kind: "song" })).toBe(id);
    expect(h.crdt.getSongState().meta.default_groove_id).toBe(id);
    expect(Object.keys(h.crdt.getSongState().grooves)).toEqual([id]);

    // One that was deleted comes back as it was made.
    await grooves.delete(id!);
    expect(grooves.onsets(h.trackId)).toBeNull();
    const again = await grooves.apply({ factoryName: SWING }, onTrack(h));
    expect(again).not.toBe(id);
    const { category: _, ...factory } = FACTORY_GROOVES.find((g) => g.name === SWING)!;
    expect(h.crdt.getSongState().grooves[again!]).toEqual({ ...factory, id: again });
  });

  it("lets a held slider be heard and seen, and keeps it as one step", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const h = await boot(64);
      const { grooves } = h.controller;
      const id = (await grooves.apply({ factoryName: SWING }, onTrack(h)))!;
      const [before, batches, graphs] = [h.onset(), h.sync.appliedBatches.length, h.audio.appliedGraphs.length];
      vi.advanceTimersByTime(1_000);

      for (let percent = 99; percent >= 40; percent -= 1) grooves.dragParam(id, "timing_bp", percent);
      // The first move at once, the last one after the interval, and none in between.
      expect(h.audio.appliedGraphs).toHaveLength(graphs + 1);
      vi.advanceTimersByTime(1_000);
      expect(h.audio.appliedGraphs).toHaveLength(graphs + 2);
      const held = h.onset();
      expect(held).not.toEqual(before);
      expect(h.sync.appliedBatches).toHaveLength(batches);

      await grooves.release();
      expect(h.sync.appliedBatches).toHaveLength(batches + 1);
      expect(h.onset()).toEqual(held);
      await h.controller.undo();
      expect(h.onset()).toEqual(before);

      // Back where it was: no step, and the preview is gone.
      grooves.dragAmount(0);
      vi.advanceTimersByTime(1_000);
      expect(h.onset()).not.toEqual(before);
      grooves.dragAmount(100);
      const count = h.sync.appliedBatches.length;
      await grooves.release();
      expect(h.sync.appliedBatches).toHaveLength(count);
      expect(h.onset()).toEqual(before);
      expect(grooves.previewForGraph()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("commits in one step: it sounds the same after it, and is undone at once", async () => {
    const h = await boot(200);
    await h.controller.grooves.apply({ factoryName: SWING }, onTrack(h));
    const [graph, notes, onsets, mode] = [h.graph(), h.notes(), h.onset(), h.track().groove_mode];
    const batches = h.sync.appliedBatches.length;
    await h.controller.grooves.commitTrack(h.trackId);
    expect(h.sync.appliedBatches).toHaveLength(batches + 1);
    expect(h.track().groove_mode).toEqual({ type: "none" });
    expect(h.notes()).not.toEqual(notes);
    // The very same bytes for the audio engine.
    expect(h.graph()).toBe(graph);
    expect(h.controller.grooves.onsets(h.trackId)).toBeNull();
    expect(trackNotes(h.crdt.getSongState(), h.trackId, h.crdt).notes.map((n) => n.startTick)).toEqual(onsets);
    await h.controller.undo();
    expect(h.notes()).toEqual(notes);
    expect(h.track().groove_mode).toEqual(mode);
    expect(h.graph()).toBe(graph);
  });

  it("commits more notes than fit in a batch in several, and says so", async () => {
    const h = await boot(2_500);
    await h.controller.grooves.apply({ factoryName: SWING }, onTrack(h));
    const [graph, notes] = [h.graph(), h.notes()];
    const batches = h.sync.appliedBatches.length;
    await h.controller.grooves.commitTrack(h.trackId);
    const committed = h.sync.appliedBatches.slice(batches);
    expect(committed.length).toBeGreaterThan(1);
    for (const { writes, group_id } of committed) {
      expect(writes.length).toBeLessThanOrEqual(MAX_WRITES_PER_BATCH);
      expect(group_id).toBe(committed[0].group_id);
    }
    expect(committed[0].group_id).toBeDefined();
    expect(h.controller.getSnapshot().notice?.text).toBe(`Groove committed · ${committed.length} undo steps`);
    expect(h.graph()).toBe(graph);
    for (const _ of committed) await h.controller.undo();
    expect(h.notes()).toEqual(notes);
    expect(h.graph()).toBe(graph);
  });

  it("asks for the onsets once per change, however often they are drawn", async () => {
    const h = await boot(4_000);
    await h.controller.grooves.apply({ factoryName: SWING }, onTrack(h));
    const asked = vi.spyOn(h.crdt, "groovedNotes");
    const first = h.controller.grooves.onsets(h.trackId);
    expect(first).toHaveLength(4_000);
    for (let frame = 0; frame < 100; frame += 1) expect(h.controller.grooves.onsets(h.trackId)).toBe(first);
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("gives viewers the ghosts and nothing to change", async () => {
    const h = await boot(16, { role: "viewer" });
    const { grooves } = h.controller;
    const graphs = h.audio.appliedGraphs.length;
    const id: EntityId = generateUuidV7();
    expect(await grooves.apply({ factoryName: SWING }, onTrack(h))).toBeNull();
    grooves.dragAmount(20);
    grooves.dragParam(id, "timing_bp", 20);
    await grooves.release();
    await grooves.setTrackMode(h.trackId, { type: "none" });
    await grooves.commitTrack(h.trackId);
    expect(h.sync.appliedBatches).toHaveLength(0);
    expect(h.audio.appliedGraphs).toHaveLength(graphs);
  });
});
