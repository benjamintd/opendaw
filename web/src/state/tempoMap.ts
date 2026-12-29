/**
 * Exact BigInt implementation of ADR 0001 §2.2 TempoMap.
 *
 * Mirrors `daw_model::TempoMap` bit-for-bit using BigInt arithmetic so
 * timeline bar/beat grids and auto-mute overlap calculations match Rust exactly.
 */

import {
  CANONICAL_SAMPLE_RATE_HZ,
  DEFAULT_BPM_MILLI,
  MAX_SONG_TICKS,
  MAX_TEMPO_EVENTS,
  MAX_TEMPO_RAMP_SEGMENTS,
  MAX_TEMPO_SEGMENTS,
  PPQ,
  TEMPO_RAMP_STEP_TICKS,
  type AutomationCurve,
  type TempoEventDto,
} from "../contracts";
import { curveShape } from "./curves";

const NUM = BigInt(CANONICAL_SAMPLE_RATE_HZ) * 60_000n; // 2_880_000_000n
const PPQ_BIG = BigInt(PPQ);
const MAX_TICKS_BIG = BigInt(MAX_SONG_TICKS);

export interface TempoSegment {
  readonly startTick: bigint;
  readonly startSample: bigint;
  readonly bpmMilli: bigint;
}

interface Marker {
  tick: number;
  bpm: number;
  curve: AutomationCurve;
}

/** Divides ramps into short pieces of constant tempo. Every ramp gets an equal share of the limit. */
function divideRamps(markers: readonly Marker[]): { tick: number; bpm: number }[] {
  const ramps = markers.slice(0, -1).filter((m) => m.curve !== "step").length;
  const share = Math.floor((MAX_TEMPO_SEGMENTS - markers.length) / Math.max(1, ramps));
  const maxPieces = Math.min(MAX_TEMPO_RAMP_SEGMENTS, share);
  const pieces: { tick: number; bpm: number }[] = [];
  const push = (tick: number, bpm: number) => {
    if (pieces.at(-1)?.bpm !== bpm) pieces.push({ tick, bpm });
  };
  markers.forEach(({ tick, bpm, curve }, i) => {
    const next = markers[i + 1];
    if (!next || curve === "step") return push(tick, bpm);
    const span = next.tick - tick;
    const count = Math.min(Math.ceil(span / TEMPO_RAMP_STEP_TICKS), maxPieces);
    for (let k = 0; k < count; k += 1) {
      // The tempo in the middle of the piece.
      const value = bpm + (next.bpm - bpm) * curveShape(curve, (k + 0.5) / count) + 0.5;
      push(tick + Math.floor((span * k) / count), Math.floor(value));
    }
  });
  return pieces;
}

/** Index of the last segment that starts at or before `at`. */
function segmentAt(segments: readonly TempoSegment[], start: "startTick" | "startSample", at: bigint): number {
  let low = 0;
  let high = segments.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (segments[mid][start] <= at) low = mid;
    else high = mid - 1;
  }
  return low;
}

export class TempoMap {
  readonly segments: readonly TempoSegment[];

  private constructor(segments: TempoSegment[]) {
    this.segments = segments;
  }

  static fromEvents(events: Iterable<TempoEventDto>): TempoMap {
    // 1. Ignore deleted, deduplicate same tick by keeping highest EntityId
    const byTick = new Map<number, TempoEventDto>();
    for (const ev of events) {
      if (ev.deleted) continue;
      const existing = byTick.get(ev.tick);
      if (!existing || ev.id > existing.id) {
        byTick.set(ev.tick, ev);
      }
    }

    // 2. Ensure tick == 0 anchor exists
    if (!byTick.has(0)) {
      byTick.set(0, {
        id: "00000000-0000-0000-0000-000000000000",
        tick: 0,
        bpm_milli: DEFAULT_BPM_MILLI,
        curve: "step",
        deleted: false,
      });
    }

    // 3. Sort ascending by tick
    const sorted = Array.from(byTick.values()).sort((a, b) => a.tick - b.tick);

    // 4. Drop steps to the tempo that already holds, then truncate, preserving the tick == 0 anchor
    const markers: Marker[] = [];
    for (const { tick, bpm_milli: bpm, curve } of sorted) {
      const prev = markers.at(-1);
      if (curve === "step" && prev?.bpm === bpm && prev.curve === "step") continue;
      markers.push({ tick, bpm, curve });
    }
    const limited = divideRamps(markers.slice(0, MAX_TEMPO_EVENTS));

    // Build cumulative sample positions
    const segments: TempoSegment[] = [];
    let currentSample = 0n;
    for (let i = 0; i < limited.length; i += 1) {
      const ev = limited[i];
      const tickBig = BigInt(ev.tick);
      if (i > 0) {
        const prev = segments[i - 1];
        const deltaTicks = tickBig - prev.startTick;
        const den = prev.bpmMilli * PPQ_BIG;
        currentSample = prev.startSample + (deltaTicks * NUM) / den;
      }
      segments.push({
        startTick: tickBig,
        startSample: currentSample,
        bpmMilli: BigInt(ev.bpm),
      });
    }

    return new TempoMap(segments);
  }

  /** Forward tick -> sample conversion (supports negative count-in ticks via segment 0). */
  tickToSample(tick: number): number {
    if (tick < 0) {
      const seg0 = this.segments[0];
      const den = seg0.bpmMilli * PPQ_BIG;
      const absTicks = BigInt(Math.round(-tick));
      const samples = (absTicks * NUM) / den;
      return -Number(samples);
    }

    const t = BigInt(Math.min(Math.floor(tick), MAX_SONG_TICKS));
    const seg = this.segments[segmentAt(this.segments, "startTick", t)];
    const deltaTicks = t - seg.startTick;
    const den = seg.bpmMilli * PPQ_BIG;
    return Number(seg.startSample + (deltaTicks * NUM) / den);
  }

  /** Exact Galois inverse sample -> tick conversion (supports negative count-in samples). */
  sampleToTick(sample: number): number {
    if (sample < 0) {
      const seg0 = this.segments[0];
      const den = seg0.bpmMilli * PPQ_BIG;
      const absSamples = BigInt(Math.round(-sample));
      const ticks = ((absSamples + 1n) * den - 1n) / NUM;
      return -Number(ticks);
    }

    const s = BigInt(Math.floor(sample));
    const seg = this.segments[segmentAt(this.segments, "startSample", s)];
    const deltaSamples = s - seg.startSample;
    const den = seg.bpmMilli * PPQ_BIG;
    const deltaTicks = ((deltaSamples + 1n) * den - 1n) / NUM;
    const tick = seg.startTick + deltaTicks;
    return Number(tick > MAX_TICKS_BIG ? MAX_TICKS_BIG : tick);
  }

  getBpmMilliAtTick(tick: number): number {
    const t = BigInt(Math.max(0, Math.floor(tick)));
    return Number(this.segments[segmentAt(this.segments, "startTick", t)].bpmMilli);
  }
}
