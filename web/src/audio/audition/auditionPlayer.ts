/**
 * Plays auditions (PRD 0024 §3): a worker of its own renders them with the exporter's engine, and the
 * result goes to the output beside the worklet. So nothing is added to the graph that plays the song.
 */

import { CANONICAL_SAMPLE_RATE_HZ, type AuditionRequest } from "../../contracts";

export interface AuditionWorkerRequest extends AuditionRequest {
  /** A later one replaces those before it. */
  id: number;
  apiBaseUrl: string;
  songId: string;
  token: string;
}

export type AuditionWorkerMessage = AuditionWorkerRequest | { id: number; song: null };

export interface AuditionWorkerResponse {
  id: number;
  /** Stereo. Null if it could not be rendered. */
  planes: [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>] | null;
}

const FADE_SECONDS = 0.02;

export class AuditionPlayer {
  private worker: Worker | null = null;
  private lastId = 0;
  private playing: { source: AudioBufferSourceNode; gain: GainNode } | null = null;

  constructor(
    private readonly ctx: AudioContext,
    private readonly createWorker: () => Worker = () =>
      new Worker(new URL("./auditionWorker.ts", import.meta.url), { type: "module" }),
  ) {}

  play(request: Omit<AuditionWorkerRequest, "id">): void {
    this.stop();
    if (!this.worker) {
      // Its WASM is only loaded by those who audition.
      this.worker = this.createWorker();
      this.worker.onmessage = ({ data }: MessageEvent<AuditionWorkerResponse>) => {
        if (data.id === this.lastId && data.planes) this.start(data.planes);
      };
    }
    this.worker.postMessage({ ...request, id: this.lastId } satisfies AuditionWorkerMessage);
  }

  /** Also drops one that is still being rendered. */
  stop(): void {
    this.lastId += 1;
    this.worker?.postMessage({ id: this.lastId, song: null } satisfies AuditionWorkerMessage);
    if (!this.playing) return;
    const { source, gain } = this.playing;
    this.playing = null;
    const now = this.ctx.currentTime;
    gain.gain.setValueAtTime(1, now);
    gain.gain.linearRampToValueAtTime(0, now + FADE_SECONDS);
    source.stop(now + FADE_SECONDS);
  }

  dispose(): void {
    this.stop();
    this.worker?.terminate();
    this.worker = null;
  }

  private start(planes: NonNullable<AuditionWorkerResponse["planes"]>): void {
    const buffer = this.ctx.createBuffer(2, planes[0].length, CANONICAL_SAMPLE_RATE_HZ);
    planes.forEach((plane, channel) => buffer.copyToChannel(plane, channel));
    const source = this.ctx.createBufferSource();
    const gain = this.ctx.createGain();
    source.buffer = buffer;
    source.connect(gain).connect(this.ctx.destination);
    const playing = { source, gain };
    this.playing = playing;
    source.onended = () => {
      gain.disconnect();
      if (this.playing === playing) this.playing = null;
    };
    source.start();
  }
}
