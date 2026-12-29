/** Main thread ↔ IO worker messages. */
import type {
  AssetHash,
  AudioAssetDto,
  EntityId,
  LivePeaksPacket,
  PackProgress,
  RecordingFinalizedEvent,
} from "../../contracts/types.ts";
import type { EngineSabs } from "../shared/layout.ts";
import type { LoopbackResult } from "../shared/rtl.ts";

export interface IoInit {
  sabs: EngineSabs;
  residentPort: MessagePort;
  apiBaseUrl: string;
  songId: string;
}

export type ToIo =
  | ({ type: "init" } & IoInit)
  /** Commands were just sent; poll quickly for a while. */
  | { type: "kick" }
  | { type: "assets"; assets: AudioAssetDto[] }
  | { type: "graph"; bytes: Uint8Array }
  | { type: "take-track"; sessionId: number; trackId: EntityId }
  | { type: "token"; id: number; token: string }
  /** `null` turns the tuner off. */
  | { type: "tuner"; sampleRateHz: number | null }
  | { type: "call"; id: number; call: IoCall };

/** Requests answered by exactly one `result`. */
export type IoCall =
  | { method: "peaks"; hash: AssetHash }
  | { method: "retry-takes" }
  | { method: "import-begin"; channels: 1 | 2 }
  | { method: "import-push"; importId: number; planes: Float32Array[]; frames: number }
  | { method: "import-finish"; importId: number }
  | { method: "import-cancel"; importId: number };

export interface IoResults {
  peaks: Int16Array | null;
  "retry-takes": number;
  "import-begin": number;
  "import-push": null;
  "import-finish": AudioAssetDto;
  "import-cancel": null;
}

export type FromIo =
  | { type: "ready" }
  | { type: "failed"; message: string }
  | { type: "token-request"; id: number }
  | { type: "hydration"; unhydrated: AssetHash[] }
  | { type: "pack-progress"; progress: PackProgress }
  | { type: "live-peaks"; packet: LivePeaksPacket }
  | { type: "take"; sessionId: number; event: RecordingFinalizedEvent }
  | { type: "loopback"; result: LoopbackResult }
  | { type: "tuner-pitch"; hz: number | null }
  | { type: "result"; id: number; ok: true; value: unknown }
  | { type: "result"; id: number; ok: false; message: string };
