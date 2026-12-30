/**
 * Dedicated Export Web Worker (PRD 0011 Phases 1 & 2a).
 *
 * - Lazy-loads `daw_export` WASM (~220 KB, no ResidentPool, no rustfft).
 * - Reads OPFS `/chunks/` strictly read-only (`getFile().arrayBuffer()`); NEVER writes `/chunks/`
 *   or `cache_lru.json` (avoids SyncAccessHandle lock contention with IoCore).
 * - Single-file mode spools rendered WAV bytes to OPFS `/export-tmp/<jobId>/output.wav` with O(1) RAM.
 * - Stems mode streams `mix.wav` + every audible stem in ONE pass into a single stored ZIP / ZIP64
 *   archive at OPFS `/export-tmp/<jobId>/output.zip` via `FileSystemSyncAccessHandle`, sweeping stale
 *   `/export-tmp/*` directories on boot and cancelling cleanly within 1 batch.
 */

import initExportWasm, {
  WasmOfflineExporter,
  WasmStemExporter,
  compileSelectedTrackGraph,
} from "../../wasm/daw_export/daw_export.js";
import { BlobClient } from "../io/blobClient";
import { decodeFlac16 } from "../io/flac";
import { readFromOpfsReadOnly } from "../io/opfsRead";
import { RENDER_QUANTUM_SAMPLES } from "../../contracts";
import { ALL_PACKS } from "../shared/packs";
import { ChunkWindow, computeExportZoneNeeds, wavFileByteSize } from "./exportJob";
import type { ExportChunkNeed, ExportWorkerRequest, ExportWorkerResponse } from "./exportJob";
import { ZipArchiveWriter, planZipArchive } from "./zip";

const QUANTA_PER_BATCH = 128; // ~340 ms of audio per step for responsive cancel & progress
const STEMS_QUANTA_PER_BATCH = 64; // ~170 ms per step -> <= 4.2 MB batch buffer even at 64 tracks wavf32
const EXPORT_TMP_DIR = "export-tmp";
const OPFS_CHUNKS_DIR = "chunks";
const OPFS_PACKS_DIR = "packs";
const MAX_ZONE_LOADS = 6;

interface OpfsSyncHandle {
  write(buf: Uint8Array, opts?: { at: number }): number;
  flush(): void;
  close(): void;
}

type OpfsFileHandleWithSync = FileSystemFileHandle & {
  createSyncAccessHandle?: () => Promise<OpfsSyncHandle>;
};

let wasmReady: Promise<unknown> | null = null;
let cancelled = false;

function ensureWasm(): Promise<unknown> {
  if (!wasmReady) wasmReady = initExportWasm();
  return wasmReady;
}

/** Sweeps stale `/export-tmp/*` directories left by previous crashed tabs on worker boot. */
async function sweepStaleScratch(): Promise<void> {
  try {
    const root = await navigator.storage?.getDirectory?.();
    if (!root) return;
    const tmp = await root.getDirectoryHandle(EXPORT_TMP_DIR);
    // @ts-expect-error Async iterable `entries()` is standard on OPFS FileSystemDirectoryHandle in browsers.
    for await (const [name] of tmp.entries()) {
      await tmp.removeEntry(name, { recursive: true }).catch(() => undefined);
    }
  } catch {
    // Directory doesn't exist yet or OPFS unavailable
  }
}

async function fetchChunkBytes(need: ExportChunkNeed, client: BlobClient): Promise<Uint8Array> {
  const bytes =
    (await readFromOpfsReadOnly(OPFS_CHUNKS_DIR, need.chunkHash)) ?? (await client.get("chunks", need.chunkHash));
  if (!bytes) throw new Error("Missing audio chunk — retry");
  return bytes;
}

/** One recording of a sample pack, from the cache or the server. */
async function loadZone(
  exporter: { load_zone(pack: number, zone: number, pcm: Int16Array): void },
  pack: number,
  index: number,
  client: BlobClient,
): Promise<void> {
  const zone = ALL_PACKS[pack].zones[index];
  let bytes = await readFromOpfsReadOnly(OPFS_PACKS_DIR, zone.flac_hash);
  // Missing, or cut short by a crash.
  if (bytes?.byteLength !== zone.flac_bytes) bytes = await client.get("packs", zone.flac_hash);
  if (!bytes) throw new Error("Missing sample — retry");
  const pcm = new Int16Array(zone.frames * 2);
  if (decodeFlac16(bytes, pcm) !== zone.frames) throw new Error("Damaged sample — retry");
  exporter.load_zone(pack, index, pcm);
}

interface SpoolSink {
  write(bytes: Uint8Array): Promise<void>;
  close(): Promise<{ opfsFileName: string | null; blob: Blob | null; byteLength: number }>;
  abort(): Promise<void>;
}

async function openOpfsSyncFile(
  jobId: string,
  fileName: string,
): Promise<{ tmp: FileSystemDirectoryHandle; handle: OpfsSyncHandle } | null> {
  try {
    const root = await navigator.storage?.getDirectory?.();
    if (!root) return null;
    const tmp = await root.getDirectoryHandle(EXPORT_TMP_DIR, { create: true });
    const jobDir = await tmp.getDirectoryHandle(jobId, { create: true });
    const fh = (await jobDir.getFileHandle(fileName, { create: true })) as OpfsFileHandleWithSync;
    if (typeof fh.createSyncAccessHandle !== "function") {
      await tmp.removeEntry(jobId, { recursive: true }).catch(() => undefined);
      return null;
    }
    const handle = await fh.createSyncAccessHandle();
    return { tmp, handle };
  } catch {
    return null;
  }
}

async function createSpoolSink(jobId: string): Promise<SpoolSink> {
  const opened = await openOpfsSyncFile(jobId, "output.wav");
  if (opened) {
    const { tmp, handle } = opened;
    let offset = 0;
    return {
      async write(bytes: Uint8Array) {
        if (bytes.byteLength === 0) return;
        handle.write(bytes, { at: offset });
        offset += bytes.byteLength;
      },
      async close() {
        handle.flush();
        handle.close();
        return { opfsFileName: "output.wav", blob: null, byteLength: offset };
      },
      async abort() {
        try {
          handle.close();
        } catch {
          // ignore
        }
        await tmp.removeEntry(jobId, { recursive: true }).catch(() => undefined);
      },
    };
  }

  const parts: BlobPart[] = [];
  let byteLength = 0;
  return {
    async write(bytes: Uint8Array) {
      if (bytes.byteLength === 0) return;
      parts.push(new Uint8Array(bytes));
      byteLength += bytes.byteLength;
    },
    async close() {
      return { opfsFileName: null, blob: new Blob(parts, { type: "audio/wav" }), byteLength };
    },
    async abort() {
      parts.length = 0;
    },
  };
}

function post(msg: ExportWorkerResponse): void {
  self.postMessage(msg);
}

void sweepStaleScratch();

self.onmessage = (ev: MessageEvent<ExportWorkerRequest | { type: "cancel" }>) => {
  const msg = ev.data;
  if (msg.type === "cancel") {
    cancelled = true;
    return;
  }
  if (msg.type === "start") {
    cancelled = false;
    if (msg.mode === "stems") {
      void runStemsExport(msg);
    } else {
      void runSingleExport(msg);
    }
  }
};

async function runSingleExport(req: ExportWorkerRequest): Promise<void> {
  let sink: SpoolSink | null = null;
  let exporter: WasmOfflineExporter | null = null;
  try {
    await ensureWasm();
    if (cancelled) {
      post({ type: "cancelled" });
      return;
    }

    // For Selected track, compile a forced-audible snapshot so muted tracks export cleanly (PRD 0011 §3.2).
    const graphBytes =
      req.mode === "track" && req.selectedTrackId && req.songStateJson
        ? compileSelectedTrackGraph(req.songStateJson, req.selectedTrackId)
        : req.graphBytes;

    exporter = new WasmOfflineExporter(
      graphBytes,
      req.startSample,
      req.endSample,
      req.format,
      req.selectedTrackId ?? undefined,
    );

    const client = new BlobClient({
      apiBaseUrl: req.apiBaseUrl.replace(/\/+$/, ""),
      songId: req.songId,
      getToken: () => Promise.resolve(req.token),
    });

    // 1. Audio is loaded and verified just before it plays, and freed after.
    for (const need of req.chunkNeeds) exporter.register_asset(need.assetHash, need.channels, need.totalSamples);
    const chunks = new ChunkWindow(
      req.chunkNeeds,
      async (need) => {
        const bytes = await fetchChunkBytes(need, client);
        exporter!.load_chunk(need.assetHash, need.chunkIndex, need.chunkHash, bytes);
      },
      (need) => exporter!.drop_chunk(need.assetHash, need.chunkIndex),
    );

    // The recordings that the notes play, a few at a time.
    const zones = computeExportZoneNeeds(graphBytes);
    const loadNext = async (): Promise<void> => {
      for (let next = zones.pop(); next !== undefined && !cancelled; next = zones.pop()) {
        await loadZone(exporter!, next.pack, next.zone, client);
      }
    };
    await Promise.all(Array.from({ length: MAX_ZONE_LOADS }, loadNext));

    // 2. Spool RIFF/WAVE header + streamed quantum batches to OPFS `/export-tmp/<jobId>/output.wav`.
    sink = await createSpoolSink(req.jobId);
    await sink.write(exporter.wav_header());

    const totalFrames = Math.max(1, req.endSample - req.startSample);
    for (let position = req.startSample; ; position += QUANTA_PER_BATCH * RENDER_QUANTUM_SAMPLES) {
      await chunks.moveTo(position, position + QUANTA_PER_BATCH * RENDER_QUANTUM_SAMPLES);
      if (cancelled) {
        await sink.abort();
        post({ type: "cancelled" });
        return;
      }
      const step = exporter.step(QUANTA_PER_BATCH);
      const chunkBytes = step.wav_bytes;
      const done = step.done;
      const framesEmitted = step.frames_emitted;
      step.free();
      if (exporter.is_missing_chunk()) throw new Error("Missing audio chunk — retry");
      if (exporter.is_missing_zone()) throw new Error("Missing sample — retry");

      if (chunkBytes.byteLength > 0) {
        await sink.write(chunkBytes);
      }
      const pct = Math.min(100, Math.round((framesEmitted / totalFrames) * 100));
      post({ type: "progress", percent: pct });
      if (done) break;
    }

    const rawMetrics = exporter.finish_metrics();
    const metrics = {
      integratedLufs: rawMetrics.integrated_lufs ?? null,
      truePeakDbtp: rawMetrics.true_peak_dbtp ?? null,
      nanGuardFaults: rawMetrics.nan_guard_faults,
      pcmSha256Hex: rawMetrics.pcm_sha256_hex,
    };
    rawMetrics.free();

    const closed = await sink.close();
    sink = null;
    post({
      type: "done",
      jobId: req.jobId,
      opfsFileName: closed.opfsFileName,
      blob: closed.blob,
      byteLength: closed.byteLength,
      metrics,
    });
  } catch (err) {
    if (sink) await sink.abort();
    const msg = err instanceof Error && err.message ? err.message : "Export failed — retry";
    post({ type: "error", message: msg });
  } finally {
    exporter?.free();
  }
}

async function runStemsExport(req: ExportWorkerRequest): Promise<void> {
  let opened: { tmp: FileSystemDirectoryHandle; handle: OpfsSyncHandle } | null = null;
  let exporter: WasmStemExporter | null = null;

  const abortOpfs = async () => {
    if (!opened) return;
    const { tmp, handle } = opened;
    opened = null;
    try {
      handle.close();
    } catch {
      // ignore
    }
    await tmp.removeEntry(req.jobId, { recursive: true }).catch(() => undefined);
  };

  try {
    const stemsPayload = req.stems;
    if (!stemsPayload || stemsPayload.entries.length === 0) {
      throw new Error("Nothing to export");
    }

    // Stems require OPFS SyncAccessHandle so 64 tracks x 1 hour never bloat RAM (PRD 0011 §3.5).
    opened = await openOpfsSyncFile(req.jobId, "output.zip");
    if (!opened) {
      throw new Error("Stems need a newer browser");
    }

    await ensureWasm();
    if (cancelled) {
      await abortOpfs();
      post({ type: "cancelled" });
      return;
    }

    const stemTrackIds = stemsPayload.entries.map((e) => e.trackId);
    exporter = new WasmStemExporter(req.graphBytes, req.startSample, req.endSample, req.format, stemTrackIds);

    const client = new BlobClient({
      apiBaseUrl: req.apiBaseUrl.replace(/\/+$/, ""),
      songId: req.songId,
      getToken: () => Promise.resolve(req.token),
    });

    for (const need of req.chunkNeeds) exporter.register_asset(need.assetHash, need.channels, need.totalSamples);
    const chunks = new ChunkWindow(
      req.chunkNeeds,
      async (need) => {
        const bytes = await fetchChunkBytes(need, client);
        exporter!.load_chunk(need.assetHash, need.chunkIndex, need.chunkHash, bytes);
      },
      (need) => exporter!.drop_chunk(need.assetHash, need.chunkIndex),
    );

    const zones = computeExportZoneNeeds(req.graphBytes);
    const loadNext = async (): Promise<void> => {
      for (let next = zones.pop(); next !== undefined && !cancelled; next = zones.pop()) {
        await loadZone(exporter!, next.pack, next.zone, client);
      }
    };
    await Promise.all(Array.from({ length: MAX_ZONE_LOADS }, loadNext));
    if (cancelled) {
      await abortOpfs();
      post({ type: "cancelled" });
      return;
    }

    const totalFrames = Math.max(1, req.endSample - req.startSample);
    const perFileSize = wavFileByteSize(totalFrames, req.format);
    const zipEntries = [
      { name: `${stemsPayload.archiveName}/mix.wav`, size: perFileSize },
      ...stemsPayload.entries.map((e) => ({ name: `${stemsPayload.archiveName}/${e.relativePath}`, size: perFileSize })),
    ];
    const layout = planZipArchive(zipEntries);
    const handle = opened.handle;
    const zipWriter = new ZipArchiveWriter(layout, {
      writeAt(offset, bytes) {
        handle.write(bytes, { at: offset });
      },
    });

    zipWriter.writeLocalHeaders();
    const wavHeader = exporter.wav_header();
    const streamCount = exporter.stream_count();
    for (let i = 0; i < streamCount; i += 1) {
      zipWriter.appendEntry(i, wavHeader);
    }

    const batchSamples = STEMS_QUANTA_PER_BATCH * RENDER_QUANTUM_SAMPLES;
    for (let position = req.startSample; ; position += batchSamples) {
      await chunks.moveTo(position, position + batchSamples);
      if (cancelled) {
        await abortOpfs();
        post({ type: "cancelled" });
        return;
      }
      const step = exporter.step(STEMS_QUANTA_PER_BATCH);
      const done = step.done;
      const framesEmitted = step.frames_emitted;
      step.free();
      if (exporter.is_missing_chunk()) throw new Error("Missing audio chunk — retry");
      if (exporter.is_missing_zone()) throw new Error("Missing sample — retry");

      for (let i = 0; i < streamCount; i += 1) {
        const bytes = exporter.stream_bytes(i);
        if (bytes.byteLength > 0) {
          zipWriter.appendEntry(i, bytes);
        }
      }
      const pct = Math.min(100, Math.round((framesEmitted / totalFrames) * 100));
      post({ type: "progress", percent: pct });
      if (done) break;
    }

    zipWriter.finalize();
    handle.flush();
    handle.close();
    opened = null;

    const rawMetrics = exporter.finish_metrics();
    const metrics = {
      integratedLufs: rawMetrics.integrated_lufs ?? null,
      truePeakDbtp: rawMetrics.true_peak_dbtp ?? null,
      nanGuardFaults: rawMetrics.nan_guard_faults,
      pcmSha256Hex: rawMetrics.pcm_sha256_hex,
      clippingStems: rawMetrics.clipping_stems,
      sendsToMaster: stemsPayload.sendsToMaster,
    };
    rawMetrics.free();

    post({
      type: "done",
      jobId: req.jobId,
      opfsFileName: "output.zip",
      blob: null,
      byteLength: layout.totalBytes,
      metrics,
    });
  } catch (err) {
    await abortOpfs();
    const msg = err instanceof Error && err.message ? err.message : "Export failed — retry";
    post({ type: "error", message: msg });
  } finally {
    exporter?.free();
  }
}
