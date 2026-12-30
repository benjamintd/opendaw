/**
 * Everything the AudioWorkletProcessor does, minus the Web Audio shell, so it runs in Node.
 *
 * JS owns transport, loop wrap, capture FSM and telemetry; the WASM module owns DSP.
 *
 * HOT PATH RULES for {@link WorkletCore.process} and everything it calls: no closures, array or
 * object literals, `subarray`, iterators, spreads, BigInt, MessagePort or exceptions. The
 * AudioWorkletGlobalScope has no TextDecoder, fetch or URL, and may have no `performance`.
 */
import { MAX_ASSET_SAMPLES, MAX_SONG_SAMPLES } from "../../contracts/types.ts";
import { captureSpace, captureWrite, captureWriteSilence } from "../shared/captureRing.ts";
import { ArmFlag, InputMode, Op, PARAM_KIND_SHIFT, TapFlag } from "../shared/commands.ts";
import {
  COMMAND_HEADER_WORDS,
  COMMAND_MASK,
  COMMAND_WORDS,
  Cap,
  CaptureEnd,
  CaptureKind,
  CaptureState,
  CLOCK_STOPPED,
  Cmd,
  GRAPH_HEADER_WORDS,
  Graph,
  MAX_GRAPH_BYTES,
  MAX_STREAMING_VOICES,
  QUANTUM,
  TRACK_PEAK_WORDS,
  Tel,
  Tun,
  type EngineSabs,
} from "../shared/layout.ts";
import { Voice, ackEpoch, consumeSlot } from "../shared/playbackSlots.ts";
import { CHIRP_SAMPLES, LOOPBACK_CAPTURE_SAMPLES, generateChirp } from "../shared/rtl.ts";
import { MIN_LOOP_SAMPLES } from "../shared/timeline.ts";
import { spectrumReset, spectrumWrite } from "../shared/spectrumRing.ts";
import { tunerWrite } from "../shared/tunerRing.ts";
import {
  ABI_VERSION,
  ANALYSIS_TAP_HEADER_WORDS,
  Region,
  Status,
  Tr,
  VOICE_FRAMES,
  VOICE_META_WORDS,
  type DawWorkletExports,
} from "./abi.ts";

/** Stopped, waiting for the IO worker to prefill slots, or advancing. */
const Play = { Stopped: 0, Cueing: 1, Playing: 2 } as const;

/** Start anyway after 200 ms: missing audio then plays as underruns instead of hanging Play. */
export const MAX_CUE_QUANTA = 75;
/** Graph bytes copied per quantum, in words. Typical graphs take one quantum. */
export const GRAPH_COPY_WORDS = 32_768;
/** Silence written per quantum when catching up after a capture overrun. */
const MAX_OVERRUN_FILL = 1_024;

const PEAK_SCALE = 1_000_000;
const MAX_PEAK = 2_147;

/** Clamp before `| 0`, or loud peaks wrap negative. `NaN` becomes 0. */
export function peakToFixed(peak: number): number {
  return (Math.min(MAX_PEAK, Math.max(0, peak)) * PEAK_SCALE) | 0;
}

export class WorkletCore {
  private readonly wasm: DawWorkletExports;
  /** `performance.now` when the scope has it. */
  private readonly perf: { now(): number } | null;
  private readonly mem32: Int32Array;
  private readonly memF32: Float32Array;

  private readonly slots: Int32Array;
  private readonly slotSamples: Float32Array;
  private readonly cap: Int32Array;
  private readonly capSamples: Float32Array;
  private readonly cmd: Int32Array;
  private readonly cmdF32: Float32Array;
  private readonly graph: Int32Array;
  private readonly tel: Int32Array;
  private readonly tuner: Int32Array;
  private readonly tunerSamples: Float32Array;
  private readonly spectrum: Int32Array;
  private readonly spectrumSamples: Float32Array;
  private readonly chirp: Float32Array;

  // Region offsets as word indices.
  private readonly transportAt: number;
  private readonly graphAt: number;
  private readonly inputAt: number;
  private readonly outputAt: number;
  private readonly voicesAt: number;
  private readonly metaAt: number;
  private readonly idAt: number;
  private readonly peaksAt: number;
  private readonly statusAt: number;
  private readonly tapAt: number;

  // Transport
  private play: number = Play.Stopped;
  private transport = 0;
  private clock = 0;
  private loopEnabled = false;
  private loopStart = 0;
  private loopEnd = 0;
  /** The loop to use next; differs from the one above only while recording holds that. */
  private nextLoopEnabled = false;
  private nextLoopStart = 0;
  private nextLoopEnd = 0;
  /** From record start until the transport stops, the loop does not change. */
  private loopHeld = false;
  /** Recording that starts at or after `loop_end` ignores the loop until the transport stops. */
  private linear = false;
  /** Song position at clock 0. */
  private mapBase = 0;
  private mapSeq = 0;
  private cueQuanta = 0;

  // Input and capture
  private inputMode: number = InputMode.MonoCh0;
  private captureState: number = CaptureState.Idle;
  private captureKind: number = CaptureKind.Take;
  private captured = 0;
  /** Total frames of the finished take; `-1` until `E` is known. */
  private captureTarget = -1;
  /** Frames lost to a full ring, still owed as silence so later audio keeps its position. */
  private owed = 0;
  private autoPunchOut = -1;
  /** Session waiting to start, or 0. */
  private pendingSession = 0;
  private pendingKind: number = CaptureKind.Take;
  private pendingAborted = false;
  private pendingPunchIn = 0;
  private pendingPunchOut = -1;
  private pendingRtl = 0;
  private chirpPos = -1;
  private notesPunchIn = 0;

  // Graph
  private graphCopied = 0;
  private activeGraphSeq = 0;

  constructor(sabs: EngineSabs, wasm: DawWorkletExports, perf: { now(): number } | null) {
    this.wasm = wasm;
    this.perf = perf;
    // Release build: a non-finite sample is counted, not trapped.
    const abi = wasm.daw_init(0);
    if (abi !== ABI_VERSION) throw new Error(`daw-worklet ABI ${abi}, expected ${ABI_VERSION}`);
    this.mem32 = new Int32Array(wasm.memory.buffer);
    this.memF32 = new Float32Array(wasm.memory.buffer);
    this.transportAt = this.region(Region.Transport);
    this.graphAt = this.region(Region.Graph);
    this.inputAt = this.region(Region.Input);
    this.outputAt = this.region(Region.Output);
    this.voicesAt = this.region(Region.Voices);
    this.metaAt = this.region(Region.VoiceMeta);
    this.idAt = this.region(Region.Id);
    this.peaksAt = this.region(Region.Peaks);
    this.statusAt = this.region(Region.Status);
    this.tapAt = this.region(Region.AnalysisTap);

    this.slots = new Int32Array(sabs.playback);
    this.slotSamples = new Float32Array(sabs.playback);
    this.cap = new Int32Array(sabs.capture);
    this.capSamples = new Float32Array(sabs.capture);
    this.cmd = new Int32Array(sabs.command);
    this.cmdF32 = new Float32Array(sabs.command);
    this.graph = new Int32Array(sabs.graph);
    this.tel = new Int32Array(sabs.telemetry);
    this.tuner = new Int32Array(sabs.tuner);
    this.tunerSamples = new Float32Array(sabs.tuner);
    this.spectrum = new Int32Array(sabs.spectrum);
    this.spectrumSamples = new Float32Array(sabs.spectrum);
    this.chirp = generateChirp();

    if (!perf) Atomics.store(this.tel, Tel.QuantumUsMax, -1);
    this.publishMap();
  }

  private region(id: number): number {
    const ptr = this.wasm.daw_region_ptr(id);
    if (ptr === 0 || (ptr & 3) !== 0) throw new Error(`daw-worklet region ${id} at ${ptr}`);
    return ptr >>> 2;
  }

  // ─── Resident assets: called from a MessagePort handler, never from process() ─────────────

  loadResident(hashWords: Int32Array, channels: number, frames: number, samples: Float32Array): boolean {
    this.mem32.set(hashWords, this.idAt);
    const ptr = this.wasm.daw_resident_alloc(channels, frames);
    if (ptr === 0) return false;
    this.memF32.set(samples, ptr >>> 2);
    this.mem32.set(hashWords, this.idAt);
    return this.wasm.daw_resident_commit() === 0;
  }

  evictResident(hashWords: Int32Array): void {
    this.mem32.set(hashWords, this.idAt);
    this.wasm.daw_resident_evict();
  }

  // ─── Audio thread ─────────────────────────────────────────────────────────────────────────

  process(input: Float32Array[] | undefined, output: Float32Array[] | undefined, frame: number): void {
    const startedMs = this.perf === null ? 0 : this.perf.now();
    Atomics.store(this.tel, Tel.WorkletRunning, 1);

    // Commands before the graph: an override sent before a commit must be cleared by it.
    this.drainCommands();
    this.pumpGraph();
    this.pumpStart();
    const playing = this.play === Play.Playing;
    Atomics.store(this.tel, Tel.ClockOffset, playing ? (this.mapBase + this.clock - frame) | 0 : CLOCK_STOPPED);

    const channels = input === undefined ? 0 : input.length;
    this.readInput(input, channels);
    // The selected input, before any effect, whether or not it is monitored.
    if (Atomics.load(this.tuner, Tun.Enabled) !== 0) {
      tunerWrite(this.tuner, this.tunerSamples, this.memF32, this.inputAt);
    }
    this.renderVoices();
    this.writeTransport();
    this.wasm.daw_process();
    if (this.mem32[this.tapAt] !== 0) {
      spectrumWrite(
        this.spectrum,
        this.spectrumSamples,
        this.memF32,
        this.tapAt + ANALYSIS_TAP_HEADER_WORDS,
        this.mem32[this.tapAt + 1],
      );
    }
    this.writeOutput(output);
    this.capture();
    this.advance();
    this.writeTelemetry();

    if (this.perf !== null) {
      const us = ((this.perf.now() - startedMs) * 1_000) | 0;
      if (us > Atomics.load(this.tel, Tel.QuantumUsMax)) Atomics.store(this.tel, Tel.QuantumUsMax, us);
    }
  }

  private drainCommands(): void {
    const write = Atomics.load(this.cmd, Cmd.WriteIdx);
    let read = this.cmd[Cmd.ReadIdx];
    while (read !== write) {
      this.execute(COMMAND_HEADER_WORDS + (read & COMMAND_MASK) * COMMAND_WORDS);
      read = (read + 1) | 0;
      Atomics.store(this.cmd, Cmd.ReadIdx, read);
    }
  }

  private execute(at: number): void {
    const c = this.cmd;
    switch (c[at] & 0xff) {
      case Op.Play:
        if (this.play === Play.Stopped) this.startCueing();
        break;
      case Op.Stop:
        this.stopTransport();
        break;
      case Op.Seek:
        this.seek(c[at + 1]);
        break;
      case Op.SetLoop:
        this.setLoop(c[at + 5] !== 0, c[at + 1], c[at + 2]);
        break;
      case Op.SetMetronome:
        this.mem32[this.transportAt + Tr.MetronomeEnabled] = c[at + 5];
        this.memF32[this.transportAt + Tr.MetronomeGain] = this.cmdF32[at + 6];
        break;
      case Op.ArmTrack: {
        const t = this.transportAt;
        this.mem32[t + Tr.HasArmedTrack] = (c[at + 5] & ArmFlag.HasTrack) !== 0 ? 1 : 0;
        this.mem32[t + Tr.InputMonitoring] = (c[at + 5] & ArmFlag.Monitor) !== 0 ? 1 : 0;
        for (let i = 0; i < 4; i++) this.mem32[t + Tr.ArmedTrackId + i] = c[at + 1 + i];
        this.inputMode = c[at + 6];
        break;
      }
      case Op.StartRecord:
        this.requestRecord(CaptureKind.Take, c[at + 1], c[at + 2], c[at + 3], c[at + 4], c[at + 7]);
        break;
      case Op.StartNoteRecord:
        this.requestRecord(CaptureKind.Notes, c[at + 1], c[at + 2], -1, 0, c[at + 7]);
        break;
      case Op.LiveNote:
        this.copyId(at + 1);
        this.wasm.daw_live_note(c[at + 5], c[at + 6]);
        break;
      case Op.ReleaseLiveNotes:
        this.wasm.daw_release_live_notes();
        break;
      case Op.StopRecord:
        this.stopTransport();
        break;
      case Op.RunLoopbackChirp:
        if (this.pendingSession !== 0 || this.captureState !== CaptureState.Idle) break;
        this.stopTransport();
        this.pendingSession = c[at + 7];
        this.pendingKind = CaptureKind.Loopback;
        this.pendingAborted = false;
        break;
      case Op.SetParam:
        // The graph that commits this gesture is already active: the override would stick.
        if (((c[at + 7] - this.activeGraphSeq) | 0) <= 0) break;
        this.copyId(at + 1);
        this.wasm.daw_set_param(c[at] >> PARAM_KIND_SHIFT, c[at + 5], this.cmdF32[at + 6], c[at + 7]);
        break;
      case Op.ClearParam:
        this.copyId(at + 1);
        this.wasm.daw_clear_param(c[at] >> PARAM_KIND_SHIFT, c[at + 5]);
        break;
      case Op.SetAnalysisTap: {
        const flags = c[at + 5];
        const enabled = (flags & TapFlag.HasPlugin) !== 0 ? 1 : 0;
        const capturePre = (flags & TapFlag.CapturePre) !== 0 ? 1 : 0;
        if (enabled !== 0) this.copyId(at + 1);
        this.wasm.daw_set_analysis_tap(enabled, capturePre);
        spectrumReset(this.spectrum);
        break;
      }
    }
  }

  private copyId(at: number): void {
    for (let i = 0; i < 4; i++) this.mem32[this.idAt + i] = this.cmd[at + i];
  }

  // ─── Transport ────────────────────────────────────────────────────────────────────────────

  private loopActive(): boolean {
    return this.loopEnabled && !this.linear && this.loopEnd - this.loopStart >= MIN_LOOP_SAMPLES;
  }

  /** Seqlock write: resets the clock and announces a new clock → timeline map. */
  private publishMap(): void {
    this.clock = 0;
    this.mapBase = this.transport;
    this.cueQuanta = 0;
    Atomics.store(this.tel, Tel.MapSeq, (this.mapSeq + 1) | 0);
    Atomics.store(this.tel, Tel.MapBase, this.transport);
    Atomics.store(this.tel, Tel.MapLoopEnabled, this.loopActive() ? 1 : 0);
    Atomics.store(this.tel, Tel.MapLoopStart, this.loopStart);
    Atomics.store(this.tel, Tel.MapLoopEnd, this.loopEnd);
    Atomics.store(this.tel, Tel.PlaybackClock, 0);
    this.mapSeq = (this.mapSeq + 2) | 0;
    Atomics.store(this.tel, Tel.MapSeq, this.mapSeq);
  }

  private startCueing(): void {
    this.play = Play.Cueing;
    this.cueQuanta = 0;
    this.wasm.daw_seek(this.transport);
  }

  /** Jumps to `sample`; a moving transport re-cues there. */
  private relocate(sample: number): void {
    this.transport = sample;
    this.publishMap();
    this.wasm.daw_seek(sample);
    if (this.play === Play.Playing) this.play = Play.Cueing;
  }

  private seek(sample: number): void {
    // A take has one unbroken clock, so moving the playhead ends it.
    if (this.captureState !== CaptureState.Idle || this.pendingSession !== 0) this.stopTransport();
    this.relocate(Math.min(MAX_SONG_SAMPLES, Math.max(0, sample)));
  }

  private setLoop(enabled: boolean, start: number, end: number): void {
    this.nextLoopEnabled = enabled;
    this.nextLoopStart = Math.max(0, start);
    this.nextLoopEnd = Math.min(MAX_SONG_SAMPLES, end);
    if (this.loopHeld) return;
    const wasActive = this.loopActive();
    const moved = this.nextLoopStart !== this.loopStart || this.nextLoopEnd !== this.loopEnd;
    this.takeNextLoop();
    const active = this.loopActive();
    if (active !== wasActive || (active && moved)) this.relocate(this.transport);
  }

  private takeNextLoop(): void {
    this.loopEnabled = this.nextLoopEnabled;
    this.loopStart = this.nextLoopStart;
    this.loopEnd = this.nextLoopEnd;
  }

  private stopTransport(): void {
    this.endCapture();
    if (this.pendingSession !== 0) this.pendingAborted = true;
    if (this.play === Play.Stopped) return;
    this.play = Play.Stopped;
    this.linear = false;
    this.loopHeld = false;
    this.takeNextLoop();
    // Cue the resting position now, so the next Play starts without waiting.
    this.publishMap();
  }

  /** Starts whatever is waiting for the IO worker: a capture session, playback, or both. */
  private pumpStart(): void {
    if (this.pendingSession !== 0) {
      // Take N must be fully drained before take N+1 may reuse the ring.
      const ringFree =
        this.captureState === CaptureState.Idle &&
        (this.pendingKind === CaptureKind.Notes ||
          Atomics.load(this.cap, Cap.AckSessionId) === this.cap[Cap.SessionId]);
      if (!ringFree) return;
      if (this.pendingAborted || this.pendingKind === CaptureKind.Loopback) this.beginCapture();
    }
    if (this.play !== Play.Cueing) return;
    this.cueQuanta++;
    if (Atomics.load(this.tel, Tel.CueReadySeq) !== this.mapSeq && this.cueQuanta <= MAX_CUE_QUANTA) return;
    this.play = Play.Playing;
    if (this.pendingSession !== 0) this.beginCapture();
  }

  private advance(): void {
    if (this.play !== Play.Playing) return;
    const before = this.transport;
    this.transport += QUANTUM;
    this.clock = (this.clock + QUANTUM) | 0;
    if (this.loopActive()) {
      if (before < this.loopEnd && this.transport >= this.loopEnd) {
        this.transport = this.loopStart + ((this.transport - this.loopEnd) % (this.loopEnd - this.loopStart));
      }
    }
    if (this.transport >= MAX_SONG_SAMPLES) {
      this.transport = MAX_SONG_SAMPLES;
      this.stopTransport();
    }
  }

  // ─── Capture FSM ──────────────────────────────────────────────────────────────────────────

  private requestRecord(
    kind: number,
    punchIn: number,
    countIn: number,
    punchOut: number,
    rtl: number,
    session: number,
  ): void {
    const busy = this.captureState === CaptureState.CountIn || this.captureState === CaptureState.Recording;
    if (busy || this.pendingSession !== 0) return;
    this.pendingSession = session;
    this.pendingKind = kind;
    this.pendingAborted = false;
    this.pendingPunchIn = punchIn;
    this.pendingPunchOut = punchOut > punchIn ? punchOut : -1;
    this.pendingRtl = Math.max(0, rtl);
    this.takeNextLoop();
    // Else a count-in that starts before `loop_end` would wrap and never reach the punch-in.
    this.linear = punchIn >= this.loopEnd;
    this.loopHeld = true;
    this.play = Play.Cueing;
    this.relocate(punchIn - Math.max(0, countIn));
  }

  private beginCapture(): void {
    const c = this.cap;
    const take = this.pendingKind === CaptureKind.Take;
    const loopback = this.pendingKind === CaptureKind.Loopback;
    let state: number = CaptureState.Recording;
    if (this.pendingAborted) state = CaptureState.Idle;
    else if (!loopback && this.transport < this.pendingPunchIn) state = CaptureState.CountIn;

    if (this.pendingKind === CaptureKind.Notes) {
      this.captureState = state;
      this.captureKind = CaptureKind.Notes;
      this.notesPunchIn = this.pendingPunchIn;
      this.pendingSession = 0;
      this.pendingAborted = false;
      return;
    }

    c[Cap.StartTransport] = take ? this.transport : 0;
    c[Cap.PunchIn] = take ? this.pendingPunchIn : 0;
    c[Cap.EndTransport] = take ? 0 : LOOPBACK_CAPTURE_SAMPLES;
    c[Cap.Rtl] = take ? this.pendingRtl : 0;
    c[Cap.Channels] = take && this.inputMode === InputMode.Stereo ? 2 : 1;
    c[Cap.OverrunCount] = 0;
    c[Cap.EndReason] = this.pendingAborted ? CaptureEnd.Aborted : CaptureEnd.None;
    c[Cap.Kind] = this.pendingKind;
    const loops = take && this.loopActive();
    c[Cap.LoopStart] = loops ? this.loopStart : 0;
    c[Cap.LoopEnd] = loops ? this.loopEnd : 0;
    Atomics.store(c, Cap.WritePos, 0);
    Atomics.store(c, Cap.ReadPos, 0);
    Atomics.store(c, Cap.State, state);
    Atomics.store(c, Cap.SessionId, this.pendingSession);

    this.captureState = state;
    this.captureKind = this.pendingKind;
    this.captured = 0;
    this.captureTarget = take ? -1 : LOOPBACK_CAPTURE_SAMPLES;
    this.owed = 0;
    this.autoPunchOut = this.pendingPunchOut;
    this.chirpPos = take || this.pendingAborted ? -1 : 0;
    this.pendingSession = 0;
    this.pendingAborted = false;
  }

  /** Stop pressed (or implied) at the current transport sample. */
  private endCapture(): void {
    if (this.captureKind === CaptureKind.Notes) {
      this.captureState = CaptureState.Idle;
    } else if (this.captureState === CaptureState.CountIn) {
      this.closeCapture(CaptureEnd.Aborted);
    } else if (this.captureState === CaptureState.Recording && this.captureKind === CaptureKind.Take) {
      this.stampEnd(this.captureNow());
      if (this.captured >= this.captureTarget) this.closeCapture(CaptureEnd.Complete);
    } else if (this.captureState === CaptureState.Recording) {
      this.chirpPos = -1;
      this.closeCapture(CaptureEnd.Aborted);
    }
  }

  /** Song position as if the loop never wrapped: a take starts at clock 0. */
  private captureNow(): number {
    return this.cap[Cap.StartTransport] + this.clock;
  }

  private stampEnd(end: number): void {
    this.cap[Cap.EndTransport] = end;
    this.captureTarget = end - this.cap[Cap.StartTransport] + this.cap[Cap.Rtl];
    this.captureState = CaptureState.TailDrain;
    Atomics.store(this.cap, Cap.State, CaptureState.TailDrain);
  }

  private closeCapture(reason: number): void {
    this.cap[Cap.EndReason] = reason;
    this.captureState = CaptureState.Idle;
    Atomics.store(this.cap, Cap.State, CaptureState.Idle);
  }

  private capture(): void {
    if (this.captureState === CaptureState.Idle) return;
    if (this.captureKind === CaptureKind.Notes) {
      if (this.transport + QUANTUM > this.notesPunchIn) this.captureState = CaptureState.Recording;
      return;
    }
    if (this.captureKind === CaptureKind.Take && this.captureState !== CaptureState.TailDrain) {
      // Only reachable while playing: `beginCapture` starts takes together with the transport.
      const next = this.transport + QUANTUM;
      if (this.captureState === CaptureState.CountIn && next > this.cap[Cap.PunchIn]) {
        this.captureState = CaptureState.Recording;
        Atomics.store(this.cap, Cap.State, CaptureState.Recording);
      }
      if (this.captureState === CaptureState.Recording) {
        if (this.autoPunchOut >= 0 && next >= this.autoPunchOut) this.stampEnd(this.autoPunchOut);
        else if (this.loopActive()) {
          // A loop never reaches the end of the song, so the asset limit ends the take.
          const last = this.cap[Cap.StartTransport] + MAX_ASSET_SAMPLES - this.cap[Cap.Rtl];
          if (this.captureNow() + QUANTUM >= last) {
            this.stampEnd(last);
            this.stopTransport();
          }
        } else if (next >= MAX_SONG_SAMPLES) this.stampEnd(MAX_SONG_SAMPLES);
      }
    }

    let n = QUANTUM;
    if (this.captureTarget >= 0 && this.captureTarget - this.captured < n) {
      n = this.captureTarget - this.captured;
    }
    if (n > 0) this.pushCapture(n);
    if (this.captureTarget >= 0 && this.captured >= this.captureTarget) {
      this.closeCapture(CaptureEnd.Complete);
    }
  }

  private pushCapture(n: number): void {
    const c = this.cap;
    this.captured += n;
    let space = captureSpace(c);
    if (this.owed > 0) {
      let fill = this.owed < space ? this.owed : space;
      if (fill > MAX_OVERRUN_FILL) fill = MAX_OVERRUN_FILL;
      captureWriteSilence(c, this.capSamples, fill);
      this.owed -= fill;
      space -= fill;
    }
    if (this.owed > 0 || space < n) {
      this.owed += n;
      c[Cap.OverrunCount] = c[Cap.OverrunCount] + 1;
      Atomics.add(this.tel, Tel.CaptureOverrunCount, 1);
      return;
    }
    captureWrite(c, this.capSamples, this.memF32, this.inputAt, this.inputAt + QUANTUM, n, c[Cap.Channels]);
  }

  // ─── Per-quantum I/O ──────────────────────────────────────────────────────────────────────

  private readInput(input: Float32Array[] | undefined, channels: number): void {
    const m = this.memF32;
    const left = this.inputAt;
    const right = left + QUANTUM;
    if (input === undefined || channels === 0) {
      for (let i = 0; i < QUANTUM; i++) {
        m[left + i] = 0;
        m[right + i] = 0;
      }
      return;
    }
    const ch0 = input[0];
    // A mono device has no second channel; its only one stands in for it.
    const ch1 = channels > 1 ? input[1] : ch0;
    this.mergePeak(Tel.InputPeaks, this.channelPeak(ch0));
    this.mergePeak(Tel.InputPeaks + 1, this.channelPeak(ch1));

    const srcL = this.inputMode === InputMode.MonoCh1 ? ch1 : ch0;
    const srcR = this.inputMode === InputMode.MonoCh0 ? ch0 : ch1;
    for (let i = 0; i < QUANTUM; i++) {
      m[left + i] = srcL[i];
      m[right + i] = srcR[i];
    }
  }

  private channelPeak(ch: Float32Array): number {
    let peak = 0;
    for (let i = 0; i < QUANTUM; i++) {
      const v = ch[i] < 0 ? -ch[i] : ch[i];
      if (v > peak) peak = v;
    }
    return peakToFixed(peak);
  }

  /** Max-since-last-read; the main thread clears with `Atomics.exchange`. */
  private mergePeak(word: number, fixed: number): void {
    if (fixed > Atomics.load(this.tel, word)) Atomics.store(this.tel, word, fixed);
  }

  private renderVoices(): void {
    const playing = this.play === Play.Playing;
    for (let s = 0; s < MAX_STREAMING_VOICES; s++) {
      const meta = this.metaAt + s * VOICE_META_WORDS;
      if (!ackEpoch(this.slots, s) || !playing) {
        this.mem32[meta] = 0;
        continue;
      }
      const result = consumeSlot(
        this.slots,
        this.slotSamples,
        s,
        this.clock,
        this.mapSeq,
        this.memF32,
        this.voicesAt + s * VOICE_FRAMES,
        this.mem32,
        meta,
      );
      if (result === Voice.Underrun) Atomics.add(this.tel, Tel.XrunCount, 1);
    }
  }

  private writeTransport(): void {
    const t = this.transportAt;
    this.mem32[t + Tr.TransportSample] = this.transport;
    this.mem32[t + Tr.PlaybackClock] = this.clock;
    this.mem32[t + Tr.IsPlaying] = this.play === Play.Playing ? 1 : 0;
    this.mem32[t + Tr.LoopEnabled] = this.loopActive() ? 1 : 0;
    this.mem32[t + Tr.LoopStart] = this.loopStart;
    this.mem32[t + Tr.LoopEnd] = this.loopEnd;
  }

  private writeOutput(output: Float32Array[] | undefined): void {
    const channels = output === undefined ? 0 : output.length;
    if (output === undefined || channels === 0) return;
    const left = output[0];
    if (this.chirpPos >= 0) {
      // Calibration: only the chirp, or monitoring would feed the input back.
      for (let i = 0; i < QUANTUM; i++) {
        const p = this.chirpPos + i;
        left[i] = p < CHIRP_SAMPLES ? this.chirp[p] : 0;
      }
      if (channels > 1) for (let i = 0; i < QUANTUM; i++) output[1][i] = left[i];
      this.chirpPos += QUANTUM;
      if (this.chirpPos >= LOOPBACK_CAPTURE_SAMPLES) this.chirpPos = -1;
      return;
    }
    const m = this.memF32;
    const at = this.outputAt;
    for (let i = 0; i < QUANTUM; i++) left[i] = m[at + i];
    if (channels > 1) {
      const right = output[1];
      for (let i = 0; i < QUANTUM; i++) right[i] = m[at + QUANTUM + i];
    }
  }

  private pumpGraph(): void {
    const seq = Atomics.load(this.graph, Graph.WriteSeq);
    if (seq === this.graph[Graph.ReadSeq]) return;
    const byteLen = this.graph[Graph.ByteLen];
    if (byteLen > 0 && byteLen <= MAX_GRAPH_BYTES) {
      const words = (byteLen + 3) >>> 2;
      let end = this.graphCopied + GRAPH_COPY_WORDS;
      if (end > words) end = words;
      for (let i = this.graphCopied; i < end; i++) {
        this.mem32[this.graphAt + i] = this.graph[GRAPH_HEADER_WORDS + i];
      }
      this.graphCopied = end;
      if (end < words) return;
    }
    this.graphCopied = 0;
    const result = this.wasm.daw_decode_graph(byteLen, seq);
    Atomics.store(this.tel, Tel.GraphError, result);
    if (result === 0) {
      const first = this.activeGraphSeq === 0;
      this.activeGraphSeq = seq;
      Atomics.store(this.tel, Tel.ActiveGraphSeq, seq);
      if (first) this.wasm.daw_seek(this.transport);
    }
    Atomics.store(this.graph, Graph.ReadSeq, seq);
  }

  private writeTelemetry(): void {
    const tel = this.tel;
    Atomics.store(tel, Tel.TransportSample, this.transport);
    Atomics.store(tel, Tel.PlaybackClock, this.clock);
    Atomics.store(tel, Tel.IsPlaying, this.play === Play.Stopped ? 0 : 1);
    Atomics.store(
      tel,
      Tel.CaptureState,
      this.captureKind === CaptureKind.Loopback ? CaptureState.Idle : this.captureState,
    );
    Atomics.store(tel, Tel.NanGuardFaults, this.mem32[this.statusAt + Status.NanGuardFaults]);
    for (let i = 0; i < TRACK_PEAK_WORDS; i++) {
      const fixed = this.mem32[this.peaksAt + i];
      if (fixed > 0) this.mergePeak(Tel.TrackPeaks + i, fixed);
    }
  }
}
