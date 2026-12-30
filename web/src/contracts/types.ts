/**
 * Frozen DTOs, wire constants, and audio commands (ADR 0001, 0002, 0003, 0007).
 *
 * Owned by Chunk 7b; consumed by Chunk 7a (`web/src/audio/`) and Wave 4 wiring.
 */

export type EntityId = string; // UUIDv7 lowercase hyphenated
export type AssetHash = string; // 64-char lowercase BLAKE3 hex
export type ActorId = string; // UUIDv4/v7 lowercase hyphenated
export type Role = "editor" | "viewer";
export type ActorKind = "human" | "agent";
export type InputChannelMode = "mono_ch0" | "mono_ch1" | "stereo";
export type ConnectionStatus = "synced" | "syncing" | "offline";

export const NIL_ENTITY_ID: EntityId = "00000000-0000-0000-0000-000000000000";

// Canonical ADR 0001 / ADR 0002 limits
export const CANONICAL_SAMPLE_RATE_HZ = 48_000;
export const RENDER_QUANTUM_SAMPLES = 128;
export const PPQ = 960;
export const MIN_BPM_MILLI = 20_000;
export const MAX_BPM_MILLI = 400_000;
export const DEFAULT_BPM_MILLI = 120_000;
export const MAX_SONG_SAMPLES = 172_800_000;
export const MAX_SONG_TICKS = 23_040_000;
export const ASSET_CHUNK_SAMPLES = 96_000;
export const MAX_ASSET_SAMPLES = 172_800_000;
export const MAX_TRACKS = 64;
export const MAX_CLIPS = 4_096;
export const MAX_PLUGINS_PER_TRACK = 8;
export const MAX_ROUTES = 256;
export const MAX_TEMPO_EVENTS = 256;
export const MAX_MARKERS = 128;
export const MAX_GROOVES = 64;
export const MAX_GROOVE_STEPS = 64;
/** 100% of `SongMetaDto.groove_amount_bp`, which goes up to 130%. */
export const FULL_GROOVE_AMOUNT_BP = 10_000;
export const MAX_GROOVE_AMOUNT_BP = 13_000;
export const MAX_TEMPO_SEGMENTS = 4_096;
export const TEMPO_RAMP_STEP_TICKS = 120;
export const MAX_TEMPO_RAMP_SEGMENTS = 256;
export const MAX_RTL_SAMPLES = 24_000;
export const MIN_GAIN_DB = -96;
export const MAX_TRACK_GAIN_DB = 12;
export const MAX_ROUTE_GAIN_DB = 12;
export const MAX_CLIP_GAIN_DB = 24;
export const MASTER_DEFAULT_COLOR_RGB = 0x7b8794;
export const PROTOCOL_VERSION = 5;
export const MAX_CLOCK_DRIFT_MS = 60_000;
export const MAX_WRITES_PER_BATCH = 1_024;
/** New clips that fit in one batch, next to the deletion of the old one. */
export const MAX_QUANTIZE_SLICES = 85;
export const MAX_NOTES_PER_CLIP = 4_096;
export const MAX_ASSETS_PER_BATCH = 4;

/** Frozen `#[repr(u8)]` CRDT table tags (ADR 0002 §2.1). */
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
  Marker: 9,
  /** Field ids are pads, from 0. */
  PadSample: 12,
  /** The song's groove pool (PRD 0020 §2.4). */
  Groove: 13,
} as const;
export type TableId = (typeof TableId)[keyof typeof TableId];

/** Frozen `#[repr(u8)]` wire discriminants (ADR 0001 §2.3). */
export const TrackKindTag = { Audio: 0, Bus: 1, Master: 2, Midi: 3 } as const;
export type TrackKindTag = (typeof TrackKindTag)[keyof typeof TrackKindTag];
export type TrackKind = "audio" | "bus" | "master" | "midi";

export const ClipKindTag = { Audio: 0, Midi: 1 } as const;
export type ClipKindTag = (typeof ClipKindTag)[keyof typeof ClipKindTag];

export const AutomationCurveTag = { Linear: 0, Step: 1, Exponential: 2, Logarithmic: 3, Smooth: 4 } as const;
export type AutomationCurveTag = (typeof AutomationCurveTag)[keyof typeof AutomationCurveTag];
export type AutomationCurve = "linear" | "step" | "exponential" | "logarithmic" | "smooth";

export type AudioCodec = "flac" | "pcm_f32_le";

/** Canonical per-table numeric FieldIds (mirrors `workers/sync-server/src/fields.ts`). */
export const SongMetaField = {
  Title: 0,
  SampleRateHz: 1,
  Ppq: 2,
  TimeSigNum: 3,
  TimeSigDen: 4,
  MasterTrackId: 5,
  /** This and the next are absent in songs from before grooves. */
  DefaultGrooveId: 6,
  GrooveAmountBp: 7,
} as const;

export const TempoEventField = {
  Tick: 0,
  BpmMilli: 1,
  Deleted: 2,
  Curve: 3,
} as const;

export const TrackField = {
  Name: 0,
  Kind: 1,
  Rank: 2,
  ColorRgb: 3,
  GainDb: 4,
  Pan: 5,
  Mute: 6,
  Solo: 7,
  OutputTrackId: 8,
  Deleted: 9,
  /** Absent in songs from before grooves, and on new tracks: they inherit. */
  GrooveMode: 10,
} as const;

export const ClipField = {
  TrackId: 0,
  Name: 1,
  Start: 2,
  Mute: 3,
  KindTag: 4,
  AssetHash: 5,
  AssetOffsetSamples: 6,
  LengthSamples: 7,
  GainDb: 8,
  FadeInSamples: 9,
  FadeOutSamples: 10,
  Deleted: 11,
  LengthTicks: 12,
  OffsetTicks: 13,
} as const;

export const PluginField = {
  TrackId: 0,
  SlotRank: 1,
  PluginUri: 2,
  Bypass: 3,
  Deleted: 4,
  SidechainTrackId: 5,
  SidechainPreFader: 6,
} as const;

export const AutomationField = {
  Target: 0,
  Tick: 1,
  Value: 2,
  Curve: 3,
  Deleted: 4,
} as const;

/** A whole note is one cell. */
export const NoteField = { Note: 0 } as const;

export const RouteField = {
  SrcTrackId: 0,
  DstTrackId: 1,
  GainDb: 2,
  PreFader: 3,
  Mute: 4,
  Deleted: 5,
} as const;

export const MarkerField = {
  Tick: 0,
  Name: 1,
  ColorRgb: 2,
  Deleted: 3,
} as const;

export const GrooveField = {
  Name: 0,
  BaseTicks: 1,
  Steps: 2,
  QuantizeBp: 3,
  TimingBp: 4,
  RandomBp: 5,
  VelocityBp: 6,
  Deleted: 7,
} as const;

// ─── CRDT Wire Types (matches `workers/sync-server/src/protocol.ts`) ──────────

export interface CellKeyDto {
  table: TableId;
  entity_id: EntityId;
  field_id: number;
}

export interface HlcDto {
  wall_ms: number;
  counter: number;
  actor_id: ActorId;
}

export type TimelinePosDto =
  | { type: "ticks"; value: number }
  | { type: "samples"; value: number };

export type AutomationTargetDto =
  | { type: "track_gain"; value: EntityId }
  | { type: "track_pan"; value: EntityId }
  | { type: "plugin_param"; value: { plugin_id: EntityId; param_id: number } }
  | { type: "route_gain"; value: EntityId };

/** Ticks count from the start of the clip's content; `offset_ticks` of the clip hides the first ones. */
export interface NoteValueDto {
  clip_id: EntityId;
  start_tick: number;
  length_ticks: number;
  pitch: number;
  velocity: number;
  deleted: boolean;
}

/** One grid position of a groove. */
export interface GrooveStepDto {
  tick_offset: number;
  velocity_delta: number;
}

/** The groove of a MIDI track: the song's default, straight, or one from the pool. */
export type GrooveModeDto = { type: "inherit" } | { type: "none" } | { type: "custom"; value: EntityId };

export type CellValueDto =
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
  | { type: "timeline_pos"; value: TimelinePosDto }
  | { type: "automation_target"; value: AutomationTargetDto }
  | { type: "enum_tag"; value: number }
  | { type: "str"; value: string }
  | { type: "note"; value: NoteValueDto }
  | { type: "i32"; value: number }
  | { type: "groove_steps"; value: GrooveStepDto[] }
  | { type: "groove_mode"; value: GrooveModeDto };

export interface CellEntryDto {
  key: CellKeyDto;
  value: CellValueDto;
  hlc: HlcDto;
}

export type CellWriteDto = [CellKeyDto, CellValueDto];

export interface AudioAssetDto {
  hash: AssetHash;
  sample_rate_hz: number;
  channels: number;
  total_samples: number;
  chunk_hashes: AssetHash[];
  peaks_hash: AssetHash;
  codec: AudioCodec;
}

export interface ChangeBatchDto {
  batch_id: EntityId;
  /** Shared by the batches of one edit that was too big for a single one (PRD 0017 §3.4). */
  group_id?: EntityId;
  hlc: HlcDto;
  label: string;
  assets: AudioAssetDto[];
  writes: CellWriteDto[];
}

export interface DeltaDto {
  from_seq: number;
  to_seq: number;
  has_more: boolean;
  assets: AudioAssetDto[];
  cells: CellEntryDto[];
}

export interface BatchAckDto {
  batch_id: EntityId;
  server_seq: number;
  applied_count: number;
  superseded_cells: CellEntryDto[];
  skipped_conflicts: number;
  /** Left out by servers from before PRD 0017 §3.6. */
  warnings?: { code: string; path: string; message: string }[];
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

export interface SyncErrorBodyDto {
  code: SyncErrorCode;
  message: string;
  server_now_ms: number | null;
  min_hlc: HlcDto | null;
}

export interface PeerInfoDto {
  actor_id: ActorId;
  actor_kind: ActorKind;
  display_name: string;
  role: Role;
}

export type CursorSurface = "timeline" | "piano_roll";
export type PresenceDockTab = "mixer" | "fx" | "notes";

export interface CursorPosDto {
  track_id: EntityId | null;
  sample: number;
  surface?: CursorSurface;
  pitch?: number;
}

export interface PresenceLoopDto {
  enabled: boolean;
  start_sample: number;
  end_sample: number;
}

export interface PresenceViewportDto {
  scroll_sample: number;
  px_per_tick: number;
}

export interface PresenceDto {
  playhead_sample: number;
  is_playing: boolean;
  is_recording: boolean;
  armed_track_id: EntityId | null;
  recording_range: [number, number] | null;
  cursor: CursorPosDto | null;
  loop?: PresenceLoopDto | null;
  selected_track_id?: EntityId | null;
  dock_tab?: PresenceDockTab | null;
  focused_plugin_id?: EntityId | null;
  viewport?: PresenceViewportDto | null;
  following_actor_id?: ActorId | null;
}

export interface PeerStateDto extends PeerInfoDto {
  presence?: PresenceDto;
}

export interface WelcomeDto {
  server_now_ms: number;
  head_seq: number;
  assigned_actor_id: ActorId;
  peers: PeerInfoDto[];
  build_id?: string;
  catalog_hash?: string | null;
}

export interface HistoryEntryDto {
  server_seq: number;
  batch_id: EntityId;
  actor_id: ActorId;
  requested_by_actor_id: ActorId;
  actor_kind: ActorKind;
  label: string;
  applied_count: number;
  created_at_ms: number;
  /** Only on a group of batches, which is one entry and is reverted as a whole. */
  group_id?: EntityId;
  batch_count?: number;
}

export interface AgentTokenSummaryDto {
  token_id: EntityId;
  label: string;
  role: Role;
  created_at_ms: number;
  revoked_at_ms: number | null;
}

// ─── PreviewTarget (ADR 0007 §2.5 App Shape + Wire Shape Helpers) ─────────────

export type PreviewTarget =
  | { kind: "track_gain"; trackId: EntityId }
  | { kind: "track_pan"; trackId: EntityId }
  | { kind: "route_gain"; routeId: EntityId }
  | { kind: "plugin_param"; pluginId: EntityId; paramId: number };

export interface LivePreviewDto {
  target: PreviewTarget;
  value: number;
}

export type WirePreviewTargetDto =
  | { type: "track_gain"; value: { track_id: EntityId } }
  | { type: "track_pan"; value: { track_id: EntityId } }
  | { type: "route_gain"; value: { route_id: EntityId } }
  | { type: "plugin_param"; value: { plugin_id: EntityId; param_id: number } };

export interface WireLivePreviewDto {
  target: WirePreviewTargetDto;
  value: number;
}

export function previewTargetToWire(target: PreviewTarget): WirePreviewTargetDto {
  switch (target.kind) {
    case "track_gain":
      return { type: "track_gain", value: { track_id: target.trackId } };
    case "track_pan":
      return { type: "track_pan", value: { track_id: target.trackId } };
    case "route_gain":
      return { type: "route_gain", value: { route_id: target.routeId } };
    case "plugin_param":
      return {
        type: "plugin_param",
        value: { plugin_id: target.pluginId, param_id: target.paramId },
      };
  }
}

export function previewTargetFromWire(wire: WirePreviewTargetDto): PreviewTarget {
  switch (wire.type) {
    case "track_gain":
      return { kind: "track_gain", trackId: wire.value.track_id };
    case "track_pan":
      return { kind: "track_pan", trackId: wire.value.track_id };
    case "route_gain":
      return { kind: "route_gain", routeId: wire.value.route_id };
    case "plugin_param":
      return {
        kind: "plugin_param",
        pluginId: wire.value.plugin_id,
        paramId: wire.value.param_id,
      };
  }
}

export function previewTargetKey(target: PreviewTarget): string {
  switch (target.kind) {
    case "track_gain":
      return `track_gain:${target.trackId}`;
    case "track_pan":
      return `track_pan:${target.trackId}`;
    case "route_gain":
      return `route_gain:${target.routeId}`;
    case "plugin_param":
      return `plugin_param:${target.pluginId}:${target.paramId}`;
  }
}

export type ServerMessageDto =
  | { type: "welcome"; value: WelcomeDto }
  | { type: "delta"; value: DeltaDto }
  | { type: "batch_ack"; value: BatchAckDto }
  | { type: "error"; value: SyncErrorBodyDto }
  | { type: "presence"; value: PresenceDto & { actor_id: ActorId } }
  | { type: "live_preview"; value: WireLivePreviewDto & { actor_id: ActorId } };

export type ClientMessageDto =
  | { type: "hello"; value: { protocol_version: number; since_seq: number } }
  | { type: "sync_pull"; value: { since_seq: number } }
  | { type: "apply_batch"; value: { batch: ChangeBatchDto } }
  | {
      type: "revert_batch";
      value: { target_batch_id: EntityId; new_batch_id: EntityId; label: string | null };
    }
  | { type: "presence"; value: PresenceDto }
  | { type: "live_preview"; value: WireLivePreviewDto };

// ─── Built-In Plugin Descriptors (mirrors `builtin_plugins_v1.json`) ──────────

export type PluginCategory = "eq" | "dynamics" | "delay" | "reverb" | "instrument" | "midi_effect" | "utility";
export type ParamUnit = "db" | "hz" | "ms" | "percent" | "ratio" | "linear" | "bool" | "enum";

export interface ParamDescriptorDto {
  readonly param_id: number;
  readonly key: string;
  readonly name: string;
  readonly unit: ParamUnit;
  readonly min: number;
  readonly max: number;
  readonly default: number;
  readonly step: number | null;
  /** The choices of an `enum`, by value. */
  readonly enum_labels?: readonly string[];
}

export interface PluginDescriptorDto {
  readonly uri: string;
  readonly name: string;
  readonly category: PluginCategory;
  readonly latency_samples: number;
  readonly params: readonly ParamDescriptorDto[];
}

// ─── Materialized SongState DTO (ADR 0001 §2.3) ──────────────────────────────

export interface SongMetaDto {
  title: string;
  sample_rate_hz: number;
  ppq: number;
  time_sig_num: number;
  time_sig_den: number;
  master_track_id: EntityId;
  /** Groove of the MIDI tracks that inherit. */
  default_groove_id: EntityId | null;
  /** Scales the timing, random and velocity of all grooves. */
  groove_amount_bp: number;
}

export interface TempoEventDto {
  id: EntityId;
  tick: number;
  bpm_milli: number;
  /** How the tempo moves to the next event. */
  curve: AutomationCurve;
  deleted: boolean;
}

export interface TrackDto {
  id: EntityId;
  name: string;
  kind: TrackKind;
  rank: string;
  color_rgb: number;
  gain_db: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  output_track_id: EntityId | null;
  deleted: boolean;
  groove_mode: GrooveModeDto;
}

export interface AudioClipDto {
  id: EntityId;
  track_id: EntityId;
  name: string;
  start: TimelinePosDto;
  mute: boolean;
  kind: "audio";
  asset_hash: AssetHash;
  asset_offset_samples: number;
  length_samples: number;
  gain_db: number;
  fade_in_samples: number;
  fade_out_samples: number;
  deleted: boolean;
}

export interface MidiClipDto {
  id: EntityId;
  track_id: EntityId;
  name: string;
  start: TimelinePosDto;
  mute: boolean;
  kind: "midi";
  length_ticks: number;
  offset_ticks: number;
  deleted: boolean;
}

export type ClipDto = AudioClipDto | MidiClipDto;

export interface NoteDto {
  id: EntityId;
  clip_id: EntityId;
  start_tick: number;
  length_ticks: number;
  pitch: number;
  velocity: number;
  deleted: boolean;
}

export interface PluginInstanceDto {
  id: EntityId;
  track_id: EntityId;
  slot_rank: string;
  plugin_uri: string;
  bypass: boolean;
  deleted: boolean;
  /** Track that drives the detector of a compressor or gate. `null` is the plugin's own input. */
  sidechain_track_id: EntityId | null;
  sidechain_pre_fader: boolean;
}

export interface AutomationPointDto {
  id: EntityId;
  target: AutomationTargetDto;
  tick: number;
  value: number;
  curve: AutomationCurve;
  deleted: boolean;
}

export interface RouteDto {
  id: EntityId;
  src_track_id: EntityId;
  dst_track_id: EntityId;
  gain_db: number;
  pre_fader: boolean;
  mute: boolean;
  deleted: boolean;
}

export interface MarkerDto {
  id: EntityId;
  tick: number;
  name: string;
  color_rgb: number;
  deleted: boolean;
}

/** Repeating timing and velocity feel in the song's groove pool (PRD 0020 §2.4). */
export interface GrooveDto {
  id: EntityId;
  name: string;
  base_ticks: number;
  steps: GrooveStepDto[];
  quantize_bp: number;
  timing_bp: number;
  random_bp: number;
  velocity_bp: number;
  deleted: boolean;
}

/** Groove settings that are heard before the song has them, while a slider is held. */
export interface GroovePreviewDto {
  amount_bp?: number;
  /** In place of the groove with its id. */
  groove?: GrooveDto;
}

export interface SongStateDto {
  meta: SongMetaDto;
  tempo_events: Record<EntityId, TempoEventDto>;
  tracks: Record<EntityId, TrackDto>;
  audio_assets: Record<AssetHash, AudioAssetDto>;
  clips: Record<EntityId, ClipDto>;
  plugins: Record<EntityId, PluginInstanceDto>;
  /** Keyed as `${pluginId}:${paramId}` */
  plugin_params: Record<string, number>;
  /** The user's samples on drum pads, keyed as `${pluginId}:${pad}` */
  pad_samples: Record<string, AssetHash>;
  automation_points: Record<EntityId, AutomationPointDto>;
  routes: Record<EntityId, RouteDto>;
  notes: Record<EntityId, NoteDto>;
  markers: Record<EntityId, MarkerDto>;
  grooves: Record<EntityId, GrooveDto>;
}

export function pluginParamKey(pluginId: EntityId, paramId: number): string {
  return `${pluginId}:${paramId}`;
}

// ─── Audio Quantize (PRD 0014 §2.3) ──────────────────────────────────────────

/** Transients of a clip, as sample offsets from where it starts to play. */
export interface ClipOnsets {
  offsets: number[];
  /** First sample at -60 dBFS or more; `null` in silence. */
  firstAudibleSample: number | null;
}

/** A clip's audio being read, or read already. */
export interface OnsetAnalysis {
  /** Waits until the clip has been read; after that it is quick. `threshold` is 0.01 to 0.99. */
  onsets(threshold: number): Promise<ClipOnsets>;
  /** Stops reading and frees the memory. */
  close(): void;
}

/** The settings of `daw quantize --mode slice`, with percentages in basis points. */
export interface AudioQuantizeRequest {
  clip_id: EntityId;
  onset_offsets_samples: number[];
  first_audible_sample: number | null;
  grid_ticks: number;
  swing_bp: number;
  strength_bp: number;
  crossfade_ms: number;
}

export interface QuantizedSlice {
  name: string;
  /** Where the slice starts in the original clip. */
  source_offset_samples: number;
  start_tick: number;
  asset_offset_samples: number;
  length_samples: number;
  fade_in_samples: number;
  fade_out_samples: number;
}

export type AudioQuantizePlan =
  | { status: "ready"; slices: QuantizedSlice[] }
  | { status: "too_many_slices"; slice_count: number }
  | { status: "no_onsets" };

// ─── MIDI files ──────────────────────────────────────────────────────────────

/** Mirrors `daw_midi::ImportRequest`. */
export interface MidiImportRequest {
  /** Gets the notes, if it is an instrument track and the file has only one track with notes. */
  track_id: EntityId | null;
  at_tick: number;
  /** Without its extension. */
  file_name: string;
  /** Takes the file's tempo and time signature, if the song has no clips. */
  take_tempo: boolean;
}

export type MidiInstrument = "synth" | "piano" | "drums";

export interface MidiImportPart {
  /** `null` for a new track with `instrument`. */
  track_id: EntityId | null;
  instrument: MidiInstrument;
  name: string;
  start_tick: number;
  length_ticks: number;
  notes: { start_tick: number; length_ticks: number; pitch: number; velocity: number }[];
}

export interface MidiImportPlan {
  /** Tick and tempo of every change, in place of those of the song. */
  tempos: [tick: number, bpmMilli: number][] | null;
  time_signature: [num: number, den: number] | null;
  parts: MidiImportPart[];
  note_count: number;
  skipped_controllers: boolean;
  /** Notes for drums that the drum machine does not have. */
  notes_without_pad: number;
}

/** Mirrors `daw_midi::ExportScope`. */
export type MidiExportScope = { type: "song" } | { type: "track" | "clip"; value: EntityId };

// ─── Graph Diagnostics ───────────────────────────────────────────────────────

export type CompileDiagnosticKind =
  | "CycleSuppressed"
  | "DspPoolExhausted"
  | "PdcPoolExhausted"
  | "UnavailablePlugin"
  | "InvalidRouteTarget"
  | "ClipOutOfAssetBounds"
  | "ClipPastSongEnd"
  | "FadeClamped"
  | "UnusedInstrument"
  | "UnusedMidiEffect"
  | "MissingInstrument"
  | "InvalidPadSample"
  | "LimitExceeded";

export interface CompileDiagnosticDto {
  kind: CompileDiagnosticKind;
  entityId?: EntityId;
  message: string;
}

// ─── Audio Engine Commands, Telemetry & Recording Events (ADR 0003 & 0007) ────

export type AudioCommand =
  | { kind: "play" }
  | { kind: "stop" }
  | { kind: "seek"; sample: number }
  | { kind: "set_loop"; enabled: boolean; startSample: number; endSample: number }
  | { kind: "set_metronome"; enabled: boolean; gain: number }
  | {
      kind: "arm_track";
      trackId: EntityId | null;
      inputMode: InputChannelMode;
      monitorEnabled: boolean;
      lowLatencyMode: boolean;
    }
  | {
      kind: "start_record";
      punchInSample: number;
      countInSamples: number;
      autoPunchOutSample: number;
      /** `-1` when this device pair is uncalibrated: the engine uses its own latency estimate. */
      rtlSamples: number;
    }
  /** Like `start_record`, but nothing is captured: the notes are timed on the main thread. */
  | { kind: "start_note_record"; punchInSample: number; countInSamples: number }
  | { kind: "stop_record" }
  /** Plays a note on a track's instrument, also while stopped. Velocity 0 releases it. */
  | { kind: "live_note"; trackId: EntityId; pitch: number; velocity: number }
  | { kind: "release_live_notes" }
  | { kind: "run_loopback_chirp" }
  | { kind: "set_track_gain"; trackId: EntityId; gainDb: number }
  | { kind: "set_track_pan"; trackId: EntityId; pan: number }
  | { kind: "set_route_gain"; routeId: EntityId; gainDb: number }
  | { kind: "set_plugin_param"; pluginId: EntityId; paramId: number; value: number }
  | { kind: "set_clip_gain"; clipId: EntityId; gainDb: number }
  | { kind: "clear_clip_gain_override"; clipId: EntityId }
  | { kind: "clear_param_override"; target: PreviewTarget }
  | { kind: "set_analysis_tap"; pluginId: EntityId | null; capturePre: boolean };

/** Lock-free reader for the single active plugin analysis tap (PRD 0022). */
export interface SpectrumTapReader {
  /** Sample rate in Hz of the audio engine (48_000 canonically). */
  readonly sampleRateHz: number;
  /** Monotonic counter of frames written; changes whenever a new quantum is captured. */
  writePos(): number;
  /** Incremented whenever the tapped plugin changes or clears. */
  epoch(): number;
  /** True when the last captured quantum included pre-FX audio. */
  hasPre(): boolean;
  /**
   * Copies the newest `out.length` mono-summed `(L + R) * 0.5` samples for `stage`
   * into `out` with zero heap allocations. Returns the count of valid frames copied.
   */
  readMono(stage: "pre" | "post", out: Float32Array): number;
  /**
   * Copies the newest `outL.length` stereo samples for `stage` into `outL`/`outR`
   * with zero heap allocations. Returns the count of valid frames copied.
   */
  readStereo(stage: "pre" | "post", outL: Float32Array, outR: Float32Array): number;
}

export interface TelemetryView {
  transportSample: number; // i32
  playbackClock: number; // i32
  isPlaying: boolean;
  captureState: 0 | 1 | 2 | 3; // Idle | CountIn | Recording | TailDrain
  quantumUsMax: number; // -1 when the worklet scope has no performance.now()
  activeGraphSeq: number; // matches GraphTransferSAB write_seq once swapped
  xrunCount: number;
  nanGuardFaults: number;
  captureOverrunCount: number;
  inputPeaksFixed: Int32Array; // length 2 (L, R raw pre-record input peaks; atomic exchange->0)
  trackPeaksFixed: Int32Array; // length 128 (64 × 2 compiled slot peaks; atomic exchange->0)
}

export function createTelemetryView(): TelemetryView {
  return {
    transportSample: 0,
    playbackClock: 0,
    isPlaying: false,
    captureState: 0,
    quantumUsMax: 0,
    activeGraphSeq: 0,
    xrunCount: 0,
    nanGuardFaults: 0,
    captureOverrunCount: 0,
    inputPeaksFixed: new Int32Array(2),
    trackPeaksFixed: new Int32Array(128),
  };
}

/** Recordings of a sample pack in use that are ready to play. */
export interface PackProgress {
  /** Index in `ALL_PACKS`. */
  pack: number;
  loaded: number;
  total: number;
}

export interface LivePeaksPacket {
  sessionId: number;
  startSample: number;
  samplesPerBin: 256;
  channels: 1 | 2;
  bins: Int16Array; // interleaved [min, max] per bin per channel
}

/** Passes reported per take, the latest ones. More than one `ChangeBatch` can hold as clips. */
export const MAX_LOOP_PASSES = 128;

/** A stretch of an asset, and where it goes in the song. */
export interface TakePlacement {
  clipStartSample: number;
  assetOffsetSamples: number;
  lengthSamples: number;
}

export type RecordingFinalizedEvent =
  | {
      status: "ready";
      asset: AudioAssetDto;
      trackId: EntityId;
      clipStartSample: number;
      assetOffsetSamples: number;
      lengthSamples: number;
      overrunCount: number;
      /**
       * Every pass of a loop recording, oldest first, at most `MAX_LOOP_PASSES`; the placement
       * above is the last one. Absent when the take went through the loop at most once.
       */
      passes?: TakePlacement[];
      /** Earlier passes that `passes` leaves out. Their audio is in the asset. */
      droppedPasses?: number;
    }
  | { status: "discarded"; reason: "empty_take" | "aborted" }
  | { status: "error"; message: string };
