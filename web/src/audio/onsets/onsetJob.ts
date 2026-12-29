/**
 * Finds the transients of a clip in a worker of its own: the IO worker also feeds playback and
 * must not wait for this. The worker and its WASM start with the first analysis.
 */
import {
  ASSET_CHUNK_SAMPLES,
  CANONICAL_SAMPLE_RATE_HZ,
  type AssetHash,
  type AudioAssetDto,
  type ClipOnsets,
  type OnsetAnalysis,
} from "../../contracts/types.ts";
import { chunkFrames } from "../io/pcm.ts";

export const MISSING_CHUNK = "Missing audio chunk — retry";
const FAILED = "Analysis failed — retry";

/** The part of an asset that a clip plays. */
export interface AssetRange {
  asset: AudioAssetDto;
  startSample: number;
  lengthSamples: number;
}

export interface OnsetWorkerStart extends AssetRange {
  type: "start";
  apiBaseUrl: string;
  songId: string;
  token: string;
}

export type OnsetWorkerRequest = OnsetWorkerStart | { type: "onsets"; id: number; threshold: number };

export type OnsetWorkerResponse =
  | { type: "progress"; percent: number }
  | { type: "onsets"; id: number; onsets: ClipOnsets }
  | { type: "error"; message: string };

const NO_SAMPLES = new Float32Array(0);

/**
 * Hands the range to `push`, one chunk after another, so that only one is in memory. `right` is
 * empty for mono. `load` throws if it cannot get all of a chunk.
 */
export async function readRange(
  { asset, startSample, lengthSamples }: AssetRange,
  load: (chunkHash: AssetHash, byteLength: number) => Promise<Uint8Array>,
  push: (left: Float32Array, right: Float32Array) => void,
  onProgress: (percent: number) => void = () => {},
): Promise<void> {
  if (asset.codec !== "pcm_f32_le" || asset.sample_rate_hz !== CANONICAL_SAMPLE_RATE_HZ) throw new Error(FAILED);
  const end = Math.min(asset.total_samples, startSample + lengthSamples);
  for (let at = startSample; at < end; ) {
    const index = Math.floor(at / ASSET_CHUNK_SAMPLES);
    const hash = asset.chunk_hashes[index];
    const frames = chunkFrames(asset.total_samples, index);
    const byteLength = frames * asset.channels * 4;
    const bytes = hash === undefined ? null : await load(hash, byteLength);
    if (bytes?.byteLength !== byteLength) throw new Error(MISSING_CHUNK);
    const planes = new Float32Array(bytes.buffer, bytes.byteOffset, frames * asset.channels);
    const chunkStart = index * ASSET_CHUNK_SAMPLES;
    const [from, to] = [at - chunkStart, Math.min(frames, end - chunkStart)];
    push(planes.subarray(from, to), asset.channels === 2 ? planes.subarray(frames + from, frames + to) : NO_SAMPLES);
    at = chunkStart + to;
    onProgress(Math.floor(((at - startSample) / (end - startSample)) * 100));
  }
}

export function startOnsetAnalysis(
  start: Omit<OnsetWorkerStart, "type">,
  onProgress: (percent: number) => void,
): OnsetAnalysis {
  const worker = new Worker(new URL("./onsetWorker.ts", import.meta.url), { type: "module" });
  const waiting = new Map<number, { resolve(onsets: ClipOnsets): void; reject(error: Error): void }>();
  let nextId = 1;
  let failure: Error | null = null;
  const fail = (message: string) => {
    failure ??= new Error(message);
    worker.terminate();
    for (const { reject } of waiting.values()) reject(failure);
    waiting.clear();
  };
  worker.onmessage = ({ data }: MessageEvent<OnsetWorkerResponse>) => {
    if (data.type === "progress") onProgress(data.percent);
    else if (data.type === "error") fail(data.message);
    else {
      waiting.get(data.id)?.resolve(data.onsets);
      waiting.delete(data.id);
    }
  };
  worker.onerror = () => fail(FAILED);
  const post = (request: OnsetWorkerRequest) => worker.postMessage(request);
  post({ type: "start", ...start });
  return {
    onsets(threshold) {
      if (failure) return Promise.reject(failure);
      const id = nextId++;
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        post({ type: "onsets", id, threshold });
      });
    },
    close: () => fail("closed"),
  };
}
