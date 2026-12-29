/** Boot messages, and resident-asset transfers. Nothing here is used by `process()`. */
import type { EngineSabs } from "../shared/layout.ts";

export const PROCESSOR_NAME = "daw-worklet";

/** Main → AudioWorklet, once. */
export interface WorkletInit {
  module: WebAssembly.Module;
  sabs: EngineSabs;
  /** Direct channel to the IO worker for resident assets. */
  residentPort: MessagePort;
}

/** AudioWorklet → Main, once. */
export type WorkletReady = { type: "ready"; hasPerfTimer: boolean } | { type: "failed"; message: string };

/** IO worker → AudioWorklet. `samples` is transferred, and handed back to be freed off-thread. */
export type ResidentRequest =
  | { type: "load"; hashWords: Int32Array; channels: number; frames: number; samples: ArrayBuffer }
  | { type: "evict"; hashWords: Int32Array }
  | PackMessage;

/** IO worker → AudioWorklet: a sample pack, whose zones fill up afterwards, or `null` to free it. */
export interface PackMessage {
  type: "pack";
  pack: number;
  data: { buffer: SharedArrayBuffer; offsets: Int32Array } | null;
}

/** AudioWorklet → IO worker, one per `load`, in order. */
export interface ResidentReply {
  ok: boolean;
  samples: ArrayBuffer;
}
