/**
 * Dedicated Export Web Worker (PRD 0011 Phase 1).
 *
 * - Lazy-loads `daw_export` WASM (~220 KB, no ResidentPool, no rustfft).
 * - Reads OPFS `/chunks/` strictly read-only (`getFile().arrayBuffer()`); NEVER writes `/chunks/`
 *   or `cache_lru.json` (avoids SyncAccessHandle lock contention with IoCore).
 * - Spools rendered WAV bytes to OPFS `/export-tmp/<jobId>/output.wav` with `O(1)` RAM,
 *   sweeping stale `/export-tmp/*` directories on boot, and cancels cleanly within 1 batch.
 */

import initExportWasm, { WasmOfflineExporter } from "../../wasm/daw_export/daw_export.js";
import { BlobClient } from "../io/blobClient";
import { decodeFlac16 } from "../io/flac";
import { RENDER_QUANTUM_SAMPLES } from "../../contracts";
import { SAMPLE_PACKS } from "../shared/packs";
import { ChunkWindow, computeExportZoneNeeds } from "./exportJob";
import type { ExportChunkNeed, ExportWorkerRequest, ExportWorkerResponse } from "./exportJob";

const QUANTA_PER_BATCH = 128; // ~340 ms of audio per step for responsive cancel & progress
const EXPORT_TMP_DIR = "export-tmp";
const OPFS_CHUNKS_DIR = "chunks";
const OPFS_PACKS_DIR = "packs";
const MAX_ZONE_LOADS = 6;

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

/** Strictly read-only lookup from OPFS `/<dir>/<hash>`. Never acquires a write lock! */
async function readFromOpfsReadOnly(dir: string, hash: string): Promise<Uint8Array | null> {
  try {
    const root = await navigator.storage?.getDirectory?.();
    if (!root) return null;
    const handle = await root.getDirectoryHandle(dir);
    const fh = await handle.getFileHandle(hash);
    const file = await fh.getFile();
    return new Uint8Array(await file.arrayBuffer());
  } catch {
    return null;
  }
}

async function fetchChunkBytes(need: ExportChunkNeed, client: BlobClient): Promise<Uint8Array> {
  const bytes =
    (await readFromOpfsReadOnly(OPFS_CHUNKS_DIR, need.chunkHash)) ?? (await client.get("chunks", need.chunkHash));
  if (!bytes) throw new Error("Missing audio chunk — retry");
  return bytes;
}

/** One recording of a sample pack, from the cache or the server. */
async function loadZone(exporter: WasmOfflineExporter, pack: number, index: number, client: BlobClient): Promise<void> {
  const zone = SAMPLE_PACKS[pack].zones[index];
  let bytes = await readFromOpfsReadOnly(OPFS_PACKS_DIR, zone.flac_hash);
  // Missing, or cut short by a crash.
  if (bytes?.byteLength !== zone.flac_bytes) bytes = await client.get("packs", zone.flac_hash);
  if (!bytes) throw new Error("Missing piano sample — retry");
  const pcm = new Int16Array(zone.frames * 2);
  if (decodeFlac16(bytes, pcm) !== zone.frames) throw new Error("Damaged piano sample — retry");
  exporter.load_zone(pack, index, pcm);
}

interface SpoolSink {
  write(bytes: Uint8Array): Promise<void>;
  close(): Promise<{ opfsFileName: string | null; blob: Blob | null; byteLength: number }>;
  abort(): Promise<void>;
}

async function createSpoolSink(jobId: string): Promise<SpoolSink> {
  try {
    const root = await navigator.storage?.getDirectory?.();
    if (root) {
      const tmp = await root.getDirectoryHandle(EXPORT_TMP_DIR, { create: true });
      const jobDir = await tmp.getDirectoryHandle(jobId, { create: true });
      const fileName = "output.wav";
      const fh = await jobDir.getFileHandle(fileName, { create: true });
      // Prefer synchronous access handle in dedicated worker (supported on Chrome, Safari, Firefox!).
      const syncHandle =
        typeof (fh as unknown as { createSyncAccessHandle?: () => Promise<{ write(buf: Uint8Array, opts?: { at: number }): number; flush(): void; close(): void }> }).createSyncAccessHandle === "function"
          ? await (fh as unknown as { createSyncAccessHandle(): Promise<{ write(buf: Uint8Array, opts?: { at: number }): number; flush(): void; close(): void }> }).createSyncAccessHandle()
          : null;
      if (syncHandle) {
        let offset = 0;
        return {
          async write(bytes: Uint8Array) {
            if (bytes.byteLength === 0) return;
            syncHandle.write(bytes, { at: offset });
            offset += bytes.byteLength;
          },
          async close() {
            syncHandle.flush();
            syncHandle.close();
            return { opfsFileName: fileName, blob: null, byteLength: offset };
          },
          async abort() {
            try {
              syncHandle.close();
            } catch {
              // ignore
            }
            await tmp.removeEntry(jobId, { recursive: true }).catch(() => undefined);
          },
        };
      }
    }
  } catch {
    // Fall back to Blob parts when OPFS is unavailable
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
    void runExport(msg);
  }
};

async function runExport(req: ExportWorkerRequest): Promise<void> {
  let sink: SpoolSink | null = null;
  let exporter: WasmOfflineExporter | null = null;
  try {
    await ensureWasm();
    if (cancelled) {
      post({ type: "cancelled" });
      return;
    }

    exporter = new WasmOfflineExporter(
      req.graphBytes,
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
    const zones = computeExportZoneNeeds(req.graphBytes);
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
      if (exporter.is_missing_zone()) throw new Error("Missing piano sample — retry");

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
