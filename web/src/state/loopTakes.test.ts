import { describe, expect, it, vi } from "vitest";
import { MAX_WRITES_PER_BATCH, PPQ, type ClipDto, type RecordingFinalizedEvent, type TakePlacement } from "../contracts";
import { createTelemetryView } from "../contracts/types";
import { LiveWaveform } from "../ui/liveWaveform";
import { createDemoSongState } from "./demoSong";
import { heardTick, layeredNotes, liveLoopNotes, notePasses, takeLoopAt, type TakeLoop } from "./loopTakes";
import { bootHarness } from "./testHarness";

const BAR = 4 * PPQ;
const BAR_SAMPLES = 96_000; // 120 BPM
const byId = (a: ClipDto, b: ClipDto) => (a.id < b.id ? -1 : 1);

describe("recording audio round the loop", () => {
  const asset = Object.values(createDemoSongState().audio_assets)[0];
  type Ready = Extract<RecordingFinalizedEvent, { status: "ready" }>;

  async function armed() {
    const h = await bootHarness();
    await h.controller.addTrack();
    const trackId = h.controller.getSnapshot().selectedTrackId!;
    const batches = () => h.sync.appliedBatches.length;
    const clips = () => Object.values(h.crdt.getSongState().clips).filter((c) => c.track_id === trackId && !c.deleted).sort(byId);
    const finish = (passes: TakePlacement[], over: Partial<Ready> = {}) =>
      h.audio.emitRecordingFinalized({
        status: "ready", asset, trackId, ...passes.at(-1)!, overrunCount: 0, ...(passes.length > 1 ? { passes } : {}), ...over,
      });
    return { ...h, trackId, batches, clips, finish };
  }
  /** `count` full passes over bars 2 and 3, and one that Stop cut off. */
  const passes = (count: number, trailing: number): TakePlacement[] =>
    Array.from({ length: count + 1 }, (_, i) => ({
      clipStartSample: BAR_SAMPLES,
      assetOffsetSamples: 480 + i * 2 * BAR_SAMPLES,
      lengthSamples: i < count ? 2 * BAR_SAMPLES : trailing,
    }));

  it("makes every pass a take of one asset, mutes all but the last, and undoes in one step", async () => {
    const h = await armed();
    h.finish([{ clipStartSample: 0, assetOffsetSamples: 0, lengthSamples: 2 * BAR_SAMPLES }]);
    const before = h.batches();
    h.finish(passes(3, BAR_SAMPLES));
    expect(h.batches()).toBe(before + 1);
    expect(h.clips().map((c) => [c.name, c.mute])).toEqual([
      ["Take 1", true], ["Take 2", true], ["Take 3", true], ["Take 4", true], ["Take 5", false],
    ]);
    const takes = h.clips().slice(1);
    expect(new Set(takes.map((c) => c.kind === "audio" && c.asset_hash))).toEqual(new Set([asset.hash]));
    expect(takes.map((c) => c.kind === "audio" && [c.asset_offset_samples, c.length_samples])).toEqual(
      passes(3, BAR_SAMPLES).map((p) => [p.assetOffsetSamples, p.lengthSamples]),
    );
    expect(h.controller.takesOf(takes[0].id)?.takes).toHaveLength(5);
    await h.controller.undo();
    expect(h.clips().map((c) => [c.name, c.mute])).toEqual([["Take 1", false]]);
  });

  it("leaves out a last pass shorter than a beat, but keeps one that long", async () => {
    const beat = BAR_SAMPLES / 4;
    const short = await armed();
    short.finish(passes(2, beat - 1));
    expect(short.clips().map((c) => c.mute)).toEqual([true, false]);
    const long = await armed();
    long.finish(passes(2, beat));
    expect(long.clips().map((c) => c.mute)).toEqual([true, true, false]);
    // A quarter of a loop is enough when the loop is shorter than four beats.
    const tiny = await armed();
    const loop = [0, 1, 2].map((i) => ({ clipStartSample: 0, assetOffsetSamples: i * beat, lengthSamples: i < 2 ? beat : beat / 4 }));
    tiny.finish(loop);
    expect(tiny.clips()).toHaveLength(3);
  });

  it("keeps the last takes that fit in one batch, and says so", async () => {
    const h = await armed();
    h.finish([{ clipStartSample: 0, assetOffsetSamples: 0, lengthSamples: 4 * BAR_SAMPLES }]);
    const before = h.batches();
    h.finish(passes(119, BAR_SAMPLES), { droppedPasses: 7 });
    expect(h.batches()).toBe(before + 1);
    expect(h.sync.appliedBatches.at(-1)!.writes.length).toBeLessThanOrEqual(MAX_WRITES_PER_BATCH);
    const takes = h.clips().slice(1);
    expect(takes).toHaveLength(85);
    expect(takes.at(-1)).toMatchObject({ mute: false, asset_offset_samples: 480 + 119 * 2 * BAR_SAMPLES });
    expect(h.controller.getSnapshot().notice?.text).toBe("Kept the last 85 takes");
  });

  it("starts with the loop when the playhead is before it, and is linear from its end on", async () => {
    const h = await armed();
    await h.controller.toggleArmTrack(h.trackId);
    h.controller.setLoopRange(2 * BAR_SAMPLES, 4 * BAR_SAMPLES, true);
    const start = async (playhead: number) => {
      h.controller.seekToSample(playhead);
      await h.controller.toggleRecord();
      const { punchInSample, takeLoop } = h.controller.getSnapshot();
      expect(h.audio.commands.at(-1)).toMatchObject({ kind: "start_record", punchInSample, countInSamples: BAR_SAMPLES });
      h.controller.stopRecording();
      h.controller.onTelemetrySample({ ...createTelemetryView(), captureState: 0 });
      return [punchInSample, takeLoop?.startTick, takeLoop?.endTick];
    };
    expect(await start(0)).toEqual([2 * BAR_SAMPLES, 2 * BAR, 4 * BAR]);
    expect(await start(3 * BAR_SAMPLES)).toEqual([3 * BAR_SAMPLES, 2 * BAR, 4 * BAR]);
    expect(await start(4 * BAR_SAMPLES)).toEqual([4 * BAR_SAMPLES, undefined, undefined]);
    h.controller.toggleLoop();
    expect(await start(0)).toEqual([0, undefined, undefined]);
  });
});

describe("notes round the loop", () => {
  const loop: TakeLoop = { startSample: BAR_SAMPLES, endSample: 2 * BAR_SAMPLES, startTick: BAR, endTick: 2 * BAR };
  const note = (startTick: number, lengthTicks: number, pitch = 60) => ({ startTick, lengthTicks, pitch, velocity: 90 });
  const take = (endTick: number) => ({ punchInTick: BAR + PPQ, endTick, beatTicks: PPQ });
  const shape = (passes: ReturnType<typeof notePasses>) =>
    passes.map((p) => [p.startTick, p.endTick, ...p.notes.map((n) => [n.startTick, n.lengthTicks])]);

  it("counts ticks on past the loop end", async () => {
    const { crdt } = await bootHarness();
    expect(heardTick(1.5 * BAR_SAMPLES, loop, crdt)).toBe(1.5 * BAR);
    expect(heardTick(2 * BAR_SAMPLES, loop, crdt)).toBe(2 * BAR);
    expect(heardTick(4.5 * BAR_SAMPLES, loop, crdt)).toBe(4.5 * BAR);
    expect(heardTick(4.5 * BAR_SAMPLES, null, crdt)).toBe(4.5 * BAR);
    const state = { loopEnabled: true, loopStartSample: BAR_SAMPLES, loopEndSample: 2 * BAR_SAMPLES };
    expect(takeLoopAt(state, 0, crdt)).toEqual(loop);
    expect(takeLoopAt(state, 2 * BAR_SAMPLES, crdt)).toBeNull();
    expect(takeLoopAt({ ...state, loopEnabled: false }, 0, crdt)).toBeNull();
  });

  it("cuts a held note at the wrap and plays it again, but not a stray end", () => {
    const held = [note(2 * BAR - 480, 480 + 960)];
    expect(shape(notePasses(held, loop, take(3 * BAR)))).toEqual([
      [BAR + PPQ, 2 * BAR, [2 * BAR - 480, 480]],
      [BAR, 2 * BAR, [BAR, 960]],
    ]);
    // Let go a bit late, and played a bit early.
    expect(shape(notePasses([note(2 * BAR - 480, 500)], loop, take(3 * BAR)))).toEqual([[BAR + PPQ, 2 * BAR, [2 * BAR - 480, 480]]]);
    expect(shape(notePasses([note(2 * BAR - 20, 120)], loop, take(3 * BAR)))).toEqual([[BAR, 2 * BAR, [BAR, 100]]]);
    expect(layeredNotes(held, loop).map((n) => [n.startTick, n.lengthTicks])).toEqual([[2 * BAR - 480, 480], [BAR, 960]]);
    // Held for more than a loop: one note, not three on top of each other.
    expect(layeredNotes([note(BAR + PPQ, 3 * BAR)], loop)).toEqual([note(BAR, BAR)]);
  });

  it("leaves out empty passes and a short last one, and rounds the last up to a beat", () => {
    const played = [note(BAR + PPQ, 100), note(3 * BAR + 10, 100), note(4 * BAR + 10, 100)];
    expect(shape(notePasses(played, loop, take(4 * BAR + 500)))).toEqual([
      [BAR + PPQ, 2 * BAR, [BAR + PPQ, 100]],
      [BAR, 2 * BAR, [BAR + 10, 100]],
    ]);
    expect(shape(notePasses(played, loop, take(4 * BAR + 1_000))).at(-1)).toEqual([BAR, BAR + 2 * PPQ, [BAR + 10, 100]]);
  });

  it("shows the current pass while recording, or all layers", () => {
    const played = [note(BAR + PPQ, 100), note(2 * BAR + 10, 100)];
    expect(liveLoopNotes(played, loop, 2 * BAR + 500, false)).toEqual([note(BAR + 10, 100)]);
    expect(liveLoopNotes(played, loop, 2 * BAR + 500, true)).toEqual([note(BAR + PPQ, 100), note(BAR + 10, 100)]);
  });

  async function recording(overdub: boolean) {
    const h = await bootHarness();
    await h.controller.addTrack("synth");
    const trackId = h.controller.getSnapshot().selectedTrackId!;
    let tick = 0;
    vi.spyOn(h.audio, "heardSampleAt").mockImplementation(() => h.crdt.tickToSample(tick));
    if (overdub) h.controller.toggleOverdub();
    h.controller.setLoopRange(BAR_SAMPLES, 2 * BAR_SAMPLES, true);
    const { noteInput } = h.controller;
    const record = async (notes: Array<[pitch: number, on: number, off: number]>, end: number) => {
      h.controller.seekToSample(BAR_SAMPLES);
      await h.controller.toggleRecord();
      const events = notes.flatMap(([pitch, on, off]) => [{ at: on, pitch, on: true }, { at: off, pitch, on: false }]);
      for (const e of events.sort((a, b) => a.at - b.at)) {
        tick = e.at;
        if (e.on) noteInput.noteOn(String(e.pitch), e.pitch, 90, 0);
        else noteInput.noteOff(String(e.pitch), 0);
      }
      tick = end;
      h.controller.stopRecording();
      await vi.waitFor(() => expect(h.controller.getSnapshot().recordingPhase).toBe("idle"));
    };
    const song = () => h.crdt.getSongState();
    const clips = () => Object.values(song().clips).filter((c) => c.track_id === trackId && !c.deleted).sort(byId);
    const notesOf = (clip: ClipDto) =>
      Object.values(song().notes)
        .filter((n) => !n.deleted && n.clip_id === clip.id)
        .map((n) => [n.pitch, n.start_tick, n.length_ticks])
        .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    return { ...h, record, clips, notesOf };
  }
  // 60 is held across the first wrap, 64 is played in the third pass.
  const played: Array<[number, number, number]> = [[60, 2 * BAR - 480, 2 * BAR + 960], [64, 3 * BAR + 240, 3 * BAR + 480]];

  it("commits a take per pass without overdub, as one undo step", async () => {
    const h = await recording(false);
    await h.record([[72, BAR, BAR + 100]], BAR + 960);
    const before = h.sync.appliedBatches.length;
    await h.record(played, 4 * BAR);
    expect(h.sync.appliedBatches).toHaveLength(before + 1);
    expect(h.clips().map((c) => [c.name, c.mute, h.notesOf(c)])).toEqual([
      ["Take 1", true, [[72, 0, 100]]],
      ["Take 2", true, [[60, BAR - 480, 480]]],
      ["Take 3", true, [[60, 0, 960]]],
      ["Take 4", false, [[64, 240, 240]]],
    ]);
    expect(h.controller.getSnapshot().selectedClipIds).toEqual(new Set([h.clips()[3].id]));
    await h.controller.undo();
    expect(h.clips().map((c) => [c.name, c.mute])).toEqual([["Take 1", false]]);
  });

  it("layers the passes into one clip over the loop with overdub, and adds to it next time", async () => {
    const h = await recording(true);
    await h.record(played, 4 * BAR);
    const layered = [[60, 0, 960], [60, BAR - 480, 480], [64, 240, 240]];
    expect(h.clips()).toHaveLength(1);
    expect(h.clips()[0]).toMatchObject({ start: { value: BAR }, length_ticks: BAR, mute: false });
    expect(h.notesOf(h.clips()[0])).toEqual(layered);
    await h.record([[67, 2 * BAR + 10, 2 * BAR + 300]], 3 * BAR);
    expect(h.notesOf(h.clips()[0])).toEqual([...layered, [67, 10, 290]]);
    await h.controller.undo();
    await h.controller.undo();
    expect(h.clips()).toEqual([]);
  });
});

describe("live waveform", () => {
  it("overwrites itself when the loop wraps, also to before the punch-in", () => {
    const live = new LiveWaveform();
    const append = (startSample: number, value: number, count: number) =>
      live.append({ sessionId: 1, startSample, samplesPerBin: 256, channels: 1, bins: new Int16Array(count * 2).fill(value) });
    append(1_024, 1, 4);
    append(0, 2, 2);
    expect([live.startSample, live.lengthSamples]).toEqual([0, 2_048]);
    append(512, 3, 3);
    expect([...live.peaks].filter((_, i) => i % 2 === 0)).toEqual([2, 2, 3, 3, 3, 1, 1, 1]);
  });
});
