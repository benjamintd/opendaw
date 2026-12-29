/** Overdub alignment (ADR 0003 §2.3). JS numbers are exact far beyond the `i64` values used. */

export interface TakeWindow {
  /** `C`: transport sample of the first captured frame. Negative for a Bar 1 count-in. */
  captureStart: number;
  /** `S`. */
  punchIn: number;
  /** `E`, stamped by the AudioWorklet. */
  captureEnd: number;
  rtlSamples: number;
  totalSamples: number;
}

export interface TakePlacement {
  clipStartSample: number;
  assetOffsetSamples: number;
  lengthSamples: number;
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
