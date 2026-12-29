/** Test helper: encodes a small `CompiledGraph` (`crates/daw-graph/src/codec.rs`, format 4). */
import { hexToBytes, uuidToBytes } from "../shared/ids.ts";
import {
  CLIP_BYTES,
  GRAPH_FORMAT_VERSION,
  GRAPH_HEADER_BYTES,
  GRAPH_MAGIC,
  TABLE_RECORD_BYTES,
  TRACK_BYTES,
} from "../shared/graphReader.ts";

export interface TestTrack {
  id: string;
  kind?: "audio" | "master";
}

export interface TestClip {
  id: string;
  track: number;
  asset: string;
  channels: 1 | 2;
  start: number;
  end: number;
  offset?: number;
}

const NONE = 0xffff;

/** A sampler on one track, or a drum machine there, and the song's notes. */
export interface TestInstrument {
  sampler: number;
  drums?: { kit: number; pads: { pad: number; asset: string; frames: number; channels: 1 | 2 }[] };
  notes: { track: number; pitch: number; velocity: number }[];
}

/** The last track is Master and every other track feeds it. Clip order is priority order. */
export function encodeGraph(
  tracks: TestTrack[],
  clips: TestClip[],
  instrument: TestInstrument | null = null,
): Uint8Array<ArrayBuffer> {
  const sorted = clips.map((c, rank) => ({ ...c, rank })).sort((a, b) => a.track - b.track);
  const counts = [tracks.length, 0, clips.length, instrument ? 1 : 0, instrument?.drums ? 1 : 0, 0, 0, 0, 1, instrument?.notes.length ?? 0, instrument?.drums?.pads.length ?? 0];
  const size = counts.reduce((n, c, i) => n + c * TABLE_RECORD_BYTES[i], GRAPH_HEADER_BYTES);
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  for (let i = 0; i < 4; i++) out[i] = GRAPH_MAGIC.charCodeAt(i);
  v.setUint32(4, GRAPH_FORMAT_VERSION, true);
  v.setUint16(8, tracks.length - 1, true);
  out[14] = 4;
  out[15] = 4;
  counts.forEach((c, i) => v.setUint32(16 + i * 4, c, true));

  let at = GRAPH_HEADER_BYTES;
  tracks.forEach((t, i) => {
    const master = i === tracks.length - 1;
    out.set(uuidToBytes(t.id), at);
    const n = sorted.filter((c) => c.track === i).length;
    v.setUint32(at + 16, n ? sorted.findIndex((c) => c.track === i) : 0, true);
    v.setUint32(at + 20, n, true);
    v.setUint32(at + 28, instrument?.sampler === i ? 1 : 0, true);
    v.setUint16(at + 56, master ? NONE : tracks.length - 1, true);
    for (const slot of [58, 60, 62]) v.setUint16(at + slot, NONE, true);
    v.setUint16(at + 64, i, true);
    out[at + 66] = master ? 2 : 0;
    out[at + 67] = 1;
    at += TRACK_BYTES;
  });
  for (const c of sorted) {
    out.set(uuidToBytes(c.id), at);
    out.set(hexToBytes(c.asset), at + 16);
    v.setUint32(at + 48, c.start, true);
    v.setUint32(at + 56, c.end, true);
    v.setUint32(at + 64, c.offset ?? 0, true);
    v.setUint32(at + 84, c.rank, true);
    v.setUint16(at + 88, c.track, true);
    out[at + 90] = c.channels;
    at += CLIP_BYTES;
  }
  if (instrument) {
    out.set(uuidToBytes(uuid(77)), at);
    out[at + 28] = 0; // pool slot
    out[at + 29] = instrument.drums ? 7 : 13; // `BuiltinPluginKind::{Drums, Sampler}`
    v.setUint32(at + 20, instrument.drums ? 1 : 0, true);
    at += TABLE_RECORD_BYTES[3];
    if (instrument.drums) {
      v.setUint32(at, 12, true); // `drum_params::KIT`
      v.setFloat32(at + 4, instrument.drums.kit, true);
      at += TABLE_RECORD_BYTES[4];
    }
  }
  v.setUint32(at + 16, 120_000, true); // one tempo segment at tick 0
  at += TABLE_RECORD_BYTES[8];
  for (const n of instrument?.notes ?? []) {
    v.setUint32(at + 4, 1_000, true);
    out.set([n.track, n.pitch, n.velocity], at + 8);
    at += TABLE_RECORD_BYTES[9];
  }
  for (const p of instrument?.drums?.pads ?? []) {
    out.set(hexToBytes(p.asset), at);
    v.setUint32(at + 32, p.frames, true);
    out.set([p.pad, p.channels], at + 38);
    at += TABLE_RECORD_BYTES[10];
  }
  return out;
}

export function uuid(n: number): string {
  return `01940000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
}
