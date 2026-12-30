import { blake3 } from "@noble/hashes/blake3.js";
import { describe, expect, it } from "vitest";
import { bytesToHex, hexToBytes } from "../src/bytes";
import {
  AutomationField,
  ClipField,
  GrooveField,
  MarkerField,
  PluginField,
  SongMetaField,
  TempoEventField,
  TrackField,
} from "../src/fields";
import * as L from "../src/limits";
import { NIL_ENTITY_ID, ProtocolError, TableId, type CellValue, type CellWrite } from "../src/protocol";
import { TsBatchValidator, computeAssetHash, mergeAsset, type BatchContext } from "../src/validator";
import { Actor, HASH, gain, makeAsset, newId, param, trackField, trackWrites } from "./helpers";

const validator = new TsBatchValidator();
const actor = new Actor(crypto.randomUUID());
const master = newId();
const ctx: BatchContext = { master_track_id: master };
const validate = (batch: unknown, context = ctx) => validator.validateValue(batch, context);

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof ProtocolError) return error.code;
    throw error;
  }
  return "accepted";
}
const writeCode = (table: number, field_id: number, value: unknown, entity_id = newId()) =>
  codeOf(() => validate({ ...actor.batch([]), writes: [[{ table, entity_id, field_id }, value]] }));

describe("batch limits", () => {
  it("caps writes, assets and JSON bytes", () => {
    const plugin = newId();
    const params = (n: number) => Array.from({ length: n }, (_, i) => param(plugin, i, 0));
    expect(validate(actor.batch(params(1_024))).writes).toHaveLength(1_024);
    expect(codeOf(() => validate(actor.batch(params(1_025))))).toBe("limit_exceeded");
    const assets = (n: number) => Array.from({ length: n }, (_, i) => makeAsset(HASH("11"), i + 1));
    expect(validate(actor.batch([], { assets: assets(4) })).assets).toHaveLength(4);
    expect(codeOf(() => validate(actor.batch([], { assets: assets(5) })))).toBe("limit_exceeded");

    const json = JSON.stringify(actor.batch([]));
    const atLimit = json + " ".repeat(L.MAX_BATCH_JSON_BYTES - json.length);
    expect(codeOf(() => validator.validateJson(atLimit, ctx))).toBe("accepted");
    expect(codeOf(() => validator.validateJson(`${atLimit} `, ctx))).toBe("frame_too_large");
  });

  it("rejects malformed JSON with 400", () => {
    expect(() => validator.validateJson("{", ctx)).toThrow(expect.objectContaining({ status: 400 }));
  });

  it("rejects duplicate CellKeys, including ones that differ only in UUID case", () => {
    const id = "0192aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee";
    expect(codeOf(() => validate(actor.batch([gain(id, 1), gain(id.toUpperCase(), 2)])))).toBe("invalid_batch");
  });

  it("requires new entities to be complete", () => {
    const isNew = { ...ctx, entity_exists: () => false };
    const writes = trackWrites(newId());
    expect(codeOf(() => validate(actor.batch(writes), isNew))).toBe("accepted");
    expect(codeOf(() => validate(actor.batch(writes.slice(1)), isNew))).toBe("invalid_batch");
    expect(codeOf(() => validate(actor.batch(writes.slice(1)), { ...ctx, entity_exists: () => true }))).toBe("accepted");
    expect(codeOf(() => validate(actor.batch([param(newId(), 7, 1)]), isNew))).toBe("accepted");
  });
});

describe("clock", () => {
  const now = 1_000_000;
  const clock = (wall_ms: number, counter: number, last = { wall_ms: 0, counter: 0 }, id = actor.id) =>
    codeOf(() =>
      validator.validateClock(
        { wall_ms, counter, actor_id: id },
        { actor_id: actor.id, last_hlc: last, server_now_ms: now },
      ),
    );

  it("allows exactly MAX_CLOCK_DRIFT_MS", () => {
    expect(clock(now + 60_000, 0)).toBe("accepted");
    expect(clock(now + 60_001, 0)).toBe("clock_skew_exceeded");
  });

  it("requires a strict advance and the bound actor", () => {
    expect(clock(5, 5, { wall_ms: 5, counter: 5 })).toBe("clock_skew_exceeded");
    expect(clock(4, 9, { wall_ms: 5, counter: 5 })).toBe("clock_skew_exceeded");
    expect(clock(5, 6, { wall_ms: 5, counter: 5 })).toBe("accepted");
    expect(clock(5, 6, undefined, crypto.randomUUID())).toBe("forbidden");
  });
});

describe("cell values", () => {
  it("canonicalizes FiniteF32", () => {
    const id = newId();
    const valueOf = (db: number) => (validate(actor.batch([gain(id, db)])).writes[0]![1] as { value: number }).value;
    expect(Object.is(valueOf(-0), 0)).toBe(true);
    expect(valueOf(0.1)).toBe(Math.fround(0.1));
  });

  it.each([NaN, Infinity, -Infinity, 1e39, null, "1"])("rejects non-finite f32 %s", (value) => {
    expect(writeCode(TableId.PluginParam, 1, { type: "finite_f32", value })).toBe("invalid_batch");
  });

  it("counts string bytes, not characters, and rejects NUL and lone surrogates", () => {
    const name = (value: string) => writeCode(TableId.Track, TrackField.Name, { type: "str", value });
    expect(name("é".repeat(32))).toBe("accepted");
    expect(name(`${"é".repeat(32)}a`)).toBe("invalid_batch");
    expect(name("a\0b")).toBe("invalid_batch");
    expect(name("\ud800")).toBe("invalid_batch");
    expect(writeCode(TableId.Plugin, PluginField.PluginUri, { type: "str", value: "" })).toBe("invalid_batch");
    expect(codeOf(() => validate(actor.batch([], { label: "x".repeat(128) })))).toBe("accepted");
    expect(codeOf(() => validate(actor.batch([], { label: "x".repeat(129) })))).toBe("invalid_batch");
  });

  it.each([
    ["V", "accepted"],
    ["0V", "accepted"],
    ["z".repeat(64), "accepted"],
    ["z".repeat(65), "invalid_batch"],
    ["", "invalid_batch"],
    ["V0", "invalid_batch"],
    ["V-", "invalid_batch"],
    ["V\n", "invalid_batch"],
  ])("rank %j -> %s", (value, expected) => {
    expect(writeCode(TableId.Track, TrackField.Rank, { type: "rank", value })).toBe(expected);
  });

  it.each<[string, number, number, unknown, string]>([
    ["track kind bus", TableId.Track, TrackField.Kind, { type: "enum_tag", value: 1 }, "accepted"],
    ["track kind 4", TableId.Track, TrackField.Kind, { type: "enum_tag", value: 4 }, "invalid_batch"],
    ["clip kind 2", TableId.Clip, ClipField.KindTag, { type: "enum_tag", value: 2 }, "invalid_batch"],
    ["curve step", TableId.Automation, AutomationField.Curve, { type: "enum_tag", value: 1 }, "accepted"],
    ["curve 5", TableId.Automation, AutomationField.Curve, { type: "enum_tag", value: 5 }, "invalid_batch"],
    ["color max", TableId.Track, TrackField.ColorRgb, { type: "u32", value: 0xffffff }, "accepted"],
    ["color over", TableId.Track, TrackField.ColorRgb, { type: "u32", value: 0x1000000 }, "invalid_batch"],
    ["gain over", TableId.Track, TrackField.GainDb, { type: "finite_f32", value: 12.5 }, "invalid_batch"],
    ["pan over", TableId.Track, TrackField.Pan, { type: "finite_f32", value: -1.01 }, "invalid_batch"],
    ["bpm under", TableId.TempoEvent, TempoEventField.BpmMilli, { type: "u32", value: 19_999 }, "invalid_batch"],
    ["tick max", TableId.TempoEvent, TempoEventField.Tick, { type: "u64", value: 23_040_000 }, "accepted"],
    ["tick over", TableId.TempoEvent, TempoEventField.Tick, { type: "u64", value: 23_040_001 }, "invalid_batch"],
    ["clip length 0", TableId.Clip, ClipField.LengthSamples, { type: "u64", value: 0 }, "invalid_batch"],
    ["fractional int", TableId.Clip, ClipField.LengthSamples, { type: "u64", value: 1.5 }, "invalid_batch"],
    ["negative int", TableId.Clip, ClipField.FadeInSamples, { type: "u32", value: -1 }, "invalid_batch"],
    ["wrong type", TableId.Track, TrackField.Mute, { type: "u8", value: 1 }, "invalid_batch"],
    ["unknown field", TableId.Track, 99, { type: "bool", value: true }, "invalid_batch"],
    ["wrong type of note", 8, 0, { type: "bool", value: true }, "invalid_batch"],
    ["marker tick", TableId.Marker, MarkerField.Tick, { type: "u64", value: 3_840 }, "accepted"],
    ["marker tick over", TableId.Marker, MarkerField.Tick, { type: "u64", value: 23_040_001 }, "invalid_batch"],
    ["marker name", TableId.Marker, MarkerField.Name, { type: "str", value: "Chorus" }, "accepted"],
    ["marker name empty", TableId.Marker, MarkerField.Name, { type: "str", value: "" }, "invalid_batch"],
    ["marker name too long", TableId.Marker, MarkerField.Name, { type: "str", value: "a".repeat(65) }, "invalid_batch"],
    ["marker color max", TableId.Marker, MarkerField.ColorRgb, { type: "u32", value: 0xffffff }, "accepted"],
    ["marker color over", TableId.Marker, MarkerField.ColorRgb, { type: "u32", value: 0x1000000 }, "invalid_batch"],
    ["marker deleted", TableId.Marker, MarkerField.Deleted, { type: "bool", value: false }, "accepted"],
    ["marker unknown field", TableId.Marker, 4, { type: "bool", value: false }, "invalid_batch"],
    ["groove base", TableId.Groove, GrooveField.BaseTicks, { type: "u32", value: 160 }, "accepted"],
    ["groove base 200", TableId.Groove, GrooveField.BaseTicks, { type: "u32", value: 200 }, "invalid_batch"],
    ["groove steps", TableId.Groove, GrooveField.Steps, { type: "groove_steps", value: Array(64).fill({ tick_offset: -480, velocity_delta: 127 }) }, "accepted"],
    ["65 groove steps", TableId.Groove, GrooveField.Steps, { type: "groove_steps", value: Array(65).fill({ tick_offset: 0, velocity_delta: 0 }) }, "invalid_batch"],
    ["half a groove step", TableId.Groove, GrooveField.Steps, { type: "groove_steps", value: [{ tick_offset: 0 }] }, "invalid_batch"],
    ["fractional groove step", TableId.Groove, GrooveField.Steps, { type: "groove_steps", value: [{ tick_offset: 0.5, velocity_delta: 0 }] }, "invalid_batch"],
    ["groove velocity", TableId.Groove, GrooveField.VelocityBp, { type: "i32", value: -10_000 }, "accepted"],
    ["groove mode", TableId.Track, TrackField.GrooveMode, { type: "groove_mode", value: { type: "none" } }, "accepted"],
    ["groove mode without an id", TableId.Track, TrackField.GrooveMode, { type: "groove_mode", value: { type: "custom" } }, "invalid_batch"],
    ["reserved table", 10, 0, { type: "unset" }, "invalid_batch"],
    ["unknown table", 14, 0, { type: "unset" }, "invalid_batch"],
    ["pad sample", TableId.PadSample, 15, { type: "asset_hash", value: "ab".repeat(32) }, "accepted"],
    ["cleared pad", TableId.PadSample, 0, { type: "unset" }, "accepted"],
    ["pad 16", TableId.PadSample, 16, { type: "unset" }, "invalid_batch"],
    ["number on a pad", TableId.PadSample, 0, { type: "finite_f32", value: 1 }, "invalid_batch"],
    ["sidechain off", TableId.Plugin, PluginField.SidechainTrackId, { type: "opt_entity_id", value: null }, "accepted"],
    ["sidechain name", TableId.Plugin, PluginField.SidechainTrackId, { type: "str", value: "Kick" }, "invalid_batch"],
    ["sidechain tap", TableId.Plugin, PluginField.SidechainPreFader, { type: "enum_tag", value: 1 }, "invalid_batch"],
    ["unset param", TableId.PluginParam, 0xffff_ffff, { type: "unset" }, "accepted"],
    ["unset track field", TableId.Track, TrackField.Mute, { type: "unset" }, "invalid_batch"],
  ])("%s", (_name, table, fieldId, value, expected) => {
    expect(writeCode(table, fieldId, value)).toBe(expected);
  });

  it("parses nested positions and targets", () => {
    const start = (value: CellValue) => writeCode(TableId.Clip, ClipField.Start, value);
    expect(start({ type: "timeline_pos", value: { type: "samples", value: L.MAX_SONG_SAMPLES } })).toBe("accepted");
    expect(start({ type: "timeline_pos", value: { type: "samples", value: L.MAX_SONG_SAMPLES + 1 } })).toBe("invalid_batch");
    const target = { type: "plugin_param", value: { plugin_id: newId(), param_id: 3 } };
    const automation = (value: unknown) =>
      writeCode(TableId.Automation, AutomationField.Target, { type: "automation_target", value });
    expect(automation(target)).toBe("accepted");
    expect(automation({ type: "track_gain", value: "nope" })).toBe("invalid_batch");
  });

  it("bounds HLC integers to JS-safe values", () => {
    const at = (wall_ms: number, counter = 0) =>
      codeOf(() => validate({ ...actor.batch([]), hlc: { wall_ms, counter, actor_id: actor.id } }));
    expect(at(Number.MAX_SAFE_INTEGER)).toBe("accepted");
    expect(at(Number.MAX_SAFE_INTEGER + 1)).toBe("invalid_batch");
    expect(at(0, 65_536)).toBe("invalid_batch");
  });
});

describe("immutable seeded fields", () => {
  const bool: CellValue = { type: "bool", value: true };
  it.each<[string, CellWrite, string]>([
    ["master gain", gain(master, -3), "accepted"],
    ["master kind", trackField(master, TrackField.Kind, { type: "enum_tag", value: 2 }), "invalid_batch"],
    ["master deleted", trackField(master, TrackField.Deleted, bool), "invalid_batch"],
    ["master output", trackField(master, TrackField.OutputTrackId, { type: "opt_entity_id", value: null }), "invalid_batch"],
    ["second master", trackField(newId(), TrackField.Kind, { type: "enum_tag", value: 2 }), "invalid_batch"],
  ])("%s", (_name, write, expected) => {
    expect(codeOf(() => validate(actor.batch([write])))).toBe(expected);
  });

  it.each([
    [SongMetaField.Title, { type: "str", value: "Song" }, "accepted"],
    [SongMetaField.SampleRateHz, { type: "u32", value: 48_000 }, "invalid_batch"],
    [SongMetaField.Ppq, { type: "u32", value: 960 }, "invalid_batch"],
    [SongMetaField.MasterTrackId, { type: "entity_id", value: master }, "invalid_batch"],
  ])("SongMeta field %i", (fieldId, value, expected) => {
    expect(writeCode(TableId.SongMeta, fieldId, value, NIL_ENTITY_ID)).toBe(expected);
  });

  it("ties the NIL entity to SongMeta", () => {
    const title = { type: "str", value: "x" };
    expect(writeCode(TableId.SongMeta, SongMetaField.Title, title, newId())).toBe("invalid_batch");
    expect(writeCode(TableId.Track, TrackField.Name, title, NIL_ENTITY_ID)).toBe("invalid_batch");
  });
});

describe("audio assets", () => {
  it("hashes the exact ADR 0002 preimage", () => {
    // "daw-asset-v1" | 48000u32le | 2 | 100000u64le | codec 1 | 2u32le | two chunk hashes
    const preimage =
      "6461772d61737365742d7631" + "80bb0000" + "02" + "a086010000000000" + "01" + "02000000" + HASH("ab").repeat(2);
    const asset = makeAsset();
    expect(asset.hash).toBe(bytesToHex(blake3(hexToBytes(preimage))));
    expect(computeAssetHash({ ...asset, codec: "flac" })).not.toBe(asset.hash);
  });

  it("rejects tampered metadata but not a different peaks_hash", () => {
    const check = (change: object) =>
      codeOf(() => validate({ ...actor.batch([]), assets: [{ ...makeAsset(), ...change }] }));
    expect(check({ peaks_hash: HASH("22") })).toBe("accepted");
    expect(check({ channels: 1 })).toBe("invalid_batch");
    expect(check({ total_samples: 100_001 })).toBe("invalid_batch");
    expect(check({ chunk_hashes: [HASH("ab")] })).toBe("invalid_batch");
    expect(check({ codec: "toString" })).toBe("invalid_batch");
  });

  it("merges peaks_hash as a max semilattice", () => {
    const [low, high] = [makeAsset(HASH("11")), makeAsset(HASH("ee"))];
    expect(mergeAsset(low, high)).toEqual(high);
    expect(mergeAsset(high, low)).toBeNull();
    expect(mergeAsset(high, high)).toBeNull();
  });
});
