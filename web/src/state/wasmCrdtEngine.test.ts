// @vitest-environment node
/** The shipped `daw_client.wasm` behind the adapter, checked against the TypeScript mock. */
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import {
  BUILTIN_PLUGINS,
  FACTORY_GROOVES,
  NIL_ENTITY_ID,
  SongMetaField,
  TableId,
  TrackField,
  type CellWriteDto,
  type CellValueDto,
  type ChangeBatchDto,
  type CrdtEnginePort,
  type TrackDto,
} from "../contracts";
import { generateUuidV7 } from "./id";
import { MockCrdtEngine } from "./mockCrdtEngine";
import { WasmCrdtEngine } from "./wasmCrdtEngine";
import { cellWrite, newGrooveWrites, newTrackWrites } from "./writes";

const ME = "01940000-0000-4000-8000-0000000000aa";
const wasm = readFileSync(new URL("../wasm/daw_client/daw_client_bg.wasm", import.meta.url));

let clock = 1_700_000_000_000;
const batchOf = (writes: CellWriteDto[]): ChangeBatchDto => ({
  batch_id: generateUuidV7(),
  hlc: { wall_ms: (clock += 10), counter: 0, actor_id: ME },
  label: "Test",
  assets: [],
  writes,
});

const track = generateUuidV7();
const NEW_TRACK = { name: "Guitar", kind: "audio", rank: "V", colorRgb: 0x123456, outputTrackId: null } as const;
const gain = (db: number) =>
  batchOf([cellWrite(TableId.Track, track, TrackField.GainDb, { type: "finite_f32", value: db })]);

describe("WasmCrdtEngine", () => {
  let engine: WasmCrdtEngine;
  beforeAll(async () => {
    engine = await WasmCrdtEngine.load(wasm);
  });

  it("materializes, undoes and redoes exactly like the mock", () => {
    const mock = new MockCrdtEngine();
    const engines: CrdtEnginePort[] = [engine, mock];
    const both = (batch: ChangeBatchDto) => engines.forEach((e) => e.applyLocalBatch(batch));
    const same = () => {
      expect(engine.getSongState().tracks).toEqual(mock.getSongState().tracks);
      expect([engine.canUndo(), engine.canRedo()]).toEqual([mock.canUndo(), mock.canRedo()]);
      return engine.getSongState().tracks[track] as TrackDto | undefined;
    };

    both(batchOf(newTrackWrites(track, NEW_TRACK)));
    same();
    both(gain(-9));
    both(gain(-12));
    expect(same()?.gain_db).toBe(-12);
    for (const [step, expected] of [["Undo", -9], ["Undo", 0], ["Redo", -9], ["Redo", -12]] as const) {
      for (const e of engines) {
        const built = step === "Undo" ? e.buildSelectiveUndo() : e.buildSelectiveRedo();
        e.applyLocalBatch({ ...built!, hlc: { wall_ms: clock + 10, counter: 0, actor_id: ME } });
      }
      clock += 10;
      expect(same()?.gain_db).toBe(expected);
    }
  });

  it("keeps grooves exactly like the mock, and undoes their optional fields to the defaults", () => {
    const mock = new MockCrdtEngine();
    const engines: CrdtEnginePort[] = [engine, mock];
    const both = (batch: ChangeBatchDto) => engines.forEach((e) => e.applyLocalBatch(batch));
    const [midi, groove] = [generateUuidV7(), generateUuidV7()];
    const songs = () => engines.map((e) => e.getSongState());
    const factory = FACTORY_GROOVES.find((g) => g.name === "MPC 16 Swing 58")!;

    // The cells of a song from before grooves.
    const meta: CellValueDto[] = [
      { type: "str", value: "Old song" },
      { type: "u32", value: 48_000 },
      { type: "u32", value: 960 },
      { type: "u8", value: 4 },
      { type: "u8", value: 4 },
      { type: "entity_id", value: generateUuidV7() },
    ];
    const hlc = { wall_ms: 1, counter: 0, actor_id: NIL_ENTITY_ID };
    const cells = meta.map((value, field_id) => ({ key: { table: TableId.SongMeta, entity_id: NIL_ENTITY_ID, field_id }, value, hlc }));
    engines.forEach((e) => e.mergeDelta({ from_seq: 0, to_seq: 1, has_more: false, assets: [], cells }));
    both(batchOf([...newTrackWrites(midi, { ...NEW_TRACK, kind: "midi" }), ...newGrooveWrites(groove, factory)]));
    for (const song of songs()) {
      const { category: _, ...expected } = factory;
      expect(song.grooves[groove]).toEqual({ ...expected, id: groove });
      expect(song.tracks[midi].groove_mode).toEqual({ type: "inherit" });
      expect(song.meta).toMatchObject({ default_groove_id: null, groove_amount_bp: 10_000 });
    }
    both(
      batchOf([
        cellWrite(TableId.SongMeta, NIL_ENTITY_ID, SongMetaField.DefaultGrooveId, { type: "opt_entity_id", value: groove }),
        cellWrite(TableId.SongMeta, NIL_ENTITY_ID, SongMetaField.GrooveAmountBp, { type: "u32", value: 5_000 }),
        cellWrite(TableId.Track, midi, TrackField.GrooveMode, { type: "groove_mode", value: { type: "custom", value: groove } }),
      ]),
    );
    for (const song of songs()) {
      expect(song.tracks[midi].groove_mode).toEqual({ type: "custom", value: groove });
    }
    for (const e of engines) {
      const undo = e.buildSelectiveUndo()!;
      expect(undo.writes.map(([, value]) => value)).toEqual(
        expect.arrayContaining([
          { type: "opt_entity_id", value: null },
          { type: "u32", value: 10_000 },
          { type: "groove_mode", value: { type: "inherit" } },
        ]),
      );
      e.applyLocalBatch({ ...undo, hlc: { wall_ms: clock + 10, counter: 0, actor_id: ME } });
      expect(e.getSongState().tracks[midi].groove_mode).toEqual({ type: "inherit" });
      expect(e.getSongState().meta.default_groove_id).toBeNull();
    }
    clock += 10;
  });

  it("rolls back a rejected batch and keeps an accepted one", () => {
    const [accepted, rejected] = [gain(-20), gain(-30)];
    engine.applyLocalBatch(accepted);
    engine.applyLocalBatch(rejected);
    expect(engine.ackLocalBatch(accepted.batch_id)).toBe(true);
    expect(engine.discardLocalBatch(rejected.batch_id)).toBe(true);
    expect(engine.getSongState().tracks[track].gain_db).toBe(-20);
    expect(engine.discardLocalBatch(accepted.batch_id)).toBe(false);
  });

  it("caches the song and the graph until something changes", () => {
    const opts = { lowLatencyArmedTrackId: null };
    const [song, graph] = [engine.getSongState(), engine.compileGraph(opts)];
    expect(engine.getSongState()).toBe(song);
    expect(engine.compileGraph(opts)).toBe(graph);
    engine.applyLocalBatch(gain(-3));
    expect(engine.getSongState()).not.toBe(song);
    expect(engine.compileGraph(opts)).not.toBe(graph);
    expect(graph.binaryGraph.length).toBeGreaterThan(0);
  });

  it("serves the same plugin registry as the generated contract", () => {
    expect(engine.getBuiltinPlugins()).toEqual(BUILTIN_PLUGINS);
  });
});
