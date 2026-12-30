/** Renders auditions. It only keeps the latest: a request ends the one before. */

import initExportWasm, { WasmOfflineExporter, compileSelectedTrackGraph } from "../../wasm/daw_export/daw_export.js";
import { loadZones } from "../export/zones";
import { BlobClient } from "../io/blobClient";
import type { AuditionWorkerMessage, AuditionWorkerRequest, AuditionWorkerResponse } from "./auditionPlayer";

/** ~340 ms of audio, between which a newer request is seen. */
const QUANTA_PER_BATCH = 128;
/** The sound ends here, whatever its tail does. */
const FADE_OUT_FRAMES = 14_400;

const scope = globalThis as unknown as {
  postMessage(message: AuditionWorkerResponse, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<AuditionWorkerMessage>) => void) | null;
};

let latest = 0;
let wasmReady: Promise<unknown> | null = null;

async function render(request: AuditionWorkerRequest): Promise<AuditionWorkerResponse["planes"]> {
  const isStale = () => request.id !== latest;
  await (wasmReady ??= initExportWasm());
  if (isStale()) return null;
  const graph = compileSelectedTrackGraph(JSON.stringify(request.song), request.trackId);
  const exporter = new WasmOfflineExporter(graph, 0, request.lengthSamples, "wavf32", request.trackId);
  try {
    const client = new BlobClient({ ...request, getToken: () => Promise.resolve(request.token) });
    await loadZones(exporter, graph, client, isStale);
    const planes: AuditionWorkerResponse["planes"] = [
      new Float32Array(request.lengthSamples),
      new Float32Array(request.lengthSamples),
    ];
    let at = 0;
    for (let done = false; !done; ) {
      // Lets the message of a newer request in.
      await new Promise((resolve) => setTimeout(resolve));
      if (isStale()) return null;
      const step = exporter.step(QUANTA_PER_BATCH);
      const bytes = step.wav_bytes;
      done = step.done;
      step.free();
      if (exporter.is_missing_zone()) return null;
      const samples = new Float32Array(bytes.slice().buffer);
      for (let i = 0; i + 1 < samples.length && at < request.lengthSamples; i += 2, at += 1) {
        planes[0][at] = samples[i];
        planes[1][at] = samples[i + 1];
      }
    }
    const fade = Math.min(FADE_OUT_FRAMES, at);
    for (const plane of planes) for (let i = 0; i < fade; i += 1) plane[at - 1 - i] *= i / fade;
    return planes;
  } finally {
    exporter.free();
  }
}

scope.onmessage = ({ data }) => {
  latest = data.id;
  if (data.song === null) return;
  void render(data)
    .catch((error: unknown) => {
      console.warn("audition failed", error);
      return null;
    })
    .then((planes) => scope.postMessage({ id: data.id, planes }, planes?.map((p) => p.buffer) ?? []));
};
