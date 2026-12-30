/**
 * `BatchValidator`: untrusted JSON in, canonical `ChangeBatch` out (ADR 0002 §2.1–2.3).
 *
 * Pure: no storage, clock or network access, so a WASM build of `daw-crdt` can implement
 * the same interface later. Cross-cell conflicts belong to `daw-graph::compile_into`.
 */
import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex, hexToBytes, parseHash, parseUuid, utf8, utf8Length } from "./bytes";
import { ClipField, OPTIONAL_FIELDS, REQUIRED_CLIP_FIELDS, SongMetaField, TABLE_FIELDS, TrackField } from "./fields";
import * as L from "./limits";
import {
  AUDIO_CODEC_TAGS,
  NIL_ENTITY_ID,
  ProtocolError,
  TableId,
  TrackKind,
  compareStamp,
  type ActorId,
  type AudioAsset,
  type AudioCodec,
  type AutomationTarget,
  type CellKey,
  type CellValue,
  type CellWrite,
  type ChangeBatch,
  type EntityId,
  type GrooveMode,
  type GrooveStep,
  type Hlc,
  type HlcStamp,
  type LivePreview,
  type Note,
  type Presence,
  type PreviewTarget,
  type TimelinePos,
} from "./protocol";

export interface BatchContext {
  master_track_id: EntityId;
  /** Enables the entity-creation completeness check when provided. */
  entity_exists?: (table: TableId, entityId: EntityId) => boolean;
}

export interface ClockContext {
  actor_id: ActorId;
  last_hlc: HlcStamp;
  server_now_ms: number;
}

export interface BatchValidator {
  /** Checks raw JSON text, including its size. Throws `ProtocolError`. */
  validateJson(json: string, ctx: BatchContext): ChangeBatch;
  /** Same as `validateJson` for an already parsed value. Throws `ProtocolError`. */
  validateValue(value: unknown, ctx: BatchContext): ChangeBatch;
  /** Actor binding, drift and per-actor monotonicity. Throws `ProtocolError`. */
  validateClock(hlc: Hlc, ctx: ClockContext): void;
}

function invalid(message: string): never {
  throw new ProtocolError("invalid_batch", message);
}

export function asObject(raw: unknown, path: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) invalid(`${path} must be an object`);
  return raw as Record<string, unknown>;
}

function asArray(raw: unknown, path: string): unknown[] {
  if (!Array.isArray(raw)) invalid(`${path} must be an array`);
  return raw;
}

/** Unsigned integer within `0..=max` (never above `Number.MAX_SAFE_INTEGER`). */
export function asUint(raw: unknown, max: number, path: string): number {
  if (!Number.isSafeInteger(raw) || Object.is(raw, -0) || (raw as number) < 0 || (raw as number) > max) {
    invalid(`${path} must be an integer in 0..=${max}`);
  }
  return raw as number;
}

function asInt(raw: unknown, path: string): number {
  if (!Number.isSafeInteger(raw)) invalid(`${path} must be a safe integer`);
  return (raw as number) + 0;
}

function asBool(raw: unknown, path: string): boolean {
  if (typeof raw !== "boolean") invalid(`${path} must be a boolean`);
  return raw;
}

export function asId(raw: unknown, path: string): EntityId {
  return parseUuid(raw) ?? invalid(`${path} must be a UUID`);
}

function asHash(raw: unknown, path: string): string {
  return parseHash(raw) ?? invalid(`${path} must be 64 hex characters`);
}

export function asText(raw: unknown, maxBytes: number, path: string): string {
  if (typeof raw !== "string") invalid(`${path} must be a string`);
  // Lone surrogates are valid JS strings but not valid UTF-8, so Rust peers reject them.
  if (!raw.isWellFormed()) invalid(`${path} must be well-formed Unicode`);
  if (raw.includes("\0")) invalid(`${path} must not contain NUL`);
  if (utf8Length(raw) > maxBytes) invalid(`${path} exceeds ${maxBytes} bytes`);
  return raw;
}

/** Rounds to `f32`, rejects non-finite results and maps `-0.0` to `0.0`. */
export function asFiniteF32(raw: unknown, path: string): number {
  const value = typeof raw === "number" ? Math.fround(raw) : NaN;
  if (!Number.isFinite(value)) invalid(`${path} must be a finite f32`);
  return value === 0 ? 0 : value;
}

function asRank(raw: unknown, path: string): string {
  const rank = asText(raw, L.MAX_RANK_BYTES, path);
  if (!/^[0-9A-Za-z]*[1-9A-Za-z]$/.test(rank)) invalid(`${path} must be base-62 without a trailing '0'`);
  return rank;
}

function parseTimelinePos(raw: unknown, path: string): TimelinePos {
  const { type, value } = asObject(raw, path);
  switch (type) {
    case "ticks":
      return { type, value: asUint(value, L.MAX_SONG_TICKS, path) };
    case "samples":
      return { type, value: asUint(value, L.MAX_SONG_SAMPLES, path) };
    default:
      return invalid(`${path} has an unknown type`);
  }
}

function parsePluginParamRef(raw: unknown, path: string): { plugin_id: EntityId; param_id: number } {
  const ref = asObject(raw, path);
  return {
    plugin_id: asId(ref.plugin_id, `${path}.plugin_id`),
    param_id: asUint(ref.param_id, L.MAX_U32, `${path}.param_id`),
  };
}

function parseAutomationTarget(raw: unknown, path: string): AutomationTarget {
  const { type, value } = asObject(raw, path);
  switch (type) {
    case "track_gain":
    case "track_pan":
    case "route_gain":
      return { type, value: asId(value, path) };
    case "plugin_param":
      return { type, value: parsePluginParamRef(value, path) };
    default:
      return invalid(`${path} has an unknown type`);
  }
}

function parseNote(raw: unknown, path: string): Note {
  const note = asObject(raw, path);
  return {
    clip_id: asId(note.clip_id, `${path}.clip_id`),
    start_tick: asUint(note.start_tick, L.MAX_U32, `${path}.start_tick`),
    length_ticks: asUint(note.length_ticks, L.MAX_U32, `${path}.length_ticks`),
    pitch: asUint(note.pitch, L.MAX_U8, `${path}.pitch`),
    velocity: asUint(note.velocity, L.MAX_U8, `${path}.velocity`),
    deleted: asBool(note.deleted, `${path}.deleted`),
  };
}

function parseGrooveSteps(raw: unknown, path: string): GrooveStep[] {
  const steps = asArray(raw, path);
  if (steps.length > L.MAX_GROOVE_STEPS) invalid(`${path} has more than ${L.MAX_GROOVE_STEPS} steps`);
  return steps.map((step) => {
    const { tick_offset, velocity_delta } = asObject(step, path);
    return { tick_offset: asInt(tick_offset, path), velocity_delta: asInt(velocity_delta, path) };
  });
}

function parseGrooveMode(raw: unknown, path: string): GrooveMode {
  const { type, value } = asObject(raw, path);
  switch (type) {
    case "inherit":
    case "none":
      return { type };
    case "custom":
      return { type, value: asId(value, path) };
    default:
      return invalid(`${path} has an unknown type`);
  }
}

function parseCellValue(raw: unknown, path: string): CellValue {
  const { type, value } = asObject(raw, path);
  switch (type) {
    case "unset":
      if (value !== undefined && value !== null) invalid(`${path} must not carry a value`);
      return { type };
    case "bool":
      return { type, value: asBool(value, path) };
    case "u8":
    case "enum_tag":
      return { type, value: asUint(value, L.MAX_U8, path) };
    case "u32":
      return { type, value: asUint(value, L.MAX_U32, path) };
    case "u64":
      return { type, value: asUint(value, Number.MAX_SAFE_INTEGER, path) };
    case "finite_f32":
      return { type, value: asFiniteF32(value, path) };
    case "entity_id":
      return { type, value: asId(value, path) };
    case "opt_entity_id":
      return { type, value: value === null ? null : asId(value, path) };
    case "asset_hash":
      return { type, value: asHash(value, path) };
    case "rank":
      return { type, value: asRank(value, path) };
    case "timeline_pos":
      return { type, value: parseTimelinePos(value, path) };
    case "automation_target":
      return { type, value: parseAutomationTarget(value, path) };
    case "str":
      return { type, value: asText(value, L.MAX_STRING_BYTES, path) };
    case "note":
      return { type, value: parseNote(value, path) };
    case "i32":
      return { type, value: asInt(value, path) };
    case "groove_steps":
      return { type, value: parseGrooveSteps(value, path) };
    case "groove_mode":
      return { type, value: parseGrooveMode(value, path) };
    default:
      return invalid(`${path} has an unknown type`);
  }
}

function parseCellKey(raw: unknown, path: string): CellKey {
  const key = asObject(raw, path);
  const table = asUint(key.table, TableId.Groove, `${path}.table`) as TableId;
  if (!Object.hasOwn(TABLE_FIELDS, table)) invalid(`${path}.table is unknown`);
  const entityId = asId(key.entity_id, `${path}.entity_id`);
  if ((table === TableId.SongMeta) !== (entityId === NIL_ENTITY_ID)) {
    invalid(`${path}.entity_id must be NIL for SongMeta and only for SongMeta`);
  }
  return { table, entity_id: entityId, field_id: asUint(key.field_id, L.MAX_U32, `${path}.field_id`) };
}

function checkFieldValue(key: CellKey, value: CellValue, path: string): void {
  const fields = TABLE_FIELDS[key.table];
  if (key.table === TableId.PadSample) {
    if (key.field_id >= L.DRUM_PAD_COUNT) invalid(`${path} has an unknown field_id`);
    if (value.type !== "asset_hash" && value.type !== "unset") invalid(`${path} must be asset_hash or unset`);
    return;
  }
  if (fields === null) {
    if (value.type !== "finite_f32" && value.type !== "unset") invalid(`${path} must be finite_f32 or unset`);
    return;
  }
  const spec = fields[key.field_id];
  if (!spec) return invalid(`${path} has an unknown field_id`);
  if (value.type !== spec.type) invalid(`${path} must be of type ${spec.type}`);
  if (!spec.isValid(value)) invalid(`${path} is out of range`);
}

const IMMUTABLE_META_FIELDS: ReadonlySet<number> = new Set([
  SongMetaField.SampleRateHz,
  SongMetaField.Ppq,
  SongMetaField.MasterTrackId,
]);
const IMMUTABLE_MASTER_FIELDS: ReadonlySet<number> = new Set([
  TrackField.Kind,
  TrackField.Deleted,
  TrackField.OutputTrackId,
]);

function checkImmutable(key: CellKey, value: CellValue, masterTrackId: EntityId, path: string): void {
  if (key.table === TableId.SongMeta && IMMUTABLE_META_FIELDS.has(key.field_id)) {
    invalid(`${path} modifies an immutable SongMeta field`);
  }
  if (key.table !== TableId.Track) return;
  if (key.entity_id === masterTrackId) {
    if (IMMUTABLE_MASTER_FIELDS.has(key.field_id)) invalid(`${path} modifies an immutable Master field`);
  } else if (key.field_id === TrackField.Kind && value.type === "enum_tag" && value.value === TrackKind.Master) {
    invalid(`${path} creates a second Master track`);
  }
}

export function cellKeyString(key: CellKey): string {
  return `${key.table}/${key.entity_id}/${key.field_id}`;
}

/** Whether `written` has every field that a new entity needs. */
function isComplete(table: TableId, written: ReadonlyMap<number, CellValue>): boolean {
  const optional = OPTIONAL_FIELDS[table];
  if (optional) {
    const required = [...written.keys()].filter((field) => !optional.has(field));
    return required.length >= TABLE_FIELDS[table]!.length - optional.size;
  }
  // Keys are unique and known, so an equal count means every field is present.
  if (table !== TableId.Clip) return written.size >= (TABLE_FIELDS[table]?.length ?? 0);
  const kind = written.get(ClipField.KindTag);
  const required = kind?.type === "enum_tag" ? REQUIRED_CLIP_FIELDS[kind.value] : undefined;
  return required !== undefined && [...required].every((field) => written.has(field));
}

function parseWrites(raw: unknown, ctx: BatchContext): CellWrite[] {
  const rows = asArray(raw, "writes");
  if (rows.length > L.MAX_WRITES_PER_BATCH) {
    throw new ProtocolError("limit_exceeded", `writes exceeds ${L.MAX_WRITES_PER_BATCH} entries`);
  }
  const seen = new Set<string>();
  const entities = new Map<string, { table: TableId; entityId: EntityId; written: Map<number, CellValue> }>();
  const writes = rows.map((row, i): CellWrite => {
    const path = `writes[${i}]`;
    const pair = asArray(row, path);
    if (pair.length !== 2) invalid(`${path} must be a [key, value] pair`);
    const key = parseCellKey(pair[0], path);
    const value = parseCellValue(pair[1], path);
    checkFieldValue(key, value, path);
    checkImmutable(key, value, ctx.master_track_id, path);
    const id = cellKeyString(key);
    if (seen.has(id)) invalid(`${path} duplicates an earlier CellKey`);
    seen.add(id);
    const entity = `${key.table}/${key.entity_id}`;
    const known = entities.get(entity);
    if (known) known.written.set(key.field_id, value);
    else entities.set(entity, { table: key.table, entityId: key.entity_id, written: new Map([[key.field_id, value]]) });
    return [key, value];
  });
  for (const { table, entityId, written } of entities.values()) {
    if (!isComplete(table, written) && ctx.entity_exists?.(table, entityId) === false) {
      invalid(`new entity ${entityId} is missing required fields`);
    }
  }
  return writes;
}

/** Canonical `AssetHash` (ADR 0002 §2.1). `peaks_hash` is deliberately not covered. */
export function computeAssetHash(asset: Omit<AudioAsset, "hash" | "peaks_hash">): string {
  const domain = utf8("daw-asset-v1");
  const preimage = new Uint8Array(domain.length + 4 + 1 + 8 + 1 + 4 + asset.chunk_hashes.length * 32);
  const view = new DataView(preimage.buffer);
  preimage.set(domain);
  let at = domain.length;
  view.setUint32(at, asset.sample_rate_hz, true);
  view.setUint8((at += 4), asset.channels);
  view.setBigUint64((at += 1), BigInt(asset.total_samples), true);
  view.setUint8((at += 8), AUDIO_CODEC_TAGS[asset.codec]);
  view.setUint32((at += 1), asset.chunk_hashes.length, true);
  at += 4;
  for (const hash of asset.chunk_hashes) {
    preimage.set(hexToBytes(hash), at);
    at += 32;
  }
  return bytesToHex(blake3(preimage));
}

function parseAsset(raw: unknown, path: string): AudioAsset {
  const fields = asObject(raw, path);
  const codec = fields.codec;
  if (typeof codec !== "string" || !Object.hasOwn(AUDIO_CODEC_TAGS, codec)) invalid(`${path}.codec is unknown`);
  const chunks = asArray(fields.chunk_hashes, `${path}.chunk_hashes`);
  const totalSamples = asUint(fields.total_samples, L.MAX_ASSET_SAMPLES, `${path}.total_samples`);
  if (totalSamples === 0) invalid(`${path}.total_samples must be at least 1`);
  // Bounded by total_samples, hence by MAX_CHUNKS_PER_ASSET.
  if (chunks.length !== Math.ceil(totalSamples / L.ASSET_CHUNK_SAMPLES)) {
    invalid(`${path}.chunk_hashes length does not match total_samples`);
  }
  const asset: AudioAsset = {
    hash: asHash(fields.hash, `${path}.hash`),
    sample_rate_hz: asUint(fields.sample_rate_hz, L.MAX_U32, `${path}.sample_rate_hz`),
    channels: asUint(fields.channels, L.MAX_U8, `${path}.channels`),
    total_samples: totalSamples,
    chunk_hashes: chunks.map((hash) => asHash(hash, `${path}.chunk_hashes`)),
    peaks_hash: asHash(fields.peaks_hash, `${path}.peaks_hash`),
    codec: codec as AudioCodec,
  };
  if (asset.sample_rate_hz !== L.CANONICAL_SAMPLE_RATE_HZ) invalid(`${path}.sample_rate_hz must be 48000`);
  if (asset.channels !== 1 && asset.channels !== 2) invalid(`${path}.channels must be 1 or 2`);
  if (asset.hash !== computeAssetHash(asset)) invalid(`${path}.hash does not match its contents`);
  return asset;
}

/** Join-semilattice merge. Returns `null` when `incoming` adds nothing. */
export function mergeAsset(current: AudioAsset, incoming: AudioAsset): AudioAsset | null {
  // Both sides passed the preimage check, so equal hashes imply equal hashed fields.
  return incoming.peaks_hash > current.peaks_hash ? { ...current, peaks_hash: incoming.peaks_hash } : null;
}

function parseHlc(raw: unknown, path: string): Hlc {
  const hlc = asObject(raw, path);
  return {
    wall_ms: asUint(hlc.wall_ms, Number.MAX_SAFE_INTEGER, `${path}.wall_ms`),
    counter: asUint(hlc.counter, L.MAX_U16, `${path}.counter`),
    actor_id: asId(hlc.actor_id, `${path}.actor_id`),
  };
}

export class TsBatchValidator implements BatchValidator {
  validateJson(json: string, ctx: BatchContext): ChangeBatch {
    this.checkSize(json);
    let value: unknown;
    try {
      value = JSON.parse(json);
    } catch {
      throw new ProtocolError("invalid_batch", "malformed JSON", { status: 400 });
    }
    return this.parse(value, ctx);
  }

  validateValue(value: unknown, ctx: BatchContext): ChangeBatch {
    this.checkSize(JSON.stringify(value) ?? "");
    return this.parse(value, ctx);
  }

  validateClock(hlc: Hlc, ctx: ClockContext): void {
    if (hlc.actor_id !== ctx.actor_id) {
      throw new ProtocolError("forbidden", "hlc.actor_id does not match the authenticated actor");
    }
    const detail = {
      server_now_ms: ctx.server_now_ms,
      min_hlc: { ...ctx.last_hlc, actor_id: ctx.actor_id },
    };
    if (hlc.wall_ms > ctx.server_now_ms + L.MAX_CLOCK_DRIFT_MS) {
      throw new ProtocolError("clock_skew_exceeded", "hlc.wall_ms is too far in the future", detail);
    }
    if (compareStamp(hlc, ctx.last_hlc) <= 0) {
      throw new ProtocolError("clock_skew_exceeded", "hlc must advance past this actor's last batch", detail);
    }
  }

  private checkSize(json: string): void {
    if (utf8Length(json) > L.MAX_BATCH_JSON_BYTES) {
      throw new ProtocolError("frame_too_large", `batch exceeds ${L.MAX_BATCH_JSON_BYTES} bytes`);
    }
  }

  private parse(value: unknown, ctx: BatchContext): ChangeBatch {
    const batch = asObject(value, "batch");
    const assets = asArray(batch.assets, "assets");
    if (assets.length > L.MAX_ASSETS_PER_BATCH) {
      throw new ProtocolError("limit_exceeded", `assets exceeds ${L.MAX_ASSETS_PER_BATCH} entries`);
    }
    return {
      batch_id: asId(batch.batch_id, "batch_id"),
      ...(batch.group_id != null && { group_id: asId(batch.group_id, "group_id") }),
      hlc: parseHlc(batch.hlc, "hlc"),
      label: asText(batch.label, L.MAX_STRING_BYTES, "label"),
      writes: parseWrites(batch.writes, ctx),
      assets: assets.map((asset, i) => parseAsset(asset, `assets[${i}]`)),
    };
  }
}

export function parsePresence(raw: unknown): Presence {
  const p = asObject(raw, "presence");
  let recordingRange: [number, number] | null = null;
  if (p.recording_range != null) {
    const range = asArray(p.recording_range, "recording_range");
    if (range.length !== 2) invalid("recording_range must have two entries");
    recordingRange = [asInt(range[0], "recording_range[0]"), asInt(range[1], "recording_range[1]")];
  }
  let cursor: Presence["cursor"] = null;
  if (p.cursor != null) {
    const c = asObject(p.cursor, "cursor");
    cursor = {
      track_id: c.track_id == null ? null : asId(c.track_id, "cursor.track_id"),
      sample: asInt(c.sample, "cursor.sample"),
    };
    if (c.surface !== undefined) {
      if (c.surface !== "timeline" && c.surface !== "piano_roll") {
        invalid("cursor.surface must be timeline or piano_roll");
      }
      cursor.surface = c.surface;
    }
    if (c.pitch !== undefined) {
      cursor.pitch = asUint(c.pitch, L.MAX_MIDI_VALUE, "cursor.pitch");
    }
  }
  const presence: Presence = {
    playhead_sample: asInt(p.playhead_sample, "playhead_sample"),
    is_playing: asBool(p.is_playing, "is_playing"),
    is_recording: asBool(p.is_recording, "is_recording"),
    armed_track_id: p.armed_track_id == null ? null : asId(p.armed_track_id, "armed_track_id"),
    recording_range: recordingRange,
    cursor,
  };
  if (p.loop !== undefined) {
    if (p.loop === null) {
      presence.loop = null;
    } else {
      const l = asObject(p.loop, "loop");
      presence.loop = {
        enabled: asBool(l.enabled, "loop.enabled"),
        start_sample: asUint(l.start_sample, L.MAX_SONG_SAMPLES, "loop.start_sample"),
        end_sample: asUint(l.end_sample, L.MAX_SONG_SAMPLES, "loop.end_sample"),
      };
    }
  }
  if (p.selected_track_id !== undefined) {
    presence.selected_track_id =
      p.selected_track_id === null ? null : asId(p.selected_track_id, "selected_track_id");
  }
  if (p.dock_tab !== undefined) {
    if (p.dock_tab === null) {
      presence.dock_tab = null;
    } else if (p.dock_tab === "mixer" || p.dock_tab === "fx" || p.dock_tab === "notes") {
      presence.dock_tab = p.dock_tab;
    } else {
      invalid("dock_tab must be mixer, fx, or notes");
    }
  }
  if (p.focused_plugin_id !== undefined) {
    presence.focused_plugin_id =
      p.focused_plugin_id === null ? null : asId(p.focused_plugin_id, "focused_plugin_id");
  }
  if (p.viewport !== undefined) {
    if (p.viewport === null) {
      presence.viewport = null;
    } else {
      const v = asObject(p.viewport, "viewport");
      const pxPerTick = asFiniteF32(v.px_per_tick, "viewport.px_per_tick");
      if (pxPerTick <= 0) invalid("viewport.px_per_tick must be positive");
      presence.viewport = {
        scroll_sample: asUint(v.scroll_sample, L.MAX_SONG_SAMPLES, "viewport.scroll_sample"),
        px_per_tick: pxPerTick,
      };
    }
  }
  if (p.following_actor_id !== undefined) {
    presence.following_actor_id =
      p.following_actor_id === null ? null : asId(p.following_actor_id, "following_actor_id");
  }
  return presence;
}

function parsePreviewTarget(raw: unknown): PreviewTarget {
  const { type, value } = asObject(raw, "target");
  switch (type) {
    case "track_gain":
    case "track_pan":
      return { type, value: { track_id: asId(asObject(value, "target").track_id, "target.track_id") } };
    case "route_gain":
      return { type, value: { route_id: asId(asObject(value, "target").route_id, "target.route_id") } };
    case "plugin_param":
      return { type, value: parsePluginParamRef(value, "target") };
    default:
      return invalid("target has an unknown type");
  }
}

export function parseLivePreview(raw: unknown): LivePreview {
  const preview = asObject(raw, "live_preview");
  return { target: parsePreviewTarget(preview.target), value: asFiniteF32(preview.value, "value") };
}
