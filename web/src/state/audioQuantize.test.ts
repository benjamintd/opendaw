import { describe, expect, it } from "vitest";
import { MAX_WRITES_PER_BATCH, type AudioClipDto } from "../contracts";
import { createDemoSongState } from "./demoSong";
import { bootHarness, type HarnessOptions } from "./testHarness";

const settle = () => new Promise((resolve) => setTimeout(resolve));

async function setup(opts?: HarnessOptions) {
  const h = await bootHarness(opts);
  const { controller } = h;
  const clips = () => Object.values(h.crdt.getSongState().clips).filter((c) => !c.deleted) as AudioClipDto[];
  const drums = clips().find((c) => c.name === "Kit Loop A")!;
  const batches = h.sync.appliedBatches.length;
  return {
    ...h,
    drums,
    slices: () => clips().filter((c) => c.name.startsWith("Kit Loop A #")),
    newBatches: () => h.sync.appliedBatches.slice(batches),
    preview: () => controller.getSnapshot().audioQuantize,
    open: async () => {
      controller.selectClip(drums.id);
      controller.quantize();
      await settle();
    },
  };
}

function longSong() {
  const song = createDemoSongState();
  const clip = Object.values(song.clips).find((c) => c.name === "Kit Loop A") as AudioClipDto;
  clip.length_samples = 4_800_000;
  song.audio_assets[clip.asset_hash].total_samples = 4_800_000;
  return song;
}

describe("audio quantize", () => {
  it("previews, then replaces the clip with slices in one undo step", async () => {
    const t = await setup();
    await t.open();
    expect(t.preview()).toMatchObject({ percent: 100, problem: null, thresholdPct: 15, strengthPct: 100, swingPct: 50 });
    expect(t.preview()!.onsets).toHaveLength(16);
    expect(t.preview()!.cuts.size).toBe(16);
    expect(t.newBatches()).toEqual([]);

    await t.controller.audioQuantizer.apply();
    expect(t.preview()).toBeNull();
    expect(t.audio.openAnalyses).toBe(0);
    expect(t.newBatches().map((b) => b.label)).toEqual(["Quantize audio"]);
    expect(t.crdt.getSongState().clips[t.drums.id].deleted).toBe(true);
    expect(t.slices()).toHaveLength(16);
    for (const slice of t.slices()) {
      expect(slice.start.type).toBe("ticks");
      expect(slice.start.value % 240).toBe(0);
      expect(slice).toMatchObject({ track_id: t.drums.track_id, asset_hash: t.drums.asset_hash, gain_db: 0, mute: false });
    }
    expect(t.controller.getSnapshot().selectedClipIds).toEqual(new Set(t.slices().map((c) => c.id)));

    await t.controller.undo();
    expect(t.slices()).toEqual([]);
    expect(t.crdt.getSongState().clips[t.drums.id].deleted).toBe(false);
  });

  it("follows the settings, the snap grid and the clip without reading the audio again", async () => {
    const t = await setup();
    let analyses = 0;
    const { analyzeOnsets } = t.audio;
    t.audio.analyzeOnsets = (...args) => {
      analyses += 1;
      return analyzeOnsets.apply(t.audio, args);
    };
    await t.open();
    t.controller.audioQuantizer.set({ thresholdPct: 60 });
    await settle();
    expect(t.preview()!.onsets).toHaveLength(8);
    t.controller.setSnapGrid("1bar");
    expect(t.preview()!.cuts.size).toBeLessThan(8);
    t.controller.setSnapGrid("1/16");
    await t.controller.moveClips([
      { clipId: t.drums.id, trackId: t.drums.track_id, start: { type: "ticks", value: 960 } },
    ]);
    t.controller.audioQuantizer.set({ swingPct: 200, crossfadeMs: 0 });
    expect(t.preview()).toMatchObject({ swingPct: 75, crossfadeMs: 0 });
    await t.controller.audioQuantizer.apply();
    expect(t.slices()[0].start).toEqual({ type: "ticks", value: 960 });
    expect(analyses).toBe(1);
  });

  it("applies the threshold that was just chosen", async () => {
    const t = await setup();
    await t.open();
    t.controller.audioQuantizer.set({ thresholdPct: 60 });
    await t.controller.audioQuantizer.apply();
    expect(t.slices()).toHaveLength(8);
  });

  it("changes nothing over 85 slices, and fits 85 in one batch", async () => {
    const t = await setup({ song: longSong() });
    await t.open();
    expect(t.preview()).toMatchObject({ problem: "Over 85 slices — raise threshold or split clip", cuts: new Set() });
    await t.controller.audioQuantizer.apply();
    expect(t.newBatches()).toEqual([]);
    expect(t.preview()).not.toBeNull();

    await t.controller.trimAudioClip(t.drums.id, "right", { lengthSamples: 85 * 94 * 256 });
    await settle();
    expect(t.preview()).toMatchObject({ problem: null });
    await t.controller.audioQuantizer.apply();
    expect(t.newBatches()).toHaveLength(2);
    expect(t.newBatches()[1].writes.length).toBeLessThanOrEqual(MAX_WRITES_PER_BATCH);
    expect(t.slices()).toHaveLength(85);
  });

  it("closes when the clip is deleted or deselected, and reads again when it is trimmed", async () => {
    const t = await setup();
    await t.open();
    t.controller.selectClip(null);
    expect(t.preview()).toBeNull();

    await t.open();
    await t.controller.trimAudioClip(t.drums.id, "right", { lengthSamples: 100_000 });
    await settle();
    expect(t.preview()!.onsets).toHaveLength(5);

    await t.controller.deleteSelectedClips();
    expect(t.preview()).toBeNull();
    expect(t.audio.openAnalyses).toBe(0);
  });

  it("says when a chunk is missing, and can try again", async () => {
    const t = await setup();
    t.audio.analysisError = "Missing audio chunk — retry";
    await t.open();
    expect(t.preview()).toMatchObject({ problem: "Missing audio chunk — retry", failed: true });
    await t.controller.audioQuantizer.apply();
    expect(t.newBatches()).toEqual([]);
    t.audio.analysisError = null;
    t.controller.audioQuantizer.retry();
    await settle();
    expect(t.preview()).toMatchObject({ problem: null, failed: false });
    expect(t.audio.openAnalyses).toBe(1);
  });

  it("does nothing for viewers, and asks for one clip", async () => {
    const viewer = await setup({ sync: { role: "viewer" } });
    await viewer.open();
    expect(viewer.preview()).toBeNull();

    const t = await setup();
    t.controller.selectClips(Object.keys(t.crdt.getSongState().clips));
    t.controller.quantize();
    expect(t.preview()).toBeNull();
    expect(t.controller.getSnapshot().notice?.text).toBe("Select one audio clip");
  });
});
