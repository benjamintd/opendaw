/** Test helper: encodes a small `CompiledGraph` (`crates/daw-graph/src/codec.rs`, format 5). */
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
/** `BuiltinPluginKind::Arp`. */
const ARP_KIND = 17;

export interface TestParam {
  param: number;
  value: number;
  automation?: number[];
}

/** One sampler per entry, at most one per track, in track order; or a drum machine on track 0; and the song's notes. */
export interface TestInstrument {
  /** The parameters of an arpeggiator ahead of the sampler of track 0. */
  arp?: TestParam[];
  /** The MIDI effects ahead of the sampler of track 0, by `BuiltinPluginKind`. */
  midiFx?: { kind: number; params: TestParam[] }[];
  samplers?: { track: number; pack?: number; automatedPacks?: number[] }[];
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
  const drums = instrument?.drums;
  /** An instrument has one parameter: its pack, or its kit. */
  const plugins: { track: number; kind: number; params: TestParam[] }[] = drums
    ? [{ track: 0, kind: 7, params: [{ param: 12, value: drums.kit }] }] // `Drums`, `drum_params::KIT`
    : (instrument?.samplers ?? []).map((s) => ({
        track: s.track,
        kind: 13, // `Sampler`, `sampler_params::PACK`
        params: [{ param: 6, value: s.pack ?? 0, automation: s.automatedPacks }],
      }));
  const midiFx = instrument?.midiFx ?? (instrument?.arp ? [{ kind: ARP_KIND, params: instrument.arp }] : []);
  plugins.unshift(...midiFx.map((fx) => ({ track: 0, ...fx })));
  const params = plugins.flatMap((p) => p.params);
  const lanes = plugins.flatMap((p, plugin) =>
    p.params.flatMap(({ automation, param }) => (automation ? [{ plugin, param, values: automation }] : [])),
  );
  const points = lanes.flatMap((lane) => lane.values);
  const counts = [
    tracks.length, 0, clips.length, plugins.length, params.length, 0, lanes.length, points.length, 1,
    instrument?.notes.length ?? 0, drums?.pads.length ?? 0,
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
    const plugin = plugins.findIndex((p) => p.track === i);
    v.setUint32(at + 24, Math.max(0, plugin), true);
    v.setUint32(at + 28, plugins.filter((p) => p.track === i).length, true);
    v.setUint16(at + 56, master ? NONE : tracks.length - 1, true);
    for (const slot of [58, 60, 62]) v.setUint16(at + slot, NONE, true);
    v.setUint16(at + 64, i, true);
    out[at + 66] = master ? 2 : 0;
    out[at + 67] = 1;
    out[at + 68] = i === 0 ? (1 << midiFx.length) - 1 : 0;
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
  let firstParam = 0;
  plugins.forEach(({ kind, params }, i) => {
    out.set(uuidToBytes(uuid(77 + i)), at);
    v.setUint32(at + 16, firstParam, true);
    v.setUint32(at + 20, params.length, true);
    firstParam += params.length;
    out[at + 28] = i; // pool slot
    out[at + 29] = kind; // `BuiltinPluginKind`
    for (const slot of [32, 34, 36]) v.setUint16(at + slot, NONE, true); // no sidechain
    at += TABLE_RECORD_BYTES[3];
  });
  for (const { param, value } of params) {
    v.setUint32(at, param, true);
    v.setFloat32(at + 4, value, true);
    at += TABLE_RECORD_BYTES[4];
  }
  let point = 0;
  for (const { plugin, param, values } of lanes) {
    out.set(uuidToBytes(uuid(77 + plugin)), at);
    v.setUint32(at + 16, point, true);
    v.setUint32(at + 20, values.length, true);
    v.setUint32(at + 24, param, true);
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
  for (const p of drums?.pads ?? []) {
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
