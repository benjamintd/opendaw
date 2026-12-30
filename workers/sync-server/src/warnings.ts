/**
 * Warnings about a batch that was applied (PRD 0017 §3.6). A concurrent edit may still make it
 * right, and the compiler copes, so none of them is an error.
 *
 * The same as `crates/daw-crdt/src/warnings.rs`, which `daw` uses. Both must give the texts in
 * `crates/daw-crdt/tests/vectors/batch_warnings_v1.json`.
 */
import builtinPlugins from "../../../crates/daw-model/tests/vectors/builtin_plugins_v1.json";
import {
  AutomationField,
  ClipField,
  DELETED_FIELD,
  PluginField,
  RouteField,
  TempoEventField,
  TrackField,
} from "./fields";
import * as L from "./limits";
import {
  TableId,
  TrackKind,
  type AutomationTarget,
  type BatchWarning,
  type BatchWarningCode,
  type CellKey,
  type CellValue,
  type EntityId,
} from "./protocol";

/** The cells of the song, with the batch already applied. */
export interface WarningCells {
  value(table: TableId, entityId: EntityId, fieldId: number): CellValue | undefined;
  /** All cells of a table, by ascending entity id. Only for the small tables. */
  table(table: TableId): Iterable<{ entity_id: EntityId; field_id: number; value: CellValue }>;
}

type Fields = Map<number, CellValue>;

const PLUGINS = new Map(builtinPlugins.map((plugin) => [plugin.uri, plugin]));

/** Rust prints an f32 with the fewest digits that give the same f32 back. */
function f32Text(value: number): string {
  for (let digits = 1; digits < 9; digits++) {
    const short = Number(value.toPrecision(digits));
    if (Math.fround(short) === value) return String(short);
  }
  return String(Number(value.toPrecision(9)));
}

const idOf = (value: CellValue | undefined): EntityId | null =>
  value?.type === "entity_id" || value?.type === "opt_entity_id" ? value.value : null;

const PARENT_NAMES: Partial<Record<TableId, string>> = {
  [TableId.Track]: "track",
  [TableId.Clip]: "clip",
  [TableId.Plugin]: "plugin",
  [TableId.Route]: "route",
};

/**
 * Looks at the entities behind `keys` as they are now, in that order. At most
 * `MAX_BATCH_WARNINGS`, and one per missing parent.
 */
export function batchWarnings(cells: WarningCells, keys: Iterable<CellKey>): BatchWarning[] {
  const out: BatchWarning[] = [];
  const seen = new Set<string>();
  const missing = new Set<string>();
  const limits = new Set<string>();
  const parents = new Map<string, boolean>();
  let tempo: Map<EntityId, Fields> | undefined;
  let active: Map<string, Set<EntityId>> | undefined;

  const warn = (code: BatchWarningCode, path: string, message: string) => void out.push({ code, path, message });

  const isLive = (table: TableId, id: EntityId): boolean => {
    if (table === TableId.Note) {
      const note = cells.value(table, id, 0);
      return note?.type === "note" && !note.value.deleted;
    }
    const deleted = cells.value(table, id, DELETED_FIELD[table]!);
    return deleted?.type === "bool" && !deleted.value;
  };
  /** Whether the parent is there. One warning is enough for all the notes of a missing clip. */
  const parent = (path: string, table: TableId, id: EntityId): boolean => {
    const key = `${table}/${id}`;
    const live = parents.get(key) ?? isLive(table, id);
    parents.set(key, live);
    if (!live && !missing.has(key)) {
      missing.add(key);
      warn("missing_parent", path, `there is no ${PARENT_NAMES[table]} ${id}, or it was deleted`);
    }
    return live;
  };
  const range = (path: string, name: string, value: number, min: number, max: number) => {
    if (value >= min && value <= max) return;
    const used = f32Text(value < min ? min : max);
    const text = `${name} = ${f32Text(value)} is outside ${f32Text(min)} to ${f32Text(max)}, so it is clamped to ${used}`;
    warn("param_out_of_range", path, text);
  };
  const uriOf = (id: EntityId): string => {
    const uri = cells.value(TableId.Plugin, id, PluginField.PluginUri);
    return uri?.type === "str" ? uri.value : "";
  };
  const paramValue = (at: (name: string) => string, id: EntityId, paramId: number, value: number) => {
    if (!parent(at(String(paramId)), TableId.Plugin, id)) return;
    const plugin = PLUGINS.get(uriOf(id));
    if (!plugin) return;
    const param = plugin.params.find((p) => p.param_id === paramId);
    if (!param) return warn("unknown_param", at(String(paramId)), `${plugin.name} has no parameter ${paramId}`);
    range(at(param.key), param.key, value, Math.fround(param.min), Math.fround(param.max));
  };

  const liveEntities = (table: TableId): Map<EntityId, Fields> => {
    const entities = new Map<EntityId, Fields>();
    for (const { entity_id, field_id, value } of cells.table(table)) {
      const fields = entities.get(entity_id);
      if (fields) fields.set(field_id, value);
      else entities.set(entity_id, new Map([[field_id, value]]));
    }
    for (const [id, fields] of entities) {
      const deleted = fields.get(DELETED_FIELD[table]!);
      if (deleted?.type !== "bool" || deleted.value) entities.delete(id);
    }
    return entities;
  };

  /** Only the first active instrument of a MIDI track plays, so only that one counts. */
  const activePlugins = (): Map<string, Set<EntityId>> => {
    const byUri = new Map<string, Set<EntityId>>();
    const add = (uri: string, id: EntityId) => byUri.set(uri, (byUri.get(uri) ?? new Set()).add(id));
    const instruments = new Map<EntityId, { rank: string; id: EntityId; uri: string }>();
    for (const [id, fields] of liveEntities(TableId.Plugin)) {
      const bypass = fields.get(PluginField.Bypass);
      const track = idOf(fields.get(PluginField.TrackId));
      const uri = fields.get(PluginField.PluginUri);
      if (bypass?.type !== "bool" || bypass.value || track === null || uri?.type !== "str") continue;
      const plugin = PLUGINS.get(uri.value);
      if (!plugin || !isLive(TableId.Track, track)) continue;
      if (plugin.category !== "instrument") {
        add(uri.value, id);
        continue;
      }
      const kind = cells.value(TableId.Track, track, TrackField.Kind);
      const rank = fields.get(PluginField.SlotRank);
      if (kind?.type !== "enum_tag" || kind.value !== TrackKind.Midi || rank?.type !== "rank") continue;
      const first = instruments.get(track);
      // Ids come in ascending order, so of two equal ranks the first one stays.
      if (!first || rank.value < first.rank) instruments.set(track, { rank: rank.value, id, uri: uri.value });
    }
    for (const { id, uri } of instruments.values()) add(uri, id);
    return byUri;
  };

  const checkPlugin = (id: EntityId) => {
    const uri = uriOf(id);
    const plugin = PLUGINS.get(uri);
    if (!plugin) return warn("unknown_plugin", `plugins/${id}/plugin_uri`, `there is no plugin ${uri}, so it is bypassed`);
    const max = L.MAX_PLUGIN_INSTANCES[uri];
    if (max === undefined || limits.has(uri)) return;
    active ??= activePlugins();
    const ids = active.get(uri);
    if (!ids?.has(id) || ids.size <= max) return;
    limits.add(uri);
    const text = `the song has ${ids.size} active ${plugin.name} plugins and ${max} can play, so the others are bypassed`;
    warn("instance_limit", `plugins/${id}`, text);
  };

  const checkTempoEvent = (id: EntityId) => {
    tempo ??= liveEntities(TableId.TempoEvent);
    const tickOf = (fields: Fields | undefined) => {
      const tick = fields?.get(TempoEventField.Tick);
      return tick?.type === "u64" ? tick.value : null;
    };
    const tick = tickOf(tempo.get(id));
    if (tick === null) return;
    for (const [other, fields] of tempo) {
      const bpm = fields.get(TempoEventField.BpmMilli);
      if (other === id || tickOf(fields) !== tick || bpm?.type !== "u32") continue;
      const text = `tick ${tick} already has tempo event ${other} with ${bpm.value / 1_000} BPM`;
      return warn("duplicate_tempo_tick", `tempo_events/${id}`, text);
    }
  };

  const checkAutomation = (id: EntityId) => {
    const target = cells.value(TableId.Automation, id, AutomationField.Target);
    const cell = cells.value(TableId.Automation, id, AutomationField.Value);
    if (target?.type !== "automation_target" || cell?.type !== "finite_f32") return;
    const at = `automation/${id}/value`;
    const on: AutomationTarget = target.value;
    if (on.type === "plugin_param") return paramValue(() => at, on.value.plugin_id, on.value.param_id, cell.value);
    const table = on.type === "route_gain" ? TableId.Route : TableId.Track;
    if (!parent(`automation/${id}/target`, table, on.value)) return;
    if (on.type === "track_pan") range(at, on.type, cell.value, -1, 1);
    else range(at, on.type, cell.value, L.MIN_GAIN_DB, on.type === "track_gain" ? L.MAX_TRACK_GAIN_DB : L.MAX_ROUTE_GAIN_DB);
  };

  const checkEntity = (table: TableId, id: EntityId) => {
    const track = (path: string, field: number) => {
      const trackId = idOf(cells.value(table, id, field));
      if (trackId !== null) parent(path, TableId.Track, trackId);
    };
    switch (table) {
      case TableId.Track:
        return track(`tracks/${id}/output_track_id`, TrackField.OutputTrackId);
      case TableId.Clip:
        return track(`clips/${id}/track_id`, ClipField.TrackId);
      case TableId.Route:
        track(`routes/${id}/src_track_id`, RouteField.SrcTrackId);
        return track(`routes/${id}/dst_track_id`, RouteField.DstTrackId);
      case TableId.Plugin:
        track(`plugins/${id}/track_id`, PluginField.TrackId);
        track(`plugins/${id}/sidechain_track_id`, PluginField.SidechainTrackId);
        return checkPlugin(id);
      case TableId.Note: {
        const note = cells.value(table, id, 0);
        if (note?.type === "note") parent(`notes/${id}/clip_id`, TableId.Clip, note.value.clip_id);
        return;
      }
      case TableId.Automation:
        return checkAutomation(id);
      case TableId.TempoEvent:
        return checkTempoEvent(id);
    }
  };

  for (const { table, entity_id: id, field_id: fieldId } of keys) {
    if (out.length >= L.MAX_BATCH_WARNINGS) break;
    if (table === TableId.SongMeta) continue;
    if (table === TableId.PluginParam) {
      const value = cells.value(table, id, fieldId);
      if (value?.type === "finite_f32") paramValue((name) => `plugins/${id}/params/${name}`, id, fieldId, value.value);
    } else if (table === TableId.PadSample) {
      const value = cells.value(table, id, fieldId);
      if (value?.type === "asset_hash") parent(`plugins/${id}/pad_samples/${fieldId}`, TableId.Plugin, id);
    } else {
      const entity = `${table}/${id}`;
      if (seen.has(entity)) continue;
      seen.add(entity);
      if (isLive(table, id)) checkEntity(table, id);
    }
  }
  return out.slice(0, L.MAX_BATCH_WARNINGS);
}
