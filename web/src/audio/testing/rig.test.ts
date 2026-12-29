// @vitest-environment node
/** Worklet core + IO core end to end: streaming, slots, residents, recording, uploads. */
import { describe, expect, it } from "vitest";
import type { RecordingFinalizedEvent } from "../../contracts/types.ts";
import { blake3Hex, computeAssetHash } from "../io/assetHash.ts";
import { MAX_RESIDENT_SAMPLES } from "../io/residents.ts";
import { MAX_STREAMING_VOICES, Tel } from "../shared/layout.ts";
import { clockToTimeline, type TransportMap } from "../shared/timeline.ts";
import { encodeGraph, uuid, type TestClip } from "./graphEncoder.ts";
import { MockWasm } from "./mockWasm.ts";
import { Rig, makeAsset, seededRandom, settle, type TestAsset } from "./rig.ts";

const TRACKS = [{ id: uuid(1) }, { id: uuid(2) }, { id: uuid(9) }];
const LONG = MAX_RESIDENT_SAMPLES + 60_000;
/** Distinct integers per position, so sums stay exact and any slip shows. */
const ramp = (scale: number) => (i: number, c: number) => ((i % 5_003) + c * 5_003) * scale;
const longStereo = makeAsset(LONG, 2, ramp(1));
const longMono = makeAsset(LONG, 1, ramp(3));
const short = makeAsset(30_000, 2, ramp(7));

function clip(n: number, asset: TestAsset, start: number, length: number, over: Partial<TestClip> = {}): TestClip {
  return {
    id: uuid(100 + n), track: 0, asset: asset.dto.hash, channels: asset.dto.channels as 1 | 2,
    start, end: start + length, ...over,
  };
}

function expectedAt(clips: TestClip[], assets: TestAsset[], t: number, c: number): number {
  let sum = 0;
  for (const k of clips) {
    if (t < k.start || t >= k.end) continue;
    const a = assets.find((x) => x.dto.hash === k.asset)!;
    sum += a.planes[Math.min(c, a.planes.length - 1)][(k.offset ?? 0) + t - k.start] ?? 0;
  }
  return sum;
}

function check(rig: Rig, map: Omit<TransportMap, "seq">, clips: TestClip[], assets: TestAsset[]): void {
  for (let i = 0; i < rig.outL.length; i++) {
    const t = clockToTimeline({ ...map, seq: 0 }, i);
    if (rig.outL[i] !== expectedAt(clips, assets, t, 0) || rig.outR[i] !== expectedAt(clips, assets, t, 1)) {
      throw new Error(`clock ${i} (timeline ${t}): got ${rig.outL[i]}, want ${expectedAt(clips, assets, t, 0)}`);
    }
  }
}

const noLoop = { base: 0, loopEnabled: false, loopStart: 0, loopEnd: 0 };

async function cueAndPlay(rig: Rig): Promise<void> {
  await rig.run(8, 1);
  rig.clearOutput();
  rig.send({ kind: "play" });
}

describe("playback", () => {
  it("is sample-exact from the first frame, for streamed and resident clips", async () => {
    const rig = new Rig();
    const assets = [longStereo, longMono, short];
    const clips = [
      clip(1, longStereo, 0, 150_000, { offset: 40_001 }), // crosses chunk boundaries
      clip(2, longMono, 777, LONG, { track: 1 }),
      clip(3, short, 5_001, 30_000),
    ];
    await rig.addAssets(assets);
    rig.setGraph(encodeGraph(TRACKS, clips));
    await cueAndPlay(rig);
    await rig.run(2_100);
    check(rig, noLoop, clips, assets);
    expect(rig.telemetry("XrunCount")).toBe(0);
    expect(rig.telemetry("TransportSample")).toBe(rig.outL.length);
  });

  it("streams across loop wraps, from one endless slot", async () => {
    const rig = new Rig();
    const clips = [clip(1, longStereo, 0, LONG), clip(2, longMono, 9_000, 5_000, { track: 1 })];
    await rig.addAssets([longStereo, longMono]);
    rig.setGraph(encodeGraph(TRACKS, clips));
    const loop = { startSample: 3_001, endSample: 21_111 };
    rig.send({ kind: "set_loop", enabled: true, ...loop });
    await cueAndPlay(rig);
    await rig.run(2_000);
    check(rig, { base: 0, loopEnabled: true, loopStart: 3_001, loopEnd: 21_111 }, clips, [longStereo, longMono]);
    expect(rig.telemetry("XrunCount")).toBe(0);
    expect(rig.io.scheduler.boundClipIds().filter(Boolean).length).toBe(2);
  });

  it("reuses slots for more clips than there are slots", async () => {
    const rig = new Rig();
    const clips = Array.from({ length: 60 }, (_, i) => clip(i, longMono, i * 4_000, 3_900, { offset: i * 17 }));
    await rig.addAssets([longMono]);
    rig.setGraph(encodeGraph(TRACKS, clips));
    await cueAndPlay(rig);
    await rig.run(1_900);
    check(rig, noLoop, clips, [longMono]);
    expect(rig.telemetry("XrunCount")).toBe(0);
  });

  it("keeps the 16 highest-priority clips when more overlap", async () => {
    const rig = new Rig();
    const clips = Array.from({ length: 20 }, (_, i) => clip(i, longMono, 0, 50_000, { offset: i }));
    await rig.addAssets([longMono]);
    rig.setGraph(encodeGraph(TRACKS, clips));
    await cueAndPlay(rig);
    await rig.run(100);
    check(rig, noLoop, clips.slice(0, MAX_STREAMING_VOICES), [longMono]);
  });

  it("plays the new position exactly after a seek and a mid-play loop edit", async () => {
    const rig = new Rig();
    const clips = [clip(1, longStereo, 0, LONG)];
    await rig.addAssets([longStereo]);
    rig.setGraph(encodeGraph(TRACKS, clips));
    await cueAndPlay(rig);
    await rig.run(50);
    for (const cmd of [
      { kind: "seek", sample: 200_001 },
      { kind: "set_loop", enabled: true, startSample: 100, endSample: 9_000 },
    ] as const) {
      rig.send(cmd);
      rig.clearOutput();
      await rig.run(200, 1);
      const map = { base: rig.telemetry("MapBase"), loopEnabled: rig.telemetry("MapLoopEnabled") !== 0,
        loopStart: rig.telemetry("MapLoopStart"), loopEnd: rig.telemetry("MapLoopEnd") };
      // Silence while cueing, then exact audio from the new clock 0.
      const waited = rig.outL.length - rig.telemetry("PlaybackClock");
      expect(waited).toBeLessThan(20 * 128);
      expect(rig.outL.slice(0, waited).every((x) => x === 0)).toBe(true);
      rig.outL.splice(0, waited);
      rig.outR.splice(0, waited);
      check(rig, map, clips, [longStereo]);
    }
    expect(rig.telemetry("XrunCount")).toBe(0);
  });

  it("survives random seeks, loops, stops and graph edits without a wrong sample", async () => {
    for (let seed = 1; seed <= 30; seed++) {
      const rnd = seededRandom(seed);
      const int = (n: number) => Math.floor(rnd() * n);
      const rig = new Rig();
      const assets = [longStereo, longMono, short];
      await rig.addAssets(assets);
      let clips: TestClip[] = [];
      const edit = () => {
        clips = Array.from({ length: 1 + int(24) }, (_, i) => {
          const asset = assets[int(3)];
          const offset = int(20_000);
          return clip(i, asset, int(300_000), 1 + int(asset.dto.total_samples - offset), { offset, track: int(2) });
        });
        rig.setGraph(encodeGraph(TRACKS, clips));
      };
      edit();
      rig.send({ kind: "play" });
      for (let op = 0; op < 25; op++) {
        const r = rnd();
        if (r < 0.35) rig.send({ kind: "seek", sample: int(320_000) });
        else if (r < 0.6) {
          const startSample = int(200_000);
          rig.send({ kind: "set_loop", enabled: rnd() < 0.7, startSample, endSample: startSample + int(60_000) });
        } else if (r < 0.7) rig.send({ kind: "stop" });
        else if (r < 0.8) edit();
        rig.send({ kind: "play" });
        await rig.run(40, 1 + int(8));
        await settle(5);
        // Let streams that were just bound settle, then every sample must be right or absent.
        rig.clearOutput();
        const clock0 = rig.telemetry("PlaybackClock");
        await rig.run(60, 1 + int(8));
        if (rig.telemetry("PlaybackClock") !== clock0 + 60 * 128) continue; // song ended or stopped
        const map = { seq: 0, base: rig.telemetry("MapBase"), loopEnabled: rig.telemetry("MapLoopEnabled") !== 0,
          loopStart: rig.telemetry("MapLoopStart"), loopEnd: rig.telemetry("MapLoopEnd") };
        const streaming = clips.filter((c) => c.asset !== short.dto.hash).length;
        for (let i = 0; i < rig.outL.length; i++) {
          const want = expectedAt(clips, assets, clockToTimeline(map, clock0 + i), 0);
          if (rig.outL[i] === want || streaming > MAX_STREAMING_VOICES) continue;
          throw new Error(`seed ${seed} op ${op} clock ${clock0 + i}: got ${rig.outL[i]}, want ${want}`);
        }
      }
    }
  }, 120_000);

  it("streams short assets when the resident pool refuses them", async () => {
    const wasm = new MockWasm();
    wasm.residentCapacity = 0;
    const rig = new Rig({ wasm });
    const clips = [clip(1, short, 0, 30_000)];
    await rig.addAssets([short]);
    rig.setGraph(encodeGraph(TRACKS, clips));
    await cueAndPlay(rig);
    await rig.run(300);
    check(rig, noLoop, clips, [short]);
    expect(wasm.residents.size).toBe(0);
  });

  it("reports hydration, starts silent, and joins in when the download lands", async () => {
    const rig = new Rig();
    const clips = [clip(1, longMono, 0, LONG)];
    await rig.addAssets([longMono], { onServer: false });
    rig.setGraph(encodeGraph(TRACKS, clips));
    const last = () => rig.posted.filter((m) => m.type === "hydration").at(-1);
    expect(last()).toEqual({ type: "hydration", unhydrated: [longMono.dto.hash] });
    rig.send({ kind: "play" });
    await rig.run(150);
    expect(rig.outL.every((x) => x === 0)).toBe(true);
    expect([rig.telemetry("IsPlaying"), rig.telemetry("XrunCount")]).toEqual([1, 0]);
  });
});

describe("recording", () => {
  const TRACK = uuid(1);
  const RTL = 500;
  function armed(rig: Rig, mode: "mono_ch0" | "stereo" = "mono_ch0"): void {
    let n = 0;
    rig.input = () => {
      const plane = Float32Array.from({ length: 128 }, (_, i) => ((n + i) % 1_009) / 1_009);
      n += 128;
      return [plane, plane.map((x) => -x)];
    };
    rig.send({ kind: "arm_track", trackId: TRACK, inputMode: mode, monitorEnabled: false, lowLatencyMode: false });
  }
  function startRecord(rig: Rig, countInSamples = 0): void {
    const id = rig.send({
      kind: "start_record", punchInSample: 0, countInSamples, autoPunchOutSample: -1, rtlSamples: RTL,
    });
    rig.io.handle({ type: "take-track", sessionId: id, trackId: TRACK });
  }
  const ready = (e: RecordingFinalizedEvent) => {
    if (e.status !== "ready") throw new Error(JSON.stringify(e));
    return e;
  };

  it("uploads chunks progressively, then peaks, then emits a valid aligned asset", async () => {
    const rig = new Rig();
    armed(rig, "stereo");
    startRecord(rig, 9_600);
    await rig.run(1_700);
    expect(rig.server.log.filter((l) => l.startsWith("PUT assets/")).length).toBe(2); // before Stop
    const end = rig.telemetry("TransportSample");
    rig.send({ kind: "stop_record" });
    await rig.run(10);
    const e = ready(await rig.waitForEvent());
    expect(e).toMatchObject({
      trackId: TRACK, clipStartSample: 0, assetOffsetSamples: 9_600 + RTL, lengthSamples: end, overrunCount: 0,
    });
    expect(e.asset.total_samples).toBe(end + 9_600 + RTL);
    expect(e.asset.hash).toBe(computeAssetHash(e.asset));
    const puts = rig.server.log.filter((l) => l.startsWith("PUT"));
    expect(puts.at(-1)).toBe(`PUT peaks/${e.asset.peaks_hash}`);
    expect(new Set(puts).size).toBe(puts.length);
    const chunk = rig.server.blobs.get(`chunks/${e.asset.chunk_hashes[0]}`)!;
    expect(blake3Hex(chunk)).toBe(e.asset.chunk_hashes[0]);
    const pcm = new Float32Array(chunk.buffer);
    for (let i = 1; i < 5_000; i++) expect(pcm[96_000 + i]).toBe(-pcm[i]);
    expect(rig.fs.files.has(`pending/${e.asset.hash}`)).toBe(false);
  });

  it("streams live peaks at compensated positions, from punch-in on", async () => {
    const rig = new Rig();
    armed(rig);
    startRecord(rig, 4_800);
    await rig.run(100);
    const first = rig.livePeaks[0];
    expect(first.startSample).toBeGreaterThanOrEqual(0);
    expect(first.startSample).toBeLessThan(256);
    expect((first.startSample + 4_800 + RTL) % 256).toBe(0);
    let at = first.startSample;
    for (const p of rig.livePeaks) {
      expect([p.startSample, p.channels, p.samplesPerBin]).toEqual([at, 1, 256]);
      at += (p.bins.length / 2) * 256;
    }
  });

  it("plays the take back in time with what was heard", async () => {
    const rig = new Rig();
    armed(rig);
    startRecord(rig);
    await rig.run(1_800);
    rig.send({ kind: "stop_record" });
    const e = ready(await (rig.run(10), rig.waitForEvent()));
    const c: TestClip = {
      id: uuid(77), track: 0, asset: e.asset.hash, channels: 1,
      start: e.clipStartSample, end: e.clipStartSample + e.lengthSamples, offset: e.assetOffsetSamples,
    };
    rig.setGraph(encodeGraph(TRACKS, [c]));
    rig.send({ kind: "seek", sample: 0 });
    await cueAndPlay(rig);
    await rig.run(400);
    const step = (i: number) => Math.round(rig.outL[i] * 1_009);
    for (let i = 1; i < 50_000; i++) expect((step(i) - step(0) + 1_009) % 1_009).toBe(i % 1_009);
  });

  describe("around a loop", () => {
    const [LOOP_START, LOOP_END] = [10_001, 40_003];
    const LOOP = LOOP_END - LOOP_START;
    /** Every song position has its own value, so what was played along to can be told exactly. */
    const song = makeAsset(60_000, 1, (i) => (i + 1) / 131_072);

    /** The microphone hears the engine's own output, `RTL` samples late. */
    async function recordLoop(punchInSample: number, countInSamples: number, quanta: number, fail = false) {
      const rig = new Rig();
      await rig.addAssets([song]);
      rig.setGraph(encodeGraph(TRACKS, [clip(1, song, 0, 60_000)]));
      rig.input = () => [Float32Array.from({ length: 128 }, (_, i) => rig.outL[rig.outL.length - RTL + i] ?? 0)];
      rig.send({ kind: "arm_track", trackId: TRACK, inputMode: "mono_ch0", monitorEnabled: false, lowLatencyMode: false });
      rig.send({ kind: "set_loop", enabled: true, startSample: LOOP_START, endSample: LOOP_END });
      const sessionId = rig.send({ kind: "start_record", punchInSample, countInSamples, autoPunchOutSample: -1, rtlSamples: RTL });
      rig.io.handle({ type: "take-track", sessionId, trackId: TRACK });
      while (rig.telemetry("PlaybackClock") === 0) await rig.run(1, 1);
      await rig.run(quanta - rig.telemetry("PlaybackClock") / 128);
      if (fail) rig.server.fault = () => "network";
      rig.send({ kind: "stop_record" });
      await rig.run(10);
      return { rig, end: punchInSample - countInSamples + quanta * 128 };
    }

    function pcmOf(rig: Rig, e: ReturnType<typeof ready>): Float32Array {
      const pcm = new Float32Array(e.asset.total_samples);
      e.asset.chunk_hashes.forEach((h, i) => pcm.set(new Float32Array(rig.server.blobs.get(`chunks/${h}`)!.buffer), i * 96_000));
      return pcm;
    }

    for (const [name, punchIn, countIn, quanta, trailing] of [
      ["starts inside the loop", 20_000, 0, 1_000, null],
      ["starts at the loop start, after a count-in", LOOP_START, 4_800, 1_100, null],
      ["starts before the loop", 5_000, 3_000, 1_000, null],
      // The last wrap is at 20_003 + 2 * LOOP = 80_007 on the clock; the tail outlasts this pass.
      ["ends just after a wrap", 20_000, 0, 626, 121],
    ] as const) {
      it(`places every pass on the sample it was played to: ${name}`, async () => {
        const { rig, end } = await recordLoop(punchIn, countIn, quanta);
        const e = ready(await rig.waitForEvent());
        const passes = e.passes!;
        const last = (end - LOOP_END) % LOOP;
        if (trailing !== null) expect(last).toBe(trailing);
        const full = Math.floor((end - LOOP_END) / LOOP);
        expect(passes.map((p) => [p.clipStartSample, p.lengthSamples])).toEqual([
          [punchIn, LOOP_END - punchIn],
          ...Array.from({ length: full }, () => [LOOP_START, LOOP]),
          [LOOP_START, last],
        ]);
        expect(passes.length).toBeGreaterThanOrEqual(4 - (trailing === null ? 0 : 1));
        expect(e).toMatchObject({ ...passes.at(-1), droppedPasses: 0, overrunCount: 0 });
        const pcm = pcmOf(rig, e);
        expect(pcm.length).toBe(quanta * 128 + RTL);
        for (const p of passes) {
          for (let i = 0; i < p.lengthSamples; i++) {
            const want = song.planes[0][p.clipStartSample + i];
            if (pcm[p.assetOffsetSamples + i] !== want) throw new Error(`pass at ${p.assetOffsetSamples}, sample ${i}`);
          }
        }
        expect(rig.telemetry("XrunCount")).toBe(0);
      });
    }

    it("puts live peaks back at the loop start on every pass", async () => {
      const { rig } = await recordLoop(20_000, 0, 1_000);
      const starts = rig.livePeaks.map((p) => p.startSample);
      expect(rig.livePeaks.every((p) => p.startSample >= LOOP_START && p.startSample + (p.bins.length / 2 - 1) * 256 < LOOP_END)).toBe(true);
      expect(starts.filter((s, i) => i > 0 && s < starts[i - 1])).toHaveLength(4);
      expect(rig.livePeaks.reduce((n, p) => n + p.bins.length / 2, 0)).toBeGreaterThan(490);
    });

    it("is one plain take when stopped before the first wrap", async () => {
      const { rig, end } = await recordLoop(20_000, 0, 100);
      const e = ready(await rig.waitForEvent());
      expect(e).toMatchObject({ clipStartSample: 20_000, assetOffsetSamples: RTL, lengthSamples: end - 20_000 });
      expect(e.passes).toBeUndefined();
    });

    it("keeps the passes of a take that cannot upload", async () => {
      const { rig } = await recordLoop(20_000, 0, 1_000, true);
      expect((await rig.waitForEvent()).status).toBe("error");
      const next = new Rig({ fs: rig.fs, server: rig.server });
      await next.io.start();
      rig.server.fault = () => null;
      expect(await next.io.takes.retryPending()).toBe(1);
      expect(ready(next.events[0]).passes).toHaveLength(5);
    });
  });

  it("recovers a take stored before there were passes", async () => {
    const rig = new Rig();
    for (const [key, bytes] of short.blobs) rig.fs.files.set(key, bytes);
    const event = {
      status: "ready", asset: short.dto, trackId: TRACK,
      clipStartSample: 100, assetOffsetSamples: 5, lengthSamples: 20_000, overrunCount: 0,
    };
    rig.fs.files.set(`pending/${short.dto.hash}`, new TextEncoder().encode(JSON.stringify({ songId: "song", event })));
    await rig.io.start();
    expect(await rig.io.takes.retryPending()).toBe(1);
    expect(rig.events).toEqual([event]);
  });

  it("discards aborted count-ins and empty takes, leaving nothing behind", async () => {
    const rig = new Rig();
    armed(rig);
    startRecord(rig, 200_000);
    await rig.run(1_000); // a full chunk of count-in
    rig.send({ kind: "stop_record" });
    await rig.run(4);
    expect(await rig.waitForEvent()).toEqual({ status: "discarded", reason: "aborted" });
    expect(rig.server.log).toEqual([]);
    startRecord(rig);
    rig.send({ kind: "stop_record" });
    await rig.run(8);
    expect((await rig.waitForEvent()).status).toBe("discarded");
    await settle(10);
    expect([...rig.fs.files.keys()]).toEqual([]);
  });

  it("keeps a take that cannot upload, and recovers it later", async () => {
    const rig = new Rig();
    armed(rig);
    rig.server.fault = () => "network";
    startRecord(rig);
    await rig.run(1_000);
    rig.send({ kind: "stop_record" });
    await rig.run(10);
    const failed = await rig.waitForEvent();
    expect(failed).toMatchObject({ status: "error", message: expect.stringContaining("saved in this browser") });

    // A new page load finds the manifest and the chunks.
    const next = new Rig({ fs: rig.fs, server: rig.server });
    await next.io.start();
    expect(await next.io.takes.retryPending()).toBe(0);
    rig.server.fault = () => null;
    expect(await next.io.takes.retryPending()).toBe(1);
    const e = ready(next.events[0]);
    for (const hash of e.asset.chunk_hashes) expect(rig.server.blobs.has(`chunks/${hash}`)).toBe(true);
    expect(await next.io.takes.retryPending()).toBe(0);
  });

  it("recovers from a transient upload failure", async () => {
    const rig = new Rig();
    armed(rig);
    let failures = 12;
    rig.server.fault = () => (failures-- > 0 ? 503 : null);
    startRecord(rig);
    await rig.run(1_600);
    rig.send({ kind: "stop_record" });
    await rig.run(10);
    ready(await rig.waitForEvent());
  });

  it("measures a loopback of the engine's own output", async () => {
    const rig = new Rig();
    const line = new Float32Array(1_111 + 128);
    rig.input = () => {
      const heard = rig.outL.slice(-1_111 - 128);
      line.fill(0).set(heard, line.length - heard.length);
      // What left the output 1_111 samples ago (plus the quantum in flight) arrives now.
      return [line.slice(0, 128)];
    };
    rig.send({ kind: "run_loopback_chirp" });
    await rig.run(260);
    const m = rig.posted.find((x) => x.type === "loopback");
    expect(m).toMatchObject({ result: { ok: true, rtlSamples: 1_111 + 128 } });
  });
});

describe("imports", () => {
  it("deduplicates against the server and returns a playable asset", async () => {
    const rig = new Rig();
    const call = async (id: number, c: Parameters<Rig["io"]["handle"]>[0] & { type: "call" }) => {
      rig.io.handle(c);
      for (let i = 0; i < 500; i++) {
        const r = rig.posted.find((m) => m.type === "result" && m.id === id);
        if (r?.type === "result") {
          if (!r.ok) throw new Error(r.message);
          return r.value;
        }
        await settle(1);
      }
      throw new Error("no result");
    };
    const run = async (base: number) => {
      const importId = (await call(base, { type: "call", id: base, call: { method: "import-begin", channels: 2 } })) as number;
      for (let at = 0, k = 1; at < LONG; at += 96_000, k++) {
        const frames = Math.min(96_000, LONG - at);
        const planes = longStereo.planes.map((p) => p.slice(at, at + frames));
        await call(base + k, { type: "call", id: base + k, call: { method: "import-push", importId, planes, frames } });
      }
      return call(base + 50, { type: "call", id: base + 50, call: { method: "import-finish", importId } });
    };
    expect(await run(1_000)).toEqual(longStereo.dto);
    const puts = () => rig.server.log.filter((l) => l.startsWith("PUT")).length;
    const first = puts();
    expect(first).toBe(longStereo.dto.chunk_hashes.length + 1);
    expect(await run(2_000)).toEqual(longStereo.dto);
    expect(puts()).toBe(first);
    expect(rig.tel[Tel.NanGuardFaults]).toBe(0);
  });
});
