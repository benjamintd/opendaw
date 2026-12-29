/** The IO worker's logic, minus the Worker shell, so it runs in Node. */
import type { AudioAssetDto } from "../../contracts/types.ts";
import { kitNotes } from "../shared/drumPads.ts";
import { readGraph, type GraphClip } from "../shared/graphReader.ts";
import { Tel } from "../shared/layout.ts";
import { ACOUSTIC_KIT, ALL_PACKS, type SamplePack } from "../shared/packs.ts";
import { SlotProducer } from "../shared/playbackSlots.ts";
import { AssetWriter, uploadAsset } from "./assetWriter.ts";
import { BlobClient, type BlobClientOptions } from "./blobClient.ts";
import type { BlobFs } from "./blobFs.ts";
import { BlobStore } from "./blobStore.ts";
import { Library } from "./library.ts";
import type { FromIo, IoCall, IoInit, ToIo } from "./messages.ts";
import { PackLoader } from "./packLoader.ts";
import { ResidentManager, type ResidentPort } from "./residents.ts";
import { StreamScheduler } from "./scheduler.ts";
import { TakeRecorder, messageOf } from "./takes.ts";
import { Tuner } from "./tuner.ts";

export const POLL_FAST_MS = 4;
export const POLL_ACTIVE_MS = 15;
export const POLL_IDLE_MS = 50;
const FAST_AFTER_KICK_MS = 250;
const SAVE_INDEX_MS = 5_000;

export interface IoDeps {
  fs: BlobFs | null;
  post(message: FromIo, transfer?: Transferable[]): void;
  now(): number;
  http?: Pick<BlobClientOptions, "fetch" | "sleep">;
  sleep1ms?: () => void;
  /** Replaces the built-in packs in tests. */
  packs?: readonly SamplePack[];
}

export class IoCore {
  /** Set by the shell: asks for an early {@link tick}. */
  requestTick: () => void = () => {};

  readonly store: BlobStore;
  readonly scheduler: StreamScheduler;
  readonly takes: TakeRecorder;
  private readonly tuner: Tuner;
  private readonly client: BlobClient;
  private readonly library: Library;
  private readonly residents: ResidentManager;
  private readonly packs: PackLoader;
  /** `null` if there is no such pack, in tests. */
  private readonly drumKit: PackLoader | null;
  private readonly tel: Int32Array;
  private readonly deps: IoDeps;
  private readonly tokens = new Map<number, (token: string) => void>();
  private readonly imports = new Map<number, AssetWriter>();
  private clips: GraphClip[] = [];
  private padAssets: string[] = [];
  private nextId = 1;
  private fastUntil = 0;
  private savedAt = 0;

  constructor(init: Omit<IoInit, "residentPort"> & { residentPort: ResidentPort }, deps: IoDeps) {
    this.deps = deps;
    this.tel = new Int32Array(init.sabs.telemetry);
    this.store = new BlobStore(deps.fs);
    this.client = new BlobClient({
      apiBaseUrl: init.apiBaseUrl,
      songId: init.songId,
      getToken: () => this.requestToken(),
      ...deps.http,
    });
    this.library = new Library(this.store, this.client, deps.now);
    this.residents = new ResidentManager(init.residentPort, this.library);
    const packs = deps.packs ?? ALL_PACKS;
    const loader = (index: number) => {
      const pack = new PackLoader(packs, index, { postMessage: (m) => init.residentPort.postMessage(m, []) }, this.store, this.client);
      pack.onProgress = (progress) => deps.post({ type: "pack-progress", progress });
      return pack;
    };
    this.packs = loader(0);
    this.drumKit = packs[ACOUSTIC_KIT] ? loader(ACOUSTIC_KIT) : null;
    const producer = new SlotProducer(init.sabs.playback, init.sabs.telemetry, deps.sleep1ms);
    this.scheduler = new StreamScheduler(producer, this.library);
    this.scheduler.setResidency((hash) => this.residents.has(hash));
    this.takes = new TakeRecorder(init.sabs.capture, this.store, this.client, init.songId, {
      onLivePeaks: (packet) => deps.post({ type: "live-peaks", packet }, [packet.bins.buffer]),
      onFinalized: (event, sessionId) => deps.post({ type: "take", sessionId, event }),
      onLoopback: (result) => deps.post({ type: "loopback", result }),
      onLocalAsset: (asset) => this.addAssets([asset]),
    });
    this.tuner = new Tuner(init.sabs.tuner, (hz) => deps.post({ type: "tuner-pitch", hz }));
    this.library.onHydrationChange = (unhydrated) => deps.post({ type: "hydration", unhydrated });
    this.library.onReadable = () => {
      void this.residents.pump();
      this.requestTick();
    };
  }

  async start(): Promise<void> {
    await this.store.load();
    await this.takes.pinPending();
  }

  /** One pass over capture and playback. Returns the delay until the next one. */
  tick(): number {
    // Capture first: a late drain loses audio, a late fill only risks an underrun.
    const capturing = this.takes.tick();
    const more = this.scheduler.tick();
    const now = this.deps.now();
    // Playback that still needs filling comes before the tuner.
    if (!more) this.tuner.tick(now);
    if (now - this.savedAt > SAVE_INDEX_MS) {
      this.savedAt = now;
      void this.store.saveIndex();
    }
    if (more) return 0;
    if (now < this.fastUntil) return POLL_FAST_MS;
    return capturing || this.tuner.enabled || Atomics.load(this.tel, Tel.IsPlaying) !== 0 ? POLL_ACTIVE_MS : POLL_IDLE_MS;
  }

  private kick(): void {
    this.fastUntil = this.deps.now() + FAST_AFTER_KICK_MS;
    this.requestTick();
  }

  handle(message: Exclude<ToIo, { type: "init" }>): void {
    switch (message.type) {
      case "kick":
        this.kick();
        break;
      case "assets":
        this.addAssets(message.assets);
        this.kick();
        break;
      case "graph":
        this.setGraph(message.bytes);
        this.kick();
        break;
      case "take-track":
        this.takes.setTrack(message.sessionId, message.trackId);
        break;
      case "tuner":
        this.tuner.set(message.sampleRateHz);
        this.requestTick();
        break;
      case "token":
        this.tokens.get(message.id)?.(message.token);
        this.tokens.delete(message.id);
        break;
      case "call":
        void this.answer(message.id, message.call);
        break;
    }
  }

  private setGraph(bytes: Uint8Array): void {
    const graph = readGraph(bytes);
    this.clips = graph.clips;
    this.padAssets = graph.padSamples.map((p) => p.assetHash);
    this.scheduler.setClips(this.clips);
    this.residents.setAssets(this.clips, this.padAssets);
    this.packs.setNotes(graph.samplerNotes);
    this.drumKit?.setNotes(graph.acousticNotes && kitNotes(graph.acousticNotes));
  }

  private addAssets(assets: AudioAssetDto[]): void {
    this.library.add(assets);
    // A clip or a pad's sample may have arrived before its asset.
    this.residents.setAssets(this.clips, this.padAssets);
  }

  private requestToken(): Promise<string> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.tokens.set(id, resolve);
      this.deps.post({ type: "token-request", id });
    });
  }

  private async answer(id: number, call: IoCall): Promise<void> {
    try {
      const value = await this.run(call);
      this.deps.post({ type: "result", id, ok: true, value });
    } catch (error) {
      this.deps.post({ type: "result", id, ok: false, message: messageOf(error) });
    }
  }

  private async run(call: IoCall): Promise<unknown> {
    switch (call.method) {
      case "peaks": {
        const bytes = await this.library.peaks(call.hash);
        return bytes && bytes.byteLength % 2 === 0 ? new Int16Array(bytes.buffer) : null;
      }
      case "retry-takes":
        return this.takes.retryPending();
      case "import-begin": {
        const importId = this.nextId++;
        this.imports.set(importId, new AssetWriter(this.store, this.client, call.channels));
        return importId;
      }
      case "import-push":
        this.importOf(call.importId).push(call.planes, call.frames);
        return null;
      case "import-finish":
        return this.finishImport(call.importId);
      case "import-cancel":
        await this.takeImport(call.importId).discard();
        return null;
    }
  }

  private importOf(id: number): AssetWriter {
    const writer = this.imports.get(id);
    if (!writer) throw new Error(`no import ${id}`);
    return writer;
  }

  private takeImport(id: number): AssetWriter {
    const writer = this.importOf(id);
    this.imports.delete(id);
    return writer;
  }

  private async finishImport(id: number): Promise<AudioAssetDto> {
    const writer = this.takeImport(id);
    try {
      const asset = await writer.finish();
      await uploadAsset(this.store, this.client, asset, true);
      writer.release();
      this.addAssets([asset]);
      return asset;
    } catch (error) {
      await writer.discard();
      throw error;
    }
  }
}
