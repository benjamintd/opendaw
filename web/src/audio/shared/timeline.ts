/**
 * Maps the monotonic playback clock to timeline samples for one transport map, i.e. from one
 * Play / Seek / LoopEdit to the next. `clock` here is unwrapped (a plain JS integer >= 0).
 */
import { MAX_SONG_SAMPLES } from "../../contracts/types.ts";
import { QUANTUM, Tel } from "./layout.ts";

/** Shorter loops are ignored: a quantum may then wrap at most twice. */
export const MIN_LOOP_SAMPLES = QUANTUM;

export interface TransportMap {
  /** Even seqlock value identifying this map. */
  seq: number;
  /** Timeline sample at clock 0. Negative during a Bar 1 count-in. */
  base: number;
  loopEnabled: boolean;
  loopStart: number;
  loopEnd: number;
}

export interface TransportSnapshot extends TransportMap {
  /** Raw wrapping `playback_clock`, consistent with this map. */
  clock: number;
}

/** Seqlock read. Returns `null` when it raced the AudioWorklet; the caller retries next tick. */
export function readTransportMap(tel: Int32Array): TransportSnapshot | null {
  const seq = Atomics.load(tel, Tel.MapSeq);
  if ((seq & 1) !== 0) return null;
  const snapshot = {
    seq,
    base: Atomics.load(tel, Tel.MapBase),
    loopEnabled: Atomics.load(tel, Tel.MapLoopEnabled) !== 0,
    loopStart: Atomics.load(tel, Tel.MapLoopStart),
    loopEnd: Atomics.load(tel, Tel.MapLoopEnd),
    clock: Atomics.load(tel, Tel.PlaybackClock),
  };
  return Atomics.load(tel, Tel.MapSeq) === seq ? snapshot : null;
}

/** A loop only wraps when playback starts before its end (matches `build_playback_segments`). */
export function loopWraps(map: TransportMap): boolean {
  return map.loopEnabled && map.base < map.loopEnd;
}

export function clockToTimeline(map: TransportMap, clock: number): number {
  const t = map.base + clock;
  if (!loopWraps(map) || t < map.loopEnd) return t;
  return map.loopStart + ((t - map.loopEnd) % (map.loopEnd - map.loopStart));
}

export interface Span {
  startSample: number;
  endSample: number;
}

/** First clock `>= clock` at which `clip` sounds, or `Infinity`. */
export function nextActiveClock(map: TransportMap, clip: Span, clock: number): number {
  const t = clockToTimeline(map, clock);
  const wraps = loopWraps(map);
  const passEnd = wraps ? map.loopEnd : MAX_SONG_SAMPLES;
  if (clip.startSample < passEnd && clip.endSample > t && t < passEnd) {
    return clock + Math.max(0, clip.startSample - t);
  }
  if (!wraps || clip.endSample <= map.loopStart || clip.startSample >= map.loopEnd) return Infinity;
  return clock + (map.loopEnd - t) + Math.max(0, clip.startSample - map.loopStart);
}

/** End (exclusive) of the uninterrupted stretch at `clock`, where `clip` is sounding. */
function activeUntil(map: TransportMap, clip: Span, clock: number): number {
  const t = clockToTimeline(map, clock);
  const passEnd = loopWraps(map) ? map.loopEnd : MAX_SONG_SAMPLES;
  return clock + Math.min(clip.endSample, passEnd) - t;
}

/** Gaps up to this long stay in the same stream as zeros instead of costing a second slot. */
export const BRIDGE_SAMPLES = 32_768;

/**
 * End of the stream that starts at `clock`. Loop passes are joined when the gap between them
 * is short, so a clip that covers the whole loop is one endless stream (`Infinity`).
 */
export function streamEndClock(map: TransportMap, clip: Span, clock: number): number {
  let end = activeUntil(map, clip, clock);
  if (!loopWraps(map)) return end;
  const firstWrap = map.loopEnd - map.base;
  for (;;) {
    const next = nextActiveClock(map, clip, end);
    if (next - end > BRIDGE_SAMPLES) return end;
    // Every later pass repeats this gap.
    if (end > firstWrap) return Infinity;
    end = activeUntil(map, clip, next);
  }
}
