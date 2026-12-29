import { afterEach, describe, expect, it, vi } from "vitest";
import type { AudioEnginePort, RecordingFinalizedEvent } from "../contracts/index.ts";
import { heardContextTime } from "./engine.ts";
import { createAudioEngine } from "./index.ts";

afterEach(() => vi.unstubAllGlobals());

const cfg = { songId: "song", apiBaseUrl: "", getAuthToken: () => "jwt" };

describe("BrowserAudioEngine.init", () => {
  it("short-circuits before touching SharedArrayBuffer without cross-origin isolation", async () => {
    const touched = vi.fn();
    class Trap {
      constructor() {
        touched();
      }
    }
    for (const name of ["SharedArrayBuffer", "AudioContext", "Worker"]) vi.stubGlobal(name, Trap);
    vi.stubGlobal("crossOriginIsolated", false);
    const engine: AudioEnginePort = createAudioEngine();
    expect(await engine.init(cfg)).toEqual({ sampleRateHz: 0, crossOriginIsolated: false, hasPerfTimer: false });
    expect(touched).not.toHaveBeenCalled();
  });
});

/** Boots the engine on fakes whose AudioWorklet and worker only acknowledge their init. */
async function boot(sampleRate: number) {
  const posted: { type: string }[] = [];
  class FakeWorker {
    onmessage: ((e: { data: unknown }) => void) | null = null;
    postMessage(m: { type: string }) {
      posted.push(m);
      if (m.type === "init") queueMicrotask(() => this.onmessage?.({ data: { type: "ready" } }));
    }
    terminate() {}
  }
  vi.stubGlobal("crossOriginIsolated", true);
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("AudioContext", class {
    state = "suspended";
    baseLatency = 0.01;
    sampleRate: number;
    audioWorklet = { addModule: async () => {} };
    destination = {};
    constructor(opts: { sampleRate?: number }) {
      if (opts.sampleRate && sampleRate !== opts.sampleRate) throw new Error("NotSupportedError");
      this.sampleRate = sampleRate;
    }
    createMediaStreamSource = () => ({ connect() {}, disconnect() {} });
  });
  vi.stubGlobal("AudioWorkletNode", class {
    port = {
      onmessage: null as ((e: { data: unknown }) => void) | null,
      postMessage: () => queueMicrotask(() => this.port.onmessage?.({ data: { type: "ready", hasPerfTimer: false } })),
    };
    connect() {}
  });
  vi.stubGlobal("fetch", async () => new Response(Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0)));
  const constraints: MediaStreamConstraints[] = [];
  vi.stubGlobal("navigator", {
    mediaDevices: {
      getUserMedia: async (c: MediaStreamConstraints) => {
        constraints.push(c);
        return { getTracks: () => [] };
      },
    },
  });
  const engine = createAudioEngine();
  const info = await engine.init(cfg);
  const events: RecordingFinalizedEvent[] = [];
  engine.onRecordingFinalized((e) => events.push(e));
  return { engine, info, events, posted, constraints };
}

const arm = {
  kind: "arm_track", trackId: "01940000-0000-7000-8000-000000000001", inputMode: "mono_ch0",
  monitorEnabled: false, lowLatencyMode: false,
} as const;
const record = { kind: "start_record", punchInSample: 0, countInSamples: 0, autoPunchOutSample: -1, rtlSamples: 0 } as const;

describe("BrowserAudioEngine recording gates", () => {
  it("refuses to record when the device is not at 48 kHz", async () => {
    const { engine, info, events, posted } = await boot(44_100);
    expect(info).toEqual({ sampleRateHz: 44_100, crossOriginIsolated: true, hasPerfTimer: false });
    engine.sendCommand(arm);
    await engine.openInputStream();
    engine.sendCommand(record);
    expect(events).toEqual([{ status: "error", message: "Device 44.1 kHz — switch to 48 kHz" }]);
    expect(posted.some((m) => m.type === "take-track")).toBe(false);
    expect(await engine.runLoopbackCalibration()).toMatchObject({ ok: false });
  });

  it("needs an armed track and an input, and asks for unprocessed audio", async () => {
    const { engine, events, posted, constraints } = await boot(48_000);
    engine.sendCommand(record);
    engine.sendCommand(arm);
    engine.sendCommand(record);
    expect(events.map((e) => e.status)).toEqual(["error", "error"]);
    await engine.openInputStream("mic");
    expect(constraints[0].audio).toMatchObject({
      deviceId: { exact: "mic" }, echoCancellation: false, noiseSuppression: false, autoGainControl: false,
      sampleRate: { ideal: 48_000 },
    });
    engine.sendCommand(record);
    expect(posted.filter((m) => m.type === "take-track").length).toBe(1);
  });
});

describe("heardContextTime", () => {
  const ctx = { currentTime: 10, baseLatency: 0.01, outputLatency: 0.04 };

  it("maps an event to what the speakers played then", () => {
    const getOutputTimestamp = () => ({ contextTime: 9.95, performanceTime: 5_000 });
    expect(heardContextTime({ ...ctx, getOutputTimestamp }, 5_020)).toBeCloseTo(9.97, 6);
  });

  it("falls back to the reported latency before anything has played", () => {
    const getOutputTimestamp = () => ({ contextTime: 0, performanceTime: 0 });
    expect(heardContextTime({ ...ctx, getOutputTimestamp }, 4_990, 5_000)).toBeCloseTo(9.95, 6);
    expect(heardContextTime({ ...ctx, outputLatency: 0 }, 5_000, 5_000)).toBeCloseTo(9.99, 6);
  });
});
