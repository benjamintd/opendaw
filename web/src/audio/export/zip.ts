/**
 * Pure-TypeScript stored ZIP & ZIP64 streaming writer (PRD 0011 §3.5).
 *
 * - Compression method 0 (STORE): precomputes exact byte offsets for every file so a Web Worker
 *   can stream multiple WAV stems in one pass into a single OPFS SyncAccessHandle with O(1) RAM.
 * - Uses plain ZIP 2.0 records whenever the archive and all offsets fit below 4 GiB, switching
 *   to APPNOTE 4.5.3 ZIP64 records only when a file size, local offset, central directory offset,
 *   or entry count crosses the 32-bit / 16-bit threshold.
 * - Compatible with macOS Archive Utility, Windows Explorer, and Info-ZIP `unzip -t`.
 */

const U16_MAX = 0xffff;
const U32_MAX = 0xffff_ffff;
const TWO_POW_32 = 0x1_0000_0000;

const SIG_LFH = 0x04034b50;
const SIG_CDH = 0x02014b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_EOCD = 0x06054b50;
const ZIP64_EXTRA_TAG = 0x0001;

const VERSION_ZIP_20 = 20;
const VERSION_ZIP64 = 45;

const textEncoder = new TextEncoder();

// Standard IEEE 802.3 CRC-32 lookup table (reflected polynomial 0xEDB88320).
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** Incremental IEEE 802.3 CRC-32 hasher. */
export class Crc32 {
  private crc = 0xffff_ffff;

  update(bytes: Uint8Array): void {
    let c = this.crc;
    for (let i = 0; i < bytes.length; i += 1) {
      c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    this.crc = c;
  }

  finish(): number {
    return (this.crc ^ 0xffff_ffff) >>> 0;
  }
}

export function crc32Bytes(bytes: Uint8Array): number {
  const h = new Crc32();
  h.update(bytes);
  return h.finish();
}

export function toDosDateTime(date: Date = new Date()): { dosTime: number; dosDate: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = date.getSeconds();
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | ((seconds >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function writeU64Le(view: DataView, offset: number, value: number): void {
  const lo = value >>> 0;
  const hi = Math.floor(value / TWO_POW_32) >>> 0;
  view.setUint32(offset, lo, true);
  view.setUint32(offset + 4, hi, true);
}

export interface ZipEntryInput {
  /** UTF-8/ASCII relative path inside the archive using `/` separators. */
  readonly name: string;
  /** Exact uncompressed (= stored) byte length. */
  readonly size: number;
}

export interface ZipEntryLayout {
  readonly name: string;
  readonly nameBytes: Uint8Array;
  readonly size: number;
  readonly localHeaderOffset: number;
  readonly localHeaderSize: number;
  readonly crcOffset: number;
  readonly dataOffset: number;
  readonly needLfhSize64: boolean;
  readonly needCdSize64: boolean;
  readonly needCdOffset64: boolean;
  readonly cdHeaderSize: number;
}

export interface ZipArchiveLayout {
  readonly entries: readonly ZipEntryLayout[];
  readonly dosTime: number;
  readonly dosDate: number;
  readonly cdOffset: number;
  readonly cdSize: number;
  readonly needZip64Eocd: boolean;
  readonly usesZip64: boolean;
  readonly totalBytes: number;
}

/** Precomputes exact file offsets and total archive byte length before rendering starts. */
export function planZipArchive(entries: readonly ZipEntryInput[], date: Date = new Date()): ZipArchiveLayout {
  const { dosTime, dosDate } = toDosDateTime(date);
  const planned: ZipEntryLayout[] = [];
  let cursor = 0;

  for (const entry of entries) {
    if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
      throw new Error(`Invalid ZIP entry size: ${entry.size}`);
    }
    const nameBytes = textEncoder.encode(entry.name);
    const localHeaderOffset = cursor;
    const needLfhSize64 = entry.size >= U32_MAX;
    const lfhExtraLen = needLfhSize64 ? 20 : 0; // 4-byte header + 8 uncompressed + 8 compressed
    const localHeaderSize = 30 + nameBytes.length + lfhExtraLen;
    const dataOffset = localHeaderOffset + localHeaderSize;
    const crcOffset = localHeaderOffset + 14;

    const needCdSize64 = entry.size >= U32_MAX;
    const needCdOffset64 = localHeaderOffset >= U32_MAX;
    const cdPayloadLen = (needCdSize64 ? 16 : 0) + (needCdOffset64 ? 8 : 0);
    const cdExtraLen = cdPayloadLen > 0 ? 4 + cdPayloadLen : 0;
    const cdHeaderSize = 46 + nameBytes.length + cdExtraLen;

    planned.push({
      name: entry.name,
      nameBytes,
      size: entry.size,
      localHeaderOffset,
      localHeaderSize,
      crcOffset,
      dataOffset,
      needLfhSize64,
      needCdSize64,
      needCdOffset64,
      cdHeaderSize,
    });
    cursor = dataOffset + entry.size;
  }

  const cdOffset = cursor;
  const cdSize = planned.reduce((acc, e) => acc + e.cdHeaderSize, 0);
  const needZip64Eocd = planned.length >= U16_MAX || cdSize >= U32_MAX || cdOffset >= U32_MAX;
  const eocdBytes = (needZip64Eocd ? 56 + 20 : 0) + 22;
  const totalBytes = cdOffset + cdSize + eocdBytes;
  const usesZip64 = needZip64Eocd || planned.some((e) => e.needLfhSize64 || e.needCdSize64 || e.needCdOffset64);

  return {
    entries: planned,
    dosTime,
    dosDate,
    cdOffset,
    cdSize,
    needZip64Eocd,
    usesZip64,
    totalBytes,
  };
}

/** Encodes a Local File Header (with `crc32 = 0` initially, patched in-place upon finalize). */
export function encodeLocalFileHeader(
  entry: ZipEntryLayout,
  dosTime: number,
  dosDate: number,
  crc32 = 0,
): Uint8Array {
  const buf = new Uint8Array(entry.localHeaderSize);
  const view = new DataView(buf.buffer);
  const extraLen = entry.needLfhSize64 ? 20 : 0;

  view.setUint32(0, SIG_LFH, true);
  view.setUint16(4, entry.needLfhSize64 ? VERSION_ZIP64 : VERSION_ZIP_20, true);
  view.setUint16(6, 0, true); // general purpose bit flag (ASCII names, known sizes, no data descriptor)
  view.setUint16(8, 0, true); // method 0 = STORE
  view.setUint16(10, dosTime, true);
  view.setUint16(12, dosDate, true);
  view.setUint32(14, crc32 >>> 0, true);
  view.setUint32(18, entry.needLfhSize64 ? U32_MAX : entry.size, true);
  view.setUint32(22, entry.needLfhSize64 ? U32_MAX : entry.size, true);
  view.setUint16(26, entry.nameBytes.length, true);
  view.setUint16(28, extraLen, true);
  buf.set(entry.nameBytes, 30);

  if (entry.needLfhSize64) {
    const ext = 30 + entry.nameBytes.length;
    view.setUint16(ext, ZIP64_EXTRA_TAG, true);
    view.setUint16(ext + 2, 16, true);
    writeU64Le(view, ext + 4, entry.size);
    writeU64Le(view, ext + 12, entry.size);
  }

  return buf;
}

/** Encodes the 4-byte little-endian CRC-32 patch written at `entry.crcOffset`. */
export function encodeCrc32Patch(crc32: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, crc32 >>> 0, true);
  return buf;
}

/** Encodes the Central Directory + optional ZIP64 EOCD/Locator + standard EOCD block. */
export function encodeCentralDirectoryAndEocd(layout: ZipArchiveLayout, crc32s: readonly number[]): Uint8Array {
  const eocdLen = (layout.needZip64Eocd ? 56 + 20 : 0) + 22;
  const buf = new Uint8Array(layout.cdSize + eocdLen);
  const view = new DataView(buf.buffer);
  let pos = 0;

  for (let i = 0; i < layout.entries.length; i += 1) {
    const e = layout.entries[i];
    const crc32 = (crc32s[i] ?? 0) >>> 0;
    const needExtra = e.needCdSize64 || e.needCdOffset64;
    const payloadLen = (e.needCdSize64 ? 16 : 0) + (e.needCdOffset64 ? 8 : 0);
    const extraLen = needExtra ? 4 + payloadLen : 0;
    const version = needExtra ? VERSION_ZIP64 : VERSION_ZIP_20;

    view.setUint32(pos, SIG_CDH, true);
    view.setUint16(pos + 4, version, true); // version made by
    view.setUint16(pos + 6, version, true); // version needed to extract
    view.setUint16(pos + 8, 0, true); // general purpose bit flag
    view.setUint16(pos + 10, 0, true); // compression method: STORE
    view.setUint16(pos + 12, layout.dosTime, true);
    view.setUint16(pos + 14, layout.dosDate, true);
    view.setUint32(pos + 16, crc32, true);
    view.setUint32(pos + 20, e.needCdSize64 ? U32_MAX : e.size, true);
    view.setUint32(pos + 24, e.needCdSize64 ? U32_MAX : e.size, true);
    view.setUint16(pos + 28, e.nameBytes.length, true);
    view.setUint16(pos + 30, extraLen, true);
    view.setUint16(pos + 32, 0, true); // file comment length
    view.setUint16(pos + 34, 0, true); // disk number start
    view.setUint16(pos + 36, 0, true); // internal file attributes
    view.setUint32(pos + 38, 0, true); // external file attributes
    view.setUint32(pos + 42, e.needCdOffset64 ? U32_MAX : e.localHeaderOffset, true);
    buf.set(e.nameBytes, pos + 46);

    let ext = pos + 46 + e.nameBytes.length;
    if (needExtra) {
      view.setUint16(ext, ZIP64_EXTRA_TAG, true);
      view.setUint16(ext + 2, payloadLen, true);
      ext += 4;
      if (e.needCdSize64) {
        writeU64Le(view, ext, e.size);
        writeU64Le(view, ext + 8, e.size);
        ext += 16;
      }
      if (e.needCdOffset64) {
        writeU64Le(view, ext, e.localHeaderOffset);
        ext += 8;
      }
    }
    pos = ext;
  }

  const count = layout.entries.length;
  if (layout.needZip64Eocd) {
    const zip64EocdOffset = layout.cdOffset + layout.cdSize;
    // ZIP64 End of Central Directory Record (56 bytes)
    view.setUint32(pos, SIG_ZIP64_EOCD, true);
    writeU64Le(view, pos + 4, 44);
    view.setUint16(pos + 12, VERSION_ZIP64, true);
    view.setUint16(pos + 14, VERSION_ZIP64, true);
    view.setUint32(pos + 16, 0, true); // disk number
    view.setUint32(pos + 20, 0, true); // disk with start of CD
    writeU64Le(view, pos + 24, count);
    writeU64Le(view, pos + 32, count);
    writeU64Le(view, pos + 40, layout.cdSize);
    writeU64Le(view, pos + 48, layout.cdOffset);
    pos += 56;

    // ZIP64 End of Central Directory Locator (20 bytes)
    view.setUint32(pos, SIG_ZIP64_LOCATOR, true);
    view.setUint32(pos + 4, 0, true); // disk with ZIP64 EOCD
    writeU64Le(view, pos + 8, zip64EocdOffset);
    view.setUint32(pos + 16, 1, true); // total number of disks
    pos += 20;
  }

  // Standard End of Central Directory Record (22 bytes)
  view.setUint32(pos, SIG_EOCD, true);
  view.setUint16(pos + 4, 0, true);
  view.setUint16(pos + 6, 0, true);
  view.setUint16(pos + 8, count >= U16_MAX ? U16_MAX : count, true);
  view.setUint16(pos + 10, count >= U16_MAX ? U16_MAX : count, true);
  view.setUint32(pos + 12, layout.cdSize >= U32_MAX ? U32_MAX : layout.cdSize, true);
  view.setUint32(pos + 16, layout.cdOffset >= U32_MAX ? U32_MAX : layout.cdOffset, true);
  view.setUint16(pos + 20, 0, true);

  return buf;
}

export interface RandomAccessSink {
  writeAt(offset: number, bytes: Uint8Array): void;
}

/**
 * Streams multiple entries out-of-order into a single random-access file (e.g. OPFS
 * `FileSystemSyncAccessHandle`), computing CRC-32s incrementally and finalizing once.
 */
export class ZipArchiveWriter {
  readonly layout: ZipArchiveLayout;
  private readonly sink: RandomAccessSink;
  private readonly cursors: number[];
  private readonly crcs: Crc32[];

  constructor(layout: ZipArchiveLayout, sink: RandomAccessSink) {
    this.layout = layout;
    this.sink = sink;
    this.cursors = layout.entries.map((e) => e.dataOffset);
    this.crcs = layout.entries.map(() => new Crc32());
  }

  /** Writes every Local File Header at its precomputed offset. */
  writeLocalHeaders(): void {
    for (const entry of this.layout.entries) {
      const lfh = encodeLocalFileHeader(entry, this.layout.dosTime, this.layout.dosDate, 0);
      this.sink.writeAt(entry.localHeaderOffset, lfh);
    }
  }

  /** Appends the next chunk of data for entry `index`, advancing its cursor & CRC-32. */
  appendEntry(index: number, bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    const entry = this.layout.entries[index];
    if (!entry) throw new Error(`ZIP entry index out of bounds: ${index}`);
    const at = this.cursors[index];
    const end = at + bytes.byteLength;
    if (end > entry.dataOffset + entry.size) {
      throw new Error(`ZIP entry ${entry.name} overflow: ${end - entry.dataOffset} > ${entry.size}`);
    }
    this.sink.writeAt(at, bytes);
    this.crcs[index].update(bytes);
    this.cursors[index] = end;
  }

  /** Patches all CRC-32s in place and appends the Central Directory + EOCD. */
  finalize(): void {
    const finalCrcs: number[] = [];
    for (let i = 0; i < this.layout.entries.length; i += 1) {
      const entry = this.layout.entries[i];
      const written = this.cursors[i] - entry.dataOffset;
      if (written !== entry.size) {
        throw new Error(`ZIP entry ${entry.name} incomplete: wrote ${written} of ${entry.size} bytes`);
      }
      const crc = this.crcs[i].finish();
      finalCrcs.push(crc);
      this.sink.writeAt(entry.crcOffset, encodeCrc32Patch(crc));
    }
    const tail = encodeCentralDirectoryAndEocd(this.layout, finalCrcs);
    this.sink.writeAt(this.layout.cdOffset, tail);
  }
}
