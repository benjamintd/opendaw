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
  PPQ,
  type TempoEventDto,
} from "../contracts";

const NUM = BigInt(CANONICAL_SAMPLE_RATE_HZ) * 60_000n; // 2_880_000_000n
const PPQ_BIG = BigInt(PPQ);
const MAX_TICKS_BIG = BigInt(MAX_SONG_TICKS);

export interface TempoSegment {
  readonly startTick: bigint;
  readonly startSample: bigint;
  readonly bpmMilli: bigint;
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
        deleted: false,
      });
    }

    // 3. Sort ascending by tick
    const sorted = Array.from(byTick.values()).sort((a, b) => a.tick - b.tick);

    // 4. Coalesce consecutive segments with identical bpm_milli
    const coalesced: TempoEventDto[] = [];
    for (const ev of sorted) {
      const prev = coalesced[coalesced.length - 1];
      if (!prev || prev.bpm_milli !== ev.bpm_milli) {
        coalesced.push(ev);
      }
    }

    // 5. Truncate to MAX_TEMPO_EVENTS preserving tick == 0 anchor
    const limited = coalesced.slice(0, MAX_TEMPO_EVENTS);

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
        bpmMilli: BigInt(ev.bpm_milli),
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
    let segIdx = 0;
    for (let i = 1; i < this.segments.length; i += 1) {
      if (this.segments[i].startTick <= t) {
        segIdx = i;
      } else {
        break;
      }
    }
    const seg = this.segments[segIdx];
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
    let segIdx = 0;
    for (let i = 1; i < this.segments.length; i += 1) {
      if (this.segments[i].startSample <= s) {
        segIdx = i;
      } else {
        break;
      }
    }
    const seg = this.segments[segIdx];
    const deltaSamples = s - seg.startSample;
    const den = seg.bpmMilli * PPQ_BIG;
    const deltaTicks = ((deltaSamples + 1n) * den - 1n) / NUM;
    const tick = seg.startTick + deltaTicks;
    return Number(tick > MAX_TICKS_BIG ? MAX_TICKS_BIG : tick);
  }

  getBpmMilliAtTick(tick: number): number {
    const t = BigInt(Math.max(0, Math.floor(tick)));
    let seg = this.segments[0];
    for (let i = 1; i < this.segments.length; i += 1) {
      if (this.segments[i].startTick <= t) {
        seg = this.segments[i];
      } else {
        break;
      }
    }
    return Number(seg.bpmMilli);
  }
}
