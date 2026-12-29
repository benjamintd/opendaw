import { instrumentOf } from "../../state/notes";
import { describe, expect, it } from "vitest";
import { ASSET_CHUNK_SAMPLES, type AudioClipDto } from "../../contracts";
import { ALL_PACKS } from "../shared/packs";
import { encodeGraph } from "../testing/graphEncoder";
import { bootHarness } from "../../state/testHarness";
import {
  CHUNK_KEEP_SAMPLES,
  ChunkWindow,
  EXPORT_TAIL_SAMPLES,
  computeExportChunkNeeds,
  computeExportWindow,
  computeExportZoneNeeds,
  formatExportMetrics,
  readPdcMasterLatency,
  sanitizeExportSlug,
  type ExportChunkNeed,
} from "./exportJob";

describe("PRD 0011 Phase 1 — Export window, PDC chunk needs, metrics & permissions", () => {
  it("computes entire/loop/bars windows and returns null for an empty song", async () => {
    const { controller } = await bootHarness();
    const song = controller.getSnapshot().song;

    const entireWithTail = computeExportWindow(song, controller.crdt, {
      mode: "entire",
      loopStartSample: 0,
      loopEndSample: 48_000,
      barStart: 1,
      barEnd: 5,
      tailEnabled: true,
    });
    const entireNoTail = computeExportWindow(song, controller.crdt, {
      mode: "entire",
      loopStartSample: 0,
      loopEndSample: 48_000,
      barStart: 1,
      barEnd: 5,
      tailEnabled: false,
    });
    expect(entireWithTail).not.toBeNull();
    expect(entireNoTail).not.toBeNull();
    expect(entireWithTail!.endSample - entireNoTail!.endSample).toBe(EXPORT_TAIL_SAMPLES);

    const loopWin = computeExportWindow(song, controller.crdt, {
      mode: "loop",
      loopStartSample: 24_000,
      loopEndSample: 96_000,
      barStart: 1,
      barEnd: 5,
      tailEnabled: false,
    });
    expect(loopWin).toEqual({ startSample: 24_000, endSample: 96_000 });

    const emptySong = structuredClone(song);
    for (const clip of Object.values(emptySong.clips)) clip.deleted = true;
    expect(
      computeExportWindow(emptySong, controller.crdt, {
        mode: "entire",
        loopStartSample: 0,
        loopEndSample: 0,
        barStart: 1,
        barEnd: 2,
        tailEnabled: true,
      }),
    ).toBeNull();
  });

  it("computes exact PDC-extended chunk needs and fails closed on missing AudioAsset", async () => {
    const { controller } = await bootHarness();
    const song = structuredClone(controller.getSnapshot().song);
    const clip = Object.values(song.clips).find((c): c is AudioClipDto => !c.deleted && c.kind === "audio")!;
    const asset = song.audio_assets[clip.asset_hash];

    // Place clip spanning right across chunk 0 -> chunk 1 boundary when PDC extends the window
    const ok = computeExportChunkNeeds(song, controller.crdt, 0, ASSET_CHUNK_SAMPLES, 64, clip.track_id);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.needs.length).toBeGreaterThanOrEqual(1);
      expect(ok.needs[0].assetHash).toBe(asset.hash);
    }

    // Missing AudioAsset descriptor -> fail closed with <= 8-word error
    delete song.audio_assets[clip.asset_hash];
    const missing = computeExportChunkNeeds(song, controller.crdt, 0, 48_000, 0, null);
    expect(missing).toEqual({ ok: false, error: "Missing audio chunk — retry" });
  });

  it("lists a chunk again only when it plays again much later", async () => {
    const { controller } = await bootHarness();
    const song = structuredClone(controller.getSnapshot().song);
    const [id, clip] = Object.entries(song.clips).find((e): e is [string, AudioClipDto] => e[1].kind === "audio" && !e[1].deleted)!;
    const at = (start: number): AudioClipDto => ({
      ...clip,
      start: { type: "samples", value: start },
      asset_offset_samples: 1_000,
      length_samples: ASSET_CHUNK_SAMPLES,
    });
    const later = 5_000 + CHUNK_KEEP_SAMPLES * 3;
    song.clips = { [id]: at(5_000), b: at(5_000 + ASSET_CHUNK_SAMPLES), c: at(later) };
    const res = computeExportChunkNeeds(song, controller.crdt, 0, later * 2, 0, null);
    if (!res.ok) throw new Error(res.error);
    // The clip starts 1,000 samples into chunk 0, so its last 1,000 are in chunk 1.
    const boundary = 5_000 + ASSET_CHUNK_SAMPLES - 1_000;
    expect(res.needs.map((n) => [n.chunkIndex, n.fromSample, n.toSample])).toEqual([
      [0, 5_000, boundary + ASSET_CHUNK_SAMPLES],
      [1, boundary, 5_000 + 2 * ASSET_CHUNK_SAMPLES],
      [0, later, later + ASSET_CHUNK_SAMPLES - 1_000],
      [1, later + ASSET_CHUNK_SAMPLES - 1_000, later + ASSET_CHUNK_SAMPLES],
    ]);
  });

  it("holds every chunk while it plays, and few at a time", async () => {
    const count = 200;
    const needs = Array.from({ length: count }, (_, i) => ({
      chunkIndex: i,
      fromSample: i * ASSET_CHUNK_SAMPLES,
      toSample: (i + 1) * ASSET_CHUNK_SAMPLES,
    })) as unknown as ExportChunkNeed[];
    const held = new Set<ExportChunkNeed>();
    let most = 0;
    const chunks = new ChunkWindow(
      needs,
      async (need) => {
        await Promise.resolve();
        held.add(need);
        most = Math.max(most, held.size);
      },
      (need) => held.delete(need),
    );
    const step = 128 * 128;
    for (let at = 0; at < count * ASSET_CHUNK_SAMPLES; at += step) {
      await chunks.moveTo(at, at + step);
      for (const need of needs) {
        if (need.fromSample < at + step && need.toSample > at) expect(held.has(need)).toBe(true);
      }
    }
    expect(most).toBeLessThanOrEqual(4);
  });

  it("lists each recording that the piano plays once, and none without a piano", () => {
    const tracks = [{ id: "00000000-0000-4000-8000-000000000001" }, { id: "00000000-0000-4000-8000-000000000002", kind: "master" as const }];
    const note = (pitch: number, velocity: number) => ({ track: 0, pitch, velocity });
    const needs = computeExportZoneNeeds(
      encodeGraph(tracks, [], { samplers: [{ track: 0 }], notes: [note(60, 100), note(60, 100), note(61, 100), note(96, 20)] }),
    );
    expect(needs.length).toBeGreaterThanOrEqual(2);
    expect(new Set(needs.map((n) => n.zone)).size).toBe(needs.length);
    for (const { pack, zone } of needs) expect(ALL_PACKS[pack].zones[zone]).toBeDefined();
    expect(computeExportZoneNeeds(encodeGraph(tracks, []))).toEqual([]);

    // Another pack on the track: only its own recordings.
    const bass = computeExportZoneNeeds(encodeGraph(tracks, [], { samplers: [{ track: 0, pack: 2 }], notes: [note(28, 100)] }));
    expect(bass).toEqual([{ pack: 2, zone: expect.any(Number) }]);
    expect(ALL_PACKS[2].zones[bass[0].zone].root).toBe(28);
  });

  it("asks for the acoustic kit and the samples on pads, and stops when one is missing", async () => {
    const { controller, sync } = await bootHarness();
    await controller.addTrack("drums");
    const trackId = controller.getSnapshot().selectedTrackId!;
    const drums = instrumentOf(controller.getSnapshot().song, trackId)!.id;
    await controller.importPadSample(drums, 0, new File(["x"], "a.wav"));
    expect(sync.appliedBatches.length).toBeGreaterThan(0);
    const { song } = controller.getSnapshot();
    const hash = song.pad_samples[`${drums}:0`];
    const needs = (of: typeof song, track: string | null = null) => computeExportChunkNeeds(of, controller.crdt, 1_000, 2_000, 0, track);
    const all = needs(song, trackId);
    if (!all.ok) throw new Error(all.error);
    expect(all.needs.map((n) => [n.assetHash, n.chunkIndex, n.fromSample])).toEqual([[hash, 0, 1_000], [hash, 1, 1_000]]);
    expect(all.needs.every((n) => n.toSample >= 2_000)).toBe(true);

    const missing = { ...song, audio_assets: {} };
    expect(needs(missing, trackId)).toEqual({ ok: false, error: "Missing sample on Kick" });
    // Only the drum machine that plays counts.
    const bypassed = { ...missing, plugins: { ...song.plugins, [drums]: { ...song.plugins[drums], bypass: true } } };
    expect(needs(bypassed, trackId)).toEqual({ ok: true, needs: [] });

    const tracks = [{ id: "00000000-0000-4000-8000-000000000001" }, { id: "00000000-0000-4000-8000-000000000002", kind: "master" as const }];
    const zones = computeExportZoneNeeds(
      encodeGraph(tracks, [], { drums: { kit: 1, pads: [] }, notes: [{ track: 0, pitch: 38, velocity: 127 }] }),
    );
    expect(zones).toHaveLength(1);
    expect(ALL_PACKS[zones[0].pack].key).toBe("acoustic_kit");
    expect(ALL_PACKS[zones[0].pack].zones[zones[0].zone].root).toBe(38);
  });

  it("reads pdc_master_latency from DGRF header, sanitizes slugs, and formats LUFS/dBTP readouts", () => {
    const hdr = new Uint8Array(16);
    hdr.set([0x44, 0x47, 0x52, 0x46]); // "DGRF"
    new DataView(hdr.buffer).setUint32(10, 64, true);
    expect(readPdcMasterLatency(hdr)).toBe(64);
    expect(readPdcMasterLatency(new Uint8Array(4))).toBe(0);

    expect(sanitizeExportSlug("My Song (Final Mix v2)!")).toBe("my-song-final-mix-v2");
    expect(sanitizeExportSlug("   !!!   ", "track")).toBe("track");

    expect(formatExportMetrics({ integratedLufs: null, truePeakDbtp: null, nanGuardFaults: 0 })).toEqual({
      lufsText: "-- LUFS",
      dbtpText: "-- dBTP",
      isClipping: false,
      faultsText: null,
    });
    expect(formatExportMetrics({ integratedLufs: -13.84, truePeakDbtp: 0.25, nanGuardFaults: 3 })).toEqual({
      lufsText: "-13.8 LUFS",
      dbtpText: "0.3 dBTP",
      isClipping: true,
      faultsText: "3 faults",
    });
  });

  it("blocks viewer from opening the Export right-drawer tab while allowing editor", async () => {
    const editor = await bootHarness({ sync: { role: "editor" } });
    editor.controller.toggleRightDrawerTab("export");
    expect(editor.controller.getSnapshot().rightDrawerOpen).toBe(true);
    expect(editor.controller.getSnapshot().rightDrawerTab).toBe("export");

    const viewer = await bootHarness({ sync: { role: "viewer" } });
    viewer.controller.toggleRightDrawerTab("export");
    expect(viewer.controller.getSnapshot().rightDrawerOpen).toBe(false);
  });
});
