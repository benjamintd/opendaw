import type { TelemetryView } from "../../contracts/types.ts";
import { TRACK_PEAK_WORDS, Tel } from "./layout.ts";

/** Main thread, 60 Hz: copies telemetry and reads-and-clears the peak words. */
export function readTelemetryInto(tel: Int32Array, out: TelemetryView): void {
  out.transportSample = Atomics.load(tel, Tel.TransportSample);
  out.playbackClock = Atomics.load(tel, Tel.PlaybackClock);
  out.isPlaying = Atomics.load(tel, Tel.IsPlaying) !== 0;
  out.captureState = Atomics.load(tel, Tel.CaptureState) as TelemetryView["captureState"];
  out.activeGraphSeq = Atomics.load(tel, Tel.ActiveGraphSeq);
  // `-1` means "no timer" and must survive the read; otherwise report the peak since last read.
  const quantumUs = Atomics.load(tel, Tel.QuantumUsMax);
  out.quantumUsMax = quantumUs < 0 ? -1 : Atomics.exchange(tel, Tel.QuantumUsMax, 0);
  out.xrunCount = Atomics.load(tel, Tel.XrunCount);
  out.nanGuardFaults = Atomics.load(tel, Tel.NanGuardFaults);
  out.captureOverrunCount = Atomics.load(tel, Tel.CaptureOverrunCount);
  for (let i = 0; i < 2; i++) out.inputPeaksFixed[i] = Atomics.exchange(tel, Tel.InputPeaks + i, 0);
  for (let i = 0; i < TRACK_PEAK_WORDS; i++) {
    out.trackPeaksFixed[i] = Atomics.exchange(tel, Tel.TrackPeaks + i, 0);
  }
}
