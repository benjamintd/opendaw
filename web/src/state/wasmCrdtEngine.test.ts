// @vitest-environment node
/** The shipped `daw_client.wasm` behind the adapter, checked against the TypeScript mock. */
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import {
  BUILTIN_PLUGINS,
  TableId,
  TrackField,
  type CellWriteDto,
  type ChangeBatchDto,
  type CrdtEnginePort,
  type TrackDto,
} from "../contracts";
import { generateUuidV7 } from "./id";
import { MockCrdtEngine } from "./mockCrdtEngine";
import { WasmCrdtEngine } from "./wasmCrdtEngine";
import { cellWrite, newTrackWrites } from "./writes";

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
