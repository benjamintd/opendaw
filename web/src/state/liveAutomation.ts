/**
 * Writes automation while parameters move (PRD 0012 §3.5): tells the recorder where the song is
 * and which tracks record, and commits its passes. Pointers, wheels, keys and MIDI controllers
 * all come in through `move` and `release`.
 */

import {
  CANONICAL_SAMPLE_RATE_HZ,
  RENDER_QUANTUM_SAMPLES,
  previewTargetKey,
  type CellWriteDto,
  type CrdtEnginePort,
  type EntityId,
  type PreviewTarget,
} from "../contracts";
import type { AutomationIndex } from "./automation";
import { automationTrackId } from "./automationLanes";
import { automationLaneSpec, rangeEditWrites } from "./automationRange";
import {
  AutomationRecorder,
  passEdit,
  type AutomationMode,
  type FinishedPass,
  type Ride,
  type SongPosition,
} from "./automationRecorder";
import type { DawUiSnapshot } from "./dawStore";
import { heardTick, passPosition, takeLoopAt, type TakeLoop } from "./loopTakes";

/** While something is held, for tabs in the background, where no frames are drawn. */
const HOLD_TICK_MS = 250;
/** Right after a transport command, the engine may still tell the position from before it. */
const CLOCK_SETTLE_MS = 1_000;

export interface LiveAutomationHost {
  crdt: CrdtEnginePort;
  getSnapshot(): DawUiSnapshot;
  updateState(partial: Partial<DawUiSnapshot>): void;
  getIndex(): AutomationIndex;
  heardSampleAt(timeMs: number): number;
  /** The playhead of the last frame. */
  transportSample(): number;
  /** Values that a hand holds now. */
  drags(): Iterable<{ target: PreviewTarget; value: number | null; curve?: "linear" | "step" }>;
  /**
   * The loop wrapped under the rides `keys`. Returns those that nobody holds, and that end at the
   * loop end. `movingKey` is about to move again.
   */
  onLoopWrap(keys: readonly string[], movingKey?: string): readonly string[];
  /** Called now and then while anything is held. */
  onHoldTick(): void;
  /** One undo step. Must swap in the new graph before it returns, and resolves to whether the server took it. */
  commit(targets: readonly PreviewTarget[], writes: CellWriteDto[]): Promise<boolean>;
  /** Drops a live value for good: the control goes back to its curve, or its static value. */
  settle(target: PreviewTarget): void;
}

export class LiveAutomation {
  private readonly recorder = new AutomationRecorder();
  private holdTimer: ReturnType<typeof setInterval> | null = null;
  /** Where the clock of the engine counts from. It counts on where the loop wraps. */
  private clock: { originSample: number; startMs: number; firstPass: number; loop: TakeLoop | null; loopKey: string } = {
    originSample: 0,
    startMs: -Infinity,
    firstPass: 0,
    loop: null,
    loopKey: "",
  };
  private lastPass = 0;

  constructor(private readonly host: LiveAutomationHost) {}

  /** What is being recorded, by target key. For drawing: the samples change in place. */
  get rides(): ReadonlyMap<string, Ride> {
    return this.recorder.rides;
  }

  /** How `target` records right now, or `null` if it does not. */
  modeOf(target: PreviewTarget): Exclude<AutomationMode, "read"> | null {
    const { role, isPlaying, recordingPhase, automationArmed, automationModeByTrack, song } = this.host.getSnapshot();
    const trackId = automationTrackId(song, target);
    if (role !== "editor" || !isPlaying || trackId === null) return null;
    const mode = automationModeByTrack[trackId] ?? "read";
    if (mode !== "read") return mode;
    return recordingPhase === "recording" && automationArmed ? "touch" : null;
  }

  /**
   * A control moved to `value`. Returns whether that is being recorded. With `latch` it stays
   * there without a hand, whatever the mode: a switch that was flipped does not flip back.
   */
  move(
    target: PreviewTarget,
    value: number,
    timeMs: number,
    latch = false,
    curve?: "linear" | "step",
  ): boolean {
    const mode = this.modeOf(target);
    const at = mode && this.position(timeMs);
    if (!mode || !at) return false;
    const { crdt, getSnapshot } = this.host;
    const lane =
      this.rides.get(previewTargetKey(target))?.lane ??
      automationLaneSpec(getSnapshot().song, target, crdt.getBuiltinPlugins());
    if (!lane) return false;
    const wrapped = this.advanceTo(at, lane.key);
    this.commit([...wrapped, ...this.recorder.move(lane, value, at, latch || mode === "latch", curve)]);
    this.updateHolding();
    return true;
  }

  /** The hand left these controls. Returns the keys of those that were being recorded. */
  release(targets: readonly PreviewTarget[], timeMs: number): ReadonlySet<string> {
    const keys = new Set(targets.map(previewTargetKey).filter((key) => this.rides.has(key)));
    if (keys.size === 0) return keys;
    const at = this.position(timeMs);
    this.commit(at ? [...this.advanceTo(at), ...this.recorder.release(keys, at)] : [this.recorder.finish(keys, null)]);
    this.updateHolding();
    return keys;
  }

  /** Ends all passes, or those on one track, in one undo step. */
  finish(trackId?: EntityId, timeMs = performance.now()): void {
    if (this.rides.size === 0) return;
    const { song } = this.host.getSnapshot();
    const keys = [...this.rides.values()]
      .filter((r) => trackId === undefined || automationTrackId(song, r.lane.previewTarget) === trackId)
      .map((r) => r.lane.key);
    const at = this.position(timeMs);
    this.commit([...(at ? this.advanceTo(at) : []), this.recorder.finish(keys, at)]);
    this.updateHolding();
  }

  /** Before the engine starts, stops or jumps: afterwards the clock no longer tells what was heard. */
  beforeRelocation(originSample: number | null): void {
    this.finish();
    if (originSample !== null) this.startClock(originSample, 0);
  }

  /** On every frame, and less often in the background. */
  tick(timeMs: number): void {
    const { isPlaying } = this.host.getSnapshot();
    if (!isPlaying) return;
    this.advance(timeMs);
    // Held since before playback, before the punch-in, or before the mode was set.
    for (const { target, value, curve } of this.host.drags()) {
      if (value !== null && !this.rides.has(previewTargetKey(target))) this.move(target, value, timeMs, false, curve);
    }
    this.updateHolding();
  }

  /** Ends the passes that a loop wrap has ended, also where no frame was drawn since. */
  advance(timeMs: number): void {
    const at = this.rides.size > 0 ? this.position(timeMs) : null;
    if (at) this.commit(this.advanceTo(at));
  }

  private advanceTo(at: SongPosition, activeKey?: string): FinishedPass[][] {
    const wrapped = [...this.rides.values()].filter((r) => r.pass < at.pass).map((r) => r.lane.key);
    if (wrapped.length > 0) this.recorder.unhold(this.host.onLoopWrap(wrapped, activeKey));
    return this.recorder.advance(at);
  }

  dispose(): void {
    this.finish();
    if (this.holdTimer !== null) clearInterval(this.holdTimer);
    this.holdTimer = null;
  }

  /** The timer runs only while there is something to keep alive. */
  updateHolding(): void {
    const writing = [...this.rides.keys()];
    const shown = this.host.getSnapshot().automationWritingKeys;
    if (writing.length !== shown.size || writing.some((key) => !shown.has(key))) {
      this.host.updateState({ automationWritingKeys: new Set(writing) });
    }
    const holding = writing.length > 0 || [...this.host.drags()].some((d) => d.value !== null);
    if (holding && this.holdTimer === null) {
      this.holdTimer = setInterval(() => {
        this.tick(performance.now());
        this.host.onHoldTick();
      }, HOLD_TICK_MS);
    } else if (!holding && this.holdTimer !== null) {
      clearInterval(this.holdTimer);
      this.holdTimer = null;
    }
  }

  private startClock(originSample: number, firstPass: number): void {
    const snap = this.host.getSnapshot();
    this.clock = {
      originSample,
      startMs: performance.now(),
      firstPass,
      loop: takeLoopAt(snap, originSample, this.host.crdt),
      loopKey: loopKeyOf(snap),
    };
    this.lastPass = firstPass;
  }

  /** `null` while no song is heard: stopped, or counting in. */
  private position(timeMs: number): SongPosition | null {
    const snap = this.host.getSnapshot();
    if (!snap.isPlaying) return null;
    const recording = snap.recordingPhase === "recording";
    // The engine starts to count anew when the loop changes, except during a take, which keeps its loop.
    if (!recording && this.clock.loopKey !== loopKeyOf(snap)) {
      this.startClock(this.host.transportSample(), this.lastPass);
      this.clock.startMs = -Infinity; // it did not jump, so there is nothing to settle
    }
    const { originSample, startMs, firstPass } = this.clock;
    const loop = recording ? snap.takeLoop : this.clock.loop;
    let sample = this.host.heardSampleAt(timeMs);
    const sinceMs = timeMs - startMs;
    if (sinceMs < CLOCK_SETTLE_MS) {
      const latest = originSample + (Math.max(0, sinceMs) * CANONICAL_SAMPLE_RATE_HZ) / 1_000 + RENDER_QUANTUM_SAMPLES;
      sample = Math.max(originSample, Math.min(latest, sample));
    }
    if (recording && sample < snap.punchInSample) return null;
    const { pass, tick } = passPosition(heardTick(sample, loop, this.host.crdt), loop);
    this.lastPass = firstPass + pass;
    return { pass: this.lastPass, tick, loop };
  }

  private commit(groups: readonly (readonly FinishedPass[])[]): void {
    for (const passes of groups) if (passes.length > 0) void this.commitPasses(passes);
  }

  private async commitPasses(passes: readonly FinishedPass[]): Promise<void> {
    const { crdt } = this.host;
    const song = crdt.getSongState();
    const edits = passes.flatMap((pass) => {
      // Values may have changed since the punch-in; the target may be gone.
      const lane = automationLaneSpec(song, pass.lane.previewTarget, crdt.getBuiltinPlugins());
      return lane ? [passEdit({ ...pass, lane }, crdt)] : [];
    });
    const targets = edits.map((e) => e.lane.previewTarget);
    const writes = rangeEditWrites(edits, {
      song,
      index: this.host.getIndex(),
      tickToSample: (tick) => crdt.tickToSample(tick),
    });
    if (writes.length > 0 && (await this.host.commit(targets, writes))) return;
    for (const { lane } of passes) this.host.settle(lane.previewTarget);
  }
}

const loopKeyOf = (s: DawUiSnapshot) => `${s.loopEnabled}:${s.loopStartSample}:${s.loopEndSample}`;
