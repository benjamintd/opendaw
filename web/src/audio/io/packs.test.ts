// @vitest-environment node
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ACOUSTIC_KIT, ALL_PACKS, SAMPLE_PACKS, packLayout, zoneForNote, type SamplePack } from "../shared/packs.ts";
import { readGraph, type GraphClip } from "../shared/graphReader.ts";
import { bytesToHex } from "../shared/ids.ts";
import type { ResidentReply } from "../worklet/messages.ts";
import { FakeServer, MemoryFs, Rig, makeAsset, settle } from "../testing/rig.ts";
import { encodeGraph, uuid, type TestParam } from "../testing/graphEncoder.ts";
import type { DawWorkletExports } from "../worklet/abi.ts";
import { MAX_PACKS, PackMemory } from "../worklet/packMemory.ts";
import { blake3Hex } from "./assetHash.ts";
import { decodeFlac16 } from "./flac.ts";
import type { PackLoader } from "./packLoader.ts";
import type { Library } from "./library.ts";
import { ResidentManager, type ResidentPort } from "./residents.ts";

const fixture = new Uint8Array(readFileSync(new URL("../testing/fixtures/stereo16.flac", import.meta.url)));
const FRAMES = 9_001;
const PCM_SHA256 = "d2a7028f6a340a7d5fb7dc0b9468793db0b45ae3fb2991e785e70e2af5bcf60e";
const TRACKS = [{ id: uuid(1) }, { id: uuid(9) }];

/** Every zone is the same small file, which makes a complete pack cheap. */
const zone = (root: number) => ({ root, frames: FRAMES, flac_bytes: fixture.length, flac_hash: blake3Hex(fixture) });
const pack: SamplePack = {
  key: "test",
  name: "Test",
  credit: "",
  layer_velocities: [40, 100],
  zones: [48, 48, 60, 60, 72, 72].map(zone),
};
const serverWithPack = () => {
  const server = new FakeServer();
  server.blobs.set(`packs/${blake3Hex(fixture)}`, fixture);
  return server;
};

const loadedZones = (rig: Rig, index = 0) =>
  (rig.io as unknown as { packs: PackLoader }).packs.loadedZones(index);

describe("flac", () => {
  it("decodes silence, constants, tones, noise and shifted samples exactly", () => {
    const out = new Int16Array(FRAMES * 2);
    expect(decodeFlac16(fixture, out)).toBe(FRAMES);
    expect(createHash("sha256").update(new Uint8Array(out.buffer)).digest("hex")).toBe(PCM_SHA256);
  });

  it("refuses files that are cut short, longer than expected or something else", () => {
    const out = new Int16Array(FRAMES * 2);
    expect(() => decodeFlac16(fixture.subarray(0, 4_000), out)).toThrow(/flac/);
    expect(() => decodeFlac16(fixture, out.subarray(2))).toThrow(/longer/);
    expect(() => decodeFlac16(new Uint8Array(64), out)).toThrow(/signature/);
  });
});

describe("sample packs", () => {
  it("lays out zones back to back after the flags", () => {
    expect(packLayout([{ frames: 3 }, { frames: 5 }])).toEqual({ offsets: Int32Array.from([4, 10]), bytes: 40 });
    const piano = SAMPLE_PACKS[0];
    expect(piano.key).toBe("grand_piano");
    // All of them at once, in a song that uses each.
    expect(SAMPLE_PACKS.reduce((sum, p) => sum + packLayout(p.zones).bytes, 0)).toBeLessThan(200 * 1024 ** 2);
    expect(SAMPLE_PACKS.length).toBeLessThanOrEqual(MAX_PACKS);
    // The same cases as the Rust registry test.
    expect([1, 49, 51, 77, 109, 127].map((v) => zoneForNote(piano, 21, v))).toEqual([0, 0, 1, 2, 3, 3]);
    expect([60, 61, 62, 0].map((p) => piano.zones[zoneForNote(piano, p, 1)].root)).toEqual([60, 60, 63, 21]);
  });

  it("loads nothing until a track plays the sampler, then the notes' zones first", async () => {
    const server = serverWithPack();
    const rig = new Rig({ server, packs: [pack] });
    rig.setGraph(encodeGraph(TRACKS, []));
    await settle(5);
    expect(server.log).toEqual([]);
    expect(rig.packMemory.read(0, 0, 0, 0, 0)).toBe(0);

    rig.setGraph(encodeGraph(TRACKS, [], { samplers: [{ track: 0 }], notes: [{ track: 0, pitch: 73, velocity: 110 }] }));
    for (let i = 0; i < 50 && loadedZones(rig).length < 6; i++) await settle();
    const loaded = loadedZones(rig);
    expect(loaded[0]).toBe(5);
    expect([...loaded].sort()).toEqual([0, 1, 2, 3, 4, 5]);
    const progress = rig.posted.filter((m) => m.type === "pack-progress").map((m) => m.progress.loaded);
    expect(progress).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(rig.io.store.isDurable("packs", blake3Hex(fixture))).toBe(true);
  });

  it("copies decoded frames into WASM memory, and only once they are complete", async () => {
    const memory = { buffer: new ArrayBuffer(64) };
    const packMemory = new PackMemory();
    packMemory.attach(memory);
    const rig = new Rig({ server: serverWithPack(), packs: [pack], packMemory });
    expect(packMemory.read(0, 3, 1_500, 4, 16)).toBe(0);
    rig.setGraph(encodeGraph(TRACKS, [], { samplers: [{ track: 0 }], notes: [] }));
    expect(packMemory.read(0, 3, 1_500, 4, 16)).toBe(0);
    for (let i = 0; i < 50 && packMemory.read(0, 3, 0, 0, 0) === 0; i++) await settle();
    expect(packMemory.read(0, 3, 1_500, 4, 16)).toBe(1);
    const words = [...new Int16Array(memory.buffer)];
    expect(words.slice(8, 16)).toEqual([1234, -1234, 1234, -1234, 1234, -1234, 1234, -1234]);
    expect([...words.slice(0, 8), ...words.slice(16)].every((w) => w === 0)).toBe(true);
    expect(packMemory.read(1, 0, 0, 0, 0)).toBe(0);
    expect(packMemory.read(9, 0, 0, 0, 0)).toBe(0);
  });

  it("loads the packs of several tracks in turns, and frees one that another replaces", async () => {
    const packs = ["a", "b", "c"].map((key) => ({ ...pack, key }));
    const packMemory = new PackMemory();
    packMemory.attach({ buffer: new ArrayBuffer(64) });
    const rig = new Rig({ server: serverWithPack(), packs, packMemory });
    const tracks = [{ id: uuid(1) }, { id: uuid(2) }, { id: uuid(9) }];
    const play = async (samplers: { track: number; pack: number }[]) => {
      rig.setGraph(encodeGraph(tracks, [], { samplers, notes: [{ track: 1, pitch: 73, velocity: 110 }] }));
      const all = () => samplers.every(({ pack: index }) => loadedZones(rig, index).length === 6);
      for (let i = 0; i < 80 && !all(); i++) await settle();
      expect(all()).toBe(true);
    };
    const isThere = (index: number) => rig.packMemory.read(index, 0, 0, 0, 0) === 1;
    await play([{ track: 0, pack: 0 }, { track: 1, pack: 2 }]);
    expect([0, 1, 2].map(isThere)).toEqual([true, false, true]);
    // The track of the third pack has the only note.
    expect(loadedZones(rig, 2)[0]).toBe(5);
    const progress = rig.posted.flatMap((m) => (m.type === "pack-progress" ? [m.progress] : []));
    for (const pack of [0, 2]) {
      expect(progress.filter((p) => p.pack === pack).at(-1)).toEqual({ pack, loaded: 6, total: 6 });
    }

    // An unused pack stays, for undo, until a new one takes its place.
    await play([{ track: 0, pack: 0 }]);
    expect(isThere(2)).toBe(true);
    await play([{ track: 0, pack: 1 }]);
    expect([0, 1, 2].map(isThere)).toEqual([false, true, false]);
    await play([{ track: 0, pack: 0 }]);
    expect([0, 1, 2].map(isThere)).toEqual([true, false, false]);
  });

  it("finds the packs that automation can reach", () => {
    const { packNotes } = readGraph(
      encodeGraph(TRACKS, [], { samplers: [{ track: 0, pack: 1, automatedPacks: [1, 3] }], notes: [{ track: 0, pitch: 40, velocity: 9 }] }),
    );
    const notes = [{ pitch: 40, velocity: 9 }];
    expect([...packNotes]).toEqual([[1, notes], [2, notes], [3, notes]]);
  });

  it("finds every note that an arpeggiator can make", () => {
    const [octaves, velocityMode, fixedVelocity] = [4, 8, 9];
    const notesFor = (arp: TestParam[], pitch = 60) => {
      const graph = readGraph(encodeGraph(TRACKS, [], { arp, samplers: [{ track: 0 }], notes: [{ track: 0, pitch, velocity: 80 }] }));
      return graph.packNotes.get(0)!.map((n) => [n.pitch, n.velocity]);
    };
    expect(notesFor([])).toEqual([[60, 80]]);
    expect(notesFor([{ param: octaves, value: 1, automation: [1, 3] }])).toEqual([[60, 80], [72, 80], [84, 80]]);
    // Too high for MIDI, so it comes back down.
    expect(notesFor([{ param: octaves, value: 2 }], 120)).toEqual([[120, 80]]);
    expect(notesFor([{ param: velocityMode, value: 1 }, { param: fixedVelocity, value: 33 }])).toEqual([[60, 33]]);
    expect(notesFor([{ param: velocityMode, value: 2 }])).toEqual([[60, 100], [60, 60]]);
  });

  it("finds every note that the other MIDI effects can make", () => {
    const [chord, scale, velocity, noteLength] = [18, 19, 20, 21];
    const notesFor = (midiFx: { kind: number; params: TestParam[] }[], pitch = 60) => {
      const graph = readGraph(encodeGraph(TRACKS, [], { midiFx, samplers: [{ track: 0 }], notes: [{ track: 0, pitch, velocity: 80 }] }));
      return graph.packNotes.get(0)!.map((n) => [n.pitch, n.velocity]);
    };
    // The defaults are a major triad.
    expect(notesFor([{ kind: chord, params: [] }])).toEqual([[60, 80], [64, 80], [67, 80]]);
    const low = [{ param: 1, value: -12 }, { param: 2, value: 0 }, { param: 6, value: 50 }];
    expect(notesFor([{ kind: chord, params: low }])).toEqual([[60, 80], [48, 40]]);
    expect(notesFor([{ kind: chord, params: low }], 5)).toEqual([[5, 80]]);

    expect(notesFor([{ kind: scale, params: [] }], 61)).toEqual([[60, 80]]);
    expect(notesFor([{ kind: scale, params: [{ param: 3, value: 3 }] }], 61)).toEqual([]);
    const moving = [{ param: 4, value: 0, automation: [0, 4] }];
    expect(notesFor([{ kind: scale, params: moving }]).map(([p]) => p)).toEqual([60, 62, 64]);

    expect(notesFor([{ kind: velocity, params: [{ param: 5, value: 1 }, { param: 2, value: 33 }] }])).toEqual([[60, 33]]);
    const velocities = notesFor([{ kind: velocity, params: [{ param: 4, value: 3 }] }]).map(([, v]) => v);
    expect(velocities).toEqual([77, 78, 79, 80, 81, 82, 83]);

    expect(notesFor([{ kind: noteLength, params: [] }])).toEqual([[60, 80]]);
    // One after the other: C sharp becomes C, and then a chord.
    const chain = [{ kind: scale, params: [] }, { kind: noteLength, params: [] }, { kind: chord, params: [] }];
    expect(notesFor(chain, 61).map(([p]) => p)).toEqual([60, 64, 67]);
  });

  it("downloads a pack once, and replaces a file that a crash cut short", async () => {
    const fs = new MemoryFs();
    const load = async (server: FakeServer) => {
      const rig = new Rig({ fs, server, packs: [pack] });
      await rig.io.start();
      rig.setGraph(encodeGraph(TRACKS, [], { samplers: [{ track: 0 }], notes: [] }));
      for (let i = 0; i < 50 && loadedZones(rig).length < 6; i++) await settle();
      expect(loadedZones(rig)).toHaveLength(6);
    };
    await load(serverWithPack());
    const second = serverWithPack();
    await load(second);
    expect(second.log).toEqual([]);

    const key = `packs/${blake3Hex(fixture)}`;
    fs.files.set(key, fixture.slice(0, 100));
    const third = serverWithPack();
    await load(third);
    expect(third.log.length).toBeGreaterThan(0);
    expect(fs.files.get(key)).toEqual(fixture);
  });
});

const wasmPath = new URL("../../../public/wasm/daw_worklet.wasm", import.meta.url).pathname;
describe.skipIf(!existsSync(wasmPath))("real daw-worklet module", () => {
  it("plays a live note from the pack, and keeps quiet without one", async () => {
    // The real registry decides the zone, so the test pack has as many.
    const full: SamplePack = { ...SAMPLE_PACKS[0], zones: SAMPLE_PACKS[0].zones.map((z) => ({ ...zone(z.root), frames: z.frames })) };
    const packMemory = new PackMemory();
    const wasm = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(wasmPath)), {
      env: { daw_read_pack: packMemory.read },
    }).exports as unknown as DawWorkletExports;
    const rig = new Rig({ wasm, packMemory, packs: [full], server: new FakeServer() });
    packMemory.attach(wasm.memory);
    rig.setGraph(encodeGraph(TRACKS, [], { samplers: [{ track: 0 }], notes: [] }));
    await rig.run(8, 1);
    const level = async () => {
      rig.clearOutput();
      rig.send({ kind: "live_note", trackId: uuid(1), pitch: 60, velocity: 100 });
      await rig.run(40);
      return Math.max(...rig.outL.map(Math.abs));
    };
    expect(await level()).toBe(0);

    const layout = packLayout(full.zones);
    const buffer = new SharedArrayBuffer(layout.bytes);
    const samples = new Int16Array(buffer);
    for (let i = layout.offsets[0]; i < samples.length; i += 2) samples[i] = 12_000 * Math.sin(i * 0.02);
    new Int32Array(buffer, 0, full.zones.length).fill(1);
    packMemory.set({ type: "pack", pack: 0, data: { buffer, offsets: layout.offsets } });
    expect(await level()).toBeGreaterThan(0.01);
    expect(rig.telemetry("NanGuardFaults")).toBe(0);
  });
});

describe("drum machines", () => {
  const pad = (n: number, asset: { dto: { hash: string; total_samples: number } }) => ({
    pad: n, asset: asset.dto.hash, frames: asset.dto.total_samples, channels: 2 as const,
  });
  const drums = (kit: number, pads: ReturnType<typeof pad>[] = []) => ({
    drums: { kit, pads },
    notes: [{ track: 0, pitch: 36, velocity: 100 }, { track: 0, pitch: 38, velocity: 100 }, { track: 0, pitch: 70, velocity: 9 }],
  });

  it("reads the notes of an acoustic kit and the samples on its pads from the graph", () => {
    const asset = makeAsset(100, 2, () => 0);
    expect(readGraph(encodeGraph(TRACKS, [], drums(0)))).toMatchObject({ packNotes: new Map(), padSamples: [] });
    const graph = readGraph(encodeGraph(TRACKS, [], drums(1, [pad(2, asset)])));
    expect(graph.padSamples).toEqual([{ assetHash: asset.dto.hash, trackIdx: 0 }]);
    // The snare has its own sample, so its recording is not needed. 70 is not a pad.
    expect([...graph.packNotes]).toEqual([[ACOUSTIC_KIT, [{ pitch: 36, velocity: 100 }]]]);
    // Three toms share a recording.
    const toms = { drums: { kit: 1, pads: [] }, notes: [41, 43, 45].map((pitch) => ({ track: 0, pitch, velocity: 1 })) };
    expect(readGraph(encodeGraph(TRACKS, [], toms)).packNotes.get(ACOUSTIC_KIT)!.map((n) => n.pitch)).toEqual([43, 43, 43]);
  });

  it("loads the acoustic kit only for the drum machine that plays it", async () => {
    const server = serverWithPack();
    const packMemory = new PackMemory();
    packMemory.attach({ buffer: new ArrayBuffer(64) });
    const rig = new Rig({ server, packs: ALL_PACKS.map((p) => ({ ...pack, key: p.key })), packMemory });
    rig.setGraph(encodeGraph(TRACKS, [], drums(0)));
    await settle(5);
    expect(server.log).toEqual([]);
    rig.setGraph(encodeGraph(TRACKS, [], drums(1)));
    for (let i = 0; i < 50 && rig.packMemory.read(ACOUSTIC_KIT, 0, 0, 0, 0) === 0; i++) await settle();
    expect(rig.packMemory.read(ACOUSTIC_KIT, 0, 0, 0, 0)).toBe(1);
    expect(rig.packMemory.read(0, 0, 0, 0, 0)).toBe(0);
  });

  it("keeps the samples of pads in the pool, before the clips and through evictions", async () => {
    const pool = new Set<string>();
    let refusals = 0;
    const port: ResidentPort = {
      onmessage: null,
      postMessage(message) {
        if (!("hashWords" in message)) return;
        const hash = bytesToHex(new Uint8Array(Int32Array.from(message.hashWords).buffer));
        if (message.type === "evict") {
          pool.delete(hash);
          return;
        }
        const ok = refusals === 0;
        if (ok) pool.add(hash);
        else refusals -= 1;
        queueMicrotask(() => port.onmessage!({ data: { ok } } as MessageEvent<ResidentReply>));
      },
    };
    const hash = (n: number) => n.toString(16).padStart(64, "0");
    const library = {
      get: (h: string) => ({ hash: h, channels: 2, total_samples: 192_000 }),
      channels: () => 2,
      // The size is what counts here.
      readWhole: async () => new Float32Array(384_000),
    } as unknown as Library;
    const residents = new ResidentManager(port, library);
    const clips = Array.from({ length: 24 }, (_, n) => ({ assetHash: hash(n) })) as unknown as GraphClip[];
    const sample = hash(100);
    residents.setAssets(clips, []);
    await settle(20);
    // 32 MiB hold 21 of them.
    expect(pool.size).toBe(21);

    residents.setAssets(clips, [sample]);
    await settle(20);
    expect(pool.has(sample)).toBe(true);
    expect(pool.size).toBe(21);

    // No gap is large enough for another one: the clips make room, the first sample does not.
    refusals = 1;
    residents.setAssets(clips, [sample, hash(101)]);
    await settle(1);
    expect([...pool].slice(0, 2)).toEqual([sample, hash(101)]);
    await settle(20);
    expect(pool.size).toBe(21);
  });
});
