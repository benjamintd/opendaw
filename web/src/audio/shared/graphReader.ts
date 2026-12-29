/**
 * Reads the clip table out of a binary `CompiledGraph` (`crates/daw-graph/src/codec.rs`,
 * format 3). The IO worker needs only what stream scheduling needs; the WASM decoder remains
 * the authority on validity.
 */
import { bytesToHex, bytesToUuid } from "./ids.ts";

export const GRAPH_MAGIC = "DGRF";
export const GRAPH_FORMAT_VERSION = 3;
export const GRAPH_HEADER_BYTES = 56;
export const TRACK_BYTES = 68;
export const PDC_SLOT_BYTES = 21;
export const CLIP_BYTES = 91;
/** Record sizes in table order: tracks, PDC slots, clips, plugins, params, routes, lanes, points, tempo, notes. */
export const TABLE_RECORD_BYTES = [TRACK_BYTES, PDC_SLOT_BYTES, CLIP_BYTES, 32, 8, 32, 31, 13, 20, 11] as const;

const TRACK_AUDIBLE_OFFSET = 67;

export interface GraphTrack {
  trackId: string;
  audible: boolean;
}

export interface GraphClip {
  clipId: string;
  /** Raw ID bytes as words, ready for the slot header. */
  clipIdWords: Int32Array;
  assetHash: string;
  startSample: number;
  endSample: number;
  assetOffsetSamples: number;
  /** ADR 0001 §2.5.B.4 order; lower plays first when more than 16 clips need a slot. */
  voicePriorityRank: number;
  trackIdx: number;
  channels: 1 | 2;
}

export interface GraphView {
  tracks: GraphTrack[];
  /** Sorted by `voicePriorityRank`. */
  clips: GraphClip[];
}

export function readGraph(bytes: Uint8Array): GraphView {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < GRAPH_HEADER_BYTES) throw new Error("compiled graph: truncated header");
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== GRAPH_MAGIC) throw new Error("compiled graph: bad magic");
  const version = view.getUint32(4, true);
  if (version !== GRAPH_FORMAT_VERSION) throw new Error(`compiled graph: unsupported version ${version}`);

  const counts = TABLE_RECORD_BYTES.map((_, i) => view.getUint32(16 + i * 4, true));
  const expected = counts.reduce((sum, n, i) => sum + n * TABLE_RECORD_BYTES[i], GRAPH_HEADER_BYTES);
  if (bytes.byteLength !== expected) {
    throw new Error(`compiled graph: expected ${expected} bytes, got ${bytes.byteLength}`);
  }

  // Bounded by MAX_SONG_SAMPLES, so the high word is always 0.
  const u64 = (at: number) => view.getUint32(at + 4, true) * 2 ** 32 + view.getUint32(at, true);

  const tracks: GraphTrack[] = [];
  let at = GRAPH_HEADER_BYTES;
  for (let i = 0; i < counts[0]; i++, at += TRACK_BYTES) {
    tracks.push({
      trackId: bytesToUuid(bytes.subarray(at, at + 16)),
      audible: bytes[at + TRACK_AUDIBLE_OFFSET] !== 0,
    });
  }
  at += counts[1] * PDC_SLOT_BYTES;

  const clips: GraphClip[] = [];
  for (let i = 0; i < counts[2]; i++, at += CLIP_BYTES) {
    const id = bytes.slice(at, at + 16);
    clips.push({
      clipId: bytesToUuid(id),
      clipIdWords: new Int32Array(id.buffer),
      assetHash: bytesToHex(bytes.subarray(at + 16, at + 48)),
      startSample: u64(at + 48),
      endSample: u64(at + 56),
      assetOffsetSamples: u64(at + 64),
      voicePriorityRank: view.getUint32(at + 84, true),
      trackIdx: view.getUint16(at + 88, true),
      channels: bytes[at + 90] === 1 ? 1 : 2,
    });
  }
  clips.sort((a, b) => a.voicePriorityRank - b.voicePriorityRank);
  return { tracks, clips };
}
