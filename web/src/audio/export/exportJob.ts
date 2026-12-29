/**
 * Pure export range, PDC-extended chunk-hydration planning, filename sanitization,
 * OPFS scratch cleanup/save helpers, and Worker orchestration (PRD 0011 Phase 1).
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
import { DRUM_PADS, MAX_PAD_SAMPLE_FRAMES, kitNotes } from "../shared/drumPads";
import { readGraph, type GraphNote } from "../shared/graphReader";
import { ACOUSTIC_KIT, ALL_PACKS, zoneForNote } from "../shared/packs";
import { clipEndSample, clipStartSample } from "../../state/clips";
import { ticksPerBar } from "../../state/dawStore";
import { DRUMS_URI, instrumentOf } from "../../state/notes";
import { padSampleKey } from "../../state/padSamples";

export type ExportFormat = "wav24" | "wav16" | "wavf32";
export type ExportRangeMode = "entire" | "loop" | "bars";
export type ExportSourceMode = "master" | "track";

export const EXPORT_TAIL_SAMPLES = CANONICAL_SAMPLE_RATE_HZ * 2; // +2.0 s
export const EXPORT_TMP_DIR = "export-tmp";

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
}

export interface ExportWindow {
  readonly startSample: number;
  readonly endSample: number;
}

export function alignUp128(samples: number): number {
  const q = RENDER_QUANTUM_SAMPLES;
  return Math.ceil(Math.max(0, samples) / q) * q;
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

  const uses: ExportChunkNeed[] = [];

  for (const clip of Object.values(song.clips)) {
    if (clip.deleted || clip.mute || clip.kind !== "audio") continue;
    const track = song.tracks[clip.track_id];
    if (!track || track.deleted) continue;
    if (selectedTrackId !== null && clip.track_id !== selectedTrackId) continue;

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
    if (track.deleted || track.kind !== "midi" || (selectedTrackId !== null && track.id !== selectedTrackId)) continue;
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
  const graph = readGraph(binaryGraph);
  const zonesOf = (pack: number, notes: readonly GraphNote[]) => {
    const zones = new Set(notes.map((n) => zoneForNote(ALL_PACKS[pack], n.pitch, n.velocity)));
    return [...zones].map((zone) => ({ pack, zone }));
  };
  return [...zonesOf(0, graph.samplerNotes ?? []), ...zonesOf(ACOUSTIC_KIT, kitNotes(graph.acousticNotes ?? []))];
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

export function formatExportMetrics(metrics: Pick<ExportMetrics, "integratedLufs" | "truePeakDbtp" | "nanGuardFaults">): {
  lufsText: string;
  dbtpText: string;
  isClipping: boolean;
  faultsText: string | null;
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
  return { lufsText, dbtpText, isClipping, faultsText };
}

export interface ExportWorkerRequest {
  type: "start";
  jobId: string;
  graphBytes: Uint8Array;
  startSample: number;
  endSample: number;
  format: ExportFormat;
  selectedTrackId: EntityId | null;
  chunkNeeds: ExportChunkNeed[];
  apiBaseUrl: string;
  songId: string;
  token: string;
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

/** Removes an OPFS `/export-tmp/<jobId>` scratch directory cleanly (ignores missing dir). */
export async function cleanupOpfsExportJob(jobId: string): Promise<void> {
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
      const handle = await picker({
        suggestedName: filename,
        types: [{ description: "WAV Audio", accept: { "audio/wav": [".wav"] } }],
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
  graphBytes: Uint8Array;
  startSample: number;
  endSample: number;
  format: ExportFormat;
  selectedTrackId: EntityId | null;
  chunkNeeds: ExportChunkNeed[];
  filename: string;
  apiBaseUrl: string;
  songId: string;
  token: string;
  onProgress: (percent: number) => void;
}): ActiveExportJob {
  const jobId = `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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

    const req: ExportWorkerRequest = {
      type: "start",
      jobId,
      graphBytes: opts.graphBytes,
      startSample: opts.startSample,
      endSample: opts.endSample,
      format: opts.format,
      selectedTrackId: opts.selectedTrackId,
      chunkNeeds: opts.chunkNeeds,
      apiBaseUrl: opts.apiBaseUrl,
      songId: opts.songId,
      token: opts.token,
    };
    // Transfer graph copy cleanly to worker.
    const graphCopy = new Uint8Array(opts.graphBytes);
    req.graphBytes = graphCopy;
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
