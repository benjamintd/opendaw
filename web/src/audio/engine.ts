/** Main-thread `AudioEnginePort`: Web Audio, devices and wiring. The work happens elsewhere. */
import {
  ASSET_CHUNK_SAMPLES,
  CANONICAL_SAMPLE_RATE_HZ,
  MAX_RTL_SAMPLES,
  type AssetHash,
  type AudioAssetDto,
  type AudioCommand,
  type EntityId,
  type LivePeaksPacket,
  type OnsetAnalysis,
  type PackProgress,
  type RecordingFinalizedEvent,
  type SpectrumTapReader,
  type TelemetryView,
} from "../contracts/types.ts";
import { AudioTooLongError, type AudioEnginePort, type AuditionRequest } from "../contracts/ports.ts";
import { decodeTo48k } from "./decode.ts";
import { AuditionPlayer } from "./audition/auditionPlayer.ts";
import { startOnsetAnalysis, type AssetRange } from "./onsets/onsetJob.ts";
import type { FromIo, IoCall, IoResults, ToIo } from "./io/messages.ts";
import { CommandProducer, encodeCommand } from "./shared/commands.ts";
import { GraphProducer } from "./shared/graphTransfer.ts";
import { CLOCK_STOPPED, Tel, createEngineSabs } from "./shared/layout.ts";
import { baselineRtlSamples, type LoopbackResult } from "./shared/rtl.ts";
import { createSpectrumTapReader } from "./shared/spectrumRing.ts";
import { readTelemetryInto } from "./shared/telemetry.ts";
import { PROCESSOR_NAME, type WorkletInit, type WorkletReady } from "./worklet/messages.ts";
// `?worker&url` makes Vite bundle the module; a plain `new URL("./processor.ts")` would ship TypeScript.
import processorUrl from "./worklet/processor.ts?worker&url";

const WASM_URL = "/wasm/daw_worklet.wasm";
/** Retry interval for a graph or commands that found their SAB busy. */
const FLUSH_MS = 8;
const FLUSH_SUSPENDED_MS = 100;
const LOOPBACK_TIMEOUT_MS = 5_000;
/** Grace period before suspending an AudioContext that became idle while hidden. */
export const HIDDEN_IDLE_SUSPEND_MS = 1_000;
/**
 * Hidden duration after which a still-running AudioContext cycles suspend→resume on return
 * to recover from macOS/Chromium CoreAudio throttling or system sleep.
 */
export const LONG_HIDDEN_RECOVERY_MS = 15_000;

type AudioContextWithSink = AudioContext & { setSinkId?: (id: string) => Promise<void> };

interface Runtime {
  ctx: AudioContextWithSink;
  node: AudioWorkletNode;
  worker: Worker;
  telemetry: Int32Array;
  commands: CommandProducer;
  graphs: GraphProducer;
  spectrumReader: SpectrumTapReader;
}

interface OpenInput {
  stream: MediaStream;
  source: MediaStreamAudioSourceNode;
}

async function compileWorklet(): Promise<WebAssembly.Module> {
  const response = await fetch(WASM_URL);
  if (!response.ok) throw new Error(`${WASM_URL}: HTTP ${response.status}`);
  // Not `compileStreaming`: it rejects servers that send the wrong MIME type.
  return WebAssembly.compile(await response.arrayBuffer());
}

function createContext(): AudioContextWithSink {
  try {
    return new AudioContext({ sampleRate: CANONICAL_SAMPLE_RATE_HZ, latencyHint: "interactive" });
  } catch {
    // The hardware refuses 48 kHz: play at its rate, but recording stays disabled.
    return new AudioContext({ latencyHint: "interactive" });
  }
}

/** The context time whose sound left the speakers at `timeMs`. */
export function heardContextTime(
  ctx: Pick<AudioContext, "currentTime" | "baseLatency" | "outputLatency"> & Partial<Pick<AudioContext, "getOutputTimestamp">>,
  timeMs: number,
  nowMs = performance.now(),
): number {
  const { contextTime, performanceTime } = ctx.getOutputTimestamp?.() ?? {};
  // Both are 0 until the device has played something.
  if (contextTime && performanceTime) return contextTime + (timeMs - performanceTime) / 1_000;
  return ctx.currentTime - (ctx.outputLatency || ctx.baseLatency || 0) + (timeMs - nowMs) / 1_000;
}

function bootWorklet(node: AudioWorkletNode, init: WorkletInit): Promise<boolean> {
  return new Promise((resolve, reject) => {
    node.port.onmessage = ({ data }: MessageEvent<WorkletReady>) => {
      if (data.type === "ready") resolve(data.hasPerfTimer);
      else reject(new Error(`AudioWorklet failed to start: ${data.message}`));
    };
    node.port.postMessage(init, [init.residentPort]);
  });
}

export class BrowserAudioEngine implements AudioEnginePort {
  private runtime: Runtime | null = null;
  private getAuthToken: () => string = () => "";
  private server = { apiBaseUrl: "", songId: "" };
  private auditions: AuditionPlayer | null = null;
  private input: OpenInput | null = null;
  /** Bumped by every open/close, so a slow permission prompt cannot reopen a closed input. */
  private inputGeneration = 0;
  private devices: { inputDeviceId?: string; outputDeviceId?: string } = {};
  private armedTrackId: EntityId | null = null;
  private graphSeq = 0;
  private nextId = 1;
  /** Session between `start_record` and its finalized event. */
  private recording: { sessionId: number; stopped: boolean } | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private hiddenIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private removeVisibilityListener: (() => void) | null = null;
  private suspendedByIdle = false;
  private hiddenAtWallMs: number | null = null;
  private hiddenAtMonoMs: number | null = null;
  private suspendInFlight: Promise<void> | null = null;
  private recovery: Promise<void> | null = null;
  private loopback: ((result: LoopbackResult) => void) | null = null;
  private readonly calls = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private unhydrated: ReadonlySet<AssetHash> = new Set();
  private readonly hydrationListeners = new Set<(hashes: ReadonlySet<AssetHash>) => void>();
  private readonly packProgress = new Map<number, PackProgress>();
  private readonly packListeners = new Set<(progress: PackProgress) => void>();
  private readonly peaksListeners = new Set<(packet: LivePeaksPacket) => void>();
  private readonly tunerListeners = new Set<(hz: number | null) => void>();
  private readonly finalizedListeners = new Set<(event: RecordingFinalizedEvent) => void>();

  async init(cfg: { songId: string; apiBaseUrl: string; getAuthToken: () => string }): Promise<{
    sampleRateHz: number;
    crossOriginIsolated: boolean;
    hasPerfTimer: boolean;
  }> {
    // Must come first: without isolation `SharedArrayBuffer` does not even exist.
    if (!globalThis.crossOriginIsolated) {
      return { sampleRateHz: 0, crossOriginIsolated: false, hasPerfTimer: false };
    }
    if (this.runtime) throw new Error("audio engine already initialised");
    this.getAuthToken = cfg.getAuthToken;
    this.server = {
      apiBaseUrl: new URL(cfg.apiBaseUrl || "/", globalThis.location.href).href.replace(/\/+$/, ""),
      songId: cfg.songId,
    };

    const ctx = createContext();
    const worker = new Worker(new URL("./io/worker.ts", import.meta.url), { type: "module" });
    try {
      const sabs = createEngineSabs();
      const [module] = await Promise.all([compileWorklet(), ctx.audioWorklet.addModule(processorUrl)]);
      const node = new AudioWorkletNode(ctx, PROCESSOR_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      const { port1, port2 } = new MessageChannel();
      const [hasPerfTimer] = await Promise.all([
        bootWorklet(node, { module, sabs, residentPort: port1 }),
        this.bootWorker(worker, {
          type: "init",
          sabs,
          residentPort: port2,
          ...this.server,
        }),
      ]);
      const telemetry = new Int32Array(sabs.telemetry);
      const runtime: Runtime = {
        ctx,
        node,
        worker,
        telemetry,
        commands: new CommandProducer(sabs.command),
        graphs: new GraphProducer(sabs.graph),
        spectrumReader: createSpectrumTapReader(sabs.spectrum, ctx.sampleRate),
      };
      this.runtime = runtime;
      let lastCtxState: string = ctx.state;
      const onStateChange = () => {
        if (this.runtime !== runtime) return;
        const state = ctx.state as string;
        const prev = lastCtxState;
        lastCtxState = state;
        if (state !== "running") Atomics.store(telemetry, Tel.WorkletRunning, 0);
        if (state === "running") {
          this.suspendedByIdle = false;
        } else if (state === "interrupted" && prev !== "interrupted" && !this.isDocumentHidden()) {
          void this.recoverContext(runtime, false);
        }
      };
      ctx.onstatechange = onStateChange;
      if (ctx.state !== "running") Atomics.store(telemetry, Tel.WorkletRunning, 0);
      if (typeof document !== "undefined") {
        const onVisibilityChange = () => this.onVisibilityChange();
        document.addEventListener("visibilitychange", onVisibilityChange);
        this.removeVisibilityListener = () => document.removeEventListener("visibilitychange", onVisibilityChange);
        if (document.hidden) {
          this.recordHidden();
          if (this.isIdleForSuspend() && ctx.state === "running") void this.suspendForIdle(runtime);
        }
      }
      node.onprocessorerror = () => {
        Atomics.store(telemetry, Tel.WorkletRunning, 0);
        this.failRecording("The audio engine stopped unexpectedly");
      };
      node.connect(ctx.destination);
      return { sampleRateHz: ctx.sampleRate, crossOriginIsolated: true, hasPerfTimer };
    } catch (error) {
      worker.terminate();
      await ctx.close();
      throw error;
    }
  }

  private bootWorker(worker: Worker, init: Extract<ToIo, { type: "init" }>): Promise<void> {
    return new Promise((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<FromIo>) => {
        if (data.type === "ready") resolve();
        else if (data.type === "failed") reject(new Error(`IO worker failed to start: ${data.message}`));
        else this.onWorkerMessage(worker, data);
      };
      worker.onerror = (event) => {
        reject(new Error(`IO worker: ${event.message}`));
        this.failRecording(`The IO worker crashed: ${event.message}`);
      };
      worker.postMessage(init, [init.residentPort]);
    });
  }

  private onWorkerMessage(worker: Worker, message: FromIo): void {
    switch (message.type) {
      case "token-request": {
        const reply: ToIo = { type: "token", id: message.id, token: this.getAuthToken() };
        worker.postMessage(reply);
        break;
      }
      case "hydration":
        this.unhydrated = new Set(message.unhydrated);
        for (const cb of this.hydrationListeners) cb(this.unhydrated);
        break;
      case "pack-progress":
        this.packProgress.set(message.progress.pack, message.progress);
        for (const cb of this.packListeners) cb(message.progress);
        break;
      case "live-peaks":
        for (const cb of this.peaksListeners) cb(message.packet);
        break;
      case "take":
        // An earlier take may finish uploading while the next one records.
        if (this.recording?.sessionId === message.sessionId) {
          this.recording = null;
          this.scheduleHiddenIdleSuspend();
        }
        this.emitFinalized(message.event);
        break;
      case "tuner-pitch":
        for (const cb of this.tunerListeners) cb(message.hz);
        break;
      case "loopback":
        this.loopback?.(message.result);
        break;
      case "result": {
        const call = this.calls.get(message.id);
        this.calls.delete(message.id);
        if (message.ok) call?.resolve(message.value);
        else call?.reject(new Error(message.message));
        break;
      }
    }
  }

  private emitFinalized(event: RecordingFinalizedEvent): void {
    for (const cb of this.finalizedListeners) cb(event);
  }

  private failRecording(message: string): void {
    if (!this.recording) return;
    this.recording = null;
    this.scheduleHiddenIdleSuspend();
    this.emitFinalized({ status: "error", message });
  }

  private requireRuntime(): Runtime {
    if (!this.runtime) throw new Error("audio engine not initialised");
    return this.runtime;
  }

  private post(message: ToIo, transfer: Transferable[] = []): void {
    this.requireRuntime().worker.postMessage(message, transfer);
  }

  private call<C extends IoCall>(call: C, transfer: Transferable[] = []): Promise<IoResults[C["method"]]> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.post({ type: "call", id, call }, transfer);
    });
  }

  async resume(): Promise<void> {
    const runtime = this.requireRuntime();
    this.clearHiddenIdleTimer();
    if (this.suspendInFlight) {
      await this.suspendInFlight;
      if (this.runtime !== runtime) return;
    }
    if (this.recovery) {
      await this.recovery;
      if (this.runtime !== runtime) return;
    }
    if ((runtime.ctx.state as string) !== "running") {
      await runtime.ctx.resume();
      if (this.runtime !== runtime) return;
      this.suspendedByIdle = false;
      this.scheduleFlush();
      this.post({ type: "kick" });
    } else {
      this.suspendedByIdle = false;
    }
  }

  // ─── Visibility & AudioContext lifecycle ──────────────────────────────────

  private isDocumentHidden(): boolean {
    return typeof document !== "undefined" && document.hidden;
  }

  private recordHidden(): void {
    this.hiddenAtWallMs = Date.now();
    this.hiddenAtMonoMs = performance.now();
  }

  private consumeHiddenDurationMs(): number {
    const wall = this.hiddenAtWallMs === null ? 0 : Math.max(0, Date.now() - this.hiddenAtWallMs);
    const mono = this.hiddenAtMonoMs === null ? 0 : Math.max(0, performance.now() - this.hiddenAtMonoMs);
    this.hiddenAtWallMs = null;
    this.hiddenAtMonoMs = null;
    return Math.max(wall, mono);
  }

  private isIdleForSuspend(): boolean {
    const runtime = this.runtime;
    if (!runtime) return false;
    return (
      Atomics.load(runtime.telemetry, Tel.IsPlaying) === 0 &&
      this.recording === null &&
      this.loopback === null &&
      this.input === null &&
      this.tunerListeners.size === 0
    );
  }

  private onVisibilityChange(): void {
    const runtime = this.runtime;
    if (!runtime) return;
    if (this.isDocumentHidden()) {
      this.recordHidden();
      this.clearHiddenIdleTimer();
      if (this.isIdleForSuspend() && (runtime.ctx.state === "running" || this.recovery !== null)) {
        void this.suspendForIdle(runtime);
      }
      return;
    }

    const hiddenMs = this.consumeHiddenDurationMs();
    this.clearHiddenIdleTimer();
    const state = runtime.ctx.state as string;
    if (state === "closed") return;

    if (this.suspendedByIdle || this.suspendInFlight !== null || state === "interrupted") {
      void this.recoverContext(runtime, false);
      return;
    }
    if (
      hiddenMs >= LONG_HIDDEN_RECOVERY_MS &&
      state === "running" &&
      this.recording === null &&
      this.loopback === null
    ) {
      void this.recoverContext(runtime, true);
      return;
    }
    if (state === "running") {
      this.scheduleFlush();
      this.post({ type: "kick" });
    }
  }

  private suspendForIdle(runtime: Runtime): Promise<void> {
    if (this.suspendInFlight) return this.suspendInFlight;
    const task = (async () => {
      try {
        if (this.recovery) await this.recovery;
        if (this.runtime !== runtime || !this.isDocumentHidden() || !this.isIdleForSuspend()) return;
        if (runtime.ctx.state !== "running") return;
        this.suspendedByIdle = true;
        await runtime.ctx.suspend();
        if (this.runtime !== runtime) return;
        Atomics.store(runtime.telemetry, Tel.WorkletRunning, 0);
      } catch {
        if (this.runtime === runtime && runtime.ctx.state === "running") {
          this.suspendedByIdle = false;
        }
      }
    })().finally(() => {
      if (this.suspendInFlight === task) this.suspendInFlight = null;
    });
    this.suspendInFlight = task;
    return task;
  }

  private recoverContext(runtime: Runtime, cycleSuspend: boolean): Promise<void> {
    if (this.recovery) return this.recovery;
    const task = (async () => {
      try {
        if (this.suspendInFlight) await this.suspendInFlight;
        if (this.runtime !== runtime) return;
        const state = runtime.ctx.state as string;
        if (state === "closed") return;
        let didSuspend = false;
        if (cycleSuspend && state === "running") {
          this.suspendedByIdle = true;
          await runtime.ctx.suspend();
          if (this.runtime !== runtime) return;
          Atomics.store(runtime.telemetry, Tel.WorkletRunning, 0);
          didSuspend = true;
        }
        if (didSuspend || (runtime.ctx.state as string) !== "running") {
          await runtime.ctx.resume();
          if (this.runtime !== runtime) return;
        }
        this.suspendedByIdle = false;
        if (Atomics.load(runtime.telemetry, Tel.QuantumUsMax) > 0) {
          Atomics.store(runtime.telemetry, Tel.QuantumUsMax, 0);
        }
        this.scheduleFlush();
        this.post({ type: "kick" });
      } catch {
        // Auto-resume without a user gesture can be rejected; the next `resume()` or command retries.
      }
    })().finally(() => {
      if (this.recovery === task) this.recovery = null;
    });
    this.recovery = task;
    return task;
  }

  private scheduleHiddenIdleSuspend(): void {
    if (!this.runtime || !this.isDocumentHidden() || this.suspendedByIdle || this.hiddenIdleTimer !== null) return;
    this.hiddenIdleTimer = setTimeout(() => {
      this.hiddenIdleTimer = null;
      const runtime = this.runtime;
      if (!runtime || !this.isDocumentHidden() || !this.isIdleForSuspend()) return;
      if (runtime.ctx.state === "running") void this.suspendForIdle(runtime);
    }, HIDDEN_IDLE_SUSPEND_MS);
  }

  private clearHiddenIdleTimer(): void {
    if (this.hiddenIdleTimer === null) return;
    clearTimeout(this.hiddenIdleTimer);
    this.hiddenIdleTimer = null;
  }

  private ensureActiveForCommand(): void {
    this.clearHiddenIdleTimer();
    const runtime = this.runtime;
    if (!runtime) return;
    if (
      !this.suspendedByIdle &&
      this.suspendInFlight === null &&
      this.recovery === null &&
      (runtime.ctx.state as string) !== "interrupted"
    ) {
      return;
    }
    void this.resume().catch(() => undefined);
  }

  // ─── Devices ──────────────────────────────────────────────────────────────

  async setDevices(cfg: { inputDeviceId?: string; outputDeviceId?: string }): Promise<void> {
    const { ctx } = this.requireRuntime();
    const previous = this.devices;
    this.devices = { ...cfg };
    if (cfg.outputDeviceId !== previous.outputDeviceId) {
      if (ctx.setSinkId) await ctx.setSinkId(cfg.outputDeviceId ?? "");
      else if (cfg.outputDeviceId) console.warn("[daw-audio] this browser cannot select an output device");
    }
    if (this.input && cfg.inputDeviceId !== previous.inputDeviceId) await this.openInputStream();
  }

  async openInputStream(deviceId: string | undefined = this.devices.inputDeviceId): Promise<void> {
    const { ctx, node } = this.requireRuntime();
    this.closeInputStream();
    const generation = this.inputGeneration;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        sampleRate: { ideal: CANONICAL_SAMPLE_RATE_HZ },
        channelCount: { ideal: 2 },
      },
    });
    if (generation !== this.inputGeneration) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    const source = ctx.createMediaStreamSource(stream);
    source.connect(node);
    this.input = { stream, source };
    this.clearHiddenIdleTimer();
  }

  closeInputStream(): void {
    this.inputGeneration++;
    if (!this.input) return;
    this.input.source.disconnect();
    for (const track of this.input.stream.getTracks()) track.stop();
    this.input = null;
    this.scheduleHiddenIdleSuspend();
  }

  // ─── Assets ───────────────────────────────────────────────────────────────

  syncSongAssets(assets: AudioAssetDto[]): void {
    this.post({ type: "assets", assets });
  }

  getAssetPeaks(peaksHash: AssetHash): Promise<Int16Array | null> {
    return this.call({ method: "peaks", hash: peaksHash });
  }

  analyzeOnsets(range: AssetRange, onProgress: (percent: number) => void): OnsetAnalysis {
    return startOnsetAnalysis({ ...range, ...this.server, token: this.getAuthToken() }, onProgress);
  }

  audition(request: AuditionRequest): void {
    if (!this.runtime) return;
    this.auditions ??= new AuditionPlayer(this.runtime.ctx);
    void this.resume().catch(() => undefined);
    this.auditions.play({ ...request, ...this.server, token: this.getAuthToken() });
  }

  stopAudition(): void {
    this.auditions?.stop();
  }

  onPackProgress(cb: (progress: PackProgress) => void): () => void {
    this.packListeners.add(cb);
    for (const progress of this.packProgress.values()) cb(progress);
    return () => this.packListeners.delete(cb);
  }

  onAssetHydrationChange(cb: (unhydratedHashes: ReadonlySet<AssetHash>) => void): () => void {
    this.hydrationListeners.add(cb);
    if (this.unhydrated.size > 0) cb(this.unhydrated);
    return () => this.hydrationListeners.delete(cb);
  }

  async importAudioFile(file: File, maxFrames = Infinity): Promise<AudioAssetDto> {
    this.requireRuntime();
    const audio = await decodeTo48k(file);
    if (audio.length > maxFrames) throw new AudioTooLongError();
    const channels = audio.numberOfChannels === 1 ? 1 : 2;
    const importId = await this.call({ method: "import-begin", channels });
    try {
      // One chunk in flight at a time, so a long file is not copied whole.
      for (let start = 0; start < audio.length; start += ASSET_CHUNK_SAMPLES) {
        const frames = Math.min(ASSET_CHUNK_SAMPLES, audio.length - start);
        const planes: Float32Array<ArrayBuffer>[] = [];
        for (let c = 0; c < channels; c++) {
          const plane = new Float32Array(frames);
          audio.copyFromChannel(plane, c, start);
          planes.push(plane);
        }
        await this.call(
          { method: "import-push", importId, planes, frames },
          planes.map((p) => p.buffer),
        );
      }
    } catch (error) {
      await this.call({ method: "import-cancel", importId }).catch(() => undefined);
      throw error;
    }
    return this.call({ method: "import-finish", importId });
  }

  /**
   * Uploads takes of this song that an earlier failure left in the browser, emitting a `ready`
   * event for each. Not part of `AudioEnginePort`; returns how many were recovered.
   */
  retryPendingTakes(): Promise<number> {
    return this.call({ method: "retry-takes" });
  }

  // ─── Graph, commands, telemetry ───────────────────────────────────────────

  applyCompiledGraph(binaryGraph: Uint8Array, writeSeq: number): void {
    const { graphs } = this.requireRuntime();
    // The argument may be a view into WASM memory that the next compile overwrites.
    const bytes = binaryGraph.slice();
    graphs.submit(bytes, writeSeq);
    this.graphSeq = writeSeq;
    this.post({ type: "graph", bytes });
    this.scheduleFlush();
  }

  sendCommand(cmd: AudioCommand): void {
    this.requireRuntime();
    switch (cmd.kind) {
      case "play":
      case "live_note":
        this.ensureActiveForCommand();
        break;
      case "arm_track":
        this.armedTrackId = cmd.trackId;
        break;
      case "start_record":
        this.startRecord(cmd);
        return;
      case "start_note_record":
        this.ensureActiveForCommand();
        this.push(cmd, this.nextId++);
        return;
      case "run_loopback_chirp":
        // Needs a session and a listener for its result.
        void this.runLoopbackCalibration();
        return;
      case "seek":
      case "stop":
      case "stop_record":
        if (this.recording) this.recording.stopped = true;
        if (cmd.kind === "stop" || cmd.kind === "stop_record") this.scheduleHiddenIdleSuspend();
        break;
    }
    this.push(cmd, 0);
  }

  private startRecord(cmd: Extract<AudioCommand, { kind: "start_record" }>): void {
    const { ctx } = this.requireRuntime();
    if (this.recording && !this.recording.stopped) return;
    const refuse = (message: string) => this.emitFinalized({ status: "error", message });
    if (ctx.sampleRate !== CANONICAL_SAMPLE_RATE_HZ) {
      return refuse(`Device ${ctx.sampleRate / 1_000} kHz — switch to 48 kHz`);
    }
    if (!this.armedTrackId) return refuse("Arm a track to record");
    if (!this.input) return refuse("No audio input");

    this.ensureActiveForCommand();
    const sessionId = this.nextId++;
    this.recording = { sessionId, stopped: false };
    this.post({ type: "take-track", sessionId, trackId: this.armedTrackId });
    // Negative means "not calibrated".
    const rtlSamples = cmd.rtlSamples < 0 ? this.baselineRtlSamples() : Math.min(MAX_RTL_SAMPLES, cmd.rtlSamples);
    this.push({ ...cmd, rtlSamples }, sessionId);
  }

  /** Round-trip latency estimated from the browser's own figures. */
  baselineRtlSamples(): number {
    return baselineRtlSamples(this.requireRuntime().ctx);
  }

  private push(cmd: AudioCommand, sessionId: number): void {
    const { commands } = this.requireRuntime();
    commands.push(encodeCommand(cmd, { overrideSeq: this.graphSeq + 1, sessionId }));
    this.post({ type: "kick" });
    this.scheduleFlush();
  }

  /** Retries SAB writes that found the slot busy, whether or not anyone polls telemetry. */
  private scheduleFlush(): void {
    const { commands, graphs, ctx } = this.requireRuntime();
    const flushed = [commands.flush(), graphs.flush()].every(Boolean);
    if (flushed || this.flushTimer !== null) return;
    this.flushTimer = setTimeout(
      () => {
        this.flushTimer = null;
        this.scheduleFlush();
      },
      ctx.state === "running" ? FLUSH_MS : FLUSH_SUSPENDED_MS,
    );
  }

  readTelemetry(out: TelemetryView): void {
    if (this.runtime) readTelemetryInto(this.runtime.telemetry, out);
  }

  heardSampleAt(timeMs: number): number {
    if (!this.runtime) return 0;
    const { ctx, telemetry } = this.runtime;
    const offset = Atomics.load(telemetry, Tel.ClockOffset);
    if (offset === CLOCK_STOPPED) return Atomics.load(telemetry, Tel.TransportSample);
    return heardContextTime(ctx, timeMs) * ctx.sampleRate + offset;
  }

  // ─── Calibration & events ─────────────────────────────────────────────────

  async runLoopbackCalibration(): Promise<
    { ok: true; rtlSamples: number; snrRatio: number } | { ok: false; reason: string }
  > {
    const { ctx } = this.requireRuntime();
    if (ctx.sampleRate !== CANONICAL_SAMPLE_RATE_HZ) return { ok: false, reason: "Device is not at 48 kHz" };
    if (this.recording) return { ok: false, reason: "Recording in progress" };
    if (this.loopback) return { ok: false, reason: "Calibration already running" };
    const borrowed = this.input === null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = new Promise<LoopbackResult>((resolve) => {
        this.loopback = resolve;
      });
      await this.resume();
      if (borrowed) await this.openInputStream();
      this.push({ kind: "run_loopback_chirp" }, this.nextId++);
      const timeout = new Promise<LoopbackResult>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, reason: "Calibration timed out" }), LOOPBACK_TIMEOUT_MS);
      });
      return await Promise.race([result, timeout]);
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    } finally {
      clearTimeout(timer);
      this.loopback = null;
      if (borrowed) this.closeInputStream();
      this.scheduleHiddenIdleSuspend();
    }
  }

  listenToTuner(cb: (hz: number | null) => void): () => void {
    this.tunerListeners.add(cb);
    this.clearHiddenIdleTimer();
    if (this.tunerListeners.size === 1) {
      this.post({ type: "tuner", sampleRateHz: this.requireRuntime().ctx.sampleRate });
    }
    return () => {
      if (!this.tunerListeners.delete(cb) || this.tunerListeners.size > 0) return;
      // The engine may be gone by the time the panel closes.
      if (this.runtime) {
        this.post({ type: "tuner", sampleRateHz: null });
        this.scheduleHiddenIdleSuspend();
      }
    };
  }

  getSpectrumTapReader(): SpectrumTapReader | null {
    return this.runtime?.spectrumReader ?? null;
  }

  onLiveRecordingPeaks(cb: (peaks: LivePeaksPacket) => void): () => void {
    this.peaksListeners.add(cb);
    return () => this.peaksListeners.delete(cb);
  }

  onRecordingFinalized(cb: (ev: RecordingFinalizedEvent) => void): () => void {
    this.finalizedListeners.add(cb);
    return () => this.finalizedListeners.delete(cb);
  }

  /** Releases the device, the worker and the context. */
  async dispose(): Promise<void> {
    if (!this.runtime) return;
    this.clearHiddenIdleTimer();
    this.removeVisibilityListener?.();
    this.removeVisibilityListener = null;
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const { ctx, node, worker } = this.runtime;
    this.auditions?.dispose();
    this.auditions = null;
    this.runtime = null;
    this.suspendedByIdle = false;
    this.hiddenAtWallMs = null;
    this.hiddenAtMonoMs = null;
    this.suspendInFlight = null;
    this.recovery = null;
    this.closeInputStream();
    ctx.onstatechange = null;
    node.disconnect();
    worker.terminate();
    await ctx.close();
  }
}
