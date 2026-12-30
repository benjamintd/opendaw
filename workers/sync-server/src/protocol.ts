/**
 * Canonical JSON wire types (ADR 0002 §2.1, §2.3, §2.5.B).
 *
 * Rust enums listed in §2.1 use `#[serde(tag = "type", content = "value",
 * rename_all = "snake_case")]`; ids are lowercase hyphenated UUIDs and hashes are
 * lowercase 64-char hex, so plain string comparison equals unsigned byte order.
 */

export type EntityId = string;
export type ActorId = string;
export type AssetHash = string;
export type Role = "editor" | "viewer";
export type ActorKind = "human" | "agent";

export const NIL_ENTITY_ID: EntityId = "00000000-0000-0000-0000-000000000000";

/** Frozen `#[repr(u8)]` table tags; carried numerically on the wire. */
export const TableId = {
  SongMeta: 0,
  TempoEvent: 1,
  Track: 2,
  Clip: 3,
  Plugin: 4,
  PluginParam: 5,
  Automation: 6,
  Route: 7,
  Note: 8,
  /** Arrangement markers / section dividers (PRD 0013 §2.4). */
  Marker: 9,
  /** The user's samples on the pads of a drum machine. Ids 10 and 11 are not in use. */
  PadSample: 12,
  /** The song's groove pool (PRD 0020 §2.4). */
  Groove: 13,
} as const;
export type TableId = (typeof TableId)[keyof typeof TableId];

/** Frozen `#[repr(u8)]` discriminants (ADR 0001 §2.3). */
export const TrackKind = { Audio: 0, Bus: 1, Master: 2, Midi: 3 } as const;
export const ClipKindTag = { Audio: 0, Midi: 1 } as const;
export const AutomationCurve = { Linear: 0, Step: 1, Exponential: 2, Logarithmic: 3, Smooth: 4 } as const;
/** `AudioCodec` serializes by name in `AudioAsset`; the tag feeds the hash preimage. */
export const AUDIO_CODEC_TAGS = { flac: 0, pcm_f32_le: 1 } as const;
export type AudioCodec = keyof typeof AUDIO_CODEC_TAGS;

export interface CellKey {
  table: TableId;
  entity_id: EntityId;
  field_id: number;
}

export interface Hlc {
  wall_ms: number;
  counter: number;
  actor_id: ActorId;
}

/** `(wall_ms, counter)` part of an HLC, used for per-actor monotonicity. */
export interface HlcStamp {
  wall_ms: number;
  counter: number;
}

export type TimelinePos = { type: "ticks"; value: number } | { type: "samples"; value: number };

export type AutomationTarget =
  | { type: "track_gain"; value: EntityId }
  | { type: "track_pan"; value: EntityId }
  | { type: "plugin_param"; value: { plugin_id: EntityId; param_id: number } }
  | { type: "route_gain"; value: EntityId };

/** A whole note is one cell, so two people cannot half-overwrite it. */
export interface Note {
  clip_id: EntityId;
  start_tick: number;
  length_ticks: number;
  pitch: number;
  velocity: number;
  deleted: boolean;
}

/** One grid position of a groove. */
export interface GrooveStep {
  tick_offset: number;
  velocity_delta: number;
}

/** The groove of a track: the song's default, straight, or one from the pool. */
export type GrooveMode = { type: "inherit" } | { type: "none" } | { type: "custom"; value: EntityId };

export type CellValue =
  | { type: "unset" }
  | { type: "bool"; value: boolean }
  | { type: "u8"; value: number }
  | { type: "u32"; value: number }
  | { type: "u64"; value: number }
  | { type: "finite_f32"; value: number }
  | { type: "entity_id"; value: EntityId }
  | { type: "opt_entity_id"; value: EntityId | null }
  | { type: "asset_hash"; value: AssetHash }
  | { type: "rank"; value: string }
  | { type: "timeline_pos"; value: TimelinePos }
  | { type: "automation_target"; value: AutomationTarget }
  | { type: "enum_tag"; value: number }
  | { type: "str"; value: string }
  | { type: "note"; value: Note }
  | { type: "i32"; value: number }
  | { type: "groove_steps"; value: GrooveStep[] }
  | { type: "groove_mode"; value: GrooveMode };

export interface CellEntry {
  key: CellKey;
  value: CellValue;
  hlc: Hlc;
}

export interface AudioAsset {
  hash: AssetHash;
  sample_rate_hz: number;
  channels: number;
  total_samples: number;
  chunk_hashes: AssetHash[];
  peaks_hash: AssetHash;
  codec: AudioCodec;
}

export type CellWrite = [CellKey, CellValue];

export interface ChangeBatch {
  batch_id: EntityId;
  /** Shared by the batches of one edit that is too big for one batch (PRD 0017 §3.4). */
  group_id?: EntityId;
  hlc: Hlc;
  label: string;
  assets: AudioAsset[];
  writes: CellWrite[];
}

export interface PeerInfo {
  actor_id: ActorId;
  actor_kind: ActorKind;
  display_name: string;
  role: Role;
}

export type PreviewTarget =
  | { type: "track_gain"; value: { track_id: EntityId } }
  | { type: "track_pan"; value: { track_id: EntityId } }
  | { type: "route_gain"; value: { route_id: EntityId } }
  | { type: "plugin_param"; value: { plugin_id: EntityId; param_id: number } };

export type CursorSurface = "timeline" | "piano_roll";
export type PresenceDockTab = "mixer" | "fx" | "notes";

export interface CursorPos {
  track_id: EntityId | null;
  sample: number;
  surface?: CursorSurface;
  pitch?: number;
}

export interface PresenceLoop {
  enabled: boolean;
  start_sample: number;
  end_sample: number;
}

export interface PresenceViewport {
  scroll_sample: number;
  px_per_tick: number;
}

export interface Presence {
  playhead_sample: number;
  is_playing: boolean;
  is_recording: boolean;
  armed_track_id: EntityId | null;
  recording_range: [number, number] | null;
  cursor: CursorPos | null;
  loop?: PresenceLoop | null;
  selected_track_id?: EntityId | null;
  dock_tab?: PresenceDockTab | null;
  focused_plugin_id?: EntityId | null;
  viewport?: PresenceViewport | null;
  following_actor_id?: ActorId | null;
}

export interface LivePreview {
  target: PreviewTarget;
  value: number;
}

export type SyncErrorCode =
  | "invalid_batch"
  | "clock_skew_exceeded"
  | "forbidden"
  | "batch_not_found"
  | "limit_exceeded"
  | "frame_too_large"
  | "unsupported_protocol"
  | "invalid_cursor";

export interface SyncErrorBody {
  code: SyncErrorCode;
  message: string;
  server_now_ms: number | null;
  min_hlc: Hlc | null;
}

export interface Delta {
  from_seq: number;
  to_seq: number;
  has_more: boolean;
  assets: AudioAsset[];
  cells: CellEntry[];
}

export interface BatchAck {
  batch_id: EntityId;
  server_seq: number;
  applied_count: number;
  superseded_cells: CellEntry[];
  skipped_conflicts: number;
  /** At most `MAX_BATCH_WARNINGS`. Clients from before PRD 0017 §3.6 ignore it. */
  warnings: BatchWarning[];
}

export type BatchWarningCode =
  | "param_out_of_range"
  | "unknown_param"
  | "unknown_plugin"
  | "missing_parent"
  | "duplicate_tempo_tick"
  | "instance_limit";

export interface BatchWarning {
  code: BatchWarningCode;
  path: string;
  message: string;
}

export interface Welcome {
  server_now_ms: number;
  head_seq: number;
  assigned_actor_id: ActorId;
  peers: PeerInfo[];
  build_id: string;
  catalog_hash: string | null;
}

export type ServerMessage =
  | { type: "welcome"; value: Welcome }
  | { type: "delta"; value: Delta }
  | { type: "batch_ack"; value: BatchAck }
  | { type: "error"; value: SyncErrorBody }
  // Relayed ephemeral frames carry the authenticated sender.
  | { type: "presence"; value: Presence & { actor_id: ActorId } }
  | { type: "live_preview"; value: LivePreview & { actor_id: ActorId } };

/** A batch, or all batches of a group: then `server_seq` is that of its newest batch. */
export interface HistoryEntry {
  server_seq: number;
  batch_id: EntityId;
  actor_id: ActorId;
  requested_by_actor_id: ActorId;
  actor_kind: ActorKind;
  label: string;
  applied_count: number;
  created_at_ms: number;
  /** Only for groups. */
  group_id?: EntityId;
  batch_count?: number;
}

export interface AgentTokenSummary {
  token_id: EntityId;
  label: string;
  role: Role;
  created_at_ms: number;
  revoked_at_ms: number | null;
}

/** HTTP status for each protocol error (ADR 0002 §2.5.C). */
const STATUS_BY_CODE: Record<SyncErrorCode, number> = {
  invalid_batch: 422,
  clock_skew_exceeded: 409,
  forbidden: 403,
  batch_not_found: 404,
  limit_exceeded: 422,
  frame_too_large: 413,
  unsupported_protocol: 400,
  invalid_cursor: 422,
};

/** Rejection of untrusted input; also used to roll back `transactionSync`. */
export class ProtocolError extends Error {
  readonly status: number;
  constructor(
    readonly code: SyncErrorCode,
    message: string,
    readonly detail: { status?: number; server_now_ms?: number; min_hlc?: Hlc } = {},
  ) {
    super(message);
    this.name = "ProtocolError";
    this.status = detail.status ?? STATUS_BY_CODE[code];
  }

  toBody(): SyncErrorBody {
    return {
      code: this.code,
      message: this.message,
      server_now_ms: this.detail.server_now_ms ?? null,
      min_hlc: this.detail.min_hlc ?? null,
    };
  }
}

export function compareStamp(a: HlcStamp, b: HlcStamp): number {
  return a.wall_ms - b.wall_ms || a.counter - b.counter;
}

export function compareHlc(a: Hlc, b: Hlc): number {
  return compareStamp(a, b) || (a.actor_id < b.actor_id ? -1 : a.actor_id > b.actor_id ? 1 : 0);
}
