/** Overdub alignment (ADR 0003 §2.3). JS numbers are exact far beyond the `i64` values used. */
import { MAX_LOOP_PASSES, type TakePlacement } from "../../contracts/types.ts";

export interface TakeWindow {
  /** `C`: transport sample of the first captured frame. Negative for a Bar 1 count-in. */
  captureStart: number;
  /** `S`. */
  punchIn: number;
  /** `E`, stamped by the AudioWorklet. Counts on past the end of a loop. */
  captureEnd: number;
  rtlSamples: number;
  totalSamples: number;
}

export interface TakeLoop {
  startSample: number;
  endSample: number;
}

/** Returns `null` for an empty take: a clip must never have `length_samples == 0`. */
export function placeTake(w: TakeWindow): TakePlacement | null {
  const rawOffset = w.punchIn - w.captureStart + w.rtlSamples;
  const clipStartSample = rawOffset >= 0 ? w.punchIn : Math.max(0, w.captureStart - w.rtlSamples);
  const assetOffsetSamples = Math.max(0, rawOffset);
  const available = Math.max(0, w.totalSamples - assetOffsetSamples);
  const lengthSamples = Math.min(Math.max(0, w.captureEnd - clipStartSample), available);
  return lengthSamples === 0 ? null : { clipStartSample, assetOffsetSamples, lengthSamples };
}

/**
 * One placement per pass of a loop, oldest first (PRD 0014 §2.2). Pass 0 runs from the punch-in
 * to the loop end; pass `k` is the take as if it had punched in at the `k`-th wrap. Only the
 * latest `MAX_LOOP_PASSES` are kept.
 */
export function placePasses(w: TakeWindow, loop: TakeLoop | null): { passes: TakePlacement[]; dropped: number } {
  const whole = placeTake(w);
  if (!whole) return { passes: [], dropped: 0 };
  if (!loop || w.captureEnd <= loop.endSample) return { passes: [whole], dropped: 0 };
  const loopSamples = loop.endSample - loop.startSample;
  const count = 1 + Math.ceil((w.captureEnd - loop.endSample) / loopSamples);
  const dropped = Math.max(0, count - MAX_LOOP_PASSES);
  const passes: TakePlacement[] = [];
  for (let k = dropped; k < count; k++) {
    const passEnd = loop.endSample + k * loopSamples;
    const punchIn = k === 0 ? w.punchIn : passEnd - loopSamples;
    const pass = placeTake({ ...w, punchIn, captureEnd: Math.min(w.captureEnd, passEnd) });
    if (!pass) continue;
    passes.push(k === 0 ? pass : { ...pass, clipStartSample: loop.startSample });
  }
  return { passes, dropped };
}
