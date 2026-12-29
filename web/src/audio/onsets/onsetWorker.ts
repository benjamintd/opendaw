/**
 * Onset analysis worker. It keeps the analysis, not the audio, so another threshold is quick.
 * Its WASM is the file that the page has already loaded.
 */
import init, { OnsetAnalyzer } from "../../wasm/daw_client/daw_client.js";
import { blake3Hex } from "../io/assetHash.ts";
import { BlobClient } from "../io/blobClient.ts";
import { readFromOpfsReadOnly } from "../io/opfsRead.ts";
import { MISSING_CHUNK, readRange, type OnsetWorkerRequest, type OnsetWorkerResponse, type OnsetWorkerStart } from "./onsetJob.ts";

const scope = globalThis as unknown as {
  postMessage(message: OnsetWorkerResponse): void;
  onmessage: ((event: MessageEvent<OnsetWorkerRequest>) => void) | null;
};

let analysis: Promise<OnsetAnalyzer | null> = Promise.resolve(null);

async function analyze(start: OnsetWorkerStart): Promise<OnsetAnalyzer> {
  await init();
  const client = new BlobClient({ ...start, getToken: () => Promise.resolve(start.token) });
  const analyzer = new OnsetAnalyzer();
  await readRange(
    start,
    async (hash, byteLength) => {
      const cached = await readFromOpfsReadOnly("chunks", hash);
      if (cached?.byteLength === byteLength && blake3Hex(cached) === hash) return cached;
      const fetched = await client.get("chunks", hash).catch(() => null);
      if (!fetched) throw new Error(MISSING_CHUNK);
      return fetched;
    },
    (left, right) => analyzer.push(left, right),
    (percent) => scope.postMessage({ type: "progress", percent }),
  );
  analyzer.finish();
  return analyzer;
}

scope.onmessage = ({ data }) => {
  if (data.type === "start") {
    analysis = analyze(data).catch((error: unknown) => {
      scope.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
      return null;
    });
    return;
  }
  void analysis.then((analyzer) => {
    if (!analyzer) return;
    const onsets = {
      offsets: [...analyzer.onsets(data.threshold)],
      firstAudibleSample: analyzer.firstAudibleSample() ?? null,
    };
    scope.postMessage({ type: "onsets", id: data.id, onsets });
  });
};
