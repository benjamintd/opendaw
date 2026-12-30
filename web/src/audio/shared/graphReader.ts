/**
 * Reads the clip table, and what the instruments play, out of a binary `CompiledGraph` (`crates/daw-graph/src/codec.rs`,
 * format 5). The IO worker needs only what stream scheduling needs; the WASM decoder remains
 * the authority on validity.
 */
import { ACOUSTIC, FIRST_PAD_PITCH, KIT_PARAM, kitNotes } from "./drumPads.ts";
import { bytesToHex, bytesToUuid } from "./ids.ts";
import { reachedNotes } from "./midiFx.ts";
import { ACOUSTIC_KIT } from "./packs.ts";

export const GRAPH_MAGIC = "DGRF";
export const GRAPH_FORMAT_VERSION = 5;
export const GRAPH_HEADER_BYTES = 60;
export const TRACK_BYTES = 69;
export const PDC_SLOT_BYTES = 21;
export const CLIP_BYTES = 91;
/** Record sizes in table order: tracks, PDC slots, clips, plugins, params, routes, lanes, points, tempo, notes, pad samples. */
export const TABLE_RECORD_BYTES = [TRACK_BYTES, PDC_SLOT_BYTES, CLIP_BYTES, 48, 8, 32, 31, 13, 20, 11, 40] as const;

const TRACK_AUDIBLE_OFFSET = 67;
const TRACK_MIDI_FX_MASK_OFFSET = 68;
const TRACK_PLUGIN_RANGE_OFFSET = 24;
const PLUGIN_KIND_OFFSET = 29;
const PLUGIN_PARAM_RANGE_OFFSET = 16;
/** `BuiltinPluginKind::Sampler`. */
const SAMPLER_KIND = 13;
/** `BuiltinPluginKind::Drums`. */
const DRUMS_KIND = 7;
/** `sampler_params::PACK`. */
const SAMPLER_PACK_PARAM = 6;
/** `BuiltinPluginKind::Arp`, `arp_params` and `arp_velocity`. */
const ARP_KIND = 17;
const ARP_OCTAVES_PARAM = 4;
const ARP_VELOCITY_MODE_PARAM = 8;
const ARP_FIXED_VEL_PARAM = 9;
const ARP_VELOCITY_FIXED = 1;
const ARP_VELOCITY_ACCENT = 2;
const LANE_POINT_RANGE_OFFSET = 16;
const LANE_PARAM_OFFSET = 24;
const LANE_TARGET_OFFSET = 28;
const LANE_KIND_OFFSET = 30;
/** `AutomationTargetKind::PluginParam`. */
const PLUGIN_PARAM_LANE = 2;
const POINT_VALUE_OFFSET = 8;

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

export interface GraphNote {
  pitch: number;
  velocity: number;
}

/** The user's sample on a pad of a drum machine. */
export interface GraphPadSample {
  assetHash: string;
  trackIdx: number;
}

export interface GraphView {
  tracks: GraphTrack[];
  /** Sorted by `voicePriorityRank`. */
  clips: GraphClip[];
  /**
   * Each sample pack that an instrument plays, by index in `ALL_PACKS`, with the notes it gets.
   * Those of a drum kit are for its recordings, without the pads that have a sample of the user.
   */
  packNotes: Map<number, GraphNote[]>;
  padSamples: GraphPadSample[];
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

  const start = (table: number) =>
    TABLE_RECORD_BYTES.slice(0, table).reduce((sum, size, i) => sum + counts[i] * size, GRAPH_HEADER_BYTES);
  const range = paramRanges(view, bytes, counts, start);
  const packNotes = new Map<number, GraphNote[]>();
  const packsOfTrack = new Map<number, Set<number>>();
  const trackOfPlugin = new Map<number, number>();
  for (const { track, plugin, packs } of readInstruments(view, bytes, counts, start, range)) {
    trackOfPlugin.set(plugin, track);
    const all = packsOfTrack.get(track) ?? new Set<number>();
    for (const pack of packs) {
      all.add(pack);
      if (!packNotes.has(pack)) packNotes.set(pack, []);
    }
    packsOfTrack.set(track, all);
  }
  const padSamples: GraphPadSample[] = [];
  const ownPads = new Set<string>();
  for (let i = 0; i < counts[10]; i++) {
    const record = start(10) + i * TABLE_RECORD_BYTES[10];
    const trackIdx = trackOfPlugin.get(view.getUint16(record + 36, true)) ?? 0;
    padSamples.push({ assetHash: bytesToHex(bytes.subarray(record, record + 32)), trackIdx });
    ownPads.add(`${trackIdx}:${FIRST_PAD_PITCH + bytes[record + 38]}`);
  }
  const play = (track: number, note: GraphNote): void => {
    for (const pack of packsOfTrack.get(track) ?? []) {
      if (pack !== ACOUSTIC_KIT) packNotes.get(pack)!.push(note);
      else if (!ownPads.has(`${track}:${note.pitch}`)) packNotes.get(pack)!.push(...kitNotes([note]));
    }
  };
  /** What goes into the MIDI effects of a track, each note once. */
  const throughEffects = new Map<number, Map<string, GraphNote>>();
  const notes = start(9);
  for (let i = 0; i < counts[9]; i++) {
    const at = notes + i * TABLE_RECORD_BYTES[9];
    const [track, pitch, velocity] = [bytes[at + 8], bytes[at + 9], bytes[at + 10]];
    if (bytes[GRAPH_HEADER_BYTES + track * TRACK_BYTES + TRACK_MIDI_FX_MASK_OFFSET] === 0) {
      play(track, { pitch, velocity });
      continue;
    }
    const inputs = throughEffects.get(track) ?? new Map<string, GraphNote>();
    inputs.set(`${pitch}:${velocity}`, { pitch, velocity });
    throughEffects.set(track, inputs);
  }
  for (const [track, inputs] of throughEffects) {
    const record = GRAPH_HEADER_BYTES + track * TRACK_BYTES;
    const firstPlugin = view.getUint32(record + TRACK_PLUGIN_RANGE_OFFSET, true);
    let reached = inputs;
    for (let bit = 0; bit < 8; bit++) {
      if ((bytes[record + TRACK_MIDI_FX_MASK_OFFSET] & (1 << bit)) !== 0) {
        const plugin = firstPlugin + bit;
        const kind = bytes[start(3) + plugin * TABLE_RECORD_BYTES[3] + PLUGIN_KIND_OFFSET];
        reached =
          kind === ARP_KIND
            ? arpeggiated(reached, plugin, range)
            : reachedNotes(reached.values(), kind, (paramId, fallback) => range(plugin, paramId, fallback));
      }
    }
    for (const note of reached.values()) play(track, note);
  }
  return { tracks, clips, packNotes, padSamples };
}

/** Every note that an arpeggiator can make of `notes` (`crates/daw-dsp/src/arp.rs`). */
function arpeggiated(notes: Map<string, GraphNote>, plugin: number, range: ParamRange): Map<string, GraphNote> {
  const octaves = range(plugin, ARP_OCTAVES_PARAM, 1)[1];
  const [firstMode, lastMode] = range(plugin, ARP_VELOCITY_MODE_PARAM, 0);
  const canBe = (mode: number) => firstMode <= mode && mode <= lastMode;
  const [softest, loudest] = range(plugin, ARP_FIXED_VEL_PARAM, 100);
  const out = new Map<string, GraphNote>();
  for (const note of notes.values()) {
    const velocities = firstMode === 0 ? [note.velocity] : [];
    if (canBe(ARP_VELOCITY_FIXED)) for (let v = softest; v <= loudest; v++) velocities.push(v);
    if (canBe(ARP_VELOCITY_ACCENT)) {
      for (const quarters of [5, 3]) {
        velocities.push(Math.min(127, Math.max(1, Math.floor((note.velocity * quarters) / 4))));
      }
    }
    for (let octave = 0; octave < octaves; octave++) {
      let pitch = note.pitch + 12 * octave;
      while (pitch > 127) pitch -= 12;
      for (const velocity of velocities) out.set(`${pitch}:${velocity}`, { pitch, velocity });
    }
  }
  return out;
}

/** Lowest and highest value of a whole-number parameter: automation can move between its points. */
type ParamRange = (plugin: number, paramId: number, fallback: number) => [number, number];

/** The samplers and drum machines, and every pack that each may play: automation can move between its points. */
function* readInstruments(
  view: DataView,
  bytes: Uint8Array,
  counts: number[],
  start: (table: number) => number,
  range: ParamRange,
): Generator<{ track: number; plugin: number; packs: number[] }> {
  const plugins = start(3);
  for (let track = 0; track < counts[0]; track++) {
    const chain = GRAPH_HEADER_BYTES + track * TRACK_BYTES + TRACK_PLUGIN_RANGE_OFFSET;
    const first = view.getUint32(chain, true);
    for (let plugin = first; plugin < first + view.getUint32(chain + 4, true); plugin++) {
      const kind = bytes[plugins + plugin * TABLE_RECORD_BYTES[3] + PLUGIN_KIND_OFFSET];
      if (kind === SAMPLER_KIND) {
        const [from, to] = range(plugin, SAMPLER_PACK_PARAM, 0);
        yield { track, plugin, packs: Array.from({ length: to - from + 1 }, (_, i) => from + i) };
      } else if (kind === DRUMS_KIND) {
        yield { track, plugin, packs: range(plugin, KIT_PARAM, 0)[1] === ACOUSTIC ? [ACOUSTIC_KIT] : [] };
      }
    }
  }
}

function paramRanges(
  view: DataView,
  bytes: Uint8Array,
  counts: number[],
  start: (table: number) => number,
): ParamRange {
  const [plugins, params, lanes, points] = [start(3), start(4), start(6), start(7)];
  return (plugin, paramId, fallback) => {
    const record = plugins + plugin * TABLE_RECORD_BYTES[3];
    let low = fallback;
    const firstParam = view.getUint32(record + PLUGIN_PARAM_RANGE_OFFSET, true);
    const paramCount = view.getUint32(record + PLUGIN_PARAM_RANGE_OFFSET + 4, true);
    for (let i = firstParam; i < firstParam + paramCount; i++) {
      const param = params + i * TABLE_RECORD_BYTES[4];
      if (view.getUint32(param, true) === paramId) low = view.getFloat32(param + 4, true);
    }
    let high = low;
    for (let i = 0; i < counts[6]; i++) {
      const lane = lanes + i * TABLE_RECORD_BYTES[6];
      if (bytes[lane + LANE_KIND_OFFSET] !== PLUGIN_PARAM_LANE) continue;
      if (view.getUint16(lane + LANE_TARGET_OFFSET, true) !== plugin) continue;
      if (view.getUint32(lane + LANE_PARAM_OFFSET, true) !== paramId) continue;
      const firstPoint = view.getUint32(lane + LANE_POINT_RANGE_OFFSET, true);
      const pointCount = view.getUint32(lane + LANE_POINT_RANGE_OFFSET + 4, true);
      for (let k = firstPoint; k < firstPoint + pointCount; k++) {
        const value = view.getFloat32(points + k * TABLE_RECORD_BYTES[7] + POINT_VALUE_OFFSET, true);
        [low, high] = [Math.min(low, value), Math.max(high, value)];
      }
    }
    return [Math.round(low), Math.round(high)];
  };
}
