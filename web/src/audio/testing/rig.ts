/**
 * Runs the real worklet core and the real IO core against each other in one thread, with a
 * fake R2 server and file system. The IO worker's 1 ms sleeps render quanta, so handshakes
 * genuinely interleave.
 */
import type { AudioAssetDto, AudioCommand, LivePeaksPacket, RecordingFinalizedEvent } from "../../contracts/types.ts";
import { blake3Hex, computeAssetHash } from "../io/assetHash.ts";
import { memoryHandle, type BlobFs, type BlobKind } from "../io/blobFs.ts";
import { IoCore } from "../io/ioCore.ts";
import type { FromIo } from "../io/messages.ts";
import { Chunker, PeaksBuilder } from "../io/pcm.ts";
import type { ResidentPort } from "../io/residents.ts";
import { CommandProducer, encodeCommand } from "../shared/commands.ts";
import { GraphProducer } from "../shared/graphTransfer.ts";
import { Tel, createEngineSabs } from "../shared/layout.ts";
import type { SamplePack } from "../shared/packs.ts";
import type { DawWorkletExports } from "../worklet/abi.ts";
import { WorkletCore } from "../worklet/core.ts";
import { PackMemory } from "../worklet/packMemory.ts";
import { MockWasm } from "./mockWasm.ts";

export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

export class MemoryFs implements BlobFs {
  readonly files = new Map<string, Uint8Array>();
  index: string | null = null;
  failWrites = false;

  async open(kind: BlobKind, name: string) {
    const bytes = this.files.get(`${kind}/${name}`);
    return bytes ? memoryHandle(bytes) : null;
  }
  async write(kind: BlobKind, name: string, bytes: Uint8Array) {
    if (this.failWrites) throw new Error("quota");
    this.files.set(`${kind}/${name}`, bytes.slice());
  }
  async remove(kind: BlobKind, name: string) {
    this.files.delete(`${kind}/${name}`);
  }
  async list(kind: BlobKind) {
    return [...this.files]
      .filter(([key]) => key.startsWith(`${kind}/`))
      .map(([key, bytes]) => ({ name: key.slice(kind.length + 1), size: bytes.byteLength }));
  }
  async readIndex() {
    return this.index;
  }
  async writeIndex(json: string) {
    this.index = json;
  }
}

/** The R2 routes of `workers/sync-server`, in memory. */
export class FakeServer {
  readonly blobs = new Map<string, Uint8Array<ArrayBuffer>>();
  readonly log: string[] = [];
  /** Return a status to fail a request, or `null` to let it through. */
  fault: (method: string, path: string) => number | "network" | null = () => null;

  readonly fetch: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace(/^\/api\/v1\/(songs\/song\/)?/, "");
    const method = init?.method ?? "GET";
    this.log.push(`${method} ${path}`);
    init?.signal?.throwIfAborted();
    const fault = this.fault(method, path);
    if (fault === "network") throw new TypeError("Failed to fetch");
    if (fault !== null) return new Response("{}", { status: fault });
    if (!new Headers(init?.headers).get("authorization")?.startsWith("Bearer ")) return new Response(null, { status: 401 });
    const key = path.replace(/^assets\//, "chunks/");
    if (path === "assets/exists") {
      const body = JSON.parse(String(init?.body)) as { chunk_hashes: string[]; peaks_hashes: string[] };
      if (body.chunk_hashes.length + body.peaks_hashes.length > 128) return new Response(null, { status: 422 });
      return Response.json({
        missing_chunks: body.chunk_hashes.filter((h) => !this.blobs.has(`chunks/${h}`)),
        missing_peaks: body.peaks_hashes.filter((h) => !this.blobs.has(`peaks/${h}`)),
      });
    }
    if (method === "PUT") {
      const bytes = (init?.body as Uint8Array).slice() as Uint8Array<ArrayBuffer>;
      if (blake3Hex(bytes) !== key.split("/")[1]) return new Response(null, { status: 400 });
      this.blobs.set(key, bytes);
      return Response.json({}, { status: 201 });
    }
    const blob = this.blobs.get(key);
    return blob ? new Response(blob) : new Response(null, { status: 404 });
  };
}

export interface TestAsset {
  dto: AudioAssetDto;
  planes: Float32Array[];
  blobs: Map<string, Uint8Array<ArrayBuffer>>;
}

export function makeAsset(
  frames: number,
  channels: 1 | 2,
  sample: (i: number, c: number) => number,
): TestAsset {
  const planes = Array.from({ length: channels }, (_, c) => Float32Array.from({ length: frames }, (_, i) => sample(i, c)));
  const chunker = new Chunker(channels);
  const peaksBuilder = new PeaksBuilder(channels);
  const chunks = chunker.push(planes, frames);
  const last = chunker.finish();
  if (last) chunks.push(last);
  peaksBuilder.push(planes, frames);
  const peaks = peaksBuilder.finish();
  const content = {
    sample_rate_hz: 48_000,
    channels,
    total_samples: frames,
    chunk_hashes: chunks.map(blake3Hex),
    codec: "pcm_f32_le" as const,
  };
  const dto = { ...content, hash: computeAssetHash(content), peaks_hash: blake3Hex(peaks) };
  const blobs = new Map(chunks.map((bytes, i) => [`chunks/${dto.chunk_hashes[i]}`, bytes]));
  blobs.set(`peaks/${dto.peaks_hash}`, peaks);
  return { dto, planes, blobs };
}

/** Lets pending promise callbacks and zero-delay timers run. */
export const settle = async (rounds = 3) => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
};

export class Rig {
  readonly sabs = createEngineSabs();
  readonly tel = new Int32Array(this.sabs.telemetry);
  readonly fs: MemoryFs;
  readonly server: FakeServer;
  readonly core: WorkletCore;
  readonly packMemory: PackMemory;
  readonly io: IoCore;
  readonly commands = new CommandProducer(this.sabs.command);
  readonly graphs = new GraphProducer(this.sabs.graph);
  readonly events: RecordingFinalizedEvent[] = [];
  readonly livePeaks: LivePeaksPacket[] = [];
  readonly posted: FromIo[] = [];
  readonly outL: number[] = [];
  readonly outR: number[] = [];
  /** Produces the next input quantum; `null` means `inputs[0] == []`. */
  input: () => Float32Array[] | null = () => null;
  graphSeq = 0;
  private nextSession = 1;
  private readonly out = [new Float32Array(128), new Float32Array(128)];

  constructor(
    opts: { wasm?: DawWorkletExports; fs?: MemoryFs; server?: FakeServer; packs?: readonly SamplePack[]; packMemory?: PackMemory } = {},
  ) {
    this.packMemory = opts.packMemory ?? new PackMemory();
    this.fs = opts.fs ?? new MemoryFs();
    this.server = opts.server ?? new FakeServer();
    this.core = new WorkletCore(this.sabs, opts.wasm ?? new MockWasm(), null);
    const port: ResidentPort = {
      onmessage: null,
      postMessage: (req) => {
        if (req.type === "pack") {
          this.packMemory.set(req);
          return;
        }
        if (req.type === "evict") return this.core.evictResident(req.hashWords);
        const ok = this.core.loadResident(req.hashWords, req.channels, req.frames, new Float32Array(req.samples));
        queueMicrotask(() => port.onmessage?.({ data: { ok, samples: req.samples } } as MessageEvent));
      },
    };
    let now = 0;
    this.io = new IoCore(
      { sabs: this.sabs, residentPort: port, apiBaseUrl: "http://api", songId: "song" },
      {
        fs: this.fs,
        packs: opts.packs,
        now: () => now++,
        sleep1ms: () => this.quantum(),
        http: { fetch: this.server.fetch, sleep: async () => undefined },
        post: (m) => {
          this.posted.push(m);
          if (m.type === "token-request") this.io.handle({ type: "token", id: m.id, token: "jwt" });
          if (m.type === "take") this.events.push(m.event);
          if (m.type === "live-peaks") this.livePeaks.push(m.packet);
        },
      },
    );
  }

  /** Renders one quantum and records the output. */
  quantum(): void {
    const input = this.input();
    this.core.process(input ?? [], this.out, this.outL.length);
    this.outL.push(...this.out[0]);
    this.outR.push(...this.out[1]);
  }

  /** Alternates rendering with IO ticks, `perTick` quanta at a time. */
  async run(quanta: number, perTick = 4): Promise<void> {
    for (let done = 0; done < quanta; done += perTick) {
      for (let i = 0; i < Math.min(perTick, quanta - done); i++) this.quantum();
      this.commands.flush();
      this.graphs.flush();
      this.io.tick();
      await settle(1);
    }
  }

  send(cmd: AudioCommand): number {
    const sessionId = cmd.kind === "start_record" || cmd.kind === "start_note_record" || cmd.kind === "run_loopback_chirp" ? this.nextSession++ : 0;
    this.commands.push(encodeCommand(cmd, { overrideSeq: this.graphSeq + 1, sessionId }));
    return sessionId;
  }

  setGraph(bytes: Uint8Array): void {
    this.graphs.submit(bytes, ++this.graphSeq);
    this.io.handle({ type: "graph", bytes });
  }

  /** Puts assets on the server and lets the IO core download them. */
  async addAssets(assets: TestAsset[], opts: { onServer?: boolean } = {}): Promise<void> {
    if (opts.onServer !== false) for (const a of assets) for (const [k, v] of a.blobs) this.server.blobs.set(k, v);
    this.io.handle({ type: "assets", assets: assets.map((a) => a.dto) });
    for (let i = 0; i < 400 && assets.some((a) => !a.dto.chunk_hashes.every((h) => this.io.store.has("chunks", h))); i++) {
      if (opts.onServer === false) return;
      await settle();
    }
    await settle(10);
  }

  clearOutput(): void {
    this.outL.length = 0;
    this.outR.length = 0;
  }

  telemetry(word: keyof typeof Tel): number {
    return this.tel[Tel[word]];
  }

  async waitForEvent(): Promise<RecordingFinalizedEvent> {
    for (let i = 0; i < 2_000 && this.events.length === 0; i++) {
      this.io.tick();
      await settle(1);
    }
    const event = this.events.shift();
    if (!event) throw new Error("no finalized event");
    return event;
  }
}
