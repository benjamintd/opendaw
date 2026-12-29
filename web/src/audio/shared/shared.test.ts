// @vitest-environment node
import { describe, expect, it } from "vitest";
import { MAX_LOOP_PASSES, createTelemetryView, type AudioCommand } from "../../contracts/types.ts";
import { encodeGraph, uuid } from "../testing/graphEncoder.ts";
import { seededRandom } from "../testing/rig.ts";
import { CommandProducer, Op, encodeCommand } from "./commands.ts";
import { readGraph } from "./graphReader.ts";
import { GraphProducer } from "./graphTransfer.ts";
import { bytesToUuid, uuidToWords } from "./ids.ts";
import { COMMAND_CAPACITY, Cmd, Graph, MAX_GRAPH_BYTES, Tel, createEngineSabs } from "./layout.ts";
import { CHIRP_SAMPLES, LOOPBACK_CAPTURE_SAMPLES, baselineRtlSamples, generateChirp, measureLoopback } from "./rtl.ts";
import { placePasses, placeTake } from "./takeMath.ts";
import { readTelemetryInto } from "./telemetry.ts";
import { clockToTimeline, nextActiveClock, streamEndClock } from "./timeline.ts";

const ctx = { overrideSeq: 9, sessionId: 5 };

describe("commands", () => {
  it("addresses every target by EntityId and stamps overrides", () => {
    const id = uuid(0xabcdef);
    const words = encodeCommand({ kind: "set_plugin_param", pluginId: id, paramId: 7, value: -3.5 }, ctx);
    expect(words.byteLength).toBe(32);
    expect(bytesToUuid(new Uint8Array(words.buffer, 4, 16))).toBe(id);
    expect([words[0] & 0xff, words[0] >> 8, words[5], new Float32Array(words.buffer)[6], words[7]]).toEqual([
      Op.SetParam, 3, 7, -3.5, 9,
    ]);
    const clear = encodeCommand(
      { kind: "clear_param_override", target: { kind: "plugin_param", pluginId: id, paramId: 7 } },
      ctx,
    );
    expect([clear[0] & 0xff, clear[0] >> 8, clear[5]]).toEqual([Op.ClearParam, 3, 7]);
    expect([...clear.subarray(1, 5)]).toEqual([...uuidToWords(id)]);
  });

  it("carries signed start_record arguments", () => {
    const words = encodeCommand(
      { kind: "start_record", punchInSample: 0, countInSamples: 96_000, autoPunchOutSample: -1, rtlSamples: 480 },
      ctx,
    );
    expect([...words]).toEqual([Op.StartRecord, 0, 96_000, -1, 480, 0, 0, 5]);
  });

  it("keeps order and loses nothing when the ring is full, collapsing repeated drags", () => {
    const { command } = createEngineSabs();
    const ring = new Int32Array(command);
    const p = new CommandProducer(command);
    const seek = (sample: number): AudioCommand => ({ kind: "seek", sample });
    for (let i = 0; i < COMMAND_CAPACITY + 10; i++) p.push(encodeCommand(seek(i), ctx));
    for (let i = 0; i < 50; i++) {
      p.push(encodeCommand({ kind: "set_track_gain", trackId: uuid(1), gainDb: -i }, ctx));
    }
    expect(p.flush()).toBe(false);
    const f32 = new Float32Array(command);
    const got: number[] = [];
    const drain = () => {
      for (; ring[Cmd.ReadIdx] !== ring[Cmd.WriteIdx]; ring[Cmd.ReadIdx]++) {
        const at = 16 + (ring[Cmd.ReadIdx] & (COMMAND_CAPACITY - 1)) * 8;
        got.push((ring[at] & 0xff) === Op.Seek ? ring[at + 1] : f32[at + 6]);
      }
    };
    drain();
    expect(p.flush()).toBe(true);
    drain();
    expect(got).toEqual([...Array.from({ length: COMMAND_CAPACITY + 10 }, (_, i) => i), -49]);
  });
});

describe("graph transfer", () => {
  it("writes only while read_seq === write_seq, and coalesces to the latest", () => {
    const { graph } = createEngineSabs();
    const header = new Int32Array(graph, 0, 4);
    const payload = new Uint8Array(graph, 16);
    const p = new GraphProducer(graph);
    p.submit(Uint8Array.of(1), 1);
    p.submit(Uint8Array.of(2), 2);
    p.submit(Uint8Array.of(3, 3), 3);
    expect([header[Graph.WriteSeq], payload[0]]).toEqual([1, 1]); // reader still owns seq 1
    expect(p.flush()).toBe(false);
    header[Graph.ReadSeq] = 1;
    expect(p.flush()).toBe(true);
    expect([header[Graph.WriteSeq], header[Graph.ByteLen], payload[0]]).toEqual([3, 2, 3]);
    expect(() => p.submit(new Uint8Array(MAX_GRAPH_BYTES + 1), 4)).toThrow(RangeError);
  });

  it("reads tracks and clips in priority order", () => {
    const asset = "ab".repeat(32);
    const bytes = encodeGraph(
      [{ id: uuid(1) }, { id: uuid(2) }, { id: uuid(9) }],
      [
        { id: uuid(20), track: 1, asset, channels: 2, start: 500, end: 900, offset: 7 },
        { id: uuid(10), track: 0, asset, channels: 1, start: 0, end: 100 },
      ],
    );
    const g = readGraph(bytes);
    expect(g.tracks.map((t) => t.trackId)).toEqual([uuid(1), uuid(2), uuid(9)]);
    expect(g.clips.map((c) => c.clipId)).toEqual([uuid(20), uuid(10)]);
    expect(g.clips[0]).toMatchObject({
      assetHash: asset, startSample: 500, endSample: 900, assetOffsetSamples: 7, trackIdx: 1, channels: 2,
    });
    expect(() => readGraph(bytes.subarray(0, bytes.length - 1))).toThrow(/expected/);
    bytes[0] = 0;
    expect(() => readGraph(bytes)).toThrow(/magic/);
  });
});

describe("telemetry", () => {
  it("clears peaks on read and keeps the -1 timer sentinel", () => {
    const tel = new Int32Array(createEngineSabs().telemetry);
    const out = createTelemetryView();
    tel[Tel.InputPeaks + 1] = 5;
    tel[Tel.TrackPeaks + 127] = 6;
    tel[Tel.QuantumUsMax] = -1;
    tel[Tel.TransportSample] = -96_000;
    readTelemetryInto(tel, out);
    expect([out.inputPeaksFixed[1], out.trackPeaksFixed[127], out.quantumUsMax, out.transportSample]).toEqual([5, 6, -1, -96_000]);
    tel[Tel.QuantumUsMax] = 300;
    readTelemetryInto(tel, out);
    expect([out.inputPeaksFixed[1], out.trackPeaksFixed[127], out.quantumUsMax]).toEqual([0, 0, 300]);
    readTelemetryInto(tel, out);
    expect(out.quantumUsMax).toBe(0);
  });
});

describe("timeline", () => {
  it("agrees with a sample-by-sample transport", () => {
    const rnd = seededRandom(3);
    for (let k = 0; k < 300; k++) {
      const loopStart = Math.floor(rnd() * 500);
      const map = {
        seq: 2,
        base: Math.floor(rnd() * 1_400) - 200,
        loopEnabled: rnd() < 0.8,
        loopStart,
        loopEnd: loopStart + 128 + Math.floor(rnd() * 700),
      };
      const startSample = Math.floor(rnd() * 1_200);
      const clip = { startSample, endSample: startSample + 1 + Math.floor(rnd() * 900) };
      const active: boolean[] = [];
      let t = map.base;
      for (let clock = 0; clock < 4_000; clock++) {
        if (clockToTimeline(map, clock) !== t) throw new Error(`case ${k}, clock ${clock}`);
        active.push(t >= clip.startSample && t < clip.endSample);
        t++;
        if (map.loopEnabled && map.base < map.loopEnd && t === map.loopEnd) t = map.loopStart;
      }
      for (const from of [0, 1, 300, 1_000, 1_999]) {
        const next = active.indexOf(true, from);
        const got = nextActiveClock(map, clip, from);
        if (next >= 0) expect(got).toBe(next);
        else expect(got).toBeGreaterThanOrEqual(4_000);
        if (next < 0) continue;
        // Gaps here are all short enough to bridge, so a stream ends only when the clip is over.
        const end = streamEndClock(map, clip, next);
        const last = active.lastIndexOf(true);
        if (end === Infinity) expect(last).toBeGreaterThan(2_000);
        else expect(end).toBe(last + 1);
      }
    }
  });

  it("does not bridge long gaps between loop passes", () => {
    const map = { seq: 2, base: 0, loopEnabled: true, loopStart: 0, loopEnd: 100_000 };
    const clip = { startSample: 10_000, endSample: 20_000 };
    expect(streamEndClock(map, clip, 10_000)).toBe(20_000);
    expect(nextActiveClock(map, clip, 20_000)).toBe(110_000);
  });
});

describe("take placement", () => {
  const take = { captureStart: 0, punchIn: 0, captureEnd: 10_000, rtlSamples: 480, totalSamples: 10_480 };

  it("compensates round-trip latency", () => {
    expect(placeTake(take)).toEqual({ clipStartSample: 0, assetOffsetSamples: 480, lengthSamples: 10_000 });
  });

  it("handles a Bar 1 count-in with C < 0", () => {
    expect(placeTake({ ...take, captureStart: -96_000, totalSamples: 106_480 })).toEqual({
      clipStartSample: 0, assetOffsetSamples: 96_480, lengthSamples: 10_000,
    });
  });

  it("clamps a capture that began after punch-in", () => {
    const late = { captureStart: 1_000, punchIn: 0, captureEnd: 5_000, rtlSamples: 100, totalSamples: 4_100 };
    expect(placeTake(late)).toEqual({ clipStartSample: 900, assetOffsetSamples: 0, lengthSamples: 4_100 });
  });

  it("keeps the latest passes of a very long loop take, at the right offsets", () => {
    const loop = { startSample: 1_000, endSample: 1_200 };
    const captureEnd = 1_200 + 500 * 200 + 50;
    const w = { captureStart: 900, punchIn: 1_100, captureEnd, rtlSamples: 480, totalSamples: captureEnd - 900 + 480 };
    const { passes, dropped } = placePasses(w, loop);
    expect([passes.length, dropped]).toEqual([MAX_LOOP_PASSES, 502 - MAX_LOOP_PASSES]);
    expect(passes.at(-1)).toEqual({
      clipStartSample: 1_000, assetOffsetSamples: 1_200 + 500 * 200 - 900 + 480, lengthSamples: 50,
    });
    expect(passes.at(-2)).toEqual({
      clipStartSample: 1_000, assetOffsetSamples: 1_200 + 499 * 200 - 900 + 480, lengthSamples: 200,
    });
    // Stopped exactly at a wrap: no empty pass.
    expect(placePasses({ ...w, captureEnd: 1_400 }, loop).passes).toHaveLength(2);
    expect(placePasses({ ...w, captureEnd: 1_200 }, loop)).toEqual({
      passes: [{ clipStartSample: 1_100, assetOffsetSamples: 680, lengthSamples: 100 }], dropped: 0,
    });
  });

  it("discards empty takes", () => {
    expect(placeTake({ ...take, captureEnd: 0, totalSamples: 480 })).toBeNull();
  });
});

describe("loopback calibration", () => {
  const chirp = generateChirp();
  const noise = (rnd: () => number) => {
    const u = Math.max(1e-12, rnd());
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
  };
  const capture = (lag: number, gain: number, noiseRms: number, seed = 1) => {
    const rnd = seededRandom(seed);
    const out = new Float32Array(LOOPBACK_CAPTURE_SAMPLES);
    for (let i = 0; i < out.length; i++) {
      const c = i - lag >= 0 && i - lag < CHIRP_SAMPLES ? chirp[i - lag] : 0;
      out[i] = gain * c + (noiseRms > 0 ? noiseRms * noise(rnd) : 0);
    }
    return out;
  };

  it("finds the exact lag, inverted or noisy, across 0..=24_000", () => {
    for (const [lag, gain, rms] of [[0, 1, 0], [1_234, 0.05, 0.002], [24_000, -0.3, 0.01]]) {
      const r = measureLoopback(capture(lag, gain, rms), chirp);
      expect(r).toMatchObject({ ok: true, rtlSamples: lag });
      if (r.ok) expect(r.snrRatio).toBeGreaterThanOrEqual(5);
    }
  });

  it("rejects silence, NaN and noise alone", () => {
    expect(measureLoopback(new Float32Array(LOOPBACK_CAPTURE_SAMPLES), chirp).ok).toBe(false);
    expect(measureLoopback(new Float32Array(LOOPBACK_CAPTURE_SAMPLES).fill(NaN), chirp).ok).toBe(false);
    for (let seed = 1; seed <= 5; seed++) expect(measureLoopback(capture(0, 0, 0.05, seed), chirp).ok).toBe(false);
  });

  it("falls back to reported latency when a browser omits outputLatency", () => {
    expect(baselineRtlSamples({ baseLatency: 0.01 })).toBe(480);
    expect(baselineRtlSamples({ baseLatency: 0.01, outputLatency: NaN })).toBe(480);
    expect(baselineRtlSamples({ baseLatency: 5, outputLatency: 5 })).toBe(24_000);
  });
});
