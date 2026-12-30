import { SELF, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ClipField, GrooveField, MarkerField, PluginField, SongMetaField, TempoEventField, TrackField } from "../src/fields";
import * as L from "../src/limits";
import {
  ClipKindTag,
  NIL_ENTITY_ID,
  TableId,
  type BatchAck,
  type CellEntry,
  type CellValue,
  type CellWrite,
  type Delta,
  type SyncErrorBody,
} from "../src/protocol";
import { TOTAL_CELLS_KEY, type SocketAttachment } from "../src/song-do";
import {
  Actor,
  HASH,
  ORIGIN,
  api,
  connect,
  createAgent,
  gain,
  httpActor,
  human,
  makeAsset,
  mintTicket,
  newId,
  newSongId,
  okJson,
  param,
  postBatch,
  pushBatch,
  stubFor,
  sync,
  trackField,
  trackWrites,
  upgrade,
} from "./helpers";

const errorOf = async (response: Response) => ({
  status: response.status,
  ...((await response.json()) as SyncErrorBody),
});
const cellValue = (cells: CellEntry[], entity: string, field: number) =>
  cells.find(({ key }) => key.entity_id === entity && key.field_id === field)?.value;
const count = (songId: string, table: string) =>
  runInDurableObject(stubFor(songId), (_do, { storage }) =>
    Number(storage.sql.exec(`SELECT COUNT(*) AS n FROM ${table}`).one().n),
  );
const revert = async (songId: string, token: string, target: string, newBatchId = newId()) =>
  okJson<BatchAck>(await api(songId, token, "POST", `batches/${target}/revert`, { new_batch_id: newBatchId }));

describe("seeding", () => {
  it("creates the five tables and the server_seq = 1 seed exactly once", async () => {
    const songId = newSongId();
    const token = await human(songId, "viewer");
    const first = await sync(songId, token);
    expect(first.head_seq).toBe(1);
    expect(first.delta).toMatchObject({ from_seq: 0, to_seq: 1, has_more: false, assets: [] });

    const { cells } = first.delta;
    expect(cells).toHaveLength(19);
    const serverActor = cells[0]!.hlc.actor_id;
    expect(cells.every(({ hlc }) => hlc.wall_ms === 0 && hlc.counter === 0 && hlc.actor_id === serverActor)).toBe(true);
    const masterRef = cellValue(cells, NIL_ENTITY_ID, SongMetaField.MasterTrackId);
    const master = (masterRef as { value: string }).value;
    expect(cellValue(cells, master, TrackField.ColorRgb)).toEqual({ type: "u32", value: 0x7b8794 });
    expect(cellValue(cells, master, TrackField.Kind)).toEqual({ type: "enum_tag", value: 2 });
    const tempo = cells.filter(({ key }) => key.table === TableId.TempoEvent);
    expect(tempo.map(({ key, value }) => [key.field_id, value])).toEqual([
      [TempoEventField.Tick, { type: "u64", value: 0 }],
      [TempoEventField.BpmMilli, { type: "u32", value: 120_000 }],
      [TempoEventField.Deleted, { type: "bool", value: false }],
    ]);

    const tables = await runInDurableObject(stubFor(songId), (_do, { storage }) =>
      storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray()
        .map((row) => row.name),
    );
    expect(tables).toEqual(
      expect.arrayContaining(["song_state", "crdt_cells", "audio_assets", "batch_history", "agent_tokens"]),
    );
    expect(await count(songId, "batch_history")).toBe(0);

    await evictDurableObject(stubFor(songId));
    expect((await sync(songId, token)).delta).toEqual(first.delta);
  });
});

describe("ApplyBatch over HTTP", () => {
  it("commits, bumps server_seq once and is idempotent by batch_id", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId);
    const batch = actor.batch(trackWrites(newId()));
    const ack = await pushBatch(songId, token, batch);
    expect(ack).toEqual({
      batch_id: batch.batch_id,
      server_seq: 2,
      applied_count: 10,
      superseded_cells: [],
      skipped_conflicts: 0,
      warnings: [],
    });
    expect(await pushBatch(songId, token, batch)).toEqual(ack);
    expect((await sync(songId, token)).head_seq).toBe(2);
    expect(await count(songId, "batch_history")).toBe(1);
  });

  it("returns superseded cells and leaves server_seq alone when nothing wins", async () => {
    const songId = newSongId();
    const alice = await httpActor(songId, "alice");
    const bob = await httpActor(songId, "bob");
    const track = newId();
    await pushBatch(songId, alice.token, alice.actor.batch(trackWrites(track)));
    const late = new Actor(bob.actor.id, 1_000).batch([gain(track, -6)]);
    const ack = await pushBatch(songId, bob.token, late);
    expect(ack).toMatchObject({ server_seq: 2, applied_count: 0 });
    expect(ack.superseded_cells).toHaveLength(1);
    expect(ack.superseded_cells[0]).toMatchObject({ value: { value: 0 }, hlc: { actor_id: alice.actor.id } });
    expect((await sync(songId, bob.token)).head_seq).toBe(2);
    expect(await count(songId, "batch_history")).toBe(1);
  });

  it("enforces actor_id, drift and monotonic HLCs across evictions", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId);
    const spoofed = new Actor(crypto.randomUUID()).batch(trackWrites(newId()));
    expect(await errorOf(await postBatch(songId, token, spoofed))).toMatchObject({ status: 403, code: "forbidden" });

    const hlc = { ...actor.tick(), wall_ms: Date.now() + 120_000 };
    const skewed = await errorOf(await postBatch(songId, token, actor.batch(trackWrites(newId()), { hlc })));
    expect(skewed).toMatchObject({ status: 409, code: "clock_skew_exceeded" });
    expect(Math.abs(skewed.server_now_ms! - Date.now())).toBeLessThan(5_000);

    const good = actor.batch(trackWrites(newId()));
    await pushBatch(songId, token, good);
    await evictDurableObject(stubFor(songId));
    const replayed = actor.batch(trackWrites(newId()), { hlc: good.hlc });
    expect(await errorOf(await postBatch(songId, token, replayed))).toMatchObject({
      status: 409,
      code: "clock_skew_exceeded",
      min_hlc: good.hlc,
    });
  });

  it("maps validation failures to 400, 413 and 422", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId);
    expect((await api(songId, token, "POST", "batches", "{")).status).toBe(400);
    expect((await api(songId, token, "POST", "batches", " ".repeat(L.MAX_BATCH_JSON_BYTES + 1))).status).toBe(413);
    const incomplete = actor.batch([gain(newId(), 0)]);
    expect(await errorOf(await postBatch(songId, token, incomplete))).toMatchObject({ status: 422, code: "invalid_batch" });
  });

  it("wants the fields of a clip's own kind, and hides a reverted note", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId);
    const clipId = newId();
    const write = (field_id: number, value: CellValue): CellWrite => [
      { table: TableId.Clip, entity_id: clipId, field_id },
      value,
    ];
    const clip: CellWrite[] = [
      write(ClipField.TrackId, { type: "entity_id", value: newId() }),
      write(ClipField.Name, { type: "str", value: "Riff" }),
      write(ClipField.Start, { type: "timeline_pos", value: { type: "ticks", value: 0 } }),
      write(ClipField.Mute, { type: "bool", value: false }),
      write(ClipField.KindTag, { type: "enum_tag", value: ClipKindTag.Midi }),
      write(ClipField.Deleted, { type: "bool", value: false }),
      write(ClipField.LengthTicks, { type: "u64", value: 3_840 }),
      write(ClipField.OffsetTicks, { type: "u64", value: 0 }),
    ];
    for (const missing of [ClipField.KindTag, ClipField.LengthTicks]) {
      const partial = actor.batch(clip.filter(([key]) => key.field_id !== missing));
      expect(await errorOf(await postBatch(songId, token, partial))).toMatchObject({ status: 422, code: "invalid_batch" });
    }
    await pushBatch(songId, token, actor.batch(clip));

    const key = { table: TableId.Note, entity_id: newId(), field_id: 0 };
    const note = { clip_id: clipId, start_tick: 0, length_ticks: 480, pitch: 60, velocity: 100, deleted: false };
    const create = actor.batch([[key, { type: "note", value: note }]]);
    await pushBatch(songId, token, create);
    const undoId = newId();
    expect(await revert(songId, token, create.batch_id, undoId)).toMatchObject({ applied_count: 1, skipped_conflicts: 0 });
    const current = async () => (await sync(songId, token)).delta.cells.find((c) => c.key.table === TableId.Note)?.value;
    expect(await current()).toEqual({ type: "note", value: { ...note, deleted: true } });
    await revert(songId, token, undoId);
    expect(await current()).toEqual({ type: "note", value: note });
  });

  it("merges assets as a semilattice and bumps only for a larger peaks_hash", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId);
    const push = (peaks: string) => pushBatch(songId, token, actor.batch([], { assets: [makeAsset(HASH(peaks))] }));
    expect(await push("55")).toMatchObject({ applied_count: 1, server_seq: 2 });
    expect(await push("11")).toMatchObject({ applied_count: 0, server_seq: 2 });
    expect(await push("99")).toMatchObject({ applied_count: 1, server_seq: 3 });
    expect((await sync(songId, token, 2)).delta.assets).toEqual([makeAsset(HASH("99"))]);
  });

  it("rolls the whole batch back when a storage cap is hit", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId);
    await runInDurableObject(stubFor(songId), (_do, { storage }) => {
      storage.kv.put(TOTAL_CELLS_KEY, L.MAX_TOTAL_CELLS - 9);
    });
    const overflow = actor.batch(trackWrites(newId()), { assets: [makeAsset()] });
    expect(await errorOf(await postBatch(songId, token, overflow))).toMatchObject({ status: 422, code: "limit_exceeded" });
    expect(await sync(songId, token, 1)).toMatchObject({ head_seq: 1, delta: { cells: [], assets: [] } });

    await runInDurableObject(stubFor(songId), (_do, { storage }) => {
      storage.sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO audio_assets SELECT CAST(i AS BLOB), '{}', 1 FROM n`,
        L.MAX_TOTAL_ASSETS,
      );
    });
    const oneMore = actor.batch([], { assets: [makeAsset()] });
    expect(await errorOf(await postBatch(songId, token, oneMore))).toMatchObject({ code: "limit_exceeded" });
  });

  it("prunes batch_history to 500 rows and pages through it", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId);
    const plugin = newId();
    const first = actor.batch([param(plugin, 0, 0)]);
    await pushBatch(songId, token, first);
    await runInDurableObject(stubFor(songId), async (song) => {
      const identity = { kind: "human", user_id: "user-1", role: "editor", display_name: "x" } as const;
      for (let i = 1; i <= 500; i++) {
        const outcome = await song.applyBatchJson(identity, JSON.stringify(actor.batch([param(plugin, 0, i)])));
        if (!outcome.ok) throw new Error(outcome.error.message);
      }
    });
    expect(await count(songId, "batch_history")).toBe(500);
    const page = async (query: string) =>
      (await okJson<{ entries: { server_seq: number }[] }>(await api(songId, token, "GET", `history?${query}`))).entries;
    const newest = await page("limit=100");
    expect([newest.length, newest[0]!.server_seq, newest[99]!.server_seq]).toEqual([100, 502, 403]);
    expect((await page("limit=1&before_seq=403"))[0]).toEqual({
      server_seq: 402,
      batch_id: expect.any(String),
      actor_id: actor.id,
      requested_by_actor_id: actor.id,
      actor_kind: "human",
      label: "edit",
      applied_count: 1,
      created_at_ms: expect.any(Number),
    });
    expect((await api(songId, token, "GET", "history?limit=101")).status).toBe(422);

    const pruned = await api(songId, token, "POST", `batches/${first.batch_id}/revert`, { new_batch_id: newId() });
    expect(await errorOf(pruned)).toMatchObject({ status: 404, code: "batch_not_found" });
  });
});

describe("delta pagination", () => {
  it("cuts only between server_seq buckets while other writes land", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId);
    const plugins = [newId(), newId(), newId(), newId()];
    const fill = (plugin: string) => Array.from({ length: 1_000 }, (_, i) => param(plugin, i, 1));
    for (const plugin of plugins) await pushBatch(songId, token, actor.batch(fill(plugin)));

    const pages: Delta[] = [];
    let cursor = 0;
    do {
      const { delta } = await sync(songId, token, cursor);
      expect(delta.from_seq).toBe(cursor);
      expect(delta.cells.length).toBeLessThanOrEqual(L.MAX_DELTA_CELLS);
      pages.push(delta);
      cursor = delta.to_seq;
      // Moves one already-paged cell to a newer bucket.
      if (pages.length === 1) await pushBatch(songId, token, actor.batch([param(plugins[0]!, 0, 2)]));
    } while (pages.at(-1)!.has_more);

    expect(pages.map(({ to_seq }) => to_seq)).toEqual([3, 6]);
    const merged = new Map(pages.flatMap(({ cells }) => cells).map((c) => [`${c.key.entity_id}/${c.key.field_id}`, c]));
    expect(merged.size).toBe(19 + 4_000);
    expect(merged.get(`${plugins[0]}/0`)!.value).toEqual({ type: "finite_f32", value: 2 });
  });

  it("caps pages by bytes", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId);
    for (let i = 0; i < 3; i++) {
      const assets = [0, 1, 2].map((n) => makeAsset(HASH("11"), L.MAX_ASSET_SAMPLES - i * 10 - n));
      await pushBatch(songId, token, actor.batch([], { assets }));
    }
    let cursor = 0;
    let total = 0;
    let hasMore = true;
    while (hasMore) {
      const { delta } = await sync(songId, token, cursor);
      expect(JSON.stringify({ type: "delta", value: delta }).length).toBeLessThanOrEqual(L.MAX_DELTA_FRAME_BYTES);
      expect(delta.to_seq).toBeGreaterThan(cursor);
      total += delta.assets.length;
      ({ to_seq: cursor, has_more: hasMore } = delta);
    }
    expect([total, cursor]).toEqual([9, 4]);
  });

  it("reports head_seq with no rows, and rejects a cursor from the future", async () => {
    const songId = newSongId();
    const token = await human(songId);
    expect((await sync(songId, token, 1)).delta).toEqual({ from_seq: 1, to_seq: 1, has_more: false, assets: [], cells: [] });
    expect(await errorOf(await api(songId, token, "GET", "sync?since_seq=2"))).toMatchObject({ code: "invalid_cursor" });
    expect((await api(songId, token, "GET", "sync?since_seq=-1")).status).toBe(400);
  });
});

describe("RevertBatch", () => {
  it("tombstones only created entities, and reverting the revert resurrects them", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId);
    const track = newId();
    const create = actor.batch(trackWrites(track));
    await pushBatch(songId, token, create);

    const newBatchId = newId();
    const undo = await revert(songId, token, create.batch_id, newBatchId);
    expect(undo).toMatchObject({ server_seq: 3, applied_count: 1, skipped_conflicts: 0 });
    const { delta } = await sync(songId, token, 2);
    expect(delta.cells.map(({ key, value }) => [key.field_id, value])).toEqual([
      [TrackField.Deleted, { type: "bool", value: true }],
    ]);
    expect(delta.cells[0]!.hlc.actor_id).not.toBe(actor.id);

    // new_batch_id wins over every other check, even a target that does not exist.
    expect(await revert(songId, token, newId(), newBatchId)).toEqual({ ...undo, superseded_cells: [] });
    expect((await sync(songId, token)).head_seq).toBe(3);

    expect(await revert(songId, token, newBatchId)).toMatchObject({ applied_count: 1, server_seq: 4 });
    expect((await sync(songId, token, 3)).delta.cells[0]!.value).toEqual({ type: "bool", value: false });
    const { entries } = await okJson<{ entries: object[] }>(await api(songId, token, "GET", "history?limit=1"));
    expect(entries[0]).toMatchObject({ requested_by_actor_id: actor.id, label: "Revert: Revert: edit" });
  });

  it("takes a tempo change with or without a curve, and reverts a new curve to a step", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId);
    const id = newId();
    const write = (field_id: number, value: CellEntry["value"]): [CellEntry["key"], CellEntry["value"]] => [
      { table: TableId.TempoEvent, entity_id: id, field_id },
      value,
    ];
    const curve = (value: number) => write(TempoEventField.Curve, { type: "enum_tag", value });
    const tick = write(TempoEventField.Tick, { type: "u64", value: 960 });
    const bpm = write(TempoEventField.BpmMilli, { type: "u32", value: 90_000 });
    const alive = write(TempoEventField.Deleted, { type: "bool", value: false });
    const bad = await api(songId, token, "POST", "batches", JSON.stringify(actor.batch([tick, alive, curve(0)])));
    expect(bad.status).toBe(422);
    await pushBatch(songId, token, actor.batch([tick, bpm, alive]));
    const ramp = actor.batch([curve(2)]);
    await pushBatch(songId, token, ramp);
    expect(await revert(songId, token, ramp.batch_id)).toMatchObject({ applied_count: 1, skipped_conflicts: 0 });
    const { delta } = await sync(songId, token);
    expect(cellValue(delta.cells, id, TempoEventField.Curve)).toEqual({ type: "enum_tag", value: 1 });
  });

  it("takes a plugin with or without a sidechain, and reverts a new sidechain to none", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId);
    const [id, source] = [newId(), newId()];
    const write = (field_id: number, value: CellEntry["value"]): [CellEntry["key"], CellEntry["value"]] => [
      { table: TableId.Plugin, entity_id: id, field_id },
      value,
    ];
    const plugin = [
      write(PluginField.TrackId, { type: "entity_id", value: newId() }),
      write(PluginField.SlotRank, { type: "rank", value: "V" }),
      write(PluginField.PluginUri, { type: "str", value: "daw://builtin/comp" }),
      write(PluginField.Bypass, { type: "bool", value: false }),
      write(PluginField.Deleted, { type: "bool", value: false }),
    ];
    const sidechain = [
      write(PluginField.SidechainTrackId, { type: "opt_entity_id", value: source }),
      write(PluginField.SidechainPreFader, { type: "bool", value: true }),
    ];
    const bad = await api(
      songId, token, "POST", "batches", JSON.stringify(actor.batch([...plugin.slice(2), ...sidechain])),
    );
    expect(bad.status).toBe(422);
    await pushBatch(songId, token, actor.batch(plugin));
    const set = actor.batch(sidechain);
    await pushBatch(songId, token, set);
    expect(await revert(songId, token, set.batch_id)).toMatchObject({ applied_count: 2, skipped_conflicts: 0 });
    const { delta } = await sync(songId, token);
    expect(cellValue(delta.cells, id, PluginField.SidechainTrackId)).toEqual({ type: "opt_entity_id", value: null });
    expect(cellValue(delta.cells, id, PluginField.SidechainPreFader)).toEqual({ type: "bool", value: false });
  });

  it("restores prior values, unsets new params and skips overwritten cells", async () => {
    const songId = newSongId();
    const alice = await httpActor(songId, "alice");
    const bob = await httpActor(songId, "bob");
    const [track, plugin] = [newId(), newId()];
    await pushBatch(songId, alice.token, alice.actor.batch(trackWrites(track)));
    const pan = trackField(track, TrackField.Pan, { type: "finite_f32", value: 0.5 });
    const pad = { table: TableId.PadSample, entity_id: plugin, field_id: 3 };
    const edit = alice.actor.batch([
      gain(track, -6),
      pan,
      param(plugin, 1, 9),
      [pad, { type: "asset_hash", value: HASH("cd") }],
    ]);
    await pushBatch(songId, alice.token, edit);
    await pushBatch(songId, bob.token, new Actor(bob.actor.id, Date.now() + 1_000).batch([gain(track, 3)]));

    const ack = await revert(songId, alice.token, edit.batch_id);
    expect(ack).toMatchObject({ applied_count: 3, skipped_conflicts: 1 });
    const { cells } = (await sync(songId, alice.token)).delta;
    expect(cellValue(cells, track, TrackField.GainDb)).toEqual({ type: "finite_f32", value: 3 });
    expect(cellValue(cells, track, TrackField.Pan)).toEqual({ type: "finite_f32", value: 0 });
    expect(cellValue(cells, plugin, 1)).toEqual({ type: "unset" });
    expect(cellValue(cells, plugin, 3)).toEqual({ type: "unset" });
  });

  it("creates, edits and reverts song markers (TableId = 9)", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId, "alice");
    const markerId = newId();
    const mk = (field_id: number, value: CellValue): CellWrite => [
      { table: TableId.Marker, entity_id: markerId, field_id },
      value,
    ];
    const create = actor.batch([
      mk(MarkerField.Tick, { type: "u64", value: 3_840 }),
      mk(MarkerField.Name, { type: "str", value: "Chorus" }),
      mk(MarkerField.ColorRgb, { type: "u32", value: 0xd9a438 }),
      mk(MarkerField.Deleted, { type: "bool", value: false }),
    ]);
    const ack = await pushBatch(songId, token, create);
    expect(ack.applied_count).toBe(4);
    const rev = await revert(songId, token, create.batch_id);
    expect(rev.applied_count).toBe(1);
    const { cells } = (await sync(songId, token)).delta;
    expect(cellValue(cells, markerId, MarkerField.Deleted)).toEqual({ type: "bool", value: true });
  });

  it("creates grooves, and an undo of the first choice of one writes the defaults", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId, "alice");
    const [track, groove] = [newId(), newId()];
    await pushBatch(songId, token, actor.batch(trackWrites(track)));
    const cells: Record<keyof typeof GrooveField, CellValue> = {
      Name: { type: "str", value: "Swing" },
      BaseTicks: { type: "u32", value: 240 },
      Steps: { type: "groove_steps", value: [{ tick_offset: 0, velocity_delta: 4 }, { tick_offset: 38, velocity_delta: -6 }] },
      QuantizeBp: { type: "u32", value: 0 },
      TimingBp: { type: "u32", value: 10_000 },
      RandomBp: { type: "u32", value: 500 },
      VelocityBp: { type: "i32", value: -2_500 },
      Deleted: { type: "bool", value: false },
    };
    const writes = Object.entries(cells).map(([name, value]): CellWrite => [
      { table: TableId.Groove, entity_id: groove, field_id: GrooveField[name as keyof typeof GrooveField] },
      value,
    ]);
    const incomplete = await postBatch(songId, token, actor.batch(writes.slice(1)));
    expect(incomplete.status).toBe(422);
    const create = actor.batch(writes);
    expect((await pushBatch(songId, token, create)).applied_count).toBe(8);

    const meta = (field_id: number) => ({ table: TableId.SongMeta, entity_id: NIL_ENTITY_ID, field_id });
    const choose = actor.batch([
      [meta(SongMetaField.DefaultGrooveId), { type: "opt_entity_id", value: groove }],
      [meta(SongMetaField.GrooveAmountBp), { type: "u32", value: 8_000 }],
      trackField(track, TrackField.GrooveMode, { type: "groove_mode", value: { type: "custom", value: groove } }),
    ]);
    await pushBatch(songId, token, choose);
    const chosen = (await sync(songId, token)).delta.cells;
    for (const [{ field_id }, value] of writes) expect(cellValue(chosen, groove, field_id)).toEqual(value);
    expect(cellValue(chosen, track, TrackField.GrooveMode)).toEqual({ type: "groove_mode", value: { type: "custom", value: groove } });

    expect(await revert(songId, token, choose.batch_id)).toMatchObject({ applied_count: 3, skipped_conflicts: 0 });
    await revert(songId, token, create.batch_id);
    const after = (await sync(songId, token)).delta.cells;
    expect(cellValue(after, NIL_ENTITY_ID, SongMetaField.DefaultGrooveId)).toEqual({ type: "opt_entity_id", value: null });
    expect(cellValue(after, NIL_ENTITY_ID, SongMetaField.GrooveAmountBp)).toEqual({ type: "u32", value: 10_000 });
    expect(cellValue(after, track, TrackField.GrooveMode)).toEqual({ type: "groove_mode", value: { type: "inherit" } });
    expect(cellValue(after, groove, GrooveField.Deleted)).toEqual({ type: "bool", value: true });
  });

  it("tells a daw from before grooves to update, but only for a song that has them", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId, "alice");
    const track = newId();
    await pushBatch(songId, token, actor.batch(trackWrites(track)));
    const syncAs = (headers: Record<string, string>) =>
      SELF.fetch(`${ORIGIN}/api/v1/songs/${songId}/sync?since_seq=0`, {
        headers: { Authorization: `Bearer ${token}`, ...headers },
      });
    const old = { "User-Agent": "daw-cli" };
    expect((await syncAs(old)).status).toBe(200);
    await pushBatch(
      songId,
      token,
      actor.batch([trackField(track, TrackField.GrooveMode, { type: "groove_mode", value: { type: "none" } })]),
    );
    const refused = await errorOf(await syncAs(old));
    expect(refused).toMatchObject({ status: 400, code: "unsupported_protocol" });
    expect(refused.message).toContain(`${ORIGIN}/llms.txt`);
    expect((await syncAs({ ...old, "X-Daw-Protocol": "5" })).status).toBe(200);
    expect((await syncAs({ "User-Agent": "curl/8" })).status).toBe(200);
  });

  it("stamps past a target HLC that is ahead of the server clock", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId);
    const hlc = { wall_ms: Date.now() + 50_000, counter: 65_535, actor_id: actor.id };
    const create = actor.batch(trackWrites(newId()), { hlc });
    await pushBatch(songId, token, create);
    expect((await revert(songId, token, create.batch_id)).applied_count).toBe(1);
    expect((await sync(songId, token, 2)).delta.cells[0]!.hlc).toMatchObject({ wall_ms: hlc.wall_ms + 1, counter: 0 });
  });

  it("cannot target the seed, and needs an editor", async () => {
    const songId = newSongId();
    await sync(songId, await human(songId));
    const body = { new_batch_id: newId() };
    const seed = await api(songId, await human(songId), "POST", `batches/${NIL_ENTITY_ID}/revert`, body);
    expect(await errorOf(seed)).toMatchObject({ status: 404, code: "batch_not_found" });
    const viewer = await api(songId, await human(songId, "viewer"), "POST", `batches/${newId()}/revert`, body);
    expect(viewer.status).toBe(403);
  });
});

describe("WebSocket", () => {
  it("welcomes, acks the sender and sends the Delta to everyone else", async () => {
    const songId = newSongId();
    const alice = await connect(songId, await human(songId, "editor", "alice"));
    const bob = await connect(songId, await human(songId, "viewer", "bob"));
    const { welcome, delta } = await alice.hello();
    await bob.hello(1);
    expect(welcome.head_seq).toBe(1);
    expect(welcome.peers.map(({ display_name, role }) => [display_name, role])).toEqual(
      expect.arrayContaining([
        ["Name of alice", "editor"],
        ["Name of bob", "viewer"],
      ]),
    );
    expect(delta.cells).toHaveLength(19);

    const batch = alice.actor.batch(trackWrites(newId()));
    expect(await alice.apply(batch)).toMatchObject({ applied_count: 10, server_seq: 2 });
    const live = await bob.next("delta");
    expect(live).toMatchObject({ from_seq: 1, to_seq: 2, has_more: false });
    expect(live.cells).toEqual(batch.writes.map(([key, value]) => ({ key, value, hlc: batch.hlc })));

    // Neither a duplicate nor a 0-win batch reaches peers.
    expect(await alice.apply(batch)).toMatchObject({ applied_count: 10, server_seq: 2 });
    await alice.expectQuiet();
    await bob.expectQuiet();
  });

  it("acks 0 wins with applied_count 0 and the current head", async () => {
    const songId = newSongId();
    const alice = await connect(songId, await human(songId, "editor", "alice"));
    const bob = await connect(songId, await human(songId, "editor", "bob"));
    await alice.hello();
    await bob.hello();
    const track = newId();
    await alice.apply(alice.actor.batch(trackWrites(track)));
    await bob.next("delta");
    const ack = await bob.apply(new Actor(bob.actor.id, 1_000).batch([gain(track, 1)]));
    expect(ack).toMatchObject({ applied_count: 0, server_seq: 2 });
    expect(ack.superseded_cells).toHaveLength(1);
    await alice.expectQuiet();
  });

  it("sends the requester the cells written by its own RevertBatch", async () => {
    const songId = newSongId();
    const alice = await connect(songId, await human(songId));
    await alice.hello();
    const batch = alice.actor.batch(trackWrites(newId()));
    await alice.apply(batch);
    alice.send("revert_batch", { target_batch_id: batch.batch_id, new_batch_id: newId(), label: null });
    expect(await alice.next("delta")).toMatchObject({ from_seq: 2, to_seq: 3, cells: [{ value: { value: true } }] });
    expect(await alice.next("batch_ack")).toMatchObject({ applied_count: 1, server_seq: 3 });
  });

  it("restores attachments after hibernation, under 512 bytes, updated only by durable batches", async () => {
    const songId = newSongId();
    const alice = await connect(songId, await human(songId, "editor", "u".repeat(64)));
    const { welcome } = await alice.hello();
    const attachments = () =>
      runInDurableObject(stubFor(songId), (_do, state) =>
        state.getWebSockets().map((ws) => ws.deserializeAttachment() as SocketAttachment),
      );
    const [before] = await attachments();
    alice.send("live_preview", { target: { type: "track_gain", value: { track_id: newId() } }, value: 1 });
    await alice.expectQuiet();
    expect(await attachments()).toEqual([before]);

    const batch = alice.actor.batch(trackWrites(newId()));
    await alice.apply(batch);
    await evictDurableObject(stubFor(songId));
    const [after] = await attachments();
    expect(after).toEqual({ ...before, last_hlc_wall_ms: batch.hlc.wall_ms, last_hlc_counter: batch.hlc.counter });
    expect(JSON.stringify(after).length).toBeLessThan(512);

    alice.send("apply_batch", { batch: alice.actor.batch(trackWrites(newId()), { hlc: batch.hlc }) });
    expect(await alice.next("error")).toMatchObject({ code: "clock_skew_exceeded", min_hlc: batch.hlc });
    expect((await alice.hello(2)).welcome.assigned_actor_id).toBe(welcome.assigned_actor_id);
  });

  it("rejects a spoofed actor_id", async () => {
    const songId = newSongId();
    const alice = await connect(songId, await human(songId));
    await alice.hello();
    alice.send("apply_batch", { batch: new Actor(crypto.randomUUID()).batch(trackWrites(newId())) });
    expect((await alice.next("error")).code).toBe("forbidden");
  });

  it("answers bad frames with typed errors and auto-responds to ping", async () => {
    const songId = newSongId();
    const alice = await connect(songId, await human(songId));
    alice.send("hello", { protocol_version: 1, since_seq: 0 });
    expect((await alice.next("error")).code).toBe("unsupported_protocol");
    // A tab from before grooves (PRD 0020) gets no cells that it cannot read.
    alice.send("hello", { protocol_version: 4, since_seq: 0 });
    expect((await alice.next("error")).code).toBe("unsupported_protocol");
    alice.send("sync_pull", { since_seq: 99 });
    expect((await alice.next("error")).code).toBe("invalid_cursor");
    alice.ws.send("{");
    expect((await alice.next("error")).code).toBe("invalid_batch");
    alice.ws.send(" ".repeat(L.MAX_WS_FRAME_BYTES + 1));
    expect((await alice.next("error")).code).toBe("frame_too_large");
    alice.ws.send("ping");
    await alice.expectQuiet();
    await expect.poll(() => alice.raw).toEqual(["pong"]);
  });

  it("relays ephemeral frames without persisting them and enforces roles and size", async () => {
    const songId = newSongId();
    const editor = await connect(songId, await human(songId, "editor", "ed"));
    const viewer = await connect(songId, await human(songId, "viewer", "vi"));
    await editor.hello();
    await viewer.hello();
    const presence = {
      playhead_sample: -4_800,
      is_playing: true,
      is_recording: false,
      armed_track_id: null,
      recording_range: null,
      cursor: { track_id: null, sample: 5 },
    };
    viewer.send("presence", presence);
    expect(await editor.next("presence")).toEqual({ ...presence, actor_id: viewer.actor.id });
    const recording = { ...presence, is_recording: true, recording_range: [-4_800, 0] };
    editor.send("presence", recording);
    expect(await viewer.next("presence")).toEqual({ ...recording, actor_id: editor.actor.id });

    const preview = { target: { type: "plugin_param", value: { plugin_id: newId(), param_id: 1 } }, value: 0.5 };
    editor.send("live_preview", preview);
    expect(await viewer.next("live_preview")).toEqual({ ...preview, actor_id: editor.actor.id });

    for (const change of [{ is_recording: true }, { armed_track_id: newId() }, { recording_range: [0, 1] }]) {
      viewer.send("presence", { ...presence, ...change });
      expect((await viewer.next("error")).code).toBe("forbidden");
    }
    viewer.send("live_preview", preview);
    expect((await viewer.next("error")).code).toBe("forbidden");
    viewer.send("apply_batch", { batch: viewer.actor.batch([]) });
    expect((await viewer.next("error")).code).toBe("forbidden");
    editor.send("presence", { ...presence, padding: "x".repeat(512) });
    expect((await editor.next("error")).code).toBe("frame_too_large");
    await editor.expectQuiet();
    expect((await sync(songId, await human(songId))).head_seq).toBe(1);
  });

  it("accepts a ticket once, for its own song only", async () => {
    const songId = newSongId();
    const ticket = await mintTicket(songId, await human(songId));
    expect((await upgrade(newSongId(), ticket)).status).toBe(401);
    expect((await upgrade(songId, `${ticket}x`)).status).toBe(401);
    expect((await upgrade(songId, await human(songId))).status).toBe(401);
    const accepted = await upgrade(songId, ticket);
    expect(accepted.status).toBe(101);
    accepted.webSocket!.accept();
    await evictDurableObject(stubFor(songId));
    expect((await upgrade(songId, ticket)).status).toBe(401);
  });

  it("returns 503 for the 33rd peer", async () => {
    const songId = newSongId();
    const token = await human(songId);
    for (let i = 0; i < L.MAX_CONNECTED_PEERS; i++) await connect(songId, token);
    expect((await upgrade(songId, await mintTicket(songId, token))).status).toBe(503);
  });
});

describe("agent tokens", () => {
  it("shares one monotonic HLC between WS and HTTP", async () => {
    const songId = newSongId();
    const agent = await createAgent(songId);
    const socket = await connect(songId, agent.secret_token);
    expect((await socket.hello()).welcome.assigned_actor_id).toBe(agent.token_id);
    expect((await sync(songId, agent.secret_token)).assigned_actor_id).toBe(agent.token_id);

    const batch = socket.actor.batch(trackWrites(newId()));
    await socket.apply(batch);
    const reused = socket.actor.batch(trackWrites(newId()), { hlc: batch.hlc });
    expect((await postBatch(songId, agent.secret_token, reused)).status).toBe(409);
    const next = socket.actor.batch(trackWrites(newId()));
    await pushBatch(songId, agent.secret_token, next);
    await socket.next("delta");
    socket.send("apply_batch", { batch: socket.actor.batch(trackWrites(newId()), { hlc: next.hlc }) });
    expect((await socket.next("error")).code).toBe("clock_skew_exceeded");
  });

  it("closes live sockets with 4003 and blocks every later use on revocation", async () => {
    const songId = newSongId();
    const editor = await human(songId);
    const agent = await createAgent(songId);
    const other = await createAgent(songId, "editor", "other");
    const socket = await connect(songId, agent.secret_token);
    const survivor = await connect(songId, other.secret_token);
    const unusedTicket = await mintTicket(songId, agent.secret_token);

    await okJson(await api(songId, editor, "DELETE", `agent-tokens/${agent.token_id}`));
    expect((await socket.closed).code).toBe(4003);
    expect((await api(songId, agent.secret_token, "GET", "sync")).status).toBe(401);
    expect((await upgrade(songId, unusedTicket)).status).toBe(401);
    await survivor.hello();
    await okJson(await api(songId, editor, "DELETE", `agent-tokens/${agent.token_id}`));
    expect((await api(songId, editor, "DELETE", `agent-tokens/${newId()}`)).status).toBe(404);
  });

  it("enforces the viewer role on agents", async () => {
    const songId = newSongId();
    const agent = await createAgent(songId, "viewer");
    const batch = new Actor(agent.token_id).batch(trackWrites(newId()));
    expect((await postBatch(songId, agent.secret_token, batch)).status).toBe(403);
  });
});

describe("clips", () => {
  it("round-trips every clip field", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId);
    const clip = newId();
    const asset = makeAsset();
    const values = {
      [ClipField.TrackId]: { type: "entity_id", value: newId() },
      [ClipField.Name]: { type: "str", value: "Take 1" },
      [ClipField.Start]: { type: "timeline_pos", value: { type: "ticks", value: 960 } },
      [ClipField.Mute]: { type: "bool", value: false },
      [ClipField.KindTag]: { type: "enum_tag", value: 0 },
      [ClipField.AssetHash]: { type: "asset_hash", value: asset.hash },
      [ClipField.AssetOffsetSamples]: { type: "u64", value: 0 },
      [ClipField.LengthSamples]: { type: "u64", value: 100_000 },
      [ClipField.GainDb]: { type: "finite_f32", value: -3 },
      [ClipField.FadeInSamples]: { type: "u32", value: 10 },
      [ClipField.FadeOutSamples]: { type: "u32", value: 10 },
      [ClipField.Deleted]: { type: "bool", value: false },
    } as const;
    const writes = Object.entries(values).map(
      ([field, value]) => [{ table: TableId.Clip, entity_id: clip, field_id: Number(field) }, value] as [CellEntry["key"], CellEntry["value"]],
    );
    await pushBatch(songId, token, actor.batch(writes, { assets: [asset] }));
    const { delta } = await sync(songId, token, 1);
    expect(delta.assets).toEqual([asset]);
    for (const [field, value] of Object.entries(values)) expect(cellValue(delta.cells, clip, Number(field))).toEqual(value);
  });
});
