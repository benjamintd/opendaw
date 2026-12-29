/** Planar PcmF32Le chunks and waveform peaks (ADR 0003 §2.4). */
import { ASSET_CHUNK_SAMPLES } from "../../contracts/types.ts";

export const PEAK_BIN_SAMPLES = 256;

export function chunkCount(totalSamples: number): number {
  return Math.ceil(totalSamples / ASSET_CHUNK_SAMPLES);
}

export function chunkFrames(totalSamples: number, index: number): number {
  return Math.min(ASSET_CHUNK_SAMPLES, totalSamples - index * ASSET_CHUNK_SAMPLES);
}

/** Non-finite samples would poison every downstream mix, so they are stored as silence. */
export function sanitize(samples: Float32Array): void {
  for (let i = 0; i < samples.length; i++) if (!Number.isFinite(samples[i])) samples[i] = 0;
}

function toI16(x: number): number {
  return Math.round(Math.min(1, Math.max(-1, x)) * 32_767);
}

/**
 * Streaming peaks: one bin per 256 samples, interleaved `[min, max]` per channel per bin,
 * i16 LE, no header. The last bin may cover fewer samples.
 */
export class PeaksBuilder {
  readonly channels: 1 | 2;
  private readonly parts: Int16Array[] = [];
  private readonly bin: Float32Array;
  private filled = 0;

  constructor(channels: 1 | 2) {
    this.channels = channels;
    this.bin = new Float32Array(channels * 2);
    this.resetBin();
  }

  private resetBin(): void {
    this.filled = 0;
    for (let c = 0; c < this.channels; c++) {
      this.bin[c * 2] = Infinity;
      this.bin[c * 2 + 1] = -Infinity;
    }
  }

  /** Adds frames and returns the bins they completed (possibly empty). */
  push(planes: readonly Float32Array[], frames: number): Int16Array {
    const out = new Int16Array(Math.floor((this.filled + frames) / PEAK_BIN_SAMPLES) * this.channels * 2);
    let at = 0;
    for (let start = 0; start < frames; ) {
      const n = Math.min(PEAK_BIN_SAMPLES - this.filled, frames - start);
      for (let c = 0; c < this.channels; c++) {
        const plane = planes[c];
        let min = this.bin[c * 2];
        let max = this.bin[c * 2 + 1];
        for (let i = start; i < start + n; i++) {
          if (plane[i] < min) min = plane[i];
          if (plane[i] > max) max = plane[i];
        }
        this.bin[c * 2] = min;
        this.bin[c * 2 + 1] = max;
      }
      start += n;
      this.filled += n;
      if (this.filled === PEAK_BIN_SAMPLES) at = this.flushInto(out, at);
    }
    this.parts.push(out);
    return out;
  }

  private flushInto(out: Int16Array, at: number): number {
    for (let i = 0; i < this.bin.length; i++) out[at + i] = toI16(this.bin[i]);
    this.resetBin();
    return at + this.bin.length;
  }

  /** Flushes the partial bin and returns the whole blob. */
  finish(): Uint8Array<ArrayBuffer> {
    if (this.filled > 0) {
      const last = new Int16Array(this.channels * 2);
      this.flushInto(last, 0);
      this.parts.push(last);
    }
    const all = new Int16Array(this.parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const part of this.parts) {
      all.set(part, at);
      at += part.length;
    }
    return new Uint8Array(all.buffer);
  }
}

/** Cuts a stream of frames into planar chunk blobs. */
export class Chunker {
  readonly channels: 1 | 2;
  totalSamples = 0;
  private buffer: Float32Array<ArrayBuffer>;
  private filled = 0;

  constructor(channels: 1 | 2) {
    this.channels = channels;
    this.buffer = new Float32Array(ASSET_CHUNK_SAMPLES * channels);
  }

  /** Copies frames in and returns any chunks they completed. */
  push(planes: readonly Float32Array[], frames: number): Uint8Array<ArrayBuffer>[] {
    const done: Uint8Array<ArrayBuffer>[] = [];
    for (let start = 0; start < frames; ) {
      const n = Math.min(ASSET_CHUNK_SAMPLES - this.filled, frames - start);
      for (let c = 0; c < this.channels; c++) {
        this.buffer.set(planes[c].subarray(start, start + n), c * ASSET_CHUNK_SAMPLES + this.filled);
      }
      start += n;
      this.filled += n;
      this.totalSamples += n;
      if (this.filled === ASSET_CHUNK_SAMPLES) {
        done.push(new Uint8Array(this.buffer.buffer));
        this.buffer = new Float32Array(ASSET_CHUNK_SAMPLES * this.channels);
        this.filled = 0;
      }
    }
    return done;
  }

  /** The final partial chunk, or `null` when the stream ended on a boundary. */
  finish(): Uint8Array<ArrayBuffer> | null {
    if (this.filled === 0) return null;
    const out = new Float32Array(this.filled * this.channels);
    for (let c = 0; c < this.channels; c++) {
      const from = c * ASSET_CHUNK_SAMPLES;
      out.set(this.buffer.subarray(from, from + this.filled), c * this.filled);
    }
    this.filled = 0;
    return new Uint8Array(out.buffer);
  }
}
