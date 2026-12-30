/**
 * Pure export range, PDC-extended chunk-hydration planning, stem layout planning,
 * filename sanitization, OPFS scratch cleanup/save helpers, and Worker orchestration
 * (PRD 0011 Phases 1 & 2a).
 */

import {
  ASSET_CHUNK_SAMPLES,
  CANONICAL_SAMPLE_RATE_HZ,
  MAX_SONG_SAMPLES,
  RENDER_QUANTUM_SAMPLES,
  type AssetHash,
  type CrdtEnginePort,
  type EntityId,
  type SongStateDto,
} from "../../contracts";
import { DRUM_PADS, MAX_PAD_SAMPLE_FRAMES } from "../shared/drumPads";
import { readGraph } from "../shared/graphReader";
import { ALL_PACKS, zoneForNote } from "../shared/packs";
import { clipEndSample, clipStartSample } from "../../state/clips";
import { ticksPerBar } from "../../state/dawStore";
import { DRUMS_URI, instrumentOf } from "../../state/notes";
import { padSampleKey } from "../../state/padSamples";
import { orderedTracks, trackAudibility } from "../../state/tracks";
import { planZipArchive } from "./zip";

export type ExportFormat = "wav24" | "wav16" | "wavf32";
export type ExportRangeMode = "entire" | "loop" | "bars";
export type ExportSourceMode = "master" | "track" | "stems";

export const EXPORT_TAIL_SAMPLES = CANONICAL_SAMPLE_RATE_HZ * 2; // +2.0 s
export const EXPORT_TMP_DIR = "export-tmp";

const TAPE_URI = "daw://builtin/tape";
const TAPE_PARAM_NOISE_PCT = 5;
const TAPE_PARAM_MIX_PCT = 6;
const DEFAULT_BPM_MILLI = 120_000;

export interface ExportChunkNeed {
  readonly assetHash: AssetHash;
  readonly channels: number;
  readonly totalSamples: number;
  readonly chunkIndex: number;
  readonly chunkHash: AssetHash;
  /** Song samples `[fromSample, toSample)` in which clips play it. */
  readonly fromSample: number;
  readonly toSample: number;
}

/** A chunk that plays again within this time stays in memory. */
export const CHUNK_KEEP_SAMPLES = CANONICAL_SAMPLE_RATE_HZ * 10;
/** Chunks are loaded this long before they play, so that a few can load at once. */
export const CHUNK_LOAD_AHEAD_SAMPLES = CANONICAL_SAMPLE_RATE_HZ * 2;
const MAX_CHUNK_LOADS = 6;

export interface ExportMetrics {
  readonly integratedLufs: number | null;
  readonly truePeakDbtp: number | null;
  readonly nanGuardFaults: number;
  readonly pcmSha256Hex: string;
  readonly clippingStems?: number;
  readonly sendsToMaster?: boolean;
}

export interface ExportWindow {
  readonly startSample: number;
  readonly endSample: number;
}

export interface PlannedBrowserStem {
  readonly trackId: EntityId;
  readonly trackNumber: number;
  readonly relativePath: string;
  readonly topLevel: boolean;
}

export interface BrowserStemPlan {
  readonly archiveName: string;
  readonly filename: string;
  readonly stems: readonly PlannedBrowserStem[];
  readonly sendsToMaster: boolean;
  readonly fileCount: number;
  readonly totalZipBytes: number;
}

export function alignUp128(samples: number): number {
  const q = RENDER_QUANTUM_SAMPLES;
  return Math.ceil(Math.max(0, samples) / q) * q;
}

export function wavBytesPerFrame(format: ExportFormat): number {
  switch (format) {
    case "wav16":
      return 4;
    case "wav24":
      return 6;
    case "wavf32":
      return 8;
  }
}

export function wavFileByteSize(frames: number, format: ExportFormat): number {
  return 44 + Math.max(0, Math.round(frames)) * wavBytesPerFrame(format);
}

/** Formats a byte size compactly (`412 MB`, `4.1 GB`, `128 KB`). */
export function formatByteSize(bytes: number): string {
  const b = Math.max(0, bytes);
  const gib = 1024 ** 3;
  const mib = 1024 ** 2;
  const kib = 1024;
  if (b >= gib) return `${(b / gib).toFixed(1)} GB`;
  if (b >= 10 * mib) return `${Math.round(b / mib)} MB`;
  if (b >= mib) return `${(b / mib).toFixed(1)} MB`;
  if (b >= kib) return `${Math.round(b / kib)} KB`;
  return `${Math.round(b)} B`;
}

/** Formats `bpm_milli` cleanly (`108_000 -> "108"`, `108_500 -> "108.5"`). */
export function formatBpmMilli(bpmMilli: number): string {
  const whole = Math.floor(bpmMilli / 1000);
  const frac = bpmMilli % 1000;
  if (frac === 0) return String(whole);
  return `${whole}.${String(frac).padStart(3, "0")}`.replace(/0+$/, "");
}

/** Reads `pdc_master_latency` (`u32` LE at byte offset 10) from a compiled `.dgrf` header. */
export function readPdcMasterLatency(binaryGraph: Uint8Array): number {
  if (
    binaryGraph.byteLength < 14 ||
    binaryGraph[0] !== 0x44 || // 'D'
    binaryGraph[1] !== 0x47 || // 'G'
    binaryGraph[2] !== 0x52 || // 'R'
    binaryGraph[3] !== 0x46 // 'F'
  ) {
    return 0;
  }
  const view = new DataView(binaryGraph.buffer, binaryGraph.byteOffset, binaryGraph.byteLength);
  return view.getUint32(10, true);
}

/** End of the last active non-deleted clip/note in the song, or 0 if empty. */
export function songContentEndSample(
  song: SongStateDto,
  crdt: Pick<CrdtEnginePort, "tickToSample" | "sampleToTick">,
): number {
  let maxEnd = 0;
  for (const clip of Object.values(song.clips)) {
    if (clip.deleted) continue;
    const track = song.tracks[clip.track_id];
    if (!track || track.deleted) continue;
    const end = clipEndSample(clip, crdt);
    if (end > maxEnd) maxEnd = end;
  }
  return Math.min(MAX_SONG_SAMPLES, Math.max(0, Math.round(maxEnd)));
}

/** Computes the exact `[startSample, endSample)` export range, or `null` if empty/invalid. */
export function computeExportWindow(
  song: SongStateDto,
  crdt: Pick<CrdtEnginePort, "tickToSample" | "sampleToTick">,
  opts: {
    mode: ExportRangeMode;
    loopStartSample: number;
    loopEndSample: number;
    barStart: number;
    barEnd: number;
    tailEnabled: boolean;
  },
): ExportWindow | null {
  let start = 0;
  let end = 0;

  if (opts.mode === "entire") {
    const contentEnd = songContentEndSample(song, crdt);
    if (contentEnd <= 0) return null;
    start = 0;
    end = contentEnd + (opts.tailEnabled ? EXPORT_TAIL_SAMPLES : 0);
  } else if (opts.mode === "loop") {
    start = Math.max(0, Math.round(opts.loopStartSample));
    end = Math.max(0, Math.round(opts.loopEndSample)) + (opts.tailEnabled ? EXPORT_TAIL_SAMPLES : 0);
  } else {
    const barTicks = ticksPerBar(song);
    const b1 = Math.max(1, Math.floor(opts.barStart));
    const b2 = Math.max(b1 + 1, Math.floor(opts.barEnd));
    start = Math.round(crdt.tickToSample((b1 - 1) * barTicks));
    end = Math.round(crdt.tickToSample((b2 - 1) * barTicks)) + (opts.tailEnabled ? EXPORT_TAIL_SAMPLES : 0);
  }

  start = Math.min(MAX_SONG_SAMPLES, Math.max(0, start));
  end = Math.min(MAX_SONG_SAMPLES, Math.max(0, end));
  if (end <= start) return null;
  return { startSample: start, endSample: end };
}

function constantSongBpmMilli(song: SongStateDto): number | null {
  const byTick = new Map<number, { id: EntityId; bpm_milli: number }>();
  for (const ev of Object.values(song.tempo_events)) {
    if (ev.deleted) continue;
    const prev = byTick.get(ev.tick);
    if (!prev || ev.id > prev.id) {
      byTick.set(ev.tick, { id: ev.id, bpm_milli: ev.bpm_milli });
    }
  }
  if (byTick.size === 0) return DEFAULT_BPM_MILLI;
  const values = [...byTick.values()];
  const first = values[0].bpm_milli;
  return values.every((v) => v.bpm_milli === first) ? first : null;
}

function canonicalMasterId(song: SongStateDto): EntityId {
  const metaMaster = song.tracks[song.meta.master_track_id];
  if (metaMaster && !metaMaster.deleted) return song.meta.master_track_id;
  const found = Object.values(song.tracks).find((t) => !t.deleted && t.kind === "master");
  return found ? found.id : song.meta.master_track_id;
}

function trackHasTapeHiss(song: SongStateDto, trackId: EntityId): boolean {
  for (const plugin of Object.values(song.plugins)) {
    if (plugin.deleted || plugin.bypass || plugin.track_id !== trackId || plugin.plugin_uri !== TAPE_URI) {
      continue;
    }
    const noiseParam = song.plugin_params[`${plugin.id}:${TAPE_PARAM_NOISE_PCT}`] ?? 0;
    const mixParam = song.plugin_params[`${plugin.id}:${TAPE_PARAM_MIX_PCT}`] ?? 100;
    let hasNoise = noiseParam > 0;
    let hasMix = mixParam > 0;
    if (!hasNoise || !hasMix) {
      for (const pt of Object.values(song.automation_points)) {
        if (pt.deleted || pt.target.type !== "plugin_param" || pt.target.value.plugin_id !== plugin.id) continue;
        if (pt.target.value.param_id === TAPE_PARAM_NOISE_PCT && pt.value > 0) hasNoise = true;
        if (pt.target.value.param_id === TAPE_PARAM_MIX_PCT && pt.value > 0) hasMix = true;
      }
    }
    if (hasNoise && hasMix) return true;
  }
  return false;
}

/**
 * Mirrors Rust `daw_dsp::plan_stems` verbatim so the Export Panel's file count, byte size,
 * and ZIP archive layout match `daw render --stems` 1-to-1 (PRD 0011 §3.5).
 */
export function planBrowserStems(
  song: SongStateDto,
  crdt: Pick<CrdtEnginePort, "tickToSample" | "sampleToTick">,
  startSample: number,
  endSample: number,
  format: ExportFormat,
): BrowserStemPlan {
  const songSlug = sanitizeExportSlug(song.meta.title, "mix");
  const constBpm = constantSongBpmMilli(song);
  const archiveName = constBpm !== null ? `${songSlug}-${formatBpmMilli(constBpm)}bpm-stems` : `${songSlug}-stems`;
  const filename = `${archiveName}.zip`;
  const empty: BrowserStemPlan = {
    archiveName,
    filename,
    stems: [],
    sendsToMaster: false,
    fileCount: 0,
    totalZipBytes: 0,
  };

  if (endSample <= startSample) return empty;
  const masterId = canonicalMasterId(song);
  const masterTrack = song.tracks[masterId];
  if (!masterTrack || masterTrack.deleted || masterTrack.mute) return empty;

  const { audibleByTrackId } = trackAudibility(song);
  const liveTracks = orderedTracks(song);
  const trackById = new Map(liveTracks.map((t) => [t.id, t]));
  const isAudible = (id: EntityId) => id === masterId || Boolean(audibleByTrackId.get(id));

  // Valid routing edges (main outputs + non-muted sends to bus/master, excluding self loops).
  const outEdges = new Map<EntityId, Array<{ dst: EntityId; isSend: boolean }>>();
  const addEdge = (src: EntityId, dst: EntityId, isSend: boolean) => {
    if (src === masterId || src === dst) return;
    const target = trackById.get(dst);
    if (!target || (target.kind !== "bus" && target.kind !== "master")) return;
    let list = outEdges.get(src);
    if (!list) {
      list = [];
      outEdges.set(src, list);
    }
    list.push({ dst, isSend });
  };
  for (const t of liveTracks) {
    if (t.id !== masterId && t.output_track_id) addEdge(t.id, t.output_track_id, false);
  }
  for (const r of Object.values(song.routes)) {
    if (r.deleted || r.mute) continue;
    if (!trackById.has(r.src_track_id) || !trackById.has(r.dst_track_id)) continue;
    addEdge(r.src_track_id, r.dst_track_id, true);
  }

  // 1. Backward reachability to Master through audible tracks.
  const reachesMaster = new Set<EntityId>([masterId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const t of liveTracks) {
      if (reachesMaster.has(t.id) || !isAudible(t.id)) continue;
      const edges = outEdges.get(t.id);
      if (edges && edges.some((e) => reachesMaster.has(e.dst))) {
        reachesMaster.add(t.id);
        changed = true;
      }
    }
  }

  // 2. Own sound per track in `[startSample, endSample)`.
  const hasOwnSound = new Set<EntityId>();
  const midiClipsById = new Map<EntityId, { trackId: EntityId; startTick: number; offsetTicks: number; lengthTicks: number }>();

  for (const t of liveTracks) {
    if (t.id === masterId || !isAudible(t.id)) continue;
    if (trackHasTapeHiss(song, t.id)) hasOwnSound.add(t.id);
  }

  for (const clip of Object.values(song.clips)) {
    if (clip.deleted || clip.mute) continue;
    const t = trackById.get(clip.track_id);
    if (!t || t.id === masterId || !isAudible(t.id)) continue;
    if (clip.kind === "audio" && t.kind === "audio") {
      const asset = song.audio_assets[clip.asset_hash];
      if (!asset || clip.length_samples <= 0 || asset.total_samples <= 0) continue;
      const cStart = clipStartSample(clip, crdt);
      const effLen = Math.min(clip.length_samples, Math.max(0, asset.total_samples - clip.asset_offset_samples));
      if (effLen <= 0) continue;
      const cEnd = Math.min(MAX_SONG_SAMPLES, cStart + effLen);
      if (cStart < endSample && cEnd > startSample) hasOwnSound.add(t.id);
    } else if (clip.kind === "midi" && t.kind === "midi") {
      const inst = instrumentOf(song, t.id);
      if (!inst || inst.bypass) continue;
      const startTick = clip.start.type === "ticks" ? clip.start.value : crdt.sampleToTick(clip.start.value);
      midiClipsById.set(clip.id, {
        trackId: t.id,
        startTick,
        offsetTicks: clip.offset_ticks,
        lengthTicks: clip.length_ticks,
      });
    }
  }

  for (const note of Object.values(song.notes)) {
    if (note.deleted) continue;
    const clip = midiClipsById.get(note.clip_id);
    if (!clip || hasOwnSound.has(clip.trackId)) continue;
    const intoClip = note.start_tick - clip.offsetTicks;
    if (intoClip < 0 || intoClip >= clip.lengthTicks) continue;
    const noteStart = crdt.tickToSample(clip.startTick + intoClip);
    if (noteStart >= startSample && noteStart < endSample) {
      hasOwnSound.add(clip.trackId);
    }
  }

  // 3. Forward activity propagation across audible tracks & buses.
  const active = new Set<EntityId>();
  for (const id of hasOwnSound) active.add(id);
  changed = true;
  while (changed) {
    changed = false;
    for (const src of active) {
      for (const edge of outEdges.get(src) ?? []) {
        if (edge.dst === masterId || active.has(edge.dst) || !isAudible(edge.dst)) continue;
        active.add(edge.dst);
        changed = true;
      }
    }
  }

  let sendsToMaster = false;
  for (const src of active) {
    for (const edge of outEdges.get(src) ?? []) {
      if (edge.isSend && edge.dst === masterId) {
        sendsToMaster = true;
      }
    }
  }

  // 4. Number live non-Master tracks in exact screen order (`orderedTracks`).
  const nonMaster = liveTracks.filter((t) => t.id !== masterId && t.kind !== "master");
  const stems: PlannedBrowserStem[] = [];
  for (let i = 0; i < nonMaster.length; i += 1) {
    const t = nonMaster[i];
    if (!active.has(t.id) || !reachesMaster.has(t.id)) continue;
    const trackNumber = i + 1;
    const num = String(trackNumber).padStart(2, "0");
    const slug = sanitizeExportSlug(t.name, "track");
    const topLevel = t.output_track_id === masterId;
    const relativePath = topLevel ? `${num}-${slug}.wav` : `inside-buses/${num}-${slug}.wav`;
    stems.push({ trackId: t.id, trackNumber, relativePath, topLevel });
  }

  if (stems.length === 0) return empty;

  const perFileBytes = wavFileByteSize(endSample - startSample, format);
  const zipEntries = [
    { name: `${archiveName}/mix.wav`, size: perFileBytes },
    ...stems.map((s) => ({ name: `${archiveName}/${s.relativePath}`, size: perFileBytes })),
  ];
  const layout = planZipArchive(zipEntries);

  return {
    archiveName,
    filename,
    stems,
    sendsToMaster,
    fileCount: zipEntries.length,
    totalZipBytes: layout.totalBytes,
  };
}

/** Checks `navigator.storage.estimate()` before launching a stems archive export (PRD 0011 §3.5 & §6). */
export async function checkExportStorageSpace(
  requiredBytes: number,
  estimateFn?: () => Promise<{ quota?: number; usage?: number }>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const fn = estimateFn ?? (() => navigator.storage?.estimate?.() ?? Promise.resolve({}));
    const est = await fn();
    if (typeof est.quota === "number" && typeof est.usage === "number") {
      const free = Math.max(0, est.quota - est.usage);
      if (free < requiredBytes) {
        return { ok: false, error: `Needs ${formatByteSize(requiredBytes)} free` };
      }
    }
  } catch {
    // If estimate() is unsupported or throws, fall through to OPFS write.
  }
  return { ok: true };
}

/** Collects `selectedTrackId` and every upstream track feeding it (main output, sends, sidechains). */
function upstreamTracksForSelected(song: SongStateDto, selectedTrackId: EntityId): Set<EntityId> {
  const needed = new Set<EntityId>([selectedTrackId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const t of Object.values(song.tracks)) {
      if (t.deleted || needed.has(t.id)) continue;
      if (t.output_track_id && needed.has(t.output_track_id)) {
        needed.add(t.id);
        changed = true;
      }
    }
    for (const r of Object.values(song.routes)) {
      if (r.deleted || r.mute || needed.has(r.src_track_id)) continue;
      if (needed.has(r.dst_track_id)) {
        needed.add(r.src_track_id);
        changed = true;
      }
    }
    for (const p of Object.values(song.plugins)) {
      if (p.deleted || p.bypass || !p.sidechain_track_id || needed.has(p.sidechain_track_id)) continue;
      if (needed.has(p.track_id)) {
        needed.add(p.sidechain_track_id);
        changed = true;
      }
    }
  }
  return needed;
}

/**
 * Computes every chunk required over the exact PDC-extended window (matching `crates/daw-cli/src/audio.rs`):
 * `windowEnd = max(align_up_128(end + pdc), start + align_up_128(end - start + pdc))`.
 *
 * A chunk is listed once for each time that it plays, in playing order. Uses less than
 * `CHUNK_KEEP_SAMPLES` apart count as one.
 *
 * Fails closed with a `<= 8`-word error if any overlapping active audio clip lacks an `AudioAsset` descriptor.
 */
export function computeExportChunkNeeds(
  song: SongStateDto,
  crdt: Pick<CrdtEnginePort, "tickToSample" | "sampleToTick">,
  startSample: number,
  endSample: number,
  pdcMasterLatency: number,
  selectedTrackId: EntityId | null,
): { ok: true; needs: ExportChunkNeed[] } | { ok: false; error: string } {
  const pdc = Math.max(0, Math.round(pdcMasterLatency));
  const windowEnd = Math.max(
    alignUp128(endSample + pdc),
    startSample + alignUp128(endSample - startSample + pdc),
  );

  const includedTracks = selectedTrackId !== null ? upstreamTracksForSelected(song, selectedTrackId) : null;
  const uses: ExportChunkNeed[] = [];

  for (const clip of Object.values(song.clips)) {
    if (clip.deleted || clip.mute || clip.kind !== "audio") continue;
    const track = song.tracks[clip.track_id];
    if (!track || track.deleted) continue;
    if (includedTracks !== null && !includedTracks.has(clip.track_id)) continue;

    const cStart = clipStartSample(clip, crdt);
    const cEnd = cStart + clip.length_samples;
    const ovStart = Math.max(cStart, startSample);
    const ovEnd = Math.min(cEnd, windowEnd);
    if (ovStart >= ovEnd) continue;

    const asset = song.audio_assets[clip.asset_hash];
    if (!asset) {
      return { ok: false, error: "Missing audio chunk — retry" };
    }
    const assetStart = clip.asset_offset_samples + (ovStart - cStart);
    const assetEnd = Math.min(asset.total_samples, clip.asset_offset_samples + (ovEnd - cStart));
    if (assetStart >= assetEnd) continue;

    const firstChunk = Math.floor(assetStart / ASSET_CHUNK_SAMPLES);
    const lastChunk = Math.floor((assetEnd - 1) / ASSET_CHUNK_SAMPLES);
    for (let idx = firstChunk; idx <= lastChunk; idx += 1) {
      const chunkHash = asset.chunk_hashes[idx];
      if (!chunkHash) {
        return { ok: false, error: "Missing audio chunk — retry" };
      }
      const chunkStart = cStart - clip.asset_offset_samples + idx * ASSET_CHUNK_SAMPLES;
      uses.push({
        assetHash: asset.hash,
        channels: asset.channels,
        totalSamples: asset.total_samples,
        chunkIndex: idx,
        chunkHash,
        fromSample: Math.max(ovStart, chunkStart),
        toSample: Math.min(ovEnd, chunkStart + ASSET_CHUNK_SAMPLES),
      });
    }
  }

  // A pad's sample may sound at any time, so all of it stays.
  for (const track of Object.values(song.tracks)) {
    if (track.deleted || track.kind !== "midi" || (includedTracks !== null && !includedTracks.has(track.id))) continue;
    const drums = instrumentOf(song, track.id);
    if (drums?.plugin_uri !== DRUMS_URI || drums.bypass) continue;
    for (let pad = 0; pad < DRUM_PADS.length; pad += 1) {
      const hash = song.pad_samples[padSampleKey(drums.id, pad)];
      if (!hash) continue;
      const asset = song.audio_assets[hash];
      if (!asset || asset.total_samples > MAX_PAD_SAMPLE_FRAMES) {
        return { ok: false, error: `Missing sample on ${DRUM_PADS[pad].name}` };
      }
      asset.chunk_hashes.forEach((chunkHash, chunkIndex) =>
        uses.push({
          assetHash: hash,
          channels: asset.channels,
          totalSamples: asset.total_samples,
          chunkIndex,
          chunkHash,
          fromSample: startSample,
          toSample: windowEnd,
        }),
      );
    }
  }

  uses.sort((a, b) => a.fromSample - b.fromSample);
  const needs: ExportChunkNeed[] = [];
  const latest = new Map<string, number>();
  for (const use of uses) {
    const key = `${use.assetHash}:${use.chunkIndex}`;
    const at = latest.get(key);
    if (at !== undefined && use.fromSample - needs[at].toSample < CHUNK_KEEP_SAMPLES) {
      needs[at] = { ...needs[at], toSample: Math.max(needs[at].toSample, use.toSample) };
    } else {
      latest.set(key, needs.length);
      needs.push(use);
    }
  }
  return { ok: true, needs };
}

/** Holds only the chunks that play around the render position, so memory doesn't grow with the song. */
export class ChunkWindow {
  private next = 0;
  private held: ExportChunkNeed[] = [];

  constructor(
    /** In playing order, as `computeExportChunkNeeds` returns them. */
    private readonly needs: readonly ExportChunkNeed[],
    private readonly load: (need: ExportChunkNeed) => Promise<void>,
    private readonly drop: (need: ExportChunkNeed) => void,
  ) {}

  /** Call before rendering `[fromSample, toSample)`. */
  async moveTo(fromSample: number, toSample: number): Promise<void> {
    this.held = this.held.filter((need) => {
      if (need.toSample > fromSample) return true;
      this.drop(need);
      return false;
    });
    if (this.next >= this.needs.length || this.needs[this.next].fromSample >= toSample) return;
    const due: ExportChunkNeed[] = [];
    while (this.next < this.needs.length && this.needs[this.next].fromSample < toSample + CHUNK_LOAD_AHEAD_SAMPLES) {
      due.push(this.needs[this.next]);
      this.next += 1;
    }
    this.held.push(...due);
    const loadNext = async (): Promise<void> => {
      for (let need = due.shift(); need !== undefined; need = due.shift()) await this.load(need);
    };
    await Promise.all(Array.from({ length: MAX_CHUNK_LOADS }, loadNext));
  }
}

/** The recordings of sample packs that the graph's notes play. */
export function computeExportZoneNeeds(binaryGraph: Uint8Array): { pack: number; zone: number }[] {
  return [...readGraph(binaryGraph).packNotes].flatMap(([pack, notes]) => {
    const zones = new Set(notes.map((n) => zoneForNote(ALL_PACKS[pack], n.pitch, n.velocity)));
    return [...zones].map((zone) => ({ pack, zone }));
  });
}

/** Sanitizes a song/track title into a clean ASCII filename slug (`[a-z0-9-]`, max 48 chars). */
export function sanitizeExportSlug(raw: string, fallback = "mix"): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slug || fallback;
}

export function formatExportMetrics(
  metrics: Pick<ExportMetrics, "integratedLufs" | "truePeakDbtp" | "nanGuardFaults" | "clippingStems" | "sendsToMaster">,
): {
  lufsText: string;
  dbtpText: string;
  isClipping: boolean;
  faultsText: string | null;
  clippingStemsText: string | null;
  sendsToMasterText: string | null;
} {
  const lufsText =
    metrics.integratedLufs !== null && Number.isFinite(metrics.integratedLufs)
      ? `${metrics.integratedLufs.toFixed(1)} LUFS`
      : "-- LUFS";
  const dbtpText =
    metrics.truePeakDbtp !== null && Number.isFinite(metrics.truePeakDbtp)
      ? `${metrics.truePeakDbtp.toFixed(1)} dBTP`
      : "-- dBTP";
  const isClipping =
    metrics.truePeakDbtp !== null && Number.isFinite(metrics.truePeakDbtp) && metrics.truePeakDbtp >= 0.0;
  const faultsText = metrics.nanGuardFaults > 0 ? `${metrics.nanGuardFaults} faults` : null;
  const clipCount = metrics.clippingStems ?? 0;
  const clippingStemsText = clipCount === 1 ? "1 stem clips" : clipCount > 1 ? `${clipCount} stems clip` : null;
  const sendsToMasterText = metrics.sendsToMaster ? "Sends to Master not in stems" : null;
  return { lufsText, dbtpText, isClipping, faultsText, clippingStemsText, sendsToMasterText };
}

export interface ExportStemsPayload {
  readonly archiveName: string;
  readonly entries: readonly { readonly trackId: EntityId; readonly relativePath: string }[];
  readonly sendsToMaster: boolean;
}

export interface ExportWorkerRequest {
  type: "start";
  jobId: string;
  mode: ExportSourceMode;
  graphBytes: Uint8Array;
  startSample: number;
  endSample: number;
  format: ExportFormat;
  selectedTrackId: EntityId | null;
  /** Provided for `Selected track` so the worker compiles a forced-audible snapshot (PRD 0011 §3.2). */
  songStateJson?: string;
  /** Provided for `All stems (.zip)` one-pass OPFS ZIP export (PRD 0011 §3.5). */
  stems?: ExportStemsPayload;
  chunkNeeds: ExportChunkNeed[];
  apiBaseUrl: string;
  songId: string;
  token: string;
  /** Jobs whose files must stay, this one included. */
  liveJobIds: string[];
}

export type ExportWorkerResponse =
  | { type: "progress"; percent: number }
  | {
      type: "done";
      jobId: string;
      opfsFileName: string | null;
      blob: Blob | null;
      byteLength: number;
      metrics: ExportMetrics;
    }
  | { type: "error"; message: string }
  | { type: "cancelled" };

export interface ExportResultHandle {
  readonly filename: string;
  readonly byteLength: number;
  readonly metrics: ExportMetrics;
  save(): Promise<void>;
  cleanup(): Promise<void>;
}

/** Jobs of this tab whose file is being written, or may still be saved. */
const liveJobIds = new Set<string>();

/** Removes an OPFS `/export-tmp/<jobId>` scratch directory cleanly (ignores missing dir). */
export async function cleanupOpfsExportJob(jobId: string): Promise<void> {
  liveJobIds.delete(jobId);
  try {
    const root = await navigator.storage?.getDirectory?.();
    if (!root) return;
    const tmp = await root.getDirectoryHandle(EXPORT_TMP_DIR);
    await tmp.removeEntry(jobId, { recursive: true });
  } catch {
    // Already cleaned or OPFS unavailable
  }
}

async function readOpfsExportFile(jobId: string, fileName: string): Promise<File | null> {
  try {
    const root = await navigator.storage?.getDirectory?.();
    if (!root) return null;
    const tmp = await root.getDirectoryHandle(EXPORT_TMP_DIR);
    const jobDir = await tmp.getDirectoryHandle(jobId);
    const fh = await jobDir.getFileHandle(fileName);
    return await fh.getFile();
  } catch {
    return null;
  }
}

const SAVE_TYPES: Record<string, { description: string; accept: Record<string, string[]> }> = {
  ".zip": { description: "ZIP Archive", accept: { "application/zip": [".zip"] } },
  ".wav": { description: "WAV Audio", accept: { "audio/wav": [".wav"] } },
  ".mid": { description: "MIDI File", accept: { "audio/midi": [".mid"] } },
};

/** Saves an OPFS `File` or `Blob` via `showSaveFilePicker` when supported, else `<a download>`. */
export async function saveExportBlobOrFile(source: Blob | File, filename: string): Promise<void> {
  const picker = (
    globalThis as {
      showSaveFilePicker?: (opts: {
        suggestedName: string;
        types: Array<{ description: string; accept: Record<string, string[]> }>;
      }) => Promise<{ createWritable(): Promise<{ write(data: Blob | ReadableStream): Promise<void>; close(): Promise<void> }> }>;
    }
  ).showSaveFilePicker;

  if (typeof picker === "function") {
    try {
      const extension = filename.slice(filename.lastIndexOf(".")).toLowerCase();
      const handle = await picker({
        suggestedName: filename,
        types: [SAVE_TYPES[extension] ?? SAVE_TYPES[".wav"]],
      });
      const writable = await handle.createWritable();
      await writable.write(source);
      await writable.close();
      return;
    } catch (err) {
      // User cancelled native save picker -> do not fall back to forced download.
      if (err instanceof DOMException && err.name === "AbortError") return;
    }
  }

  const url = URL.createObjectURL(source);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
}

export interface ActiveExportJob {
  readonly promise: Promise<ExportResultHandle>;
  cancel(): void;
}

/** Launches a dedicated Export Worker for the compiled graph snapshot. */
export function startBrowserExport(opts: {
  mode: ExportSourceMode;
  graphBytes: Uint8Array;
  startSample: number;
  endSample: number;
  format: ExportFormat;
  selectedTrackId: EntityId | null;
  songStateJson?: string;
  stems?: ExportStemsPayload;
  chunkNeeds: ExportChunkNeed[];
  filename: string;
  apiBaseUrl: string;
  songId: string;
  token: string;
  onProgress: (percent: number) => void;
}): ActiveExportJob {
  const jobId = `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  liveJobIds.add(jobId);
  const worker = new Worker(new URL("./exportWorker.ts", import.meta.url), { type: "module" });
  let settled = false;

  const promise = new Promise<ExportResultHandle>((resolve, reject) => {
    worker.onmessage = (ev: MessageEvent<ExportWorkerResponse>) => {
      const msg = ev.data;
      if (msg.type === "progress") {
        opts.onProgress(msg.percent);
      } else if (msg.type === "done") {
        settled = true;
        worker.terminate();
        const opfsFileName = msg.opfsFileName;
        const fallbackBlob = msg.blob;
        resolve({
          filename: opts.filename,
          byteLength: msg.byteLength,
          metrics: msg.metrics,
          async save() {
            const file = opfsFileName ? await readOpfsExportFile(msg.jobId, opfsFileName) : null;
            const source = file ?? fallbackBlob;
            if (!source) throw new Error("Export file unavailable — re-export");
            await saveExportBlobOrFile(source, opts.filename);
          },
          async cleanup() {
            await cleanupOpfsExportJob(msg.jobId);
          },
        });
      } else if (msg.type === "cancelled") {
        settled = true;
        worker.terminate();
        void cleanupOpfsExportJob(jobId);
        reject(new Error("Export cancelled"));
      } else if (msg.type === "error") {
        settled = true;
        worker.terminate();
        void cleanupOpfsExportJob(jobId);
        reject(new Error(msg.message));
      }
    };
    worker.onerror = () => {
      if (settled) return;
      settled = true;
      worker.terminate();
      void cleanupOpfsExportJob(jobId);
      reject(new Error("Export failed — retry"));
    };

    const graphCopy = new Uint8Array(opts.graphBytes);
    const req: ExportWorkerRequest = {
      type: "start",
      jobId,
      mode: opts.mode,
      graphBytes: graphCopy,
      startSample: opts.startSample,
      endSample: opts.endSample,
      format: opts.format,
      selectedTrackId: opts.selectedTrackId,
      songStateJson: opts.songStateJson,
      stems: opts.stems,
      chunkNeeds: opts.chunkNeeds,
      apiBaseUrl: opts.apiBaseUrl,
      songId: opts.songId,
      token: opts.token,
      liveJobIds: [...liveJobIds],
    };
    worker.postMessage(req, [graphCopy.buffer]);
  });

  return {
    promise,
    cancel() {
      if (settled) return;
      worker.postMessage({ type: "cancel" });
    },
  };
}
