import { describe, expect, it } from "vitest";
import { MAX_WRITES_PER_BATCH, TableId, createTelemetryView, type ClipDto, type NoteDto } from "../contracts";
import { notesByClip } from "./clips";
import { createDemoSongState } from "./demoSong";
import { bootHarness } from "./testHarness";
import { TempoMap } from "./tempoMap";

type Harness = Awaited<ReturnType<typeof bootHarness>>;

const clipsOn = (h: Harness, track: string): ClipDto[] =>
  Object.values(h.crdt.getSongState().clips)
    .filter((c) => !c.deleted && c.track_id === h.track(track).id)
    .sort((a, b) => (a.id < b.id ? -1 : 1));

/** Records `count` takes of the same two seconds, on a new and empty track. */
async function withTakes(count: number): Promise<Harness & { trackName: string }> {
  const h = await bootHarness();
  await h.controller.addTrack("audio");
  const trackId = h.controller.getSnapshot().selectedTrackId!;
  const [asset] = Object.values(h.crdt.getSongState().audio_assets);
  for (let i = 0; i < count; i += 1) {
    await h.controller.handleRecordingFinalized({
      status: "ok",
      trackId,
      asset,
      clipStartSample: 0,
      assetOffsetSamples: 0,
      lengthSamples: 96_000,
      overrunCount: 0,
    } as never);
  }
  return { ...h, trackName: h.crdt.getSongState().tracks[trackId].name };
}

describe("takes", () => {
  it("numbers them, and leaves the last one audible", async () => {
    const h = await withTakes(3);
    const takes = clipsOn(h, h.trackName);
    expect(takes.map((c) => [c.name, c.mute])).toEqual([
      ["Take 1", true],
      ["Take 2", true],
      ["Take 3", false],
    ]);
    expect(h.controller.takesOf(takes[1].id)).toMatchObject({ number: 2 });
  });

  it("swaps the audible take in one undoable step", async () => {
    const h = await withTakes(3);
    const [first] = clipsOn(h, h.trackName);
    await h.controller.chooseTake(first.id);
    expect(clipsOn(h, h.trackName).map((c) => c.mute)).toEqual([false, true, true]);
    await h.controller.undo();
    expect(clipsOn(h, h.trackName).map((c) => c.mute)).toEqual([true, true, false]);
  });

  it("cycles from the last take back to the first", async () => {
    const h = await withTakes(2);
    const [first, second] = clipsOn(h, h.trackName);
    h.controller.selectClip(second.id);
    await h.controller.cycleTake();
    expect(clipsOn(h, h.trackName).map((c) => c.mute)).toEqual([false, true]);
    expect([...h.controller.getSnapshot().selectedClipIds]).toEqual([first.id]);
  });

  it("splits every take, so that each part has its own choice", async () => {
    const h = await withTakes(2);
    const [first, second] = clipsOn(h, h.trackName);
    h.controller.selectClip(second.id);
    h.controller.onTelemetrySample({ ...createTelemetryView(), transportSample: 48_000 });
    await h.controller.splitSelectedClipAtPlayhead();
    const parts = clipsOn(h, h.trackName);
    expect(parts).toHaveLength(4);
    const right = parts.find((c) => c.name === first.name && c.id !== first.id)!;
    await h.controller.chooseTake(right.id);
    const audible = clipsOn(h, h.trackName).filter((c) => !c.mute);
    expect(audible.map((c) => [c.name, h.controller.clipStartSample(c)]).sort()).toEqual([
      ["Take 1", 48_000],
      ["Take 2", 0],
    ]);
  });

  it("does not call neighbours with a short overlap takes", async () => {
    const h = await withTakes(2);
    const [, second] = clipsOn(h, h.trackName);
    await h.controller.moveClips([
      { clipId: second.id, trackId: second.track_id, start: { type: "samples", value: 90_000 } },
    ]);
    expect(h.controller.takesOf(second.id)).toBeNull();
  });
});

describe("clips with notes", () => {
  /** One bar of quarter notes on a MIDI track. */
  async function withNotes(): Promise<Harness> {
    const song = createDemoSongState();
    const track = Object.values(song.tracks).find((t) => t.name === "Guitar")!;
    track.kind = "midi";
    const base = { track_id: track.id, start: { type: "ticks", value: 960 }, mute: false, deleted: false } as const;
    song.clips = { m1: { ...base, id: "m1", name: "Riff", kind: "midi", length_ticks: 3_840, offset_ticks: 0 } };
    for (let i = 0; i < 4; i += 1) {
      const note = { clip_id: "m1", start_tick: i * 960, length_ticks: 480, pitch: 60 + i, velocity: 100, deleted: false };
      song.notes[`n${i}`] = { id: `n${i}`, ...note };
    }
    return bootHarness({ song });
  }
  const pitches = (h: Harness, clip: ClipDto) =>
    [...(notesByClip(h.crdt.getSongState()).get(clip.id) ?? [])]
      .sort((a: NoteDto, b: NoteDto) => a.start_tick - b.start_tick)
      .map((n) => n.pitch);
  const riffs = (h: Harness) =>
    clipsOn(h, "Guitar").sort((a, b) => h.controller.clipStartSample(a) - h.controller.clipStartSample(b));

  it("duplicates the notes with the clip, and undoes both", async () => {
    const h = await withNotes();
    h.controller.selectClip("m1");
    await h.controller.duplicateSelectedClips();
    const [, copy] = riffs(h);
    expect(copy).toMatchObject({ kind: "midi", start: { type: "ticks", value: 4_800 }, length_ticks: 3_840 });
    expect(pitches(h, copy)).toEqual([60, 61, 62, 63]);
    await h.controller.undo();
    expect(riffs(h)).toHaveLength(1);
    expect(Object.values(h.crdt.getSongState().notes).filter((n) => !n.deleted)).toHaveLength(4);
  });

  it("splits where the playhead was just put, whatever the audio thread still reports", async () => {
    const h = await withNotes();
    h.controller.selectClip("m1");
    const at = h.crdt.tickToSample(960 + 1_920);
    h.controller.seekToSample(h.crdt.tickToSample(960 + 960));
    h.controller.seekToSample(at);
    h.controller.onTelemetrySample({ ...createTelemetryView(), transportSample: 0 });
    await h.controller.splitSelectedClipAtPlayhead();
    expect(riffs(h).map((c) => c.kind === "midi" && c.length_ticks)).toEqual([1_920, 1_920]);
  });

  it("splits into two clips that play the same notes as before", async () => {
    const h = await withNotes();
    h.controller.selectClip("m1");
    const at = h.crdt.tickToSample(960 + 1_920);
    h.controller.onTelemetrySample({ ...createTelemetryView(), transportSample: at });
    expect(h.controller.canSplitSelectedClip()).toBe(true);
    await h.controller.splitSelectedClipAtPlayhead();
    const [left, right] = riffs(h);
    expect(left).toMatchObject({ length_ticks: 1_920, offset_ticks: 0 });
    expect(right).toMatchObject({ start: { type: "ticks", value: 2_880 }, length_ticks: 1_920, offset_ticks: 1_920 });
    expect(pitches(h, right)).toEqual([62, 63]);
  });

  it("never spreads a new clip over two batches", async () => {
    const h = await bootHarness();
    const [clip] = Object.values(h.crdt.getSongState().clips);
    const song = createDemoSongState();
    for (let i = 0; i < 100; i += 1) song.clips[`c${i}`] = { ...clip, id: `c${i}` };
    const many = await bootHarness({ song });
    many.controller.selectClips(Object.keys(song.clips));
    await many.controller.duplicateSelectedClips();
    expect(many.sync.appliedBatches.length).toBeGreaterThan(1);
    const seen = new Set<string>();
    for (const batch of many.sync.appliedBatches) {
      expect(batch.writes.length).toBeLessThanOrEqual(MAX_WRITES_PER_BATCH);
      const ids = new Set(batch.writes.filter(([k]) => k.table === TableId.Clip).map(([k]) => k.entity_id));
      for (const id of ids) {
        expect(seen.has(id)).toBe(false);
        seen.add(id);
      }
    }
  });
});

describe("tempo and time signature", () => {
  const bpm = (h: Harness) =>
    TempoMap.fromEvents(Object.values(h.crdt.getSongState().tempo_events)).getBpmMilliAtTick(0);

  it("sets the tempo, keeps the loop on its bars, and undoes", async () => {
    const h = await bootHarness();
    const before = bpm(h);
    h.controller.setLoopRange(h.crdt.tickToSample(3_840), h.crdt.tickToSample(7_680), true);
    await h.controller.setTempo(90_000);
    expect(bpm(h)).toBe(90_000);
    const { loopStartSample, loopEndSample, loopEnabled } = h.controller.getSnapshot();
    expect([loopStartSample, loopEndSample, loopEnabled]).toEqual([128_000, 256_000, true]);
    await h.controller.undo();
    expect(bpm(h)).toBe(before);
  });

  it("clamps the tempo and ignores nonsense", async () => {
    const h = await bootHarness();
    await h.controller.setTempo(9_000_000);
    expect(bpm(h)).toBe(400_000);
    await h.controller.setTempo(Number.NaN);
    expect(bpm(h)).toBe(400_000);
  });

  it("sets the time signature and refuses an invalid one", async () => {
    const h = await bootHarness();
    await h.controller.setTimeSignature(7, 8);
    await h.controller.setTimeSignature(4, 3);
    await h.controller.setTimeSignature(33, 4);
    expect(h.crdt.getSongState().meta).toMatchObject({ time_sig_num: 7, time_sig_den: 8 });
  });
});

describe("renaming and duplicating", () => {
  it("trims names, and ignores empty ones", async () => {
    const h = await bootHarness();
    const { id } = h.track("Guitar");
    await h.controller.renameTrack(id, "  Lead  ");
    await h.controller.renameTrack(id, "   ");
    expect(h.crdt.getSongState().tracks[id].name).toBe("Lead");
    await h.controller.renameSong("Night Bus");
    expect(h.crdt.getSongState().meta.title).toBe("Night Bus");
  });

  it("puts a duplicate right after the original", async () => {
    const h = await withTakes(1);
    const [clip] = clipsOn(h, h.trackName);
    h.controller.selectClip(clip.id);
    await h.controller.duplicateSelectedClips();
    expect(clipsOn(h, h.trackName).map((c) => h.controller.clipStartSample(c))).toEqual([0, 96_000]);
  });

  it("refuses everything for a viewer", async () => {
    const h = await bootHarness({ sync: { role: "viewer" } });
    const before = JSON.stringify(h.crdt.getSongState());
    await h.controller.renameSong("x");
    await h.controller.setTempo(99_000);
    await h.controller.setTimeSignature(3, 4);
    expect(JSON.stringify(h.crdt.getSongState())).toBe(before);
  });
});
