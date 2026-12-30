// @vitest-environment node
/** MIDI files through the shipped WASM: the fixtures are those of `crates/daw-cli/tests/midi.rs`. */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import {
  NIL_ENTITY_ID,
  SongMetaField,
  TableId,
  TempoEventField,
  TrackField,
  TrackKindTag,
  type CellWriteDto,
  type DeltaDto,
  type MidiClipDto,
  type Role,
} from "../contracts";
import { midiFile, soloClipSong } from "../audio/export/clipExport";
import { DawController } from "./dawStore";
import { generateUuidV7 } from "./id";
import { MockAudioEngine, MockSyncClient } from "./mocks";
import { DRUMS_URI, SYNTH_URI, instrumentUri } from "./notes";
import { bootHarness, TEST_SESSION } from "./testHarness";
import { orderedTracks } from "./tracks";
import { WasmCrdtEngine } from "./wasmCrdtEngine";
import { cellWrite } from "./writes";

const read = (path: string) => readFileSync(new URL(path, import.meta.url));
const wasm = read("../wasm/daw_client/daw_client_bg.wasm");
const file = (bytes: Uint8Array, name: string) => new File([new Uint8Array(bytes)], name);
const TUNE = file(read("../../../fixtures/midi/format1_480ppq.mid"), "Tune.mid");
const JAM = file(read("../../../fixtures/midi/format0_96ppq.mid"), "jam.MIDI");

/** Its hash is right, unlike those of the mock. */
const { assets: [ASSET] } = (
  JSON.parse(read("../../../fixtures/golden/audio_quantize_v1.json").toString()) as { delta: DeltaDto }
).delta;

const ACTOR = "01940000-0000-4000-8000-0000000000aa";

/** A new song: a Master track, and 120 BPM at the start. */
function seed(): CellWriteDto[] {
  const [master, tempo] = [generateUuidV7(), generateUuidV7()];
  return [
    cellWrite(TableId.SongMeta, NIL_ENTITY_ID, SongMetaField.Title, { type: "str", value: "Song" }),
    cellWrite(TableId.SongMeta, NIL_ENTITY_ID, SongMetaField.SampleRateHz, { type: "u32", value: 48_000 }),
    cellWrite(TableId.SongMeta, NIL_ENTITY_ID, SongMetaField.Ppq, { type: "u32", value: 960 }),
    cellWrite(TableId.SongMeta, NIL_ENTITY_ID, SongMetaField.TimeSigNum, { type: "u8", value: 4 }),
    cellWrite(TableId.SongMeta, NIL_ENTITY_ID, SongMetaField.TimeSigDen, { type: "u8", value: 4 }),
    cellWrite(TableId.SongMeta, NIL_ENTITY_ID, SongMetaField.MasterTrackId, { type: "entity_id", value: master }),
    cellWrite(TableId.Track, master, TrackField.Name, { type: "str", value: "Master" }),
    cellWrite(TableId.Track, master, TrackField.Kind, { type: "enum_tag", value: TrackKindTag.Master }),
    cellWrite(TableId.Track, master, TrackField.Rank, { type: "rank", value: "z" }),
    cellWrite(TableId.Track, master, TrackField.Deleted, { type: "bool", value: false }),
    cellWrite(TableId.TempoEvent, tempo, TempoEventField.Tick, { type: "u64", value: 0 }),
    cellWrite(TableId.TempoEvent, tempo, TempoEventField.BpmMilli, { type: "u32", value: 120_000 }),
    cellWrite(TableId.TempoEvent, tempo, TempoEventField.Deleted, { type: "bool", value: false }),
  ];
}

async function boot(opts: { role?: Role; shouldRejectBatch?: boolean } = {}) {
  const crdt = await WasmCrdtEngine.load(wasm);
  const hlc = { wall_ms: 1, counter: 0, actor_id: ACTOR };
  const cells = seed().map(([key, value]) => ({ key, value, hlc }));
  crdt.mergeDelta({ from_seq: 0, to_seq: 1, has_more: false, assets: [], cells });
  const sync = new MockSyncClient({ crdt, ...opts });
  const audio = new MockAudioEngine();
  audio.importAudioFile = async () => ASSET;
  const controller = new DawController({ audio, crdt, sync, isCrossOriginIsolated: () => true });
  await controller.boot(TEST_SESSION);
  const song = () => controller.getSnapshot().song;
  const clips = () => Object.values(song().clips).filter((c): c is MidiClipDto => !c.deleted && c.kind === "midi");
  const notesOf = (clipId: string) =>
    Object.values(song().notes)
      .filter((n) => !n.deleted && n.clip_id === clipId)
      .map((n) => [n.start_tick, n.length_ticks, n.pitch, n.velocity])
      .sort((a, b) => a[0] - b[0] || a[2] - b[2]);
  return { crdt, sync, controller, song, clips, notesOf };
}

type Booted = Awaited<ReturnType<typeof boot>>;

describe("MIDI files", () => {
  let app: Booted;
  beforeEach(async () => {
    app = await boot();
  });

  it("makes a track for each part of a file, with its tempo, in one undo step", async () => {
    const { controller, sync, song, clips, notesOf } = app;
    await controller.importFiles([TUNE], null, 0);
    expect(sync.appliedBatches).toHaveLength(1);
    expect(sync.appliedBatches[0].label).toBe("Import Tune");
    const tracks = orderedTracks(song()).filter((t) => t.kind !== "master");
    expect(tracks.map((t) => [t.name, instrumentUri(song(), t.id)])).toEqual([["Bass", SYNTH_URI], ["Tune 2", DRUMS_URI]]);
    const [bass] = clips().filter((c) => c.name === "Bass");
    expect(notesOf(bass.id)).toEqual([[0, 960, 40, 80], [960, 960, 43, 81]]);
    expect(Object.values(song().tempo_events).map((e) => [e.tick, e.bpm_milli])).toEqual([[0, 90_000]]);
    expect([song().meta.time_sig_num, song().meta.time_sig_den]).toEqual([3, 4]);
    expect(controller.getSnapshot().selectedClipIds).toEqual(new Set(clips().map((c) => c.id)));
    expect(controller.getSnapshot().notice).toEqual({
      level: "info",
      text: "Imported 2 MIDI clips · tempo set · controllers skipped",
    });

    await controller.undo();
    expect(clips()).toEqual([]);
    expect(orderedTracks(song()).filter((t) => t.kind !== "master")).toEqual([]);
    expect(Object.values(song().tempo_events).map((e) => e.bpm_milli)).toEqual([120_000]);
    expect(song().meta.time_sig_num).toBe(4);
  });

  it("puts one part on the instrument track it is dropped on, and gives it back as it was", async () => {
    const { controller, crdt, clips, notesOf } = app;
    await controller.addTrack("synth");
    const trackId = controller.getSnapshot().selectedTrackId!;
    await controller.importFiles([TUNE], null, 0);
    const bass = clips().find((c) => c.name === "Bass")!;
    const exported = midiFile(controller, { type: "clip", value: bass.id });
    expect(exported.filename).toBe("bass.mid");
    const copy = file(new Uint8Array(await exported.blob.arrayBuffer()), "copy.mid");

    await controller.importFiles([copy], trackId, crdt.tickToSample(3_840));
    const [again] = clips().filter((c) => c.track_id === trackId);
    expect(again).toMatchObject({ name: "Bass", start: { type: "ticks", value: 3_840 }, length_ticks: 1_920 });
    expect(notesOf(again.id)).toEqual(notesOf(bass.id));
    // The song was not empty, so its tempo stayed.
    expect(controller.getSnapshot().notice?.text).toBe("Imported 1 MIDI clip");
  });

  it("imports audio and MIDI dropped together, with the audio in time", async () => {
    const { controller, crdt, song, clips } = app;
    // Bar 3 at 120 BPM, which is later at the 90 BPM of the file.
    const at = crdt.tickToSample(7_680);
    await controller.importFiles([file(new Uint8Array(1), "a.wav"), TUNE, JAM, file(new Uint8Array(1), "b.wav")], null, at);
    expect(clips().map((c) => c.name).sort()).toEqual(["Bass", "Jam ch 1", "Jam drums", "Tune 2"]);
    const audio = Object.values(song().clips).filter((c) => c.kind === "audio");
    expect(audio.map((c) => c.name).sort()).toEqual(["a", "b"]);
    expect(new Set(audio.map((c) => c.track_id)).size).toBe(2);
    expect(crdt.tickToSample(7_680)).toBeGreaterThan(at);
    for (const c of audio) expect(c.start).toEqual({ type: "samples", value: crdt.tickToSample(7_680) });
    expect(controller.getSnapshot().notice?.text).toBe("Imported 4 files");
  });

  it("sends a big file as one group, tracks and clips before notes", async () => {
    const { controller, sync, clips, notesOf } = app;
    const content = [0, 0x90, 60, 1, ...Array.from({ length: 2_499 }, () => [1, 60, 1]).flat(), 0, 0xff, 0x2f, 0];
    const size = [0, 0, content.length >> 8, content.length & 0xff];
    const header = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 3, 0xc0, 0x4d, 0x54, 0x72, 0x6b];
    await controller.importFiles([file(new Uint8Array([...header, ...size, ...content]), "big.mid")], null, 0);
    expect(sync.appliedBatches.map((b) => b.writes.length)).toEqual([1_024, 1_024, 475]);
    expect(new Set(sync.appliedBatches.map((b) => b.group_id)).size).toBe(1);
    expect(sync.appliedBatches[0].group_id).toBeDefined();
    expect(notesOf(clips()[0].id)).toHaveLength(2_500);
    expect(controller.getSnapshot().notice?.text).toBe("Imported 1 MIDI clip · 3 undo steps");
  });

  it("says what is wrong with a file, and changes nothing", async () => {
    const { controller, sync } = app;
    const cut = file(read("../../../fixtures/midi/format1_480ppq.mid").subarray(0, 60), "cut.mid");
    await controller.importFiles([cut], null, 0);
    expect(controller.getSnapshot().notice).toEqual({
      level: "error",
      text: "Import failed — Damaged MIDI file: it is cut short",
    });
    await controller.importFiles([file(new Uint8Array(4 * 1024 * 1024 + 1), "big.mid")], null, 0);
    expect(controller.getSnapshot().notice?.text).toBe("Import failed — MIDI file is over 4 MB");
    expect(sync.appliedBatches).toEqual([]);
    await controller.importFiles([cut, JAM], null, 0);
    expect(controller.getSnapshot().notice?.text).toMatch(/^1 of 2 files failed — Damaged/);
    expect(sync.appliedBatches).toHaveLength(1);
    expect(() => midiFile(controller, { type: "clip", value: ACTOR })).toThrow("No notes to export there");
  });

  it("reports a refused import, and lets viewers export only", async () => {
    const refused = await boot({ shouldRejectBatch: true });
    await refused.controller.importFiles([JAM], null, 0);
    expect(refused.controller.getSnapshot().notice?.text).toBe("Import failed — edit rejected");

    const viewer = await boot({ role: "viewer" });
    await viewer.controller.importFiles([JAM, file(new Uint8Array(1), "a.wav")], null, 0);
    expect(viewer.sync.appliedBatches).toEqual([]);
    expect(viewer.clips()).toEqual([]);
  });
});

describe("the audio of one clip", () => {
  it("is rendered without the track around it", async () => {
    const { controller } = await bootHarness();
    const { song } = controller.getSnapshot();
    const clip = Object.values(song.clips).find((c) => c.kind === "audio" && !c.deleted)!;
    if (clip.kind !== "audio") throw new Error("no audio clip");
    const solo = soloClipSong(song, { ...clip, mute: true });
    expect(Object.values(solo.song.clips)).toEqual([{ ...clip, mute: false, start: { type: "samples", value: 0 } }]);
    expect(Object.keys(solo.song.tracks).sort()).toEqual([song.meta.master_track_id, clip.track_id].sort());
    expect(solo.song.tracks[clip.track_id]).toMatchObject({ pan: 0, mute: false, solo: false });
    expect(solo.song.tracks[clip.track_id].gain_db).toBeCloseTo(3.0103, 4);
    expect([solo.song.plugins, solo.song.automation_points, solo.song.routes]).toEqual([{}, {}, {}]);
  });
});
