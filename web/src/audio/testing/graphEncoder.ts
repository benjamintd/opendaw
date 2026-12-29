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

/** One sampler per entry, at most one per track, in track order; and the song's notes. */
export interface TestInstrument {
  samplers: { track: number; pack?: number; automatedPacks?: number[] }[];
  notes: { track: number; pitch: number; velocity: number }[];
}

/** The last track is Master and every other track feeds it. Clip order is priority order. */
export function encodeGraph(
  tracks: TestTrack[],
  clips: TestClip[],
  instrument: TestInstrument | null = null,
): Uint8Array<ArrayBuffer> {
  const sorted = clips.map((c, rank) => ({ ...c, rank })).sort((a, b) => a.track - b.track);
  const samplers = instrument?.samplers ?? [];
  const lanes = samplers.flatMap(({ automatedPacks }, plugin) => (automatedPacks ? [{ plugin, values: automatedPacks }] : []));
  const points = lanes.flatMap((lane) => lane.values);
  const counts = [
    tracks.length, 0, clips.length, samplers.length, samplers.length, 0, lanes.length, points.length, 1,
    instrument?.notes.length ?? 0,
  ];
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
    const plugin = samplers.findIndex((s) => s.track === i);
    v.setUint32(at + 24, Math.max(0, plugin), true);
    v.setUint32(at + 28, plugin < 0 ? 0 : 1, true);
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
  samplers.forEach((_, i) => {
    out.set(uuidToBytes(uuid(77 + i)), at);
    v.setUint32(at + 16, i, true);
    v.setUint32(at + 20, 1, true);
    out[at + 28] = i; // pool slot
    out[at + 29] = 13; // `BuiltinPluginKind::Sampler`
    for (const slot of [32, 34, 36]) v.setUint16(at + slot, NONE, true); // no sidechain
    at += TABLE_RECORD_BYTES[3];
  });
  for (const { pack = 0 } of samplers) {
    v.setUint32(at, 6, true); // `sampler_params::PACK`
    v.setFloat32(at + 4, pack, true);
    at += TABLE_RECORD_BYTES[4];
  }
  let point = 0;
  for (const { plugin, values } of lanes) {
    out.set(uuidToBytes(uuid(77 + plugin)), at);
    v.setUint32(at + 16, point, true);
    v.setUint32(at + 20, values.length, true);
    v.setUint32(at + 24, 6, true);
    v.setUint16(at + 28, plugin, true);
    out[at + 30] = 2; // `AutomationTargetKind::PluginParam`
    point += values.length;
    at += TABLE_RECORD_BYTES[6];
  }
  points.forEach((value, i) => {
    v.setUint32(at, i * 1_000, true);
    v.setFloat32(at + 8, value, true);
    at += TABLE_RECORD_BYTES[7];
  });
  v.setUint32(at + 16, 120_000, true); // one tempo segment at tick 0
  at += TABLE_RECORD_BYTES[8];
  for (const n of instrument?.notes ?? []) {
    v.setUint32(at + 4, 1_000, true);
    out.set([n.track, n.pitch, n.velocity], at + 8);
    at += TABLE_RECORD_BYTES[9];
  }
  return out;
}

export function uuid(n: number): string {
  return `01940000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
}
