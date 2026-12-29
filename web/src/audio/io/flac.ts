/**
 * Decoder for the FLAC files of sample packs: 16-bit stereo, as the reference encoder writes
 * them. The files are verified by hash before they get here, so checksums are not checked again.
 */

const FIXED = [[], [1], [2, -1], [3, -3, 1], [4, -6, 4, -1]];

class BitReader {
  private readonly bytes: Uint8Array;
  private at = 0;
  /** Unread low bits of `word`. */
  private left = 0;
  private word = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  get done(): boolean {
    return this.at >= this.bytes.length;
  }

  /** Up to 24 bits. */
  bits(n: number): number {
    while (this.left < n) {
      if (this.at >= this.bytes.length) throw new Error("flac: truncated");
      this.word = ((this.word << 8) | this.bytes[this.at++]) >>> 0;
      this.left += 8;
    }
    this.left -= n;
    const value = (this.word >>> this.left) & ((1 << n) - 1);
    // Drop the bits already read, so the next shift cannot push them out of 32 bits.
    this.word &= (1 << this.left) - 1;
    return value;
  }

  signed(n: number): number {
    const shift = 32 - n;
    return (this.bits(n) << shift) >> shift;
  }

  /** Number of zeros before the next one. */
  unary(): number {
    let count = 0;
    for (;;) {
      if (this.left === 0) this.word = this.bits8();
      const zeros = Math.clz32(this.word) - (32 - this.left);
      if (zeros < this.left) {
        this.left -= zeros + 1;
        this.word &= (1 << this.left) - 1;
        return count + zeros;
      }
      count += this.left;
      this.left = 0;
      this.word = 0;
    }
  }

  private bits8(): number {
    if (this.at >= this.bytes.length) throw new Error("flac: truncated");
    this.left = 8;
    return this.bytes[this.at++];
  }

  align(): void {
    this.left -= this.left % 8;
    this.word &= (1 << this.left) - 1;
  }

  skip(bytes: number): void {
    for (let i = 0; i < bytes; i++) this.bits(8);
  }
}

function readResidual(r: BitReader, out: Int32Array, order: number, n: number): void {
  const wide = r.bits(2);
  if (wide > 1) throw new Error("flac: unknown residual coding");
  const paramBits = wide === 0 ? 4 : 5;
  const escape = wide === 0 ? 15 : 31;
  const partitions = 1 << r.bits(4);
  let i = order;
  for (let p = 1; p <= partitions; p++) {
    const end = (n / partitions) * p;
    const k = r.bits(paramBits);
    if (k === escape) {
      const width = r.bits(5);
      for (; i < end; i++) out[i] = width === 0 ? 0 : r.signed(width);
    } else {
      for (; i < end; i++) {
        const high = r.unary();
        const value = high * 2 ** k + (k === 0 ? 0 : r.bits(k));
        out[i] = value % 2 === 0 ? value / 2 : -(value + 1) / 2;
      }
    }
  }
}

function readSubframe(r: BitReader, out: Int32Array, n: number, bps: number): void {
  if (r.bits(1) !== 0) throw new Error("flac: bad subframe");
  const type = r.bits(6);
  let wasted = 0;
  if (r.bits(1) === 1) wasted = r.unary() + 1;
  const width = bps - wasted;

  if (type === 0) {
    out.fill(r.signed(width), 0, n);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = r.signed(width);
  } else if (type >= 8 && type <= 12) {
    const order = type - 8;
    for (let i = 0; i < order; i++) out[i] = r.signed(width);
    readResidual(r, out, order, n);
    predict(out, FIXED[order], 0, n);
  } else if (type >= 32) {
    const order = type - 31;
    for (let i = 0; i < order; i++) out[i] = r.signed(width);
    const precision = r.bits(4) + 1;
    const shift = r.signed(5);
    if (shift < 0) throw new Error("flac: negative shift");
    const coefs = Array.from({ length: order }, () => r.signed(precision));
    readResidual(r, out, order, n);
    predict(out, coefs, shift, n);
  } else {
    throw new Error("flac: reserved subframe");
  }
  if (wasted > 0) for (let i = 0; i < n; i++) out[i] <<= wasted;
}

function predict(out: Int32Array, coefs: readonly number[], shift: number, n: number): void {
  const order = coefs.length;
  const scale = 2 ** -shift;
  for (let i = order; i < n; i++) {
    // Doubles hold the sum exactly where 32 bits could overflow.
    let sum = 0;
    for (let j = 0; j < order; j++) sum += coefs[j] * out[i - 1 - j];
    out[i] += Math.floor(sum * scale);
  }
}

const BLOCK_SIZES = [0, 192, 576, 1152, 2304, 4608, 0, 0, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768];

/** Decodes into `out` as interleaved stereo and returns the number of frames. */
export function decodeFlac16(bytes: Uint8Array, out: Int16Array): number {
  const r = new BitReader(bytes);
  if (r.bits(24) !== 0x664c61 || r.bits(8) !== 0x43) throw new Error("flac: no signature");
  for (let last = false; !last; ) {
    last = r.bits(1) === 1;
    r.bits(7);
    r.skip(r.bits(24));
  }

  let left = new Int32Array(4096);
  let right = new Int32Array(4096);
  let done = 0;
  while (!r.done) {
    if (r.bits(15) !== 0x7ffc) throw new Error("flac: lost sync");
    r.bits(1);
    const blockCode = r.bits(4);
    const rateCode = r.bits(4);
    const channels = r.bits(4);
    const sizeCode = r.bits(3);
    if (sizeCode !== 4 && sizeCode !== 0) throw new Error("flac: not 16-bit");
    r.bits(1);
    // Frame or sample number, coded like UTF-8.
    for (let extra = Math.max(0, Math.clz32(~(r.bits(8) << 24)) - 1); extra > 0; extra--) r.bits(8);
    let n = BLOCK_SIZES[blockCode];
    if (blockCode === 6) n = r.bits(8) + 1;
    else if (blockCode === 7) n = r.bits(16) + 1;
    if (rateCode === 12) r.bits(8);
    else if (rateCode === 13 || rateCode === 14) r.bits(16);
    r.bits(8);
    if (n === 0 || (done + n) * 2 > out.length) throw new Error("flac: longer than expected");
    if (n > left.length) {
      left = new Int32Array(n);
      right = new Int32Array(n);
    }

    // 1: independent, 8: left/side, 9: side/right, 10: mid/side.
    if (channels !== 1 && (channels < 8 || channels > 10)) throw new Error("flac: not stereo");
    readSubframe(r, left, n, channels === 9 ? 17 : 16);
    readSubframe(r, right, n, channels === 8 || channels === 10 ? 17 : 16);
    r.align();
    r.bits(16);
    for (let i = 0; i < n; i++) {
      let a = left[i];
      let b = right[i];
      if (channels === 8) b = a - b;
      else if (channels === 9) a += b;
      else if (channels === 10) {
        const sum = a * 2 + (b & 1);
        a = (sum + b) >> 1;
        b = (sum - b) >> 1;
      }
      out[(done + i) * 2] = a;
      out[(done + i) * 2 + 1] = b;
    }
    done += n;
  }
  return done;
}
