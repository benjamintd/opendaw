import { describe, expect, it } from "vitest";
import {
  TableId,
  TrackField,
  type CellValueDto,
  type ChangeBatchDto,
  type HlcDto,
} from "../contracts";
import { createDemoSongState } from "./demoSong";
import { generateUuidV7 } from "./id";
import { MockCrdtEngine } from "./mockCrdtEngine";
import { newTrackWrites } from "./writes";

const ME = "01940000-0000-4000-8000-0000000000aa";
const PEER = "01940000-0000-4000-8000-0000000000bb";
const BASS = "01940000-0000-7000-8000-000000000003";
const hlc = (wall_ms: number, actor_id = ME): HlcDto => ({ wall_ms, counter: 0, actor_id });
const gainKey = { table: TableId.Track, entity_id: BASS, field_id: TrackField.GainDb };
const gain = (value: number): CellValueDto => ({ type: "finite_f32", value });

function gainBatch(value: number, wallMs: number): ChangeBatchDto {
  return { batch_id: generateUuidV7(), hlc: hlc(wallMs), label: "Gain", assets: [], writes: [[gainKey, gain(value)]] };
}

function setup() {
  const engine = new MockCrdtEngine(createDemoSongState());
  return {
    engine,
    gainDb: () => engine.getSongState().tracks[BASS].gain_db,
    remote: (value: number, wallMs: number) =>
      engine.mergeDelta({
        from_seq: 0,
        to_seq: 1,
        has_more: false,
        assets: [],
        cells: [{ key: gainKey, value: gain(value), hlc: hlc(wallMs, PEER) }],
      }),
  };
}

describe("MockCrdtEngine", () => {
  it("returns a new song object after every change and the same one in between", () => {
    const { engine } = setup();
    const before = engine.getSongState();
    expect(engine.getSongState()).toBe(before);
    engine.applyLocalBatch(gainBatch(-9, 10));
    expect(engine.getSongState()).not.toBe(before);
    expect(engine.getSongState().tracks).not.toBe(before.tracks);
  });

  it("walks two edits of one fader back and forth with undo and redo", () => {
    const { engine, gainDb } = setup();
    engine.applyLocalBatch(gainBatch(-9, 10));
    engine.applyLocalBatch(gainBatch(-12, 20));
    let now = 30;
    const step = (batch: ChangeBatchDto | null) => {
      engine.applyLocalBatch({ ...batch!, hlc: hlc((now += 10)) });
      return gainDb();
    };
    expect(step(engine.buildSelectiveUndo())).toBe(-9);
    expect(step(engine.buildSelectiveUndo())).toBe(-4);
    expect(engine.canUndo()).toBe(false);
    expect(step(engine.buildSelectiveRedo())).toBe(-9);
    expect(step(engine.buildSelectiveRedo())).toBe(-12);
    expect(engine.canRedo()).toBe(false);
    expect(step(engine.buildSelectiveUndo())).toBe(-9);
  });

  it("moves the stacks only when the built batch is applied", () => {
    const { engine } = setup();
    engine.applyLocalBatch(gainBatch(-9, 10));
    expect(engine.buildSelectiveUndo()).not.toBeNull();
    expect(engine.buildSelectiveUndo()).not.toBeNull();
    expect(engine.canUndo()).toBe(true);
    expect(engine.canRedo()).toBe(false);
  });

  it("does not undo a cell that a peer has changed since", () => {
    const { engine, gainDb, remote } = setup();
    engine.applyLocalBatch(gainBatch(-9, 10));
    remote(-20, 15);
    expect(engine.canUndo()).toBe(false);
    expect(engine.buildSelectiveUndo()).toBeNull();
    expect(gainDb()).toBe(-20);
  });

  it("undoes the creation of an entity with a tombstone", () => {
    const { engine } = setup();
    const id = generateUuidV7();
    engine.applyLocalBatch({
      ...gainBatch(0, 10),
      writes: newTrackWrites(id, { name: "New", kind: "audio", rank: "a", colorRgb: 0, outputTrackId: null }),
    });
    const undo = engine.buildSelectiveUndo()!;
    expect(undo.writes).toEqual([
      [{ table: TableId.Track, entity_id: id, field_id: TrackField.Deleted }, { type: "bool", value: true }],
    ]);
  });

  it("treats the same batch id with a new HLC as a re-stamp, not a new edit", () => {
    const { engine, gainDb } = setup();
    const batch = gainBatch(-9, 10);
    engine.applyLocalBatch(batch);
    engine.applyLocalBatch({ ...batch, hlc: hlc(50) });
    engine.applyLocalBatch({ ...engine.buildSelectiveUndo()!, hlc: hlc(60) });
    expect(gainDb()).toBe(-4);
    expect(engine.canUndo()).toBe(false);
  });

  describe("discardLocalBatch", () => {
    it("restores the previous value and drops the undo step", () => {
      const { engine, gainDb } = setup();
      const batch = gainBatch(-9, 10);
      engine.applyLocalBatch(batch);
      expect(engine.discardLocalBatch(batch.batch_id)).toBe(true);
      expect(gainDb()).toBe(-4);
      expect(engine.canUndo()).toBe(false);
      expect(engine.discardLocalBatch(batch.batch_id)).toBe(false);
      expect(engine.discardLocalBatch(generateUuidV7())).toBe(false);
    });

    it("reveals an older remote value that arrived while the batch was pending", () => {
      const { engine, gainDb, remote } = setup();
      const batch = gainBatch(-9, 10);
      engine.applyLocalBatch(batch);
      remote(-20, 5);
      expect(gainDb()).toBe(-9);
      engine.discardLocalBatch(batch.batch_id);
      expect(gainDb()).toBe(-20);
    });

    it("keeps a newer local edit, whose undo then skips the discarded value", () => {
      const { engine, gainDb } = setup();
      const first = gainBatch(-9, 10);
      engine.applyLocalBatch(first);
      engine.applyLocalBatch(gainBatch(-12, 20));
      engine.discardLocalBatch(first.batch_id);
      expect(gainDb()).toBe(-12);
      engine.applyLocalBatch({ ...engine.buildSelectiveUndo()!, hlc: hlc(30) });
      expect(gainDb()).toBe(-4);
    });

    it("puts the step back when an undo is rejected", () => {
      const { engine, gainDb } = setup();
      engine.applyLocalBatch(gainBatch(-9, 10));
      engine.applyLocalBatch(gainBatch(-12, 20));
      const undo = { ...engine.buildSelectiveUndo()!, hlc: hlc(30) };
      engine.applyLocalBatch(undo);
      engine.discardLocalBatch(undo.batch_id);
      expect(gainDb()).toBe(-12);
      expect(engine.canRedo()).toBe(false);
      engine.applyLocalBatch({ ...engine.buildSelectiveUndo()!, hlc: hlc(40) });
      engine.applyLocalBatch({ ...engine.buildSelectiveUndo()!, hlc: hlc(50) });
      expect(gainDb()).toBe(-4);
    });

    it("refuses once the batch is acknowledged, and keeps it undoable", () => {
      const { engine, gainDb } = setup();
      const batch = gainBatch(-9, 10);
      engine.applyLocalBatch(batch);
      expect(engine.ackLocalBatch(batch.batch_id)).toBe(true);
      expect(engine.discardLocalBatch(batch.batch_id)).toBe(false);
      expect(gainDb()).toBe(-9);
      expect(engine.canUndo()).toBe(true);
      expect(engine.ackLocalBatch(generateUuidV7())).toBe(false);
    });
  });
});
