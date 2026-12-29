import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";
import { toBase64Url, utf8, uuidV7 } from "../src/bytes";
import { TrackField } from "../src/fields";
import * as L from "../src/limits";
import {
  TableId,
  TrackKind,
  type AudioAsset,
  type BatchAck,
  type CellKey,
  type CellValue,
  type CellWrite,
  type ChangeBatch,
  type Delta,
  type EntityId,
  type Hlc,
  type Role,
  type ServerMessage,
} from "../src/protocol";
import { computeAssetHash } from "../src/validator";

export const ORIGIN = "https://sync.test";
export const HASH = (byte: string) => byte.repeat(32);

export const newId = (): EntityId => uuidV7(Date.now());
export const newSongId = (): string => crypto.randomUUID();
export const stubFor = (songId: string) => env.SONG_DO.getByName(songId);

export async function jwt(
  claims: Record<string, unknown>,
  { secret = env.JWT_SECRET, alg = "HS256" }: { secret?: string; alg?: string } = {},
): Promise<string> {
  const encode = (value: object) => toBase64Url(utf8(JSON.stringify(value)));
  const text = `${encode({ alg, typ: "JWT" })}.${encode(claims)}`;
  const key = await crypto.subtle.importKey("raw", utf8(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `${text}.${toBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(text))))}`;
}

export const human = (songId: string, role: Role = "editor", userId = "user-1"): Promise<string> =>
  jwt({
    song_id: songId,
    user_id: userId,
    role,
    display_name: `Name of ${userId}`,
    exp: Math.floor(Date.now() / 1_000) + 3_600,
  });

export function api(
  songId: string,
  token: string | null,
  method: string,
  path: string,
  body?: BodyInit | object,
): Promise<Response> {
  const raw = body === undefined || typeof body === "string" || body instanceof Uint8Array || body instanceof ReadableStream;
  return exports.default.fetch(
    new Request(`${ORIGIN}/api/v1/songs/${songId}/${path}`, {
      method,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      ...(body === undefined ? {} : { body: raw ? (body as BodyInit) : JSON.stringify(body) }),
    }),
  );
}

export async function okJson<T>(response: Response): Promise<T> {
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(text) as T;
}

export interface SyncBody {
  delta: Delta;
  server_now_ms: number;
  head_seq: number;
  assigned_actor_id: string;
  asset_token: string;
}

export const sync = async (songId: string, token: string, sinceSeq = 0): Promise<SyncBody> =>
  okJson<SyncBody>(await api(songId, token, "GET", `sync?since_seq=${sinceSeq}`));

export const createAgent = async (songId: string, role: Role = "editor", label = "bot") =>
  okJson<{ token_id: string; secret_token: string }>(
    await api(songId, await human(songId), "POST", "agent-tokens", { label, role }),
  );

export const trackWrites = (id: EntityId, name = "Track"): CellWrite[] => {
  const key = (field_id: number): CellKey => ({ table: TableId.Track, entity_id: id, field_id });
  return [
    [key(TrackField.Name), { type: "str", value: name }],
    [key(TrackField.Kind), { type: "enum_tag", value: TrackKind.Audio }],
    [key(TrackField.Rank), { type: "rank", value: "V" }],
    [key(TrackField.ColorRgb), { type: "u32", value: 0x123456 }],
    [key(TrackField.GainDb), { type: "finite_f32", value: 0 }],
    [key(TrackField.Pan), { type: "finite_f32", value: 0 }],
    [key(TrackField.Mute), { type: "bool", value: false }],
    [key(TrackField.Solo), { type: "bool", value: false }],
    [key(TrackField.OutputTrackId), { type: "opt_entity_id", value: null }],
    [key(TrackField.Deleted), { type: "bool", value: false }],
  ];
};

export const trackField = (id: EntityId, field_id: number, value: CellValue): CellWrite => [
  { table: TableId.Track, entity_id: id, field_id },
  value,
];
export const gain = (id: EntityId, db: number): CellWrite =>
  trackField(id, TrackField.GainDb, { type: "finite_f32", value: db });
export const param = (pluginId: EntityId, paramId: number, value: number): CellWrite => [
  { table: TableId.PluginParam, entity_id: pluginId, field_id: paramId },
  { type: "finite_f32", value },
];

export function makeAsset(peaks = HASH("11"), totalSamples = 100_000): AudioAsset {
  const fields = {
    sample_rate_hz: 48_000,
    channels: 2,
    total_samples: totalSamples,
    chunk_hashes: Array.from({ length: Math.ceil(totalSamples / 96_000) }, () => HASH("ab")),
    codec: "pcm_f32_le" as const,
  };
  return { hash: computeAssetHash(fields), peaks_hash: peaks, ...fields };
}

/** Mints strictly increasing HLCs for one actor. */
export class Actor {
  private counter = 0;
  constructor(
    readonly id: string,
    private readonly wallMs = Date.now(),
  ) {}
  tick(): Hlc {
    return { wall_ms: this.wallMs, counter: ++this.counter, actor_id: this.id };
  }
  batch(writes: CellWrite[], extra: Partial<ChangeBatch> = {}): ChangeBatch {
    return { batch_id: newId(), hlc: this.tick(), label: "edit", assets: [], writes, ...extra };
  }
}

export const postBatch = (songId: string, token: string, batch: ChangeBatch) =>
  api(songId, token, "POST", "batches", batch);
export const pushBatch = async (songId: string, token: string, batch: ChangeBatch) =>
  okJson<BatchAck>(await postBatch(songId, token, batch));

/** An HTTP human with a ready-to-use actor. */
export async function httpActor(songId: string, userId = "user-1") {
  const token = await human(songId, "editor", userId);
  return { token, actor: new Actor((await sync(songId, token)).assigned_actor_id) };
}

type MessageValues = { [M in ServerMessage as M["type"]]: M["value"] };

export class TestSocket {
  private readonly queue: ServerMessage[] = [];
  private readonly waiters: ((message: ServerMessage) => void)[] = [];
  readonly raw: string[] = [];
  readonly closed: Promise<CloseEvent>;
  actor!: Actor;

  constructor(readonly ws: WebSocket) {
    this.closed = new Promise((resolve) => ws.addEventListener("close", resolve));
    ws.addEventListener("message", ({ data }) => {
      if (data === "pong") {
        this.raw.push(data);
        return;
      }
      const message = JSON.parse(data as string) as ServerMessage;
      const waiter = this.waiters.shift();
      if (waiter) waiter(message);
      else this.queue.push(message);
    });
    ws.accept();
  }

  send(type: string, value: unknown): void {
    this.ws.send(JSON.stringify({ type, value }));
  }

  /** Next message, which must be of the given type. */
  async next<T extends keyof MessageValues>(type: T): Promise<MessageValues[T]> {
    const message = this.queue.shift() ?? (await new Promise<ServerMessage>((resolve) => this.waiters.push(resolve)));
    expect(message.type, JSON.stringify(message)).toBe(type);
    return message.value as MessageValues[T];
  }

  /** Proves nothing else was queued: the reply to a probe must be the next message. */
  async expectQuiet(): Promise<void> {
    this.send("probe", {});
    expect((await this.next("error")).message).toBe("unknown message type");
  }

  async hello(sinceSeq = 0) {
    this.send("hello", { protocol_version: L.PROTOCOL_VERSION, since_seq: sinceSeq });
    const welcome = await this.next("welcome");
    this.actor = new Actor(welcome.assigned_actor_id);
    return { welcome, delta: await this.next("delta") };
  }

  async apply(batch: ChangeBatch): Promise<BatchAck> {
    this.send("apply_batch", { batch });
    return this.next("batch_ack");
  }
}

export const mintTicket = async (songId: string, token: string): Promise<string> =>
  (await okJson<{ ticket: string }>(await api(songId, token, "POST", "ws-ticket"))).ticket;

export const upgrade = (songId: string, ticket: string): Promise<Response> =>
  exports.default.fetch(
    new Request(`${ORIGIN}/api/v1/songs/${songId}/ws?ticket=${ticket}`, { headers: { Upgrade: "websocket" } }),
  );

export async function connect(songId: string, token: string): Promise<TestSocket> {
  const response = await upgrade(songId, await mintTicket(songId, token));
  expect(response.status).toBe(101);
  return new TestSocket(response.webSocket!);
}
