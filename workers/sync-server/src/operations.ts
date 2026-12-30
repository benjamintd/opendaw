/**
 * Every API route, once (PRD 0017 §3.1). The router only accepts what is listed here, and
 * `GET /api/v1` and `/llms.txt` are generated from it, so neither can go stale.
 */
import {
  AutomationField,
  ClipField,
  GrooveField,
  MarkerField,
  PluginField,
  RouteField,
  SongMetaField,
  TABLE_FIELDS,
  TempoEventField,
  TrackField,
} from "./fields";
import * as L from "./limits";
import { TableId } from "./protocol";

export interface Schema {
  readonly type?: string | readonly string[];
  readonly description?: string;
  readonly properties?: Readonly<Record<string, Schema>>;
  readonly required?: readonly string[];
  readonly items?: Schema;
  readonly prefixItems?: readonly Schema[];
  readonly enum?: readonly unknown[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly maxItems?: number;
  readonly examples?: readonly unknown[];
}

const string = (description?: string): Schema => ({ type: "string", ...(description && { description }) });
const uint = (description?: string, range: Pick<Schema, "minimum" | "maximum"> = {}): Schema => ({
  type: "integer",
  minimum: 0,
  ...range,
  ...(description && { description }),
});
const list = (items: Schema, maxItems?: number): Schema => ({ type: "array", items, ...(maxItems && { maxItems }) });
const orNull = (schema: Schema): Schema => ({ ...schema, type: [schema.type as string, "null"] });
/** All properties are required, except those named in `optional`. */
const object = (properties: Record<string, Schema>, optional: readonly string[] = [], description?: string): Schema => ({
  type: "object",
  properties,
  required: Object.keys(properties).filter((key) => !optional.includes(key)),
  ...(description && { description }),
});

const uuid = string("UUID, lowercase");
const label = string(`What changed, in a few words. At most ${L.MAX_STRING_BYTES} bytes`);
const role: Schema = { type: "string", enum: ["editor", "viewer"] };
const binary: Schema = { description: "Raw bytes" };

const cellKey = object({ table: uint("See `tables`"), entity_id: uuid, field_id: uint("See `tables`") });
const cellValue = object({ type: string("The field's type in `tables`, or `unset`"), value: {} }, ["value"]);
const hlc = object({
  wall_ms: uint("Current time in ms, and never lower than in your last batch"),
  counter: uint("Raise it if `wall_ms` is the same as in your last batch"),
  actor_id: string("Your `assigned_actor_id` from GET sync"),
});
const asset = object({
  hash: string(),
  sample_rate_hz: uint(),
  channels: uint(),
  total_samples: uint(),
  chunk_hashes: list(string()),
  peaks_hash: string(),
  codec: { type: "string", enum: ["flac", "pcm_f32_le"] },
});
const cell = object({ key: cellKey, value: cellValue, hlc });
const batch: Schema = {
  ...object({
    batch_id: string("A new UUIDv7. Sending the same batch twice applies it once"),
    group_id: string(
      `Optional. A new UUIDv7, the same in up to ${L.MAX_BATCHES_PER_GROUP} batches of one big edit: one entry in the history, one revert`,
    ),
    hlc,
    label,
    assets: list(asset, L.MAX_ASSETS_PER_BATCH),
    writes: {
      type: "array",
      maxItems: L.MAX_WRITES_PER_BATCH,
      description: "Pairs of [key, value]. A new entity needs all of its fields in one batch",
      items: { type: "array", prefixItems: [cellKey, cellValue] },
    },
  }, ["group_id"]),
  examples: [
    {
      batch_id: "<new UUIDv7>",
      hlc: { wall_ms: "<now in ms>", counter: 0, actor_id: "<assigned_actor_id>" },
      label: "Master 3 dB quieter",
      assets: [],
      writes: [
        [
          { table: TableId.Track, entity_id: "<track id>", field_id: TrackField.GainDb },
          { type: "finite_f32", value: -3 },
        ],
      ],
    },
  ],
};
const ack = object({
  batch_id: uuid,
  server_seq: uint(),
  applied_count: uint(),
  superseded_cells: list(cell),
  skipped_conflicts: uint("Cells that someone changed later, so they were left alone"),
  warnings: list(
    object({
      code: {
        type: "string",
        enum: ["param_out_of_range", "unknown_param", "unknown_plugin", "missing_parent", "duplicate_tempo_tick", "instance_limit"],
      },
      path: string("What it is about, such as `plugins/<id>/params/cutoff_hz`"),
      message: string(),
    }),
    L.MAX_BATCH_WARNINGS,
  ),
});
const historyEntry = object({
  server_seq: uint(),
  batch_id: uuid,
  actor_id: string(),
  requested_by_actor_id: string(),
  actor_kind: { type: "string", enum: ["human", "agent"] },
  label: string(),
  applied_count: uint(),
  created_at_ms: uint(),
  group_id: string("Only for a group, which is one entry"),
  batch_count: uint("Only for a group"),
}, ["group_id", "batch_count"]);
const agentToken = object({
  token_id: uuid,
  label: string(),
  role,
  created_at_ms: uint(),
  revoked_at_ms: orNull(uint()),
});
const buildFields = {
  build_id: string("Changes with every deploy"),
  catalog_hash: orNull(string("Changes when plugins or their parameters change")),
};
const empty = object({});
const hashBody = object({ hash: string() });

const AUTH = {
  none: "no token",
  token: "song token",
  editor: "song token, editor",
  human: "a person's token, editor",
  asset: "the `asset_token` from GET sync",
  ticket: "a ticket from POST ws-ticket",
  browser: "a browser signed in to the site",
} as const;

interface Operation {
  /** Method and path. Paths without a leading slash are below `/api/v1/songs/:song_id/`. */
  readonly route: string;
  readonly auth: keyof typeof AUTH;
  readonly summary: string;
  readonly query?: Schema;
  readonly input?: Schema;
  readonly output: Schema;
}

export const OPERATIONS = [
  {
    route: "GET /api/v1",
    auth: "none",
    summary: "This list, with schemas, limits and the cell tables",
    output: object({ ...buildFields, docs: string(), operations: list({ type: "object" }), tables: list({ type: "object" }), limits: { type: "object" } }),
  },
  {
    route: "GET sync",
    auth: "token",
    summary: "The song as cells. Repeat with `since_seq = delta.to_seq` while `delta.has_more`",
    query: object({ since_seq: uint("0 for everything") }, ["since_seq"]),
    output: object({
      delta: object({ from_seq: uint(), to_seq: uint(), has_more: { type: "boolean" }, assets: list(asset), cells: list(cell) }),
      server_now_ms: uint(),
      head_seq: uint(),
      assigned_actor_id: string(),
      asset_token: string("For audio, 15 minutes"),
      ...buildFields,
    }),
  },
  {
    route: "POST batches",
    auth: "editor",
    summary:
      "Change cells. All or nothing, and one entry in the history. `warnings` lists what won't sound as written; " +
      "in a group, a `missing_parent` can still arrive with a later batch",
    input: batch,
    output: ack,
  },
  {
    route: "GET history",
    auth: "token",
    summary: "Batches and groups of batches, newest first",
    query: object(
      {
        limit: uint(`Default ${L.DEFAULT_HISTORY_PAGE_ENTRIES}`, { minimum: 1, maximum: L.MAX_HISTORY_PAGE_ENTRIES }),
        before_seq: uint(),
      },
      ["limit", "before_seq"],
    ),
    output: object({ entries: list(historyEntry) }),
  },
  {
    route: "POST batches/:id/revert",
    auth: "editor",
    summary: "Undo a batch, or the whole group it is in. Cells that someone changed later stay",
    input: object({ new_batch_id: string("A new UUIDv7"), label: orNull(label) }, ["label"]),
    output: ack,
  },
  {
    route: "POST assets/exists",
    auth: "asset",
    summary: `Which audio is missing on the server, for up to ${L.MAX_EXISTS_HASHES} hashes`,
    input: object({ chunk_hashes: list(string()), peaks_hashes: list(string()) }),
    output: object({ missing_chunks: list(string()), missing_peaks: list(string()) }),
  },
  { route: "GET assets/:id", auth: "asset", summary: "One chunk of audio, by hash", output: binary },
  { route: "PUT assets/:id", auth: "asset", summary: "Upload a chunk under its BLAKE3 hash", input: binary, output: hashBody },
  { route: "GET peaks/:id", auth: "asset", summary: "A waveform overview, by hash", output: binary },
  { route: "PUT peaks/:id", auth: "asset", summary: "Upload a waveform overview", input: binary, output: hashBody },
  { route: "GET /api/v1/packs/:file", auth: "none", summary: "One recording of a sample instrument", output: binary },
  {
    route: "POST ws-ticket",
    auth: "token",
    summary: "A ticket for the WebSocket. Valid once, for 30 seconds",
    input: empty,
    output: object({ ticket: string() }),
  },
  {
    route: "GET ws",
    auth: "ticket",
    summary: "WebSocket with live changes, as the web app uses it",
    query: object({ ticket: string() }),
    output: { description: "A WebSocket" },
  },
  {
    route: "GET agent-tokens",
    auth: "human",
    summary: "The song's agent tokens, without their secrets",
    output: object({ tokens: list(agentToken) }),
  },
  {
    route: "POST agent-tokens",
    auth: "human",
    summary: "Make a token for an agent. The secret is shown once",
    input: object({ label, role }),
    output: object({ token_id: uuid, secret_token: string() }),
  },
  { route: "DELETE agent-tokens/:id", auth: "human", summary: "Revoke a token", output: { type: "object" } },
  {
    route: "POST /api/v1/session",
    auth: "browser",
    summary: "The web app's own sign-in. Agents use an agent token",
    input: object({ song_id: string() }),
    output: object({ token: string() }),
  },
] as const satisfies readonly Operation[];

export type Route = (typeof OPERATIONS)[number]["route"];

const ROUTES: ReadonlySet<string> = new Set(OPERATIONS.map((o) => o.route));
const SONG_PATH_RE = /^\/api\/v1\/songs\/([A-Za-z0-9_-]{1,64})\/(.+)$/;
const PACK_PATH_RE = /^\/api\/v1\/packs\/([^/]+)$/;

export interface Matched {
  route: Route;
  /** Empty for routes outside a song. */
  songId: string;
  /** The `:id` or `:file` of the path. */
  id: string;
}

export function matchRoute(method: string, pathname: string): Matched | null {
  const found = (route: string, songId = "", id = ""): Matched | null =>
    ROUTES.has(route) ? { route: route as Route, songId, id } : null;
  const pack = PACK_PATH_RE.exec(pathname);
  if (pack) return found(`${method} /api/v1/packs/:file`, "", pack[1]);
  const song = SONG_PATH_RE.exec(pathname);
  if (!song) return found(`${method} ${pathname}`);
  const path = song[2]!;
  const [resource, id, ...rest] = path.split("/");
  // A literal route such as `assets/exists` wins over `assets/:id`.
  if (id === undefined || ROUTES.has(`${method} ${path}`)) return found(`${method} ${path}`, song[1]);
  return found([`${method} ${resource}/:id`, ...rest].join("/"), song[1], id);
}

const snake = (name: string) => name.replace(/(?<!^)([A-Z])/g, "_$1").toLowerCase();

const FIELD_IDS: Partial<Record<TableId, Readonly<Record<string, number>>>> = {
  [TableId.SongMeta]: SongMetaField,
  [TableId.TempoEvent]: TempoEventField,
  [TableId.Track]: TrackField,
  [TableId.Clip]: ClipField,
  [TableId.Plugin]: PluginField,
  [TableId.Automation]: AutomationField,
  [TableId.Route]: RouteField,
  [TableId.Note]: { Note: 0 },
  [TableId.Marker]: MarkerField,
  [TableId.Groove]: GrooveField,
};

function describeTables() {
  return Object.entries(TableId).map(([name, table]) => ({
    table,
    name: snake(name),
    fields: Object.entries(FIELD_IDS[table] ?? {}).map(([field, field_id]) => ({
      field_id,
      name: snake(field),
      type: TABLE_FIELDS[table]![field_id]!.type,
    })),
    ...(table === TableId.PluginParam && {
      note: "entity_id is the plugin's id, field_id is the param_id from `daw inspect plugins`, type is finite_f32",
    }),
    ...(table === TableId.Groove && {
      note: "base_ticks is 120, 160, 240, 320, 480 or 960. groove_steps is a list of {tick_offset, velocity_delta}, one for each multiple of base_ticks from the start of the song, repeating. Fields in _bp are hundredths of a percent",
    }),
    ...(table === TableId.PadSample && {
      note: "The user's samples on a daw://builtin/drums plugin. entity_id is the plugin's id, field_id is the pad from 0 to 15 (pitch 36 to 51), type is asset_hash, or unset for the sound of the kit",
    }),
  }));
}

export const LIMITS = {
  max_writes_per_batch: L.MAX_WRITES_PER_BATCH,
  max_batches_per_group: L.MAX_BATCHES_PER_GROUP,
  max_batch_json_bytes: L.MAX_BATCH_JSON_BYTES,
  max_new_audio_files_per_batch: L.MAX_ASSETS_PER_BATCH,
  max_song_ticks: L.MAX_SONG_TICKS,
  ticks_per_quarter_note: L.PPQ,
  max_agent_tokens_per_song: L.MAX_AGENT_TOKENS_PER_SONG,
  history_batches_kept: L.MAX_HISTORY_BATCHES,
} as const;

const split = (route: string) => {
  const [method, path] = route.split(" ") as [string, string];
  return { method, path: path.startsWith("/") ? path : `/api/v1/songs/:song_id/${path}` };
};

/** `GET /api/v1`, without the build. */
export function describeApi() {
  return {
    docs: "/llms.txt",
    operations: OPERATIONS.map((operation: Operation) => {
      const { route, auth, ...rest } = operation;
      return { ...split(route), auth: AUTH[auth], ...rest };
    }),
    tables: describeTables(),
    limits: LIMITS,
  };
}

export function operationsMarkdown(): string {
  return OPERATIONS.map((o) => {
    const { method, path } = split(o.route);
    return `- \`${method} ${path}\` (${AUTH[o.auth]}): ${o.summary}`;
  }).join("\n");
}
