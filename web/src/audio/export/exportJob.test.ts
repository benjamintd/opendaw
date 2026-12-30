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
  checkExportStorageSpace,
  computeExportChunkNeeds,
  computeExportWindow,
  computeExportZoneNeeds,
  formatByteSize,
  formatExportMetrics,
  planBrowserStems,
  readPdcMasterLatency,
  sanitizeExportSlug,
  type ExportChunkNeed,
} from "./exportJob";
import { ZipArchiveWriter, crc32Bytes, planZipArchive } from "./zip";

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
      clippingStemsText: null,
      sendsToMasterText: null,
    });
    expect(
      formatExportMetrics({
        integratedLufs: -13.84,
        truePeakDbtp: 0.25,
        nanGuardFaults: 3,
        clippingStems: 2,
        sendsToMaster: true,
      }),
    ).toEqual({
      lufsText: "-13.8 LUFS",
      dbtpText: "0.3 dBTP",
      isClipping: true,
      faultsText: "3 faults",
      clippingStemsText: "2 stems clip",
      sendsToMasterText: "Sends to Master not in stems",
    });
    expect(
      formatExportMetrics({
        integratedLufs: -14.0,
        truePeakDbtp: -1.0,
        nanGuardFaults: 0,
        clippingStems: 1,
        sendsToMaster: false,
      }).clippingStemsText,
    ).toBe("1 stem clips");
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

describe("PRD 0011 Phase 2a — Stem planning, storage check, and stored ZIP / ZIP64", () => {
  it("plans top-level stems, inside-buses/, Tape hiss, sends-to-master, and archive naming", async () => {
    const { controller } = await bootHarness();
    const song = structuredClone(controller.getSnapshot().song);
    const masterId = song.meta.master_track_id;
    const clip = Object.values(song.clips).find((c): c is AudioClipDto => !c.deleted && c.kind === "audio")!;
    const assetHash = clip.asset_hash;

    // Reset to a clean deterministic topology matching PRD 0011 §3.5.
    song.meta.title = "Light Rock Demo";
    song.tempo_events = {
      t0: { id: "t0", tick: 0, bpm_milli: 108_000, curve: "step", deleted: false },
    };
    song.tracks = {
      [masterId]: { ...song.tracks[masterId], mute: false, solo: false },
      t1: {
        id: "t1",
        name: "Drums",
        kind: "audio",
        rank: "A",
        color_rgb: 0,
        gain_db: 0,
        pan: 0,
        mute: false,
        solo: false,
        output_track_id: masterId,
        deleted: false,
        groove_mode: { type: "inherit" },
      },
      t2: {
        id: "t2",
        name: "Lead Vocal",
        kind: "audio",
        rank: "B",
        color_rgb: 0,
        gain_db: 0,
        pan: 0,
        mute: false,
        solo: false,
        output_track_id: "t3",
        deleted: false,
        groove_mode: { type: "inherit" },
      },
      t3: {
        id: "t3",
        name: "Vocal Bus",
        kind: "bus",
        rank: "C",
        color_rgb: 0,
        gain_db: 0,
        pan: 0,
        mute: false,
        solo: false,
        output_track_id: masterId,
        deleted: false,
        groove_mode: { type: "inherit" },
      },
      t4: {
        id: "t4",
        name: "Tape Empty",
        kind: "audio",
        rank: "D",
        color_rgb: 0,
        gain_db: 0,
        pan: 0,
        mute: false,
        solo: false,
        output_track_id: masterId,
        deleted: false,
        groove_mode: { type: "inherit" },
      },
      t5: {
        id: "t5",
        name: "Silent Empty",
        kind: "audio",
        rank: "E",
        color_rgb: 0,
        gain_db: 0,
        pan: 0,
        mute: false,
        solo: false,
        output_track_id: masterId,
        deleted: false,
        groove_mode: { type: "inherit" },
      },
      t6: {
        id: "t6",
        name: "Muted Track",
        kind: "audio",
        rank: "F",
        color_rgb: 0,
        gain_db: 0,
        pan: 0,
        mute: true,
        solo: false,
        output_track_id: masterId,
        deleted: false,
        groove_mode: { type: "inherit" },
      },
    };
    song.clips = {
      c1: { ...clip, id: "c1", track_id: "t1", start: { type: "samples", value: 0 }, length_samples: 48_000 },
      c2: { ...clip, id: "c2", track_id: "t2", start: { type: "samples", value: 0 }, length_samples: 48_000 },
      c6: { ...clip, id: "c6", track_id: "t6", start: { type: "samples", value: 0 }, length_samples: 48_000 },
    };
    song.plugins = {
      pTape: {
        id: "pTape",
        track_id: "t4",
        slot_rank: "A",
        plugin_uri: "daw://builtin/tape",
        bypass: false,
        deleted: false,
        sidechain_track_id: null,
        sidechain_pre_fader: false,
      },
    };
    song.plugin_params = { "pTape:5": 25 }; // noise_pct = 25%, mix defaults to 100%
    song.routes = {
      rMaster: {
        id: "rMaster",
        src_track_id: "t1",
        dst_track_id: masterId,
        gain_db: -6,
        pre_fader: false,
        mute: false,
        deleted: false,
      },
    };
    song.notes = {};
    song.automation_points = {};

    const plan = planBrowserStems(song, controller.crdt, 0, 48_000, "wav24");
    expect(plan.archiveName).toBe("light-rock-demo-108bpm-stems");
    expect(plan.filename).toBe("light-rock-demo-108bpm-stems.zip");
    expect(plan.sendsToMaster).toBe(true);
    expect(plan.fileCount).toBe(5); // mix.wav + 4 stems
    expect(plan.stems.map((s) => [s.relativePath, s.topLevel])).toEqual([
      ["01-drums.wav", true],
      ["inside-buses/02-lead-vocal.wav", false],
      ["03-vocal-bus.wav", true],
      ["04-tape-empty.wav", true],
    ]);
    expect(plan.totalZipBytes).toBeGreaterThan(5 * (44 + 48_000 * 6));

    // Changing tempo omits -<bpm>bpm from archive name
    song.tempo_events.t1 = { id: "t1", tick: 960, bpm_milli: 128_000, curve: "step", deleted: false };
    const varTempoPlan = planBrowserStems(song, controller.crdt, 0, 48_000, "wav24");
    expect(varTempoPlan.archiveName).toBe("light-rock-demo-stems");

    // Selected bus includes upstream child track chunks
    const busNeeds = computeExportChunkNeeds(song, controller.crdt, 0, 48_000, 0, "t3");
    expect(busNeeds.ok).toBe(true);
    if (busNeeds.ok) {
      expect(busNeeds.needs.some((n) => n.assetHash === assetHash)).toBe(true);
    }

    // Muting master disables stems export cleanly
    song.tracks[masterId].mute = true;
    expect(planBrowserStems(song, controller.crdt, 0, 48_000, "wav24").fileCount).toBe(0);
  });

  it("checks storage estimate and formats shortage cleanly", async () => {
    const fourPointOneGb = Math.round(4.1 * 1024 ** 3);
    expect(formatByteSize(fourPointOneGb)).toBe("4.1 GB");
    expect(formatByteSize(412 * 1024 ** 2)).toBe("412 MB");

    const short = await checkExportStorageSpace(fourPointOneGb, async () => ({
      quota: 2 * 1024 ** 3,
      usage: 500 * 1024 ** 2,
    }));
    expect(short).toEqual({ ok: false, error: "Needs 4.1 GB free" });

    const ok = await checkExportStorageSpace(512 * 1024 ** 2, async () => ({
      quota: 10 * 1024 ** 3,
      usage: 1 * 1024 ** 3,
    }));
    expect(ok).toEqual({ ok: true });
  });

  it("writes valid stored plain ZIP (<4 GiB) and ZIP64 (>=4 GiB) structures with exact CRC-32", () => {
    // IEEE 802.3 CRC-32 check vector
    expect(crc32Bytes(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);

    const a = new TextEncoder().encode("hello mix wav payload");
    const b = new TextEncoder().encode("stem payload inside bus folder!");
    const layout = planZipArchive(
      [
        { name: "demo-108bpm-stems/mix.wav", size: a.length },
        { name: "demo-108bpm-stems/inside-buses/01-lead.wav", size: b.length },
      ],
      new Date(2026, 11, 30, 12, 34, 56),
    );
    expect(layout.usesZip64).toBe(false);
    expect(layout.needZip64Eocd).toBe(false);

    const out = new Uint8Array(layout.totalBytes);
    const writer = new ZipArchiveWriter(layout, {
      writeAt(offset, bytes) {
        out.set(bytes, offset);
      },
    });
    writer.writeLocalHeaders();
    // Write out-of-order interleaved chunks just like one-pass streaming stems!
    writer.appendEntry(1, b.subarray(0, 10));
    writer.appendEntry(0, a.subarray(0, 7));
    writer.appendEntry(1, b.subarray(10));
    writer.appendEntry(0, a.subarray(7));
    writer.finalize();

    const view = new DataView(out.buffer);
    // Verify LFH signatures, patched CRCs, payloads, CDH, and EOCD
    expect(view.getUint32(layout.entries[0].localHeaderOffset, true)).toBe(0x04034b50);
    expect(view.getUint32(layout.entries[0].crcOffset, true)).toBe(crc32Bytes(a));
    expect(Array.from(out.subarray(layout.entries[0].dataOffset, layout.entries[0].dataOffset + a.length))).toEqual(
      Array.from(a),
    );
    expect(view.getUint32(layout.entries[1].crcOffset, true)).toBe(crc32Bytes(b));
    expect(Array.from(out.subarray(layout.entries[1].dataOffset, layout.entries[1].dataOffset + b.length))).toEqual(
      Array.from(b),
    );
    expect(view.getUint32(layout.cdOffset, true)).toBe(0x02014b50);
    expect(view.getUint32(layout.totalBytes - 22, true)).toBe(0x06054b50);
    expect(view.getUint16(layout.totalBytes - 12, true)).toBe(2); // entry count

    // Archive passing 4 GiB switches cleanly to ZIP64 records!
    const oneGig = 1_500_000_000;
    const bigLayout = planZipArchive([
      { name: "big/mix.wav", size: oneGig },
      { name: "big/01-a.wav", size: oneGig },
      { name: "big/02-b.wav", size: oneGig },
      { name: "big/03-c.wav", size: oneGig }, // localHeaderOffset > 4.5 GiB -> needs ZIP64 offset!
    ]);
    expect(bigLayout.usesZip64).toBe(true);
    expect(bigLayout.needZip64Eocd).toBe(true);
    expect(bigLayout.entries[0].needCdOffset64).toBe(false);
    expect(bigLayout.entries[3].needCdOffset64).toBe(true);
    expect(bigLayout.entries[3].localHeaderOffset).toBeGreaterThan(0xffff_ffff);
    expect(bigLayout.cdOffset).toBeGreaterThan(0xffff_ffff);
  });
});
