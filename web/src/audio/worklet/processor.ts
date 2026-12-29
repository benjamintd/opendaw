/** AudioWorkletProcessor shell around {@link WorkletCore}. */
import { WorkletCore } from "./core.ts";
import type { DawWorkletExports } from "./abi.ts";
import { PackMemory } from "./packMemory.ts";
import { PROCESSOR_NAME, type ResidentReply, type ResidentRequest, type WorkletInit, type WorkletReady } from "./messages.ts";

// `lib.dom` does not describe AudioWorkletGlobalScope.
declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort;
}
/** Position of the quantum being rendered, on the clock of `AudioContext.currentTime`. */
declare const currentFrame: number;
declare function registerProcessor(name: string, ctor: new () => AudioWorkletProcessor): void;

class DawProcessor extends AudioWorkletProcessor {
  private core: WorkletCore | null = null;

  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent<WorkletInit>) => {
      let reply: WorkletReady;
      try {
        reply = { type: "ready", hasPerfTimer: this.boot(event.data) };
      } catch (error) {
        reply = { type: "failed", message: String(error) };
      }
      this.port.postMessage(reply);
    };
  }

  private boot({ module, sabs, residentPort }: WorkletInit): boolean {
    const packs = new PackMemory();
    const instance = new WebAssembly.Instance(module, { env: { daw_read_pack: packs.read } });
    const perf = globalThis.performance;
    const hasPerfTimer = typeof perf?.now === "function";
    const core = new WorkletCore(
      sabs,
      instance.exports as unknown as DawWorkletExports,
      hasPerfTimer ? perf : null,
    );
    packs.attach((instance.exports as unknown as DawWorkletExports).memory);
    residentPort.onmessage = (event: MessageEvent<ResidentRequest>) => {
      const req = event.data;
      if (req.type === "evict") {
        core.evictResident(req.hashWords);
        return;
      }
      if (req.type === "pack") {
        packs.set(req);
        return;
      }
      const ok = core.loadResident(req.hashWords, req.channels, req.frames, new Float32Array(req.samples));
      const reply: ResidentReply = { ok, samples: req.samples };
      residentPort.postMessage(reply, [req.samples]);
    };
    this.core = core;
    return hasPerfTimer;
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    if (this.core !== null) this.core.process(inputs[0], outputs[0], currentFrame);
    return true;
  }
}

registerProcessor(PROCESSOR_NAME, DawProcessor);
