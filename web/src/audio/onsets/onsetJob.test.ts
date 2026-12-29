import { describe, expect, it } from "vitest";
import { ASSET_CHUNK_SAMPLES, type AudioAssetDto } from "../../contracts/types.ts";
import { MISSING_CHUNK, readRange } from "./onsetJob.ts";

const TOTAL = 2 * ASSET_CHUNK_SAMPLES + 1_000;

function assetOf(channels: 1 | 2): AudioAssetDto {
  return {
    hash: "a".repeat(64),
    sample_rate_hz: 48_000,
    channels,
    total_samples: TOTAL,
    chunk_hashes: ["0", "1", "2"],
    peaks_hash: "b".repeat(64),
    codec: "pcm_f32_le",
  };
}

/** Sample `n` of the left channel is `n`, of the right one `-n`. */
function chunk(channels: 1 | 2, index: number): Uint8Array {
  const start = index * ASSET_CHUNK_SAMPLES;
  const frames = Math.min(ASSET_CHUNK_SAMPLES, TOTAL - start);
  const planes = new Float32Array(frames * channels);
  for (let n = 0; n < frames; n++) {
    planes[n] = start + n;
    if (channels === 2) planes[frames + n] = -(start + n);
  }
  return new Uint8Array(planes.buffer);
}

async function read(channels: 1 | 2, startSample: number, lengthSamples: number) {
  const loaded: string[] = [];
  const [left, right]: [number[], number[]] = [[], []];
  const progress: number[] = [];
  await readRange(
    { asset: assetOf(channels), startSample, lengthSamples },
    async (hash) => {
      loaded.push(hash);
      return chunk(channels, Number(hash));
    },
    (l, r) => {
      for (const x of l) left.push(x);
      for (const x of r) right.push(x);
    },
    (percent) => progress.push(percent),
  );
  return { loaded, left, right, progress };
}

describe("readRange", () => {
  it("reads just the clip's part, chunk by chunk", async () => {
    const { loaded, left, right, progress } = await read(2, ASSET_CHUNK_SAMPLES - 3, ASSET_CHUNK_SAMPLES + 5);
    expect(loaded).toEqual(["0", "1", "2"]);
    expect(left).toEqual(Array.from({ length: ASSET_CHUNK_SAMPLES + 5 }, (_, n) => ASSET_CHUNK_SAMPLES - 3 + n));
    expect(right.every((x, n) => x === -left[n])).toBe(true);
    expect(progress.at(-1)).toBe(100);
    expect((await read(2, ASSET_CHUNK_SAMPLES, ASSET_CHUNK_SAMPLES)).loaded).toEqual(["1"]);
  });

  it("gives no right channel for mono, and stops at the end of the asset", async () => {
    const { left, right } = await read(1, TOTAL - 10, 5_000);
    expect(left).toEqual(Array.from({ length: 10 }, (_, n) => TOTAL - 10 + n));
    expect(right).toEqual([]);
  });

  it("stops at a missing or short chunk instead of reading silence", async () => {
    const range = { asset: assetOf(2), startSample: 0, lengthSamples: TOTAL };
    let pushed = 0;
    const push = () => void (pushed += 1);
    const missing = async (hash: string) => {
      if (hash === "1") throw new Error(MISSING_CHUNK);
      return chunk(2, Number(hash));
    };
    await expect(readRange(range, missing, push)).rejects.toThrow(MISSING_CHUNK);
    expect(pushed).toBe(1);
    const short = async (hash: string) => chunk(2, Number(hash)).subarray(4);
    await expect(readRange(range, short, push)).rejects.toThrow(MISSING_CHUNK);
    const unlisted = { ...range, asset: { ...range.asset, chunk_hashes: [] } };
    await expect(readRange(unlisted, missing, push)).rejects.toThrow(MISSING_CHUNK);
    expect(pushed).toBe(1);
  });
});
