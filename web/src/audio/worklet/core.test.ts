// @vitest-environment node
import { readFileSync } from "node:fs";
import { PerformanceObserver } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { MAX_ASSET_SAMPLES, MAX_SONG_SAMPLES, type AudioCommand } from "../../contracts/types.ts";
import { captureRead } from "../shared/captureRing.ts";
import { CommandProducer, encodeCommand } from "../shared/commands.ts";
import { GraphProducer } from "../shared/graphTransfer.ts";
import { CAPTURE_CAPACITY, CLOCK_STOPPED, Cap, CaptureEnd, Graph, Spec, Tel, Tun, createEngineSabs } from "../shared/layout.ts";
import { CHIRP_SAMPLES, LOOPBACK_CAPTURE_SAMPLES, generateChirp } from "../shared/rtl.ts";
import { createSpectrumTapReader } from "../shared/spectrumRing.ts";
import { encodeGraph, uuid } from "../testing/graphEncoder.ts";
import { MockWasm } from "../testing/mockWasm.ts";
import { Region, Tr } from "./abi.ts";
import { MAX_CUE_QUANTA, WorkletCore, peakToFixed } from "./core.ts";

const TRACK = uuid(1);

/** The core alone; `cue` plays the IO worker's part of releasing Play. */
function setup(opts: { perf?: { now(): number } } = {}) {
  const sabs = createEngineSabs();
  const wasm = new MockWasm();
  const core = new WorkletCore(sabs, wasm, opts.perf ?? null);
  const tel = new Int32Array(sabs.telemetry);
  const cap = new Int32Array(sabs.capture);
  const commands = new CommandProducer(sabs.command);
  const graphs = new GraphProducer(sabs.graph);
  const out = [new Float32Array(128), new Float32Array(128)];
  let session = 0;
  let frame = 1_000_064;
  let overrideSeq = 1;
  let input: Float32Array[] = [];
  const cue = () => void (tel[Tel.CueReadySeq] = tel[Tel.MapSeq]);
  const step = (n = 1) => {
    for (let i = 0; i < n; i++) {
      core.process(input, out, frame);
      frame += 128;
    }
  };
  return {
    sabs, wasm, core, tel, cap, commands, graphs, out, cue, step,
    setInput: (planes: Float32Array[]) => void (input = planes),
    setOverrideSeq: (seq: number) => void (overrideSeq = seq),
    send(cmd: AudioCommand) {
      if (cmd.kind === "start_record" || cmd.kind === "start_note_record" || cmd.kind === "run_loopback_chirp") session++;
      commands.push(encodeCommand(cmd, { overrideSeq, sessionId: session }));
    },
    /** Sends, lets the core publish its new map, and cues it: the next quantum plays. */
    start(cmd: AudioCommand) {
      this.send(cmd);
      step();
      cue();
    },
    drain() {
      const samples = new Float32Array(sabs.capture);
      const left = new Float32Array(CAPTURE_CAPACITY);
      const right = new Float32Array(CAPTURE_CAPACITY);
      const n = captureRead(cap, samples, left, right, CAPTURE_CAPACITY);
      return { left: left.slice(0, n), right: right.slice(0, n) };
    },
    ack: () => void (cap[Cap.AckSessionId] = cap[Cap.SessionId]),
    region: (id: number, word: number) => new Int32Array(wasm.memory.buffer)[(wasm.daw_region_ptr(id) >> 2) + word],
  };
}

const record = (over: Partial<Extract<AudioCommand, { kind: "start_record" }>> = {}): AudioCommand => ({
  kind: "start_record", punchInSample: 0, countInSamples: 0, autoPunchOutSample: -1, rtlSamples: 0, ...over,
});
const arm = (inputMode: "mono_ch0" | "mono_ch1" | "stereo", monitorEnabled = false): AudioCommand => ({
  kind: "arm_track", trackId: TRACK, inputMode, monitorEnabled, lowLatencyMode: false,
});
const constant = (v: number) => new Float32Array(128).fill(v);

describe("live notes", () => {
  it("reach the instrument while stopped, with their track", () => {
    const s = setup();
    s.send({ kind: "live_note", trackId: TRACK, pitch: 60, velocity: 100 });
    s.send({ kind: "live_note", trackId: TRACK, pitch: 60, velocity: 0 });
    s.send({ kind: "release_live_notes" });
    s.step();
    expect(s.wasm.liveNotes).toEqual([[TRACK, 60, 100], [TRACK, 60, 0], "release"]);
  });

  it("routes set_analysis_tap commands and streams captured quanta into spectrum SAB", () => {
    const s = setup();
    const eqId = uuid(77);
    const reader = createSpectrumTapReader(s.sabs.spectrum, 48_000);
    const specRing = new Int32Array(s.sabs.spectrum);
    s.send(arm("stereo", true));
    s.setInput([constant(0.4), constant(0.2)]);

    // Inactive by default: spectrum ring stays idle.
    s.step(2);
    expect(reader.writePos()).toBe(0);

    // Enable pre+post tap on eqId.
    s.send({ kind: "set_analysis_tap", pluginId: eqId, capturePre: true });
    s.step(3);
    expect(s.wasm.analysisTap).toEqual({ pluginId: eqId, capturePre: true });
    expect(reader.epoch()).toBe(1);
    expect(reader.hasPre()).toBe(true);
    expect(reader.writePos()).toBe(3 * 128);
    const post = new Float32Array(128);
    expect(reader.readMono("post", post)).toBe(128);
    expect(post[0]).toBeCloseTo(0.3, 5);

    // Clear tap: epoch bumps, writePos stops advancing.
    const beforeClear = Atomics.load(specRing, Spec.WritePos);
    s.send({ kind: "set_analysis_tap", pluginId: null, capturePre: false });
    s.step(3);
    expect(s.wasm.analysisTap).toEqual({ pluginId: null, capturePre: false });
    expect(reader.epoch()).toBe(2);
    expect(reader.writePos()).toBe(beforeClear);
  });

  it("are recorded with a count-in and round the loop, without the capture ring", () => {
    const s = setup();
    s.send({ kind: "set_loop", enabled: true, startSample: 0, endSample: 1_024 });
    s.send({ kind: "start_note_record", punchInSample: 512, countInSamples: 256 });
    s.step();
    expect(s.tel[Tel.ClockOffset]).toBe(CLOCK_STOPPED);
    s.cue();
    s.step();
    expect(s.tel[Tel.CaptureState]).toBe(1);
    // The quantum at frame 1_000_192 plays song sample 256.
    expect(s.tel[Tel.ClockOffset]).toBe(256 - 1_000_192);
    s.step(2);
    expect(s.tel[Tel.CaptureState]).toBe(2);
    s.step(10);
    expect(s.tel[Tel.TransportSample]).toBe(256 + 13 * 128 - 1_024);
    expect(s.tel[Tel.ClockOffset]).toBe(256 - 1_000_192); // as if it had not wrapped
    expect([s.cap[Cap.SessionId], s.cap[Cap.WritePos]]).toEqual([0, 0]);
    s.send({ kind: "stop_record" });
    s.step();
    expect([s.tel[Tel.CaptureState], s.tel[Tel.IsPlaying]]).toEqual([0, 0]);
    expect(s.tel[Tel.ClockOffset]).toBe(CLOCK_STOPPED);

    // Stopped before it started: nothing is left behind, and an audio take still works.
    s.send({ kind: "start_note_record", punchInSample: 0, countInSamples: 0 });
    s.send({ kind: "stop_record" });
    s.step(2);
    s.start(record());
    s.step(3);
    expect(s.tel[Tel.CaptureState]).toBe(2);
    expect(s.cap[Cap.WritePos]).toBe(3 * 128);
  });
});

describe("transport", () => {
  it("advances the clock monotonically across non-aligned loop wraps", () => {
    const s = setup();
    s.send({ kind: "set_loop", enabled: true, startSample: 100, endSample: 1_001 });
    s.start({ kind: "play" });
    for (let q = 1; q <= 50; q++) {
      s.step();
      const t = q * 128;
      expect(s.tel[Tel.PlaybackClock]).toBe(t);
      expect(s.tel[Tel.TransportSample]).toBe(t < 1_001 ? t : 100 + ((t - 1_001) % 901));
    }
  });

  it("plays linearly from beyond the loop, and ignores degenerate loops", () => {
    const s = setup();
    s.send({ kind: "set_loop", enabled: true, startSample: 0, endSample: 640 });
    s.send({ kind: "seek", sample: 640 });
    s.start({ kind: "play" });
    s.step(10);
    expect(s.tel[Tel.TransportSample]).toBe(640 + 1_280);
    s.send({ kind: "set_loop", enabled: true, startSample: 5, endSample: 5 });
    s.step();
    s.cue();
    s.step(3);
    expect(s.region(Region.Transport, Tr.LoopEnabled)).toBe(0);
    expect(s.tel[Tel.MapSeq] & 1).toBe(0);
  });

  it("starts at once from a cued stop, resets the clock on seek, and stops waiting eventually", () => {
    const s = setup();
    s.step();
    s.cue();
    s.send({ kind: "play" });
    s.step();
    expect([s.tel[Tel.PlaybackClock], s.tel[Tel.IsPlaying]]).toEqual([128, 1]);
    s.send({ kind: "seek", sample: 48_000 });
    s.step();
    expect([s.tel[Tel.TransportSample], s.tel[Tel.PlaybackClock], s.tel[Tel.IsPlaying]]).toEqual([48_000, 0, 1]);
    s.step(MAX_CUE_QUANTA); // the IO worker never answers
    expect(s.tel[Tel.PlaybackClock]).toBe(128);
    expect(s.wasm.seeks.at(-1)).toBe(48_000);
  });

  it("stops at the end of the song", () => {
    const s = setup();
    s.send({ kind: "seek", sample: MAX_SONG_SAMPLES - 200 });
    s.start({ kind: "play" });
    s.step(5);
    expect([s.tel[Tel.TransportSample], s.tel[Tel.IsPlaying]]).toEqual([MAX_SONG_SAMPLES, 0]);
  });
});

describe("graph and overrides", () => {
  const graph = encodeGraph([{ id: TRACK }, { id: uuid(9) }], []);

  it("decodes, publishes read_seq, and seeks after the first graph only", () => {
    const s = setup();
    s.graphs.submit(graph, 1);
    s.step();
    expect([s.tel[Tel.ActiveGraphSeq], new Int32Array(s.sabs.graph)[Graph.ReadSeq]]).toEqual([1, 1]);
    s.graphs.submit(graph, 2);
    s.step();
    expect([s.tel[Tel.ActiveGraphSeq], s.wasm.seeks.length]).toEqual([2, 1]);
  });

  it("releases the slot and keeps the old graph when decoding fails", () => {
    const s = setup();
    s.graphs.submit(graph, 1);
    s.step();
    s.graphs.submit(Uint8Array.of(1, 2, 3), 2);
    s.step();
    expect([s.tel[Tel.ActiveGraphSeq], s.tel[Tel.GraphError]]).toEqual([1, -2]);
    expect(s.graphs.flush()).toBe(true);
    s.graphs.submit(graph, 3);
    s.step();
    expect([s.tel[Tel.ActiveGraphSeq], s.tel[Tel.GraphError]]).toEqual([3, 0]);
  });

  it("clears an override with the committing graph, never leaving one stuck", () => {
    const s = setup();
    const key = `0:${TRACK}:0`;
    const drag = (gainDb: number) => s.send({ kind: "set_track_gain", trackId: TRACK, gainDb });
    s.graphs.submit(graph, 1);
    s.setOverrideSeq(2); // graph 1 is in flight when the drag starts
    drag(-6);
    s.step();
    expect(s.wasm.params.get(key)?.value).toBe(-6);
    s.graphs.submit(graph, 2); // the commit
    s.step();
    expect(s.wasm.params.size).toBe(0);
    drag(-5); // overtaken by the commit that already cleared it
    s.step();
    expect(s.wasm.params.size).toBe(0);
    s.setOverrideSeq(3);
    drag(-4);
    s.send({ kind: "clear_param_override", target: { kind: "track_gain", trackId: TRACK } });
    s.step();
    expect(s.wasm.params.size).toBe(0);
  });
});

describe("input", () => {
  it("meters raw input before recording, without monitoring, clamped before |0", () => {
    const s = setup();
    s.setInput([constant(-0.5), constant(1e9)]);
    s.step();
    expect([s.tel[Tel.InputPeaks], s.tel[Tel.InputPeaks + 1]]).toEqual([500_000, 2_147_000_000]);
    expect(s.out[0][0]).toBe(0);
    expect([peakToFixed(Infinity), peakToFixed(NaN), peakToFixed(-1)]).toEqual([2_147_000_000, 0, 0]);
  });

  it("maps channel modes and survives inputs[0] == []", () => {
    const s = setup();
    const heard = (mode: "mono_ch0" | "mono_ch1" | "stereo", planes: Float32Array[]) => {
      s.send(arm(mode, true));
      s.setInput(planes);
      s.step();
      return [s.out[0][5], s.out[1][5]];
    };
    const stereo = [constant(0.25), constant(0.5)];
    expect(heard("mono_ch0", stereo)).toEqual([0.25, 0.25]);
    expect(heard("mono_ch1", stereo)).toEqual([0.5, 0.5]);
    expect(heard("stereo", stereo)).toEqual([0.25, 0.5]);
    expect(heard("mono_ch1", [constant(0.25)])).toEqual([0.25, 0.25]);
    expect(heard("stereo", [])).toEqual([0, 0]);
    expect(s.region(Region.Transport, Tr.ArmedTrackId)).not.toBe(0);
  });

  it("reports -1 without a timer and a maximum with one", () => {
    expect(setup().tel[Tel.QuantumUsMax]).toBe(-1);
    let now = 0;
    const s = setup({ perf: { now: () => (now += 0.5) } });
    s.step();
    expect(s.tel[Tel.QuantumUsMax]).toBe(500);
  });
});

describe("capture FSM", () => {
  it("counts in from C < 0, records, stamps E and drains exactly rtl samples", () => {
    const s = setup();
    s.send(arm("stereo"));
    s.start(record({ countInSamples: 300, rtlSamples: 200 }));
    s.setInput([constant(0.25), constant(0.5)]);
    s.step();
    expect([s.cap[Cap.StartTransport], s.tel[Tel.CaptureState]]).toEqual([-300, 1]);
    s.step(2); // the third quantum contains sample 0
    expect(s.tel[Tel.CaptureState]).toBe(2);
    s.step(5);
    s.send({ kind: "stop_record" });
    s.step();
    expect([s.cap[Cap.EndTransport], s.tel[Tel.CaptureState], s.tel[Tel.IsPlaying]]).toEqual([724, 3, 0]);
    s.step();
    expect([s.tel[Tel.CaptureState], s.cap[Cap.EndReason]]).toEqual([0, CaptureEnd.Complete]);
    const { left, right } = s.drain();
    expect(left.length).toBe(724 + 300 + 200);
    expect([left[0], right.at(-1)]).toEqual([0.25, 0.5]);
  });

  it("aborts a count-in without a tail", () => {
    const s = setup();
    s.start(record({ countInSamples: 96_000, rtlSamples: 5_000 }));
    s.step(3);
    s.send({ kind: "stop_record" });
    s.step();
    expect([s.tel[Tel.CaptureState], s.cap[Cap.EndReason]]).toEqual([0, CaptureEnd.Aborted]);
  });

  it("reports a take stopped before it began as aborted", () => {
    const s = setup();
    s.send(record());
    s.send({ kind: "stop_record" });
    s.step();
    expect([s.cap[Cap.SessionId], s.cap[Cap.EndReason], s.tel[Tel.IsPlaying]]).toEqual([1, CaptureEnd.Aborted, 0]);
  });

  it("goes round the loop without losing a sample, and stamps E on the unwrapped clock", () => {
    const s = setup();
    s.send({ kind: "set_loop", enabled: true, startSample: 100, endSample: 1_001 });
    s.start(record({ punchInSample: 300, countInSamples: 500, rtlSamples: 777 }));
    let n = 0;
    const next = (quanta: number) => {
      for (let q = 0; q < quanta; q++) {
        s.setInput([Float32Array.from({ length: 128 }, () => n++)]);
        s.step();
        const t = -200 + (q + 1) * 128;
        if (quanta === 40) expect(s.tel[Tel.TransportSample]).toBe(t < 1_001 ? t : 100 + ((t - 1_001) % 901));
      }
    };
    next(40);
    expect([s.cap[Cap.StartTransport], s.cap[Cap.LoopStart], s.cap[Cap.LoopEnd]]).toEqual([-200, 100, 1_001]);
    // The heard clock never goes back.
    expect(s.tel[Tel.ClockOffset]).toBe(-200 - 1_000_192);
    s.send({ kind: "stop_record" });
    next(10);
    expect([s.cap[Cap.EndTransport], s.cap[Cap.EndReason]]).toEqual([-200 + 40 * 128, CaptureEnd.Complete]);
    const { left } = s.drain();
    expect(left.length).toBe(40 * 128 + 777);
    expect(left.every((v, i) => v === i)).toBe(true);
  });

  it("holds the loop while recording, and takes the new one at Stop", () => {
    const s = setup();
    s.send({ kind: "set_loop", enabled: true, startSample: 0, endSample: 512 });
    s.start(record());
    s.step(2);
    s.send({ kind: "set_loop", enabled: false, startSample: 0, endSample: 4_096 });
    s.step(4);
    expect([s.tel[Tel.TransportSample], s.tel[Tel.PlaybackClock]]).toEqual([256, 768]);
    s.send({ kind: "stop_record" });
    s.step();
    expect([s.tel[Tel.MapLoopEnabled], s.tel[Tel.MapLoopEnd]]).toEqual([0, 4_096]);
  });

  it("ends a loop take at the asset limit, and one that loops at the end of the song does not end early", () => {
    const s = setup();
    s.send({ kind: "set_loop", enabled: true, startSample: MAX_SONG_SAMPLES - 512, endSample: MAX_SONG_SAMPLES });
    s.start(record({ punchInSample: MAX_SONG_SAMPLES - 512, rtlSamples: 300 }));
    s.step(20);
    expect([s.tel[Tel.CaptureState], s.tel[Tel.IsPlaying]]).toEqual([2, 1]);
    // An hour later.
    const core = s.core as unknown as { clock: number; captured: number };
    core.clock = core.captured = MAX_ASSET_SAMPLES - 1_024;
    s.step(20);
    expect(s.cap[Cap.EndTransport] - s.cap[Cap.StartTransport] + 300).toBe(MAX_ASSET_SAMPLES);
    expect([s.tel[Tel.CaptureState], s.cap[Cap.EndReason], s.tel[Tel.IsPlaying]]).toEqual([0, CaptureEnd.Complete, 0]);
    expect(core.captured).toBe(MAX_ASSET_SAMPLES);
  });

  it("records linearly from the loop end on, through a count-in inside the loop, then loops again", () => {
    const s = setup();
    s.send({ kind: "set_loop", enabled: true, startSample: 0, endSample: 512 });
    s.start(record({ punchInSample: 512, countInSamples: 256 }));
    s.step(8);
    expect([s.tel[Tel.TransportSample], s.cap[Cap.LoopEnd]]).toEqual([1_280, 0]);
    s.send({ kind: "stop_record" });
    s.send({ kind: "seek", sample: 0 });
    s.start({ kind: "play" });
    s.step(5);
    expect(s.tel[Tel.TransportSample]).toBe(128);
  });

  it("punches out mid-quantum and keeps playing", () => {
    const s = setup();
    s.start(record({ autoPunchOutSample: 1_000, rtlSamples: 50 }));
    s.step(20);
    expect([s.cap[Cap.EndTransport], s.cap[Cap.EndReason], s.tel[Tel.IsPlaying]]).toEqual([1_000, 1, 1]);
    expect(s.drain().left.length).toBe(1_050);
  });

  it("auto-stops at the end of the song and drains the tail", () => {
    const s = setup();
    s.start(record({ punchInSample: MAX_SONG_SAMPLES - 1_000, rtlSamples: 300 }));
    s.step(20);
    expect([s.cap[Cap.EndTransport], s.tel[Tel.CaptureState], s.tel[Tel.IsPlaying]]).toEqual([MAX_SONG_SAMPLES, 0, 0]);
    expect(s.drain().left.length).toBe(1_300);
  });

  it("holds take N+1 until take N is acknowledged", () => {
    const s = setup();
    s.start(record());
    s.step(2);
    s.send({ kind: "stop_record" });
    s.step();
    s.start(record({ punchInSample: 4_800 }));
    s.step(5);
    expect([s.cap[Cap.SessionId], s.tel[Tel.PlaybackClock]]).toEqual([1, 0]);
    s.ack();
    s.step();
    expect([s.cap[Cap.SessionId], s.cap[Cap.StartTransport], s.tel[Tel.CaptureState]]).toEqual([2, 4_800, 2]);
  });

  it("replaces samples lost to an overrun with silence, keeping later audio aligned", () => {
    const s = setup();
    s.start(record());
    let q = 0;
    const next = () => {
      s.setInput([constant(++q)]);
      s.step();
    };
    const ringQuanta = CAPTURE_CAPACITY / 128;
    for (let i = 0; i < ringQuanta + 3; i++) next();
    expect([s.cap[Cap.OverrunCount], s.tel[Tel.CaptureOverrunCount]]).toEqual([3, 3]);
    const first = s.drain().left;
    expect(first.at(-1)).toBe(ringQuanta);
    for (let i = 0; i < 20; i++) next();
    const rest = s.drain().left;
    expect(rest.length).toBe(23 * 128);
    for (let i = 0; i < 23; i++) expect([0, ringQuanta + i + 1]).toContain(rest[i * 128]);
    expect(rest.at(-1)).toBe(q);
  });

  it("plays only the chirp while calibrating and captures a fixed window", () => {
    const s = setup();
    s.send(arm("mono_ch0", true));
    s.setInput([constant(0.5)]);
    s.send({ kind: "run_loopback_chirp" });
    s.step();
    const chirp = generateChirp();
    expect([...s.out[0]]).toEqual([...chirp.subarray(0, 128)]);
    expect(s.tel[Tel.CaptureState]).toBe(0);
    s.step(Math.ceil(LOOPBACK_CAPTURE_SAMPLES / 128));
    expect(s.cap[Cap.EndReason]).toBe(CaptureEnd.Complete);
    expect(s.drain().left.length).toBe(LOOPBACK_CAPTURE_SAMPLES);
    expect(CHIRP_SAMPLES).toBeLessThan(LOOPBACK_CAPTURE_SAMPLES);
  });
});

describe("hot path", () => {
  const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
  const strip = (code: string) => code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const between = (code: string, from: string, to: string) => {
    const start = code.indexOf(from);
    const end = code.indexOf(to, start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    return strip(code.slice(start, end));
  };

  it("contains no construct that allocates or needs a missing global", () => {
    const sources = [
      between(read("./core.ts"), "// ─── Audio thread", "\n}\n"),
      between(read("../shared/playbackSlots.ts"), "export function ackEpoch", "// ─── Producer"),
      between(read("../shared/captureRing.ts"), "export function captureSpace", "/** IO worker"),
      between(read("../shared/tunerRing.ts"), "export function tunerWrite", "/** IO worker"),
      between(read("../shared/spectrumRing.ts"), "export function spectrumReset", "/** Main thread"),
    ];
    for (const code of sources) {
      for (const banned of [
        /=>/, /\bnew\b/, /\.\.\./, /\bof\b/, /subarray|slice|\.set\(/, /BigInt|\dn\b/, /postMessage/,
        /\bthrow\b|\btry\b/, /=\s*[[{]|\(\s*[[{]|return\s*[[{]/, /TextDecoder|fetch|URL|console/, /`/,
      ]) {
        expect(code).not.toMatch(banned);
      }
    }
  });

  it("does not grow the heap over 200_000 quanta", async () => {
    // Without a collection in between, the heap difference is everything that was allocated.
    let collections = 0;
    const observer = new PerformanceObserver((list) => void (collections += list.getEntries().length));
    const s = setup();
    s.wasm.daw_process = () => {}; // measure the shell, not the mock
    new Int32Array(s.sabs.tuner)[Tun.Enabled] = 1;
    s.setInput([constant(0.1), constant(0.2)]);
    s.send({ kind: "set_loop", enabled: true, startSample: 0, endSample: 10_007 });
    s.start(record());
    const stepDrained = (thousands: number) => {
      for (let i = 0; i < thousands; i++) {
        s.step(1_000);
        s.cap[Cap.ReadPos] = s.cap[Cap.WritePos];
      }
    };
    stepDrained(20);
    await new Promise((resolve) => setTimeout(resolve, 20));
    observer.observe({ entryTypes: ["gc"] });
    const before = process.memoryUsage().heapUsed;
    stepDrained(200);
    const perQuantum = (process.memoryUsage().heapUsed - before) / 200_000;
    await new Promise((resolve) => setTimeout(resolve, 20));
    observer.disconnect();
    expect(collections).toBe(0);
    expect([s.cap[Cap.OverrunCount], s.tel[Tel.CaptureState]]).toEqual([0, 2]);
    expect(perQuantum).toBeLessThan(8); // less than one object header per quantum
  }, 20_000);
});
