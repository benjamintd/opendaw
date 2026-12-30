/** Song DO SQLite schema (ADR 0002 §2.4) and the `server_seq = 1` seed. */
import { SongMetaField, TempoEventField, TrackField } from "./fields";
import * as L from "./limits";
import { NIL_ENTITY_ID, TableId, TrackKind, type CellWrite, type EntityId } from "./protocol";

/**
 * Runs every time a song is opened, on songs from every earlier version, so it only ever adds
 * tables. `CREATE TABLE IF NOT EXISTS` does not add a column to a table that exists.
 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS song_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    server_seq INTEGER NOT NULL DEFAULT 0,
    server_actor_id BLOB NOT NULL,
    server_hlc_wall_ms INTEGER NOT NULL DEFAULT 0,
    server_hlc_counter INTEGER NOT NULL DEFAULT 0,
    master_track_id BLOB NOT NULL,
    created_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS crdt_cells (
    table_id INTEGER NOT NULL,
    entity_id BLOB NOT NULL,
    field_id INTEGER NOT NULL,
    value_json TEXT NOT NULL,
    hlc_wall_ms INTEGER NOT NULL,
    hlc_counter INTEGER NOT NULL,
    hlc_actor_id BLOB NOT NULL,
    server_seq INTEGER NOT NULL,
    PRIMARY KEY (table_id, entity_id, field_id)
);
CREATE INDEX IF NOT EXISTS idx_crdt_cells_seq ON crdt_cells (server_seq);
CREATE TABLE IF NOT EXISTS audio_assets (
    asset_hash BLOB PRIMARY KEY,
    meta_json TEXT NOT NULL,
    server_seq INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audio_assets_seq ON audio_assets (server_seq);
CREATE TABLE IF NOT EXISTS batch_history (
    server_seq INTEGER PRIMARY KEY,
    batch_id BLOB NOT NULL UNIQUE,
    actor_id BLOB NOT NULL,
    requested_by_actor_id BLOB NOT NULL,
    actor_kind TEXT NOT NULL,
    label TEXT NOT NULL,
    hlc_wall_ms INTEGER NOT NULL,
    hlc_counter INTEGER NOT NULL,
    applied_count INTEGER NOT NULL,
    skipped_conflicts INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    undo_payload_json TEXT NOT NULL
);
-- Batches that belong to a group (PRD 0017 §3.4). Not a column of batch_history: it would come after
-- the undo payloads, and listing the history would have to read through all of them.
CREATE TABLE IF NOT EXISTS batch_groups (
    server_seq INTEGER PRIMARY KEY,
    group_id BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_batch_groups_group ON batch_groups (group_id);
CREATE TABLE IF NOT EXISTS agent_tokens (
    token_id BLOB PRIMARY KEY,
    token_hash BLOB NOT NULL UNIQUE,
    label TEXT NOT NULL,
    role TEXT NOT NULL,
    last_hlc_wall_ms INTEGER NOT NULL DEFAULT 0,
    last_hlc_counter INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    revoked_at_ms INTEGER
);
`;

export function seedWrites(masterTrackId: EntityId, tempoEventId: EntityId): CellWrite[] {
  const meta = (field_id: number) => ({ table: TableId.SongMeta, entity_id: NIL_ENTITY_ID, field_id });
  const master = (field_id: number) => ({ table: TableId.Track, entity_id: masterTrackId, field_id });
  const tempo = (field_id: number) => ({ table: TableId.TempoEvent, entity_id: tempoEventId, field_id });
  return [
    [meta(SongMetaField.Title), { type: "str", value: "Untitled Song" }],
    [meta(SongMetaField.SampleRateHz), { type: "u32", value: L.CANONICAL_SAMPLE_RATE_HZ }],
    [meta(SongMetaField.Ppq), { type: "u32", value: L.PPQ }],
    [meta(SongMetaField.TimeSigNum), { type: "u8", value: 4 }],
    [meta(SongMetaField.TimeSigDen), { type: "u8", value: 4 }],
    [meta(SongMetaField.MasterTrackId), { type: "entity_id", value: masterTrackId }],
    [master(TrackField.Name), { type: "str", value: "Master" }],
    [master(TrackField.Kind), { type: "enum_tag", value: TrackKind.Master }],
    [master(TrackField.Rank), { type: "rank", value: "V" }],
    [master(TrackField.ColorRgb), { type: "u32", value: L.MASTER_DEFAULT_COLOR_RGB }],
    [master(TrackField.GainDb), { type: "finite_f32", value: 0 }],
    [master(TrackField.Pan), { type: "finite_f32", value: 0 }],
    [master(TrackField.Mute), { type: "bool", value: false }],
    [master(TrackField.Solo), { type: "bool", value: false }],
    [master(TrackField.OutputTrackId), { type: "opt_entity_id", value: null }],
    [master(TrackField.Deleted), { type: "bool", value: false }],
    [tempo(TempoEventField.Tick), { type: "u64", value: 0 }],
    [tempo(TempoEventField.BpmMilli), { type: "u32", value: L.DEFAULT_BPM_MILLI }],
    [tempo(TempoEventField.Deleted), { type: "bool", value: false }],
  ];
}
