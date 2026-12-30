/** Batches that share a `group_id`, and songs from before there were any (PRD 0017 §3.4, §3.6). */
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ClipField, TrackField } from "../src/fields";
import * as L from "../src/limits";
import { ClipKindTag, TableId, type BatchAck, type CellWrite, type HistoryEntry, type Note } from "../src/protocol";
import {
  Actor,
  api,
  connect,
  gain,
  httpActor,
  human,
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
} from "./helpers";

const revert = async (songId: string, token: string, target: string, newBatchId = newId()) =>
  okJson<BatchAck>(await api(songId, token, "POST", `batches/${target}/revert`, { new_batch_id: newBatchId }));
const history = async (songId: string, token: string, query = "limit=100") =>
  (await okJson<{ entries: HistoryEntry[] }>(await api(songId, token, "GET", `history?${query}`))).entries;
const counts = (songId: string) =>
  runInDurableObject(stubFor(songId), (_do, { storage }) => {
    const count = (table: string) => Number(storage.sql.exec(`SELECT COUNT(*) AS n FROM ${table}`).one().n);
    return { batches: count("batch_history"), members: count("batch_groups") };
  });

const clipWrites = (id: string, trackId: string): CellWrite[] => {
  const values: [number, CellWrite[1]][] = [
    [ClipField.TrackId, { type: "entity_id", value: trackId }],
    [ClipField.Name, { type: "str", value: "Clip" }],
    [ClipField.Start, { type: "timeline_pos", value: { type: "ticks", value: 0 } }],
    [ClipField.Mute, { type: "bool", value: false }],
    [ClipField.KindTag, { type: "enum_tag", value: ClipKindTag.Midi }],
    [ClipField.Deleted, { type: "bool", value: false }],
    [ClipField.LengthTicks, { type: "u64", value: 3_840 }],
    [ClipField.OffsetTicks, { type: "u64", value: 0 }],
  ];
  return values.map(([field_id, value]) => [{ table: TableId.Clip, entity_id: id, field_id }, value]);
};
const noteWrite = (note: Partial<Note> & { clip_id: string }, id = newId()): CellWrite => [
  { table: TableId.Note, entity_id: id, field_id: 0 },
  { type: "note", value: { start_tick: 0, length_ticks: 240, pitch: 60, velocity: 100, deleted: false, ...note } },
];

describe("groups", () => {
  it("takes a song of 7,774 writes in 8 batches and undoes it with one revert, twice", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId);
    const watcher = await connect(songId, await human(songId, "viewer", "watcher"));
    await watcher.hello();
    const [track, clip, group_id] = [newId(), newId(), newId()];
    const writes = [...trackWrites(track), ...clipWrites(clip, track)];
    while (writes.length < 7_774) writes.push(noteWrite({ clip_id: clip, start_tick: writes.length }));
    for (let i = 0; i < writes.length; i += L.MAX_WRITES_PER_BATCH) {
      const part = writes.slice(i, i + L.MAX_WRITES_PER_BATCH);
      const ack = await pushBatch(songId, token, actor.batch(part, { group_id, label: "Whole song" }));
      expect(ack).toMatchObject({ applied_count: part.length, warnings: [] });
      await watcher.next("delta");
    }
    const [entry, ...rest] = await history(songId, token);
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({ label: "Whole song", server_seq: 9, applied_count: 7_774, group_id, batch_count: 8 });

    const liveNotes = async () => {
      const notes = new Map<string, boolean>();
      for (let since = 0, more = true; more; ) {
        const { delta } = await sync(songId, token, since);
        for (const { key, value } of delta.cells) if (value.type === "note") notes.set(key.entity_id, !value.value.deleted);
        since = delta.to_seq;
        more = delta.has_more;
      }
      return [...notes.values()].filter(Boolean).length;
    };
    const noteCount = 7_774 - 18;
    expect(await liveNotes()).toBe(noteCount);

    // One tombstone each for the track and the clip.
    const undoId = newId();
    const undo = await revert(songId, token, group_id, undoId);
    expect(undo).toMatchObject({ batch_id: undoId, applied_count: noteCount + 2, skipped_conflicts: 0, server_seq: 17 });
    for (let seq = 9; seq < 17; seq++) {
      const delta = await watcher.next("delta");
      expect(delta).toMatchObject({ from_seq: seq, to_seq: seq + 1 });
      expect(delta.cells.length).toBeLessThanOrEqual(L.MAX_WRITES_PER_BATCH);
    }
    expect(await liveNotes()).toBe(0);
    expect(await revert(songId, token, group_id, undoId), "a retry answers the same").toEqual(undo);
    expect((await history(songId, token)).map((e) => e.label)).toEqual(["Revert: Whole song", "Whole song"]);

    expect(await revert(songId, token, undoId)).toMatchObject({ applied_count: noteCount + 2, skipped_conflicts: 0 });
    expect(await liveNotes()).toBe(noteCount);
  }, 60_000);

  it("reverts all of it for the id of any batch, and keeps and counts what others changed later", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId);
    const bob = await httpActor(songId, "bob");
    const [track, other, group_id] = [newId(), newId(), newId()];
    await pushBatch(songId, token, actor.batch([...trackWrites(track), ...trackWrites(other)]));
    const change = (writes: CellWrite[]) => actor.batch(writes, { group_id });
    const pan = (value: number) => trackField(track, TrackField.Pan, { type: "finite_f32", value });
    await pushBatch(songId, token, change([gain(track, -1), pan(-1), gain(other, -1)]));
    await pushBatch(songId, bob.token, new Actor(bob.actor.id, Date.now() + 1_000).batch([gain(other, -9)]));
    const last = change([gain(track, -2), pan(-0.5)]);
    await pushBatch(songId, token, last);

    const entries = await history(songId, token);
    expect(entries.map((e) => [e.server_seq, e.batch_count])).toEqual([[5, 2], [4, undefined], [2, undefined]]);
    // Paging between its batches does not list the group a second time.
    expect((await history(songId, token, "limit=100&before_seq=5")).map((e) => e.server_seq)).toEqual([4, 2]);

    expect(await revert(songId, token, last.batch_id)).toMatchObject({ applied_count: 2, skipped_conflicts: 1 });
    const { cells } = (await sync(songId, token)).delta;
    const value = (entity: string, field: number) =>
      cells.find(({ key }) => key.entity_id === entity && key.field_id === field)!.value;
    expect(value(track, TrackField.GainDb)).toEqual({ type: "finite_f32", value: 0 });
    expect(value(track, TrackField.Pan)).toEqual({ type: "finite_f32", value: 0 });
    expect(value(other, TrackField.GainDb)).toEqual({ type: "finite_f32", value: -9 });
  });

  it("goes back only to what someone else wrote between two batches of the group", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId);
    const [track, group_id] = [newId(), newId()];
    await pushBatch(songId, token, actor.batch(trackWrites(track)));
    const bob = new Actor((await httpActor(songId, "bob")).actor.id);
    const at = (wall_ms: number) => ({ wall_ms, counter: 0, actor_id: actor.id });
    const now = Date.now();
    await pushBatch(songId, token, actor.batch([gain(track, -1)], { group_id, hlc: at(now + 1_000) }));
    const between = bob.batch([gain(track, -5)], { hlc: { wall_ms: now + 2_000, counter: 0, actor_id: bob.id } });
    await pushBatch(songId, await human(songId, "editor", "bob"), between);
    await pushBatch(songId, token, actor.batch([gain(track, -2)], { group_id, hlc: at(now + 3_000) }));
    expect(await revert(songId, token, group_id)).toMatchObject({ applied_count: 1, skipped_conflicts: 0 });
    const { cells } = (await sync(songId, token, 5)).delta;
    expect(cells.map((c) => c.value)).toEqual([{ type: "finite_f32", value: -5 }]);
  });

  it("has one author and at most 32 batches", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId);
    const bob = await httpActor(songId, "bob");
    const group_id = newId();
    const add = () => actor.batch(trackWrites(newId()), { group_id });
    const first = add();
    await pushBatch(songId, token, first);
    const intruder = await postBatch(songId, bob.token, bob.actor.batch(trackWrites(newId()), { group_id }));
    expect([intruder.status, await intruder.json()]).toMatchObject([422, { code: "invalid_batch" }]);
    for (let i = 1; i < L.MAX_BATCHES_PER_GROUP; i++) await pushBatch(songId, token, add());
    const tooMany = await postBatch(songId, token, add());
    expect([tooMany.status, await tooMany.json()]).toMatchObject([422, { code: "limit_exceeded" }]);
    expect(await pushBatch(songId, token, first), "a retry still gets its ack").toMatchObject({ server_seq: 2 });
    const bad = await postBatch(songId, token, { ...add(), group_id: "nope" });
    expect(bad.status).toBe(422);
  });

  it("is pruned as a whole", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId);
    const [track, group_id] = [newId(), newId()];
    const grouped = () => pushBatch(songId, token, actor.batch([gain(track, 1)], { group_id }));
    /** Fills the history straight in the database, up to the last batch, which prunes. */
    const single = async (n: number) => {
      await runInDurableObject(stubFor(songId), (_do, { storage }) => {
        for (let i = 1; i < n; i++) {
          storage.sql.exec("UPDATE song_state SET server_seq = server_seq + 1");
          storage.sql.exec(
            `INSERT INTO batch_history SELECT (SELECT server_seq FROM song_state), randomblob(16), actor_id, requested_by_actor_id,
               actor_kind, label, hlc_wall_ms, hlc_counter, 1, 0, created_at_ms, '[]' FROM batch_history LIMIT 1`,
          );
        }
      });
      await pushBatch(songId, token, actor.batch([gain(track, n % 10)]));
    };
    await pushBatch(songId, token, actor.batch(trackWrites(track)));
    await grouped();
    await single(300);
    await grouped();
    await single(498);
    // Its first batch is far older than the newest 500, but its second is one of them.
    expect(await counts(songId)).toEqual({ batches: 501, members: 2 });
    await single(3);
    expect(await counts(songId)).toEqual({ batches: 500, members: 0 });
    const gone = await api(songId, token, "POST", `batches/${group_id}/revert`, { new_batch_id: newId() });
    expect(gone.status).toBe(404);
  });

  it("opens a song from before groups, with its history and undo", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId);
    const track = newId();
    await pushBatch(songId, token, actor.batch(trackWrites(track)));
    const edit = actor.batch([gain(track, -6)], { label: "Old edit" });
    await pushBatch(songId, token, edit);
    const before = { sync: (await sync(songId, token)).delta, history: await history(songId, token) };

    // Exactly the tables that production had before this change.
    await runInDurableObject(stubFor(songId), (_do, { storage }) => {
      storage.sql.exec("DROP TABLE batch_groups");
      const columns = storage.sql.exec<{ name: string }>("PRAGMA table_info(batch_history)").toArray();
      expect(columns.map(({ name }) => name).join()).toBe(
        "server_seq,batch_id,actor_id,requested_by_actor_id,actor_kind,label,hlc_wall_ms,hlc_counter,applied_count,skipped_conflicts,created_at_ms,undo_payload_json",
      );
    });
    // Twice: the second time there is nothing left to do.
    for (let i = 0; i < 2; i++) {
      await evictDurableObject(stubFor(songId));
      expect((await sync(songId, token)).delta).toEqual(before.sync);
      expect(await history(songId, token)).toEqual(before.history);
    }
    const group_id = newId();
    for (const db of [-1, -2]) await pushBatch(songId, token, actor.batch([gain(track, db)], { group_id }));
    expect(await revert(songId, token, group_id)).toMatchObject({ applied_count: 1 });
    // The undo of the group is a newer edit of that cell, so the old one has nothing left to undo.
    expect(await revert(songId, token, edit.batch_id)).toMatchObject({ applied_count: 0, skipped_conflicts: 1 });
    expect((await history(songId, token)).at(-1)).toEqual(before.history.at(-1));
  });
});

describe("warnings", () => {
  it("come with the ack over HTTP and WebSocket, also for a retry, and the batch still applies", async () => {
    const songId = newSongId();
    const { token, actor } = await httpActor(songId);
    const batch = actor.batch([param(newId(), 1, 5), noteWrite({ clip_id: newId() })]);
    const ack = await pushBatch(songId, token, batch);
    expect(ack.applied_count).toBe(2);
    expect(ack.warnings.map((w) => w.code)).toEqual(["missing_parent", "missing_parent"]);
    expect(await pushBatch(songId, token, batch)).toEqual(ack);

    const socket = await connect(songId, token);
    await socket.hello();
    const tempo = (field_id: number, value: CellWrite[1]): CellWrite => [
      { table: TableId.TempoEvent, entity_id: tempoId, field_id },
      value,
    ];
    const tempoId = newId();
    const second = [
      tempo(0, { type: "u64", value: 0 }),
      tempo(1, { type: "u32", value: 92_000 }),
      tempo(2, { type: "bool", value: false }),
    ];
    const { warnings } = await socket.apply(socket.actor.batch(second));
    expect(warnings).toMatchObject([{ code: "duplicate_tempo_tick", path: `tempo_events/${tempoId}` }]);
    expect(warnings[0]!.message).toMatch(/^tick 0 already has tempo event .* with 120 BPM$/);
  });
});
