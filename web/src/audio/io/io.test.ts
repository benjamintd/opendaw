// @vitest-environment node
import { describe, expect, it } from "vitest";
import { ASSET_CHUNK_SAMPLES } from "../../contracts/types.ts";
import type { GraphClip } from "../shared/graphReader.ts";
import {
  MAX_STREAMING_VOICES,
  SLOT_CAPACITY,
  SLOT_WORDS,
  Slot,
  Tel,
  createEngineSabs,
} from "../shared/layout.ts";
import { SlotProducer, ackEpoch } from "../shared/playbackSlots.ts";
import { FakeServer, MemoryFs, makeAsset, seededRandom } from "../testing/rig.ts";
import { blake3Hex, computeAssetHash } from "./assetHash.ts";
import { BlobClient, BlobHttpError, MAX_ATTEMPTS } from "./blobClient.ts";
import { BlobStore } from "./blobStore.ts";
import type { StreamSource } from "./library.ts";
import { Chunker, PeaksBuilder } from "./pcm.ts";
import { LEAD_SAMPLES, StreamScheduler } from "./scheduler.ts";

const bytes = (n: number, fill = 1) => new Uint8Array(n).fill(fill);

describe("pcm", () => {
  it("cuts planar little-endian chunks regardless of push sizes", () => {
    const frames = ASSET_CHUNK_SAMPLES + 1_000;
    const planes = [0, 1].map((c) => Float32Array.from({ length: frames }, (_, i) => i + c * 0.5));
    const chunker = new Chunker(2);
    const rnd = seededRandom(1);
    const chunks = [];
    for (let at = 0; at < frames; ) {
      const n = Math.min(frames - at, 1 + Math.floor(rnd() * 9_000));
      chunks.push(...chunker.push(planes.map((p) => p.subarray(at, at + n)), n));
      at += n;
    }
    chunks.push(chunker.finish()!);
    expect(chunks.map((c) => c.byteLength)).toEqual([768_000, 8_000]);
    const view = new DataView(chunks[1].buffer);
    expect([view.getFloat32(0, true), view.getFloat32(4_000, true)]).toEqual([96_000, 96_000.5]);
    expect([chunker.totalSamples, chunker.finish()]).toEqual([frames, null]);
  });

  it("builds [minL, maxL, minR, maxR] i16 bins, including a partial last bin", () => {
    const left = new Float32Array(300);
    left[3] = -0.5;
    left[4] = 2; // clamped
    left[299] = 0.25;
    const right = new Float32Array(300).fill(-1);
    const b = new PeaksBuilder(2);
    expect([...b.push([left, right], 300)]).toEqual([Math.round(-0.5 * 32_767), 32_767, -32_767, -32_767]);
    const blob = b.finish();
    expect(blob.byteLength).toBe(16);
    expect([...new Int16Array(blob.buffer, 8)]).toEqual([0, 8_192, -32_767, -32_767]);
  });
});

describe("asset hash", () => {
  it("matches the sync server's validator", async () => {
    // Not a static import: the server's sources are not part of this TypeScript project.
    const path = new URL("../../../../workers/sync-server/src/validator.ts", import.meta.url).pathname;
    const server = (await import(/* @vite-ignore */ path)) as { computeAssetHash: typeof computeAssetHash };
    for (const asset of [makeAsset(5, 1, () => 0).dto, makeAsset(200_000, 2, (i, c) => Math.sin(i + c)).dto]) {
      expect(computeAssetHash(asset)).toBe(server.computeAssetHash(asset));
    }
    const long = { ...makeAsset(5, 1, () => 0).dto, total_samples: 2 ** 33 + 5, codec: "flac" as const };
    expect(computeAssetHash(long)).toBe(server.computeAssetHash(long));
  });
});

describe("BlobStore", () => {
  it("evicts least recently used blobs, never referenced or pinned ones", async () => {
    const fs = new MemoryFs();
    const store = new BlobStore(fs, { maxBytes: 400 });
    for (const h of ["a", "b", "c", "d"]) await store.put("chunks", h, bytes(100));
    store.setReferenced(new Set(["a"]));
    store.pin("chunks", "b");
    await store.open("chunks", "c"); // now newer than d
    await store.put("chunks", "e", bytes(100));
    expect(["a", "b", "c", "d", "e"].map((h) => store.has("chunks", h))).toEqual([true, true, true, false, true]);
    await store.saveIndex();
    const reloaded = new BlobStore(fs, { maxBytes: 400 });
    await reloaded.load();
    reloaded.setReferenced(new Set(["a", "b"]));
    await reloaded.put("chunks", "f", bytes(100));
    expect(reloaded.has("chunks", "c")).toBe(false); // recency survived the reload
    expect(reloaded.has("chunks", "e")).toBe(true);
  });

  it("falls back to RAM when the disk is full, and keeps pinned bytes there", async () => {
    const fs = new MemoryFs();
    fs.failWrites = true;
    const store = new BlobStore(fs, { maxRamBytes: 150 });
    store.pin("chunks", "take");
    await store.put("chunks", "take", bytes(100));
    await store.put("chunks", "x", bytes(100, 2));
    expect([store.has("chunks", "take"), store.has("chunks", "x")]).toEqual([true, false]);
    expect(store.isDurable("chunks", "take")).toBe(false);
    expect(await store.readAll("chunks", "take")).toEqual(bytes(100));
  });

  it("drops a file cut short by a crash", async () => {
    const fs = new MemoryFs();
    fs.files.set("chunks/h", bytes(50));
    const store = new BlobStore(fs);
    await store.load();
    expect(await store.open("chunks", "h", 100)).toBeNull();
    expect([store.has("chunks", "h"), fs.files.size]).toEqual([false, 0]);
  });
});

describe("BlobClient", () => {
  const setup = () => {
    const server = new FakeServer();
    const tokens: number[] = [];
    const client = new BlobClient({
      apiBaseUrl: "http://api",
      songId: "song",
      getToken: async () => `t${tokens.push(1)}`,
      fetch: server.fetch,
      sleep: async () => undefined,
    });
    return { server, client, tokens };
  };
  const data = bytes(64, 7);
  const hash = blake3Hex(data);

  it("retries network errors and expired tokens, then verifies BLAKE3", async () => {
    const { server, client, tokens } = setup();
    server.blobs.set(`chunks/${hash}`, data);
    const faults: (number | "network" | null)[] = ["network", 503, 401];
    server.fault = () => faults.shift() ?? null;
    expect(await client.get("chunks", hash)).toEqual(data);
    expect(tokens.length).toBe(4);
    server.blobs.set(`chunks/${hash}`, bytes(64, 8));
    await expect(client.get("chunks", hash)).rejects.toThrow(/BLAKE3/);
    expect(await client.get("peaks", hash)).toBeNull();
  });

  it("caps retries and does not retry a refusal", async () => {
    const { server, client } = setup();
    server.fault = () => 500;
    await expect(client.put("chunks", hash, data)).rejects.toBeInstanceOf(BlobHttpError);
    expect(server.log.length).toBe(MAX_ATTEMPTS);
    server.log.length = 0;
    server.fault = () => 403;
    await expect(client.put("chunks", hash, data)).rejects.toMatchObject({ status: 403 });
    expect(server.log.length).toBe(1);
  });

  it("pages existence checks by 128 hashes", async () => {
    const { server, client } = setup();
    const hashes = Array.from({ length: 200 }, (_, i) => i.toString(16).padStart(64, "0"));
    const missing = await client.missing(hashes, [hash]);
    expect([missing.chunks.size, missing.peaks.has(hash), server.log.length]).toEqual([200, true, 2]);
  });
});

describe("StreamScheduler quiesce and background recovery", () => {
  const CLIP_A: GraphClip = {
    clipId: "01940000-0000-7000-8000-000000000001",
    clipIdWords: Int32Array.of(1, 2, 3, 4),
    trackIdx: 0,
    assetHash: "a".repeat(64),
    channels: 1,
    startSample: 0,
    endSample: SLOT_CAPACITY * 4,
    assetOffsetSamples: 0,
    voicePriorityRank: 0,
  };

  function setupScheduler() {
    const sabs = createEngineSabs();
    const tel = new Int32Array(sabs.telemetry);
    tel[Tel.MapSeq] = 2;
    tel[Tel.MapBase] = 0;
    tel[Tel.WorkletRunning] = 1;
    let onSleep = () => {
      for (let s = 0; s < MAX_STREAMING_VOICES; s++) ackEpoch(producer.slots, s);
    };
    const producer = new SlotProducer(sabs.playback, sabs.telemetry, () => onSleep());
    const source: StreamSource = {
      channels: () => 1,
      prepare: () => true,
      read: (_hash, from, frames, left) => {
        for (let i = 0; i < frames; i++) left[i] = from + i + 1;
        return frames;
      },
    };
    const scheduler = new StreamScheduler(producer, source);
    const epochs = () => Array.from({ length: MAX_STREAMING_VOICES }, (_, s) => producer.slots[s * SLOT_WORDS + Slot.Epoch]);
    const allEven = () => epochs().every((e) => (e & 1) === 0);
    const setOnSleep = (fn: () => void) => {
      onSleep = fn;
    };
    return { tel, producer, scheduler, epochs, allEven, setOnSleep };
  }

  it("recovers released slots with even epochs after a quiesce timeout", () => {
    const { producer, scheduler, epochs, allEven, setOnSleep } = setupScheduler();
    scheduler.setClips([CLIP_A]);
    scheduler.tick();
    expect(scheduler.boundClipIds()[0]).toBe(CLIP_A.clipId);
    expect(allEven()).toBe(true);

    // Tick N: clip is removed, but the worklet is throttled and never acks -> quiesce returns false.
    scheduler.setClips([]);
    setOnSleep(() => {});
    scheduler.tick();
    expect(scheduler.hasPendingQuiesce()).toBe(true);
    expect(epochs()[0] & 1).toBe(1);

    // Tick N+1: worklet acks -> slot is cleanly unbound and restored to an even epoch.
    setOnSleep(() => {
      for (let s = 0; s < MAX_STREAMING_VOICES; s++) ackEpoch(producer.slots, s);
    });
    scheduler.tick();
    expect(scheduler.hasPendingQuiesce()).toBe(false);
    expect(allEven()).toBe(true);
    expect(scheduler.boundClipIds()[0]).toBeNull();
    expect(producer.slots[Slot.MapSeq]).toBe(-1);
  });

  it("recovers newly claimed slots whether the clip stays or disappears before the next tick", () => {
    const { producer, scheduler, epochs, allEven, setOnSleep } = setupScheduler();

    // Case 1: clip stays across timeout -> binds cleanly on tick N+1.
    scheduler.setClips([CLIP_A]);
    setOnSleep(() => {});
    scheduler.tick();
    expect(scheduler.hasPendingQuiesce()).toBe(true);
    expect(epochs()[0] & 1).toBe(1);
    expect(scheduler.boundClipIds()[0]).toBeNull();

    setOnSleep(() => {
      for (let s = 0; s < MAX_STREAMING_VOICES; s++) ackEpoch(producer.slots, s);
    });
    scheduler.tick();
    expect(scheduler.hasPendingQuiesce()).toBe(false);
    expect(allEven()).toBe(true);
    expect(scheduler.boundClipIds()[0]).toBe(CLIP_A.clipId);

    // Case 2: bind times out, then clip is removed before tick N+1 -> unbound to even epoch.
    scheduler.setClips([]);
    scheduler.tick();
    expect(allEven()).toBe(true);

    scheduler.setClips([CLIP_A]);
    setOnSleep(() => {});
    scheduler.tick();
    expect(scheduler.hasPendingQuiesce()).toBe(true);
    expect(epochs()[0] & 1).toBe(1);

    scheduler.setClips([]);
    setOnSleep(() => {
      for (let s = 0; s < MAX_STREAMING_VOICES; s++) ackEpoch(producer.slots, s);
    });
    scheduler.tick();
    expect(scheduler.hasPendingQuiesce()).toBe(false);
    expect(allEven()).toBe(true);
    expect(producer.slots[Slot.MapSeq]).toBe(-1);
  });

  it("never leaks odd-epoch slots when the transport map changes during quiesce", () => {
    const { tel, producer, scheduler, allEven, setOnSleep } = setupScheduler();
    scheduler.setClips([CLIP_A]);
    setOnSleep(() => {
      for (let s = 0; s < MAX_STREAMING_VOICES; s++) ackEpoch(producer.slots, s);
      // Map sequence changes while quiesce is waiting on the worklet.
      Atomics.store(tel, Tel.MapSeq, 4);
    });
    scheduler.tick();
    expect(scheduler.hasPendingQuiesce()).toBe(false);
    expect(allEven()).toBe(true);
    expect(producer.slots[Slot.MapSeq]).toBe(-1);
  });

  it("rebinds slots cleanly when playback jumps more than a full ring ahead during a background pause", () => {
    const { tel, producer, scheduler, allEven } = setupScheduler();
    scheduler.setClips([CLIP_A]);
    scheduler.tick();
    expect(producer.slots[Slot.OriginClock]).toBe(0);
    expect(allEven()).toBe(true);

    // Simulate a long background pause where the playback clock advances > 1 full slot capacity.
    const jumpedClock = SLOT_CAPACITY * 2;
    Atomics.store(tel, Tel.PlaybackClock, jumpedClock);
    scheduler.tick();
    expect(allEven()).toBe(true);
    expect(scheduler.boundClipIds()[0]).toBe(CLIP_A.clipId);
    expect(producer.slots[Slot.OriginClock]).toBe(jumpedClock + LEAD_SAMPLES);
    expect(producer.writePos(0)).toBeGreaterThan(0);
  });
});
