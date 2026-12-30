import { afterEach, describe, expect, it, vi } from "vitest";
import type { AudioEnginePort, RecordingFinalizedEvent } from "../contracts/index.ts";
import { createTelemetryView } from "../contracts/types.ts";
import { BrowserAudioEngine, HIDDEN_IDLE_SUSPEND_MS, LONG_HIDDEN_RECOVERY_MS, heardContextTime } from "./engine.ts";
import { createAudioEngine } from "./index.ts";
import { Tel } from "./shared/layout.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
});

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

interface FakeAudioContext {
  state: string;
  baseLatency: number;
  sampleRate: number;
  onstatechange: (() => void) | null;
  calls: string[];
  suspendImpl: (() => Promise<void>) | null;
  resumeImpl: (() => Promise<void>) | null;
  setState(next: string): void;
  suspend(): Promise<void>;
  resume(): Promise<void>;
  close(): Promise<void>;
}

/** Boots the engine on fakes whose AudioWorklet and worker only acknowledge their init. */
async function boot(sampleRate: number, initialState: string = "suspended") {
  const posted: { type: string }[] = [];
  let telemetry: Int32Array | null = null;
  class FakeWorker {
    onmessage: ((e: { data: unknown }) => void) | null = null;
    postMessage(m: { type: string; sabs?: { telemetry: SharedArrayBuffer } }) {
      posted.push(m);
      if (m.type === "init") {
        if (m.sabs) telemetry = new Int32Array(m.sabs.telemetry);
        queueMicrotask(() => this.onmessage?.({ data: { type: "ready" } }));
      }
    }
    terminate() {}
  }
  let ctxInstance!: FakeAudioContext;
  vi.stubGlobal("crossOriginIsolated", true);
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("AudioContext", class implements FakeAudioContext {
    state = initialState;
    baseLatency = 0.01;
    sampleRate: number;
    audioWorklet = { addModule: async () => {} };
    destination = {};
    onstatechange: (() => void) | null = null;
    calls: string[] = [];
    suspendImpl: (() => Promise<void>) | null = null;
    resumeImpl: (() => Promise<void>) | null = null;
    constructor(opts: { sampleRate?: number }) {
      if (opts.sampleRate && sampleRate !== opts.sampleRate) throw new Error("NotSupportedError");
      this.sampleRate = sampleRate;
      ctxInstance = this;
    }
    setState(next: string) {
      this.state = next;
      this.onstatechange?.();
    }
    async suspend() {
      this.calls.push("suspend");
      if (this.suspendImpl) {
        await this.suspendImpl();
      }
      this.setState("suspended");
    }
    async resume() {
      this.calls.push("resume");
      if (this.resumeImpl) {
        await this.resumeImpl();
      }
      this.setState("running");
    }
    async close() {
      this.calls.push("close");
      this.setState("closed");
    }
    createMediaStreamSource = () => ({ connect() {}, disconnect() {} });
  });
  vi.stubGlobal("AudioWorkletNode", class {
    port = {
      onmessage: null as ((e: { data: unknown }) => void) | null,
      postMessage: () => queueMicrotask(() => this.port.onmessage?.({ data: { type: "ready", hasPerfTimer: false } })),
    };
    connect() {}
    disconnect() {}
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
  const engine = new BrowserAudioEngine();
  const info = await engine.init(cfg);
  const events: RecordingFinalizedEvent[] = [];
  engine.onRecordingFinalized((e) => events.push(e));
  return { engine, info, events, posted, constraints, ctx: ctxInstance, telemetry: telemetry! };
}

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  document.dispatchEvent(new Event("visibilitychange"));
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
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

describe("BrowserAudioEngine visibility and wake recovery", () => {
  it("suspends an idle AudioContext when hidden and resumes + kicks IO worker on return", async () => {
    const { engine, ctx, posted, telemetry } = await boot(48_000, "running");
    Atomics.store(telemetry, Tel.WorkletRunning, 1);
    Atomics.store(telemetry, Tel.QuantumUsMax, 12_345);

    setDocumentHidden(true);
    await flushMicrotasks();
    expect(ctx.calls).toEqual(["suspend"]);
    expect(ctx.state).toBe("suspended");
    expect(Atomics.load(telemetry, Tel.WorkletRunning)).toBe(0);

    posted.length = 0;
    setDocumentHidden(false);
    await flushMicrotasks();
    expect(ctx.calls).toEqual(["suspend", "resume"]);
    expect(ctx.state).toBe("running");
    expect(Atomics.load(telemetry, Tel.QuantumUsMax)).toBe(0);
    expect(posted.some((m) => m.type === "kick")).toBe(true);

    // Preserves the -1 no-timer sentinel on recovery.
    Atomics.store(telemetry, Tel.QuantumUsMax, -1);
    setDocumentHidden(true);
    await flushMicrotasks();
    setDocumentHidden(false);
    await flushMicrotasks();
    const view = createTelemetryView();
    engine.readTelemetry(view);
    expect(view.quantumUsMax).toBe(-1);

    await engine.dispose();
  });

  it("does not suspend while playing or recording, and suspends after stopping while hidden", async () => {
    vi.useFakeTimers();
    const { engine, ctx, telemetry } = await boot(48_000, "running");

    // Playing: hiding must not kill playback.
    Atomics.store(telemetry, Tel.IsPlaying, 1);
    setDocumentHidden(true);
    await flushMicrotasks();
    expect(ctx.calls).toEqual([]);
    expect(ctx.state).toBe("running");

    // Stopping while hidden triggers idle suspend after the grace window once playback stops.
    engine.sendCommand({ kind: "stop" });
    Atomics.store(telemetry, Tel.IsPlaying, 0);
    vi.advanceTimersByTime(HIDDEN_IDLE_SUSPEND_MS);
    await flushMicrotasks();
    expect(ctx.calls).toEqual(["suspend"]);
    expect(ctx.state).toBe("suspended");

    // Return to foreground and start recording.
    setDocumentHidden(false);
    await flushMicrotasks();
    ctx.calls.length = 0;
    engine.sendCommand(arm);
    await engine.openInputStream();
    engine.sendCommand(record);

    // Hiding and returning after a long pause during recording must NOT cycle suspend->resume.
    setDocumentHidden(true);
    vi.advanceTimersByTime(LONG_HIDDEN_RECOVERY_MS + 5_000);
    setDocumentHidden(false);
    await flushMicrotasks();
    expect(ctx.calls).toEqual([]);
    expect(ctx.state).toBe("running");

    await engine.dispose();
  });

  it("cycles suspend->resume after a long hidden duration while running and serializes concurrent resume()", async () => {
    vi.useFakeTimers();
    const { engine, ctx, posted, telemetry } = await boot(48_000, "running");
    Atomics.store(telemetry, Tel.IsPlaying, 1);

    setDocumentHidden(true);
    await flushMicrotasks();
    expect(ctx.calls).toEqual([]);

    vi.advanceTimersByTime(LONG_HIDDEN_RECOVERY_MS);
    let releaseSuspend!: () => void;
    ctx.suspendImpl = () =>
      new Promise<void>((resolve) => {
        releaseSuspend = resolve;
      });
    posted.length = 0;

    setDocumentHidden(false);
    await flushMicrotasks(2);
    expect(ctx.calls).toEqual(["suspend"]);

    // Concurrent resume() must wait for the in-flight recovery instead of racing it.
    let resumeResolved = false;
    const resumePromise = engine.resume().then(() => {
      resumeResolved = true;
    });
    await flushMicrotasks(2);
    expect(resumeResolved).toBe(false);
    expect(ctx.calls).toEqual(["suspend"]);

    releaseSuspend();
    await resumePromise;
    expect(resumeResolved).toBe(true);
    expect(ctx.calls).toEqual(["suspend", "resume"]);
    expect(ctx.state).toBe("running");
    expect(posted.some((m) => m.type === "kick")).toBe(true);

    await engine.dispose();
  });

  it("resumes on play/live_note after idle suspend, recovers from interrupted state, and cleans up on dispose", async () => {
    const { engine, ctx } = await boot(48_000, "running");

    setDocumentHidden(true);
    await flushMicrotasks();
    expect(ctx.state).toBe("suspended");

    engine.sendCommand({ kind: "play" });
    await flushMicrotasks();
    expect(ctx.state).toBe("running");

    // Live note also resumes an idle-suspended context.
    setDocumentHidden(true);
    await flushMicrotasks();
    expect(ctx.state).toBe("suspended");
    engine.sendCommand({ kind: "live_note", trackId: arm.trackId, pitch: 60, velocity: 100 });
    await flushMicrotasks();
    expect(ctx.state).toBe("running");

    // Audio interruption while visible triggers automatic resume.
    setDocumentHidden(false);
    await flushMicrotasks();
    ctx.calls.length = 0;
    ctx.setState("interrupted");
    await flushMicrotasks();
    expect(ctx.calls).toEqual(["resume"]);
    expect(ctx.state).toBe("running");

    // Dispose detaches the visibilitychange listener.
    await engine.dispose();
    ctx.calls.length = 0;
    setDocumentHidden(true);
    setDocumentHidden(false);
    await flushMicrotasks();
    expect(ctx.calls).toEqual([]);
  });
});
