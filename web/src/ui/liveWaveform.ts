/** Peaks of the take being recorded, appended as they arrive from the engine. */

import type { LivePeaksPacket } from "../contracts";

export class LiveWaveform {
  private sessionId: number | null = null;
  private data = new Int16Array(8_192);
  private values = 0;
  startSample = 0;
  channels = 1;

  append(pkt: LivePeaksPacket): void {
    if (pkt.sessionId !== this.sessionId) {
      this.sessionId = pkt.sessionId;
      this.startSample = pkt.startSample;
      this.channels = pkt.channels;
      this.values = 0;
      this.data.fill(0);
    }
    // Placed by position, so that a dropped packet leaves a gap and not a shift.
    let at = Math.round((pkt.startSample - this.startSample) / pkt.samplesPerBin) * this.channels * 2;
    if (at < 0) {
      // The loop wrapped to before the punch-in.
      const moved = new Int16Array(this.data.length - at);
      moved.set(this.peaks, -at);
      this.data = moved;
      this.values -= at;
      this.startSample += (at / (this.channels * 2)) * pkt.samplesPerBin;
      at = 0;
    }
    const end = at + pkt.bins.length;
    if (end > this.data.length) {
      const grown = new Int16Array(Math.max(end, this.data.length * 2));
      grown.set(this.data);
      this.data = grown;
    }
    this.data.set(pkt.bins, at);
    this.values = Math.max(this.values, end);
  }

  clear(): void {
    this.sessionId = null;
    this.values = 0;
    this.data.fill(0);
  }

  get peaks(): Int16Array {
    return this.data.subarray(0, this.values);
  }

  get lengthSamples(): number {
    return (this.values / (this.channels * 2)) * 256;
  }
}
