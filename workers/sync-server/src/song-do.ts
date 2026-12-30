/**
 * One SQLite-backed Durable Object per song (ADR 0002 §2.4–2.8).
 *
 * Nothing durable lives in instance fields: the object may hibernate between any two
 * messages. Every commit is one synchronous `transactionSync`; sockets are only written
 * after it returns.
 */
import { DurableObject } from "cloudflare:workers";
import { humanHttpActorId, type EdgeIdentity, type HumanIdentity, type TicketClaims } from "./auth";
import { buildVersion } from "./build-info";
import { blobToUuid, hexToBytes, truncateUtf8, utf8Length, uuidToBlob, uuidV7 } from "./bytes";
import * as L from "./limits";
import {
  ProtocolError,
  TableId,
  compareHlc,
  compareStamp,
  type ActorId,
  type ActorKind,
  type AgentTokenSummary,
  type AudioAsset,
  type BatchAck,
  type BatchWarning,
  type CellEntry,
  type CellKey,
  type CellValue,
  type CellWrite,
  type Delta,
  type EntityId,
  type HistoryEntry,
  type Hlc,
  type HlcStamp,
  type PeerInfo,
  type Role,
  type ServerMessage,
  type SyncErrorBody,
} from "./protocol";
import { revertWrites, splitWrites, type UndoBatch, type UndoCell } from "./revert";
import { SCHEMA_SQL, seedWrites } from "./schema";
import {
  TsBatchValidator,
  asId,
  asObject,
  asText,
  asUint,
  mergeAsset,
  parseLivePreview,
  parsePresence,
  type BatchContext,
  type BatchValidator,
} from "./validator";
import { batchWarnings, type WarningCells } from "./warnings";

/** RPC result: expected rejections travel as data, never as thrown exceptions. */
export type Outcome<T> = { ok: true; value: T } | { ok: false; status: number; error: SyncErrorBody };

export interface SyncResult {
  delta: Delta;
  server_now_ms: number;
  head_seq: number;
  assigned_actor_id: ActorId;
  role: Role;
}

/** Hibernation-safe per-socket state; stays well below 512 B. */
export interface SocketAttachment {
  actor_id: ActorId;
  user_id?: string;
  token_id?: EntityId;
  actor_kind: ActorKind;
  display_name: string;
  role: Role;
  last_hlc_wall_ms: number;
  last_hlc_counter: number;
}

export const TICKET_HEADER = "x-daw-ticket-claims";
export const WS_CLOSE_TOKEN_REVOKED = 4003;

/** Authenticated caller, plus where its monotonic HLC lives. */
interface Caller {
  actor_id: ActorId;
  actor_kind: ActorKind;
  role: Role;
  display_name: string;
  last_hlc: HlcStamp;
  /** Persists the new `last_hlc`; runs inside the commit transaction. */
  advance: (hlc: HlcStamp) => void;
}

interface Commit {
  batch_id: EntityId;
  group_id?: EntityId;
  hlc: Hlc;
  label: string;
  assets: AudioAsset[];
  writes: CellWrite[];
  requested_by: Caller;
  skipped_conflicts: number;
  server_now_ms: number;
  on_applied: () => void;
}

interface SongRow extends Record<string, SqlStorageValue> {
  server_seq: number;
  server_actor_id: ArrayBuffer;
  server_hlc_wall_ms: number;
  server_hlc_counter: number;
  master_track_id: ArrayBuffer;
}

interface CellRow extends Record<string, SqlStorageValue> {
  table_id: number;
  entity_id: ArrayBuffer;
  field_id: number;
  value_json: string;
  hlc_wall_ms: number;
  hlc_counter: number;
  hlc_actor_id: ArrayBuffer;
  server_seq: number;
}

interface AssetRow extends Record<string, SqlStorageValue> {
  meta_json: string;
  server_seq: number;
}

interface BatchRow extends Record<string, SqlStorageValue> {
  server_seq: number;
  label: string;
  actor_id: ArrayBuffer;
  hlc_wall_ms: number;
  hlc_counter: number;
  applied_count: number;
  skipped_conflicts: number;
  undo_payload_json: string;
}

interface TokenRow extends Record<string, SqlStorageValue> {
  token_id: ArrayBuffer;
  label: string;
  role: string;
  last_hlc_wall_ms: number;
  last_hlc_counter: number;
  created_at_ms: number;
  revoked_at_ms: number | null;
}

/** Running `COUNT(*)` of `crdt_cells`, which would otherwise be a full scan per batch. */
export const TOTAL_CELLS_KEY = "total_cells";
const TICKET_KEY_PREFIX = "ticket:";
const HTTP_HLC_KEY_PREFIX = "http_hlc:";

function rowToCell(row: CellRow): CellEntry {
  return {
    key: { table: row.table_id as TableId, entity_id: blobToUuid(row.entity_id), field_id: row.field_id },
    value: JSON.parse(row.value_json) as CellValue,
    hlc: { wall_ms: row.hlc_wall_ms, counter: row.hlc_counter, actor_id: blobToUuid(row.hlc_actor_id) },
  };
}

function unauthenticated(message: string): ProtocolError {
  return new ProtocolError("forbidden", message, { status: 401 });
}

function requireEditor(caller: Caller): void {
  if (caller.role !== "editor") throw new ProtocolError("forbidden", "editor role required");
}

function send(ws: WebSocket, message: ServerMessage | string): void {
  try {
    ws.send(typeof message === "string" ? message : JSON.stringify(message));
  } catch {
    // The peer is already gone; it catches up from its cursor on reconnect.
  }
}

export class SongDurableObject extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private readonly validator: BatchValidator = new TsBatchValidator();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    void ctx.blockConcurrencyWhile(async () => {
      ctx.storage.transactionSync(() => this.initialize());
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    });
  }

  private initialize(): void {
    this.sql.exec(SCHEMA_SQL);
    if (this.sql.exec("SELECT id FROM song_state").toArray().length > 0) return;
    const nowMs = Date.now();
    const serverActorId = crypto.randomUUID();
    const masterTrackId = uuidV7(nowMs);
    this.sql.exec(
      "INSERT INTO song_state (id, server_seq, server_actor_id, master_track_id, created_at_ms) VALUES (1, 1, ?, ?, ?)",
      uuidToBlob(serverActorId),
      uuidToBlob(masterTrackId),
      nowMs,
    );
    const hlc: Hlc = { wall_ms: 0, counter: 0, actor_id: serverActorId };
    const writes = seedWrites(masterTrackId, uuidV7(nowMs));
    for (const [key, value] of writes) this.putCell({ key, value, hlc }, 1);
    this.ctx.storage.kv.put(TOTAL_CELLS_KEY, writes.length);
  }

  // ---------------------------------------------------------------- RPC (Worker router)

  /** Resolves an agent token so the edge can mint a WS ticket for it. */
  async describeAgent(identity: EdgeIdentity): Promise<Outcome<{ token_id: EntityId; role: Role; display_name: string }>> {
    return this.attempt(() => {
      const caller = this.resolveCaller(identity);
      return { token_id: caller.actor_id, role: caller.role, display_name: caller.display_name };
    });
  }

  async sync(identity: EdgeIdentity, sinceSeq: number): Promise<Outcome<SyncResult>> {
    return this.attempt(() => {
      const caller = this.resolveCaller(identity);
      const headSeq = this.song().server_seq;
      return {
        delta: this.readDelta(sinceSeq, headSeq),
        server_now_ms: Date.now(),
        head_seq: headSeq,
        assigned_actor_id: caller.actor_id,
        role: caller.role,
      };
    });
  }

  async history(identity: EdgeIdentity, limit: number, beforeSeq: number): Promise<Outcome<{ entries: HistoryEntry[] }>> {
    return this.attempt(() => {
      this.resolveCaller(identity);
      const rows = this.sql.exec(
        // A group is one entry, with the id and label of its first batch. It stands where its last
        // batch does, so paging by `before_seq` meets it once.
        `SELECT g.last_seq, g.applied_count, g.batch_count, g.group_id, b.batch_id, b.actor_id,
                b.requested_by_actor_id, b.actor_kind, b.label, b.created_at_ms
         FROM (SELECT MIN(h.server_seq) AS first_seq, MAX(h.server_seq) AS last_seq,
                      SUM(h.applied_count) AS applied_count, COUNT(*) AS batch_count, m.group_id
               FROM batch_history AS h LEFT JOIN batch_groups AS m ON m.server_seq = h.server_seq
               GROUP BY COALESCE(m.group_id, h.batch_id)) AS g
         JOIN batch_history AS b ON b.server_seq = g.first_seq
         WHERE g.last_seq < ? ORDER BY g.last_seq DESC LIMIT ?`,
        beforeSeq,
        limit,
      );
      return {
        entries: rows.toArray().map((row) => ({
          server_seq: row.last_seq as number,
          batch_id: blobToUuid(row.batch_id as ArrayBuffer),
          actor_id: blobToUuid(row.actor_id as ArrayBuffer),
          requested_by_actor_id: blobToUuid(row.requested_by_actor_id as ArrayBuffer),
          actor_kind: row.actor_kind as ActorKind,
          label: row.label as string,
          applied_count: row.applied_count as number,
          created_at_ms: row.created_at_ms as number,
          ...(row.group_id !== null && {
            group_id: blobToUuid(row.group_id as ArrayBuffer),
            batch_count: row.batch_count as number,
          }),
        })),
      };
    });
  }

  async applyBatchJson(identity: EdgeIdentity, json: string): Promise<Outcome<BatchAck>> {
    return this.attempt(() => {
      const caller = this.resolveCaller(identity);
      requireEditor(caller);
      const { ack, delta } = this.applyBatch(caller, (ctx) => this.validator.validateJson(json, ctx));
      this.broadcastDelta(delta, null);
      return ack;
    });
  }

  async revert(
    identity: EdgeIdentity,
    targetBatchId: EntityId,
    newBatchId: EntityId,
    label: string | null,
  ): Promise<Outcome<BatchAck>> {
    return this.attempt(() => {
      const caller = this.resolveCaller(identity);
      requireEditor(caller);
      const { ack, deltas } = this.revertBatch(caller, targetBatchId, newBatchId, label);
      for (const delta of deltas) this.broadcastDelta(delta, null);
      return ack;
    });
  }

  async listAgentTokens(identity: HumanIdentity): Promise<Outcome<{ tokens: AgentTokenSummary[] }>> {
    return this.attempt(() => {
      requireEditor(this.resolveCaller(identity));
      const rows = this.sql.exec<TokenRow>("SELECT * FROM agent_tokens ORDER BY created_at_ms, token_id");
      return {
        tokens: rows.toArray().map((row) => ({
          token_id: blobToUuid(row.token_id),
          label: row.label,
          role: row.role as Role,
          created_at_ms: row.created_at_ms,
          revoked_at_ms: row.revoked_at_ms,
        })),
      };
    });
  }

  async createAgentToken(
    identity: HumanIdentity,
    tokenHash: string,
    label: string,
    role: Role,
  ): Promise<Outcome<{ token_id: EntityId; label: string; role: Role; created_at_ms: number }>> {
    return this.attempt(() => {
      requireEditor(this.resolveCaller(identity));
      const { total } = this.sql.exec<{ total: number }>("SELECT COUNT(*) AS total FROM agent_tokens").one();
      if (total >= L.MAX_AGENT_TOKENS_PER_SONG) {
        throw new ProtocolError("limit_exceeded", `a song has at most ${L.MAX_AGENT_TOKENS_PER_SONG} agent tokens`);
      }
      const tokenId = crypto.randomUUID();
      const nowMs = Date.now();
      this.sql.exec(
        "INSERT INTO agent_tokens (token_id, token_hash, label, role, created_at_ms) VALUES (?, ?, ?, ?, ?)",
        uuidToBlob(tokenId),
        hexToBytes(tokenHash).buffer,
        label,
        role,
        nowMs,
      );
      return { token_id: tokenId, label, role, created_at_ms: nowMs };
    });
  }

  /** Idempotent. Returns `null` for an unknown token. */
  async revokeAgentToken(
    identity: HumanIdentity,
    tokenId: EntityId,
  ): Promise<Outcome<{ token_id: EntityId; revoked_at_ms: number } | null>> {
    return this.attempt(() => {
      requireEditor(this.resolveCaller(identity));
      const row = this.sql
        .exec<{ revoked_at_ms: number }>(
          "UPDATE agent_tokens SET revoked_at_ms = COALESCE(revoked_at_ms, ?) WHERE token_id = ? RETURNING revoked_at_ms",
          Date.now(),
          uuidToBlob(tokenId),
        )
        .toArray()[0];
      if (!row) return null;
      for (const ws of this.ctx.getWebSockets()) {
        if (this.attachment(ws).token_id === tokenId) ws.close(WS_CLOSE_TOKEN_REVOKED, "agent token revoked");
      }
      return { token_id: tokenId, revoked_at_ms: row.revoked_at_ms };
    });
  }

  // ---------------------------------------------------------------- WebSocket

  /** WS upgrade only. The Worker has verified the ticket and forwards its claims. */
  override async fetch(request: Request): Promise<Response> {
    const header = request.headers.get(TICKET_HEADER);
    if (header === null) return new Response(null, { status: 404 });
    const claims = JSON.parse(decodeURIComponent(header)) as TicketClaims;
    const outcome = this.attempt(() => this.acceptSocket(claims));
    return outcome.ok
      ? new Response(null, { status: 101, webSocket: outcome.value })
      : Response.json(outcome.error, { status: outcome.status });
  }

  private acceptSocket(claims: TicketClaims): WebSocket {
    if (this.ctx.getWebSockets().length >= L.MAX_CONNECTED_PEERS) {
      throw new ProtocolError("limit_exceeded", "peer limit reached", { status: 503 });
    }
    this.consumeTicket(claims);
    let attachment: SocketAttachment = {
      actor_id: crypto.randomUUID(),
      user_id: claims.subject,
      actor_kind: "human",
      display_name: claims.display_name,
      role: claims.role,
      last_hlc_wall_ms: 0,
      last_hlc_counter: 0,
    };
    if (claims.actor_kind === "agent") {
      const token = this.activeToken("token_id", uuidToBlob(claims.subject));
      attachment = {
        actor_id: claims.subject,
        token_id: claims.subject,
        actor_kind: "agent",
        display_name: claims.display_name,
        role: token.role as Role,
        last_hlc_wall_ms: token.last_hlc_wall_ms,
        last_hlc_counter: token.last_hlc_counter,
      };
    }
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);
    return client;
  }

  /** Remembers each used ticket until it expires; keys sort by expiry for cheap pruning. */
  private consumeTicket(claims: TicketClaims): void {
    const kv = this.ctx.storage.kv;
    const nowMs = Date.now();
    if (claims.exp_ms <= nowMs) throw unauthenticated("ticket expired");
    const ticketKey = `${TICKET_KEY_PREFIX}${String(claims.exp_ms).padStart(16, "0")}:${claims.jti}`;
    const expiredBefore = `${TICKET_KEY_PREFIX}${String(nowMs).padStart(16, "0")}`;
    const expired = [...kv.list({ prefix: TICKET_KEY_PREFIX, end: expiredBefore })];
    for (const [key] of expired) kv.delete(key);
    if (kv.get(ticketKey) !== undefined) throw unauthenticated("ticket already used");
    kv.put(ticketKey, true);
  }

  override async webSocketMessage(ws: WebSocket, frame: string | ArrayBuffer): Promise<void> {
    // Frames may still be queued behind a close, e.g. right after a token revocation.
    if (ws.readyState !== WebSocket.OPEN) return;
    const outcome = this.attempt(() => this.handleFrame(ws, frame));
    if (!outcome.ok) send(ws, { type: "error", value: outcome.error });
  }

  override async webSocketClose(): Promise<void> {
    // The runtime completes the close handshake; there is no per-socket state to clean up.
  }

  private handleFrame(ws: WebSocket, frame: string | ArrayBuffer): void {
    const frameBytes = typeof frame === "string" ? utf8Length(frame) : frame.byteLength;
    if (frameBytes > L.MAX_WS_FRAME_BYTES) {
      throw new ProtocolError("frame_too_large", `frame exceeds ${L.MAX_WS_FRAME_BYTES} bytes`);
    }
    if (typeof frame !== "string") throw new ProtocolError("invalid_batch", "frames must be JSON text");
    let parsed: unknown;
    try {
      parsed = JSON.parse(frame);
    } catch {
      throw new ProtocolError("invalid_batch", "malformed JSON");
    }
    const { type, value } = asObject(parsed, "message");
    const caller = this.socketCaller(ws);
    switch (type) {
      case "hello":
        return this.onHello(ws, caller, asObject(value, "hello"));
      case "sync_pull": {
        const sinceSeq = asUint(asObject(value, "sync_pull").since_seq, Number.MAX_SAFE_INTEGER, "since_seq");
        return send(ws, { type: "delta", value: this.readDelta(sinceSeq, this.song().server_seq) });
      }
      case "apply_batch": {
        requireEditor(caller);
        const batch = asObject(value, "apply_batch").batch;
        const { ack, delta } = this.applyBatch(caller, (ctx) => this.validator.validateValue(batch, ctx));
        send(ws, { type: "batch_ack", value: ack });
        return this.broadcastDelta(delta, ws);
      }
      case "revert_batch": {
        requireEditor(caller);
        const req = asObject(value, "revert_batch");
        const { ack, deltas } = this.revertBatch(
          caller,
          asId(req.target_batch_id, "target_batch_id"),
          asId(req.new_batch_id, "new_batch_id"),
          req.label == null ? null : asText(req.label, L.MAX_STRING_BYTES, "label"),
        );
        // The server chose these writes and `BatchAck` cannot carry them, so the requester
        // needs the Deltas too, before the ack, or it would advance its cursor past them.
        for (const delta of deltas) this.broadcastDelta(delta, null);
        return send(ws, { type: "batch_ack", value: ack });
      }
      case "presence": {
        this.checkEphemeralSize(frameBytes);
        const presence = parsePresence(value);
        const records = presence.is_recording || presence.armed_track_id !== null || presence.recording_range !== null;
        if (records) requireEditor(caller);
        return this.broadcast({ type: "presence", value: { ...presence, actor_id: caller.actor_id } }, ws);
      }
      case "live_preview": {
        this.checkEphemeralSize(frameBytes);
        requireEditor(caller);
        const preview = parseLivePreview(value);
        return this.broadcast({ type: "live_preview", value: { ...preview, actor_id: caller.actor_id } }, ws);
      }
      default:
        throw new ProtocolError("invalid_batch", "unknown message type");
    }
  }

  private checkEphemeralSize(frameBytes: number): void {
    if (frameBytes > L.MAX_EPHEMERAL_FRAME_BYTES) {
      throw new ProtocolError("frame_too_large", `ephemeral frame exceeds ${L.MAX_EPHEMERAL_FRAME_BYTES} bytes`);
    }
  }

  private onHello(ws: WebSocket, caller: Caller, hello: Record<string, unknown>): void {
    if (hello.protocol_version !== L.PROTOCOL_VERSION) {
      throw new ProtocolError("unsupported_protocol", `protocol_version must be ${L.PROTOCOL_VERSION}`);
    }
    const sinceSeq = asUint(hello.since_seq, Number.MAX_SAFE_INTEGER, "since_seq");
    const headSeq = this.song().server_seq;
    const peers = this.ctx.getWebSockets().map((peer): PeerInfo => {
      const { actor_id, actor_kind, display_name, role } = this.attachment(peer);
      return { actor_id, actor_kind, display_name, role };
    });
    send(ws, {
      type: "welcome",
      value: { server_now_ms: Date.now(), head_seq: headSeq, assigned_actor_id: caller.actor_id, peers, ...buildVersion(this.env) },
    });
    send(ws, { type: "delta", value: this.readDelta(sinceSeq, headSeq) });
  }

  private attachment(ws: WebSocket): SocketAttachment {
    return ws.deserializeAttachment() as SocketAttachment;
  }

  private broadcast(message: ServerMessage, except: WebSocket | null): void {
    const json = JSON.stringify(message);
    for (const peer of this.ctx.getWebSockets()) if (peer !== except) send(peer, json);
  }

  private broadcastDelta(delta: Delta | null, except: WebSocket | null): void {
    if (delta) this.broadcast({ type: "delta", value: delta }, except);
  }

  // ---------------------------------------------------------------- Identity

  private activeToken(column: "token_id" | "token_hash", blob: ArrayBuffer): TokenRow {
    const row = this.sql.exec<TokenRow>(`SELECT * FROM agent_tokens WHERE ${column} = ?`, blob).toArray()[0];
    if (!row || row.revoked_at_ms !== null) throw unauthenticated("agent token is unknown or revoked");
    return row;
  }

  private agentCaller(row: TokenRow): Caller {
    return {
      actor_id: blobToUuid(row.token_id),
      actor_kind: "agent",
      role: row.role as Role,
      display_name: truncateUtf8(row.label, L.MAX_DISPLAY_NAME_BYTES),
      last_hlc: { wall_ms: row.last_hlc_wall_ms, counter: row.last_hlc_counter },
      advance: (hlc) => {
        this.sql.exec(
          "UPDATE agent_tokens SET last_hlc_wall_ms = ?, last_hlc_counter = ? WHERE token_id = ?",
          hlc.wall_ms,
          hlc.counter,
          row.token_id,
        );
      },
    };
  }

  /** HTTP caller. */
  private resolveCaller(identity: EdgeIdentity): Caller {
    if (identity.kind === "agent") {
      return this.agentCaller(this.activeToken("token_hash", hexToBytes(identity.token_hash).buffer));
    }
    const actorId = humanHttpActorId(this.ctx.id.toString(), identity.user_id);
    const kv = this.ctx.storage.kv;
    const hlcKey = HTTP_HLC_KEY_PREFIX + actorId;
    return {
      actor_id: actorId,
      actor_kind: "human",
      role: identity.role,
      display_name: identity.display_name,
      last_hlc: kv.get<HlcStamp>(hlcKey) ?? { wall_ms: 0, counter: 0 },
      advance: (hlc) => kv.put(hlcKey, { wall_ms: hlc.wall_ms, counter: hlc.counter }),
    };
  }

  private socketCaller(ws: WebSocket): Caller {
    const attachment = this.attachment(ws);
    const advanceSocket = (hlc: HlcStamp) => {
      ws.serializeAttachment({ ...attachment, last_hlc_wall_ms: hlc.wall_ms, last_hlc_counter: hlc.counter });
    };
    if (attachment.token_id !== undefined) {
      // `agent_tokens` is authoritative: the same token may also be writing over HTTP.
      const agent = this.agentCaller(this.activeToken("token_id", uuidToBlob(attachment.token_id)));
      return {
        ...agent,
        advance: (hlc) => {
          agent.advance(hlc);
          advanceSocket(hlc);
        },
      };
    }
    return {
      actor_id: attachment.actor_id,
      actor_kind: attachment.actor_kind,
      role: attachment.role,
      display_name: attachment.display_name,
      last_hlc: { wall_ms: attachment.last_hlc_wall_ms, counter: attachment.last_hlc_counter },
      advance: advanceSocket,
    };
  }

  // ---------------------------------------------------------------- Durable commits

  private applyBatch(
    caller: Caller,
    validate: (ctx: BatchContext) => ReturnType<BatchValidator["validateValue"]>,
  ): { ack: BatchAck; delta: Delta | null } {
    const nowMs = Date.now();
    const batch = validate({
      master_track_id: blobToUuid(this.song().master_track_id),
      entity_exists: (table, entityId) =>
        this.sql
          .exec("SELECT 1 FROM crdt_cells WHERE table_id = ? AND entity_id = ? LIMIT 1", table, uuidToBlob(entityId))
          .toArray().length > 0,
    });
    // Before the clock check, so a retry whose ack was lost still gets that ack.
    const cached = this.cachedAck(batch.batch_id);
    if (cached) return { ack: { ...cached, warnings: this.warningsFor(batch.writes) }, delta: null };
    this.validator.validateClock(batch.hlc, {
      actor_id: caller.actor_id,
      last_hlc: caller.last_hlc,
      server_now_ms: nowMs,
    });
    if (batch.group_id !== undefined) this.checkGroup(batch.group_id, caller);
    const { ack, delta } = this.commit({
      ...batch,
      requested_by: caller,
      skipped_conflicts: 0,
      server_now_ms: nowMs,
      on_applied: () => caller.advance(batch.hlc),
    });
    return { ack: { ...ack, warnings: this.warningsFor(batch.writes) }, delta };
  }

  /** The entry in the history has one author and one size limit, however many batches it has. */
  private checkGroup(groupId: EntityId, caller: Caller): void {
    const { total, others } = this.sql
      .exec<{ total: number; others: number }>(
        `SELECT COUNT(*) AS total, COUNT(CASE WHEN h.requested_by_actor_id <> ? THEN 1 END) AS others
         FROM batch_groups AS m JOIN batch_history AS h ON h.server_seq = m.server_seq WHERE m.group_id = ?`,
        uuidToBlob(caller.actor_id),
        uuidToBlob(groupId),
      )
      .one();
    if (others > 0) throw new ProtocolError("invalid_batch", "group_id is in use by someone else");
    if (total >= L.MAX_BATCHES_PER_GROUP) {
      throw new ProtocolError("limit_exceeded", `a group has at most ${L.MAX_BATCHES_PER_GROUP} batches`);
    }
  }

  private warningsFor(writes: readonly CellWrite[]): BatchWarning[] {
    const read = new Map<string, CellValue | undefined>();
    const cells: WarningCells = {
      value: (table, entity_id, field_id) => {
        const id = `${table}/${entity_id}/${field_id}`;
        if (!read.has(id)) read.set(id, this.readCell({ table, entity_id, field_id })?.value);
        return read.get(id);
      },
      table: (table) =>
        this.sql
          .exec<CellRow>("SELECT * FROM crdt_cells WHERE table_id = ? ORDER BY entity_id, field_id", table)
          .toArray()
          .map((row) => {
            const { key, value } = rowToCell(row);
            return { ...key, value };
          }),
    };
    return batchWarnings(
      cells,
      writes.map(([key]) => key),
    );
  }

  /** Undoes a batch. For the id of a group, or of any batch in one, undoes the whole group. */
  private revertBatch(
    caller: Caller,
    targetId: EntityId,
    newBatchId: EntityId,
    label: string | null,
  ): { ack: BatchAck; deltas: Delta[] } {
    const cached = this.cachedRevert(newBatchId);
    if (cached) return { ack: cached, deltas: [] };
    // The seed has no history row, so it is not found here and cannot be reverted.
    const batch = this.batchRow(targetId);
    const groupId = batch ? this.groupOf(batch.server_seq) : uuidToBlob(targetId);
    const rows = groupId ? this.groupRows(groupId) : [batch!];
    const newest = rows[0];
    if (!newest) throw new ProtocolError("batch_not_found", "target batch is unknown or no longer in history");
    const hlcOf = (row: BatchRow): Hlc => ({
      wall_ms: row.hlc_wall_ms,
      counter: row.hlc_counter,
      actor_id: blobToUuid(row.actor_id),
    });
    const undo = rows.map((row): UndoBatch => ({ hlc: hlcOf(row), cells: JSON.parse(row.undo_payload_json) as UndoCell[] }));
    const { writes, skippedConflicts } = revertWrites(undo, (key) => this.readCell(key));

    const nowMs = Date.now();
    const actor_id = blobToUuid(this.song().server_actor_id);
    const newLabel = label ?? truncateUtf8(`Revert: ${newest.label}`, L.MAX_STRING_BYTES);
    const parts = splitWrites(writes);
    // Restored values can take several batches. They are again one group, and here all or nothing.
    return this.ctx.storage.transactionSync(() => {
      const deltas: Delta[] = [];
      const ack: BatchAck = {
        batch_id: newBatchId,
        server_seq: this.song().server_seq,
        applied_count: 0,
        superseded_cells: [],
        skipped_conflicts: skippedConflicts,
        warnings: [],
      };
      let floor = undo.map(({ hlc }): HlcStamp => hlc).reduce((a, b) => (compareStamp(a, b) >= 0 ? a : b));
      const { server_hlc_wall_ms: wall_ms, server_hlc_counter: counter } = this.song();
      if (compareStamp({ wall_ms, counter }, floor) > 0) floor = { wall_ms, counter };
      parts.forEach((part, i) => {
        let hlc: Hlc = { wall_ms: nowMs, counter: 0, actor_id };
        if (nowMs <= floor.wall_ms) {
          hlc =
            floor.counter < L.MAX_U16
              ? { wall_ms: floor.wall_ms, counter: floor.counter + 1, actor_id }
              : { wall_ms: floor.wall_ms + 1, counter: 0, actor_id };
        }
        floor = hlc;
        const { ack: partAck, delta } = this.commit({
          batch_id: i === 0 ? newBatchId : uuidV7(nowMs),
          ...(parts.length > 1 && { group_id: newBatchId }),
          hlc,
          label: newLabel,
          assets: [],
          writes: part,
          requested_by: caller,
          skipped_conflicts: i === 0 ? skippedConflicts : 0,
          server_now_ms: nowMs,
          on_applied: () => {
            this.sql.exec("UPDATE song_state SET server_hlc_wall_ms = ?, server_hlc_counter = ?", hlc.wall_ms, hlc.counter);
          },
        });
        if (delta) deltas.push(delta);
        ack.server_seq = partAck.server_seq;
        ack.applied_count += partAck.applied_count;
      });
      return { ack, deltas };
    });
  }

  /** The only writer after seeding: atomic, synchronous, and silent until it returns. */
  private commit(batch: Commit): { ack: BatchAck; delta: Delta | null } {
    return this.ctx.storage.transactionSync(() => {
      const headSeq = this.song().server_seq;
      const newSeq = headSeq + 1;
      const assets: AudioAsset[] = [];
      const cells: CellEntry[] = [];
      const superseded: CellEntry[] = [];
      const undo: UndoCell[] = [];
      let newCells = 0;

      for (const incoming of batch.assets) {
        const merged = this.mergeAssetRow(incoming, newSeq);
        if (merged) assets.push(merged);
      }
      for (const [key, value] of batch.writes) {
        const current = this.readCell(key);
        if (current && compareHlc(batch.hlc, current.hlc) <= 0) {
          superseded.push(current);
          continue;
        }
        const entry = { key, value, hlc: batch.hlc };
        this.putCell(entry, newSeq);
        cells.push(entry);
        undo.push({
          key,
          prev_value: current?.value ?? null,
          ...(batch.group_id !== undefined && current && { prev_hlc: current.hlc }),
        });
        if (!current) newCells++;
      }

      const appliedCount = assets.length + cells.length;
      const ack: BatchAck = {
        batch_id: batch.batch_id,
        server_seq: appliedCount > 0 ? newSeq : headSeq,
        applied_count: appliedCount,
        superseded_cells: superseded,
        skipped_conflicts: batch.skipped_conflicts,
        warnings: [],
      };
      if (appliedCount === 0) return { ack, delta: null };

      this.reserveCells(newCells);
      this.sql.exec("UPDATE song_state SET server_seq = ?", newSeq);
      this.sql.exec(
        `INSERT INTO batch_history (server_seq, batch_id, actor_id, requested_by_actor_id, actor_kind, label,
           hlc_wall_ms, hlc_counter, applied_count, skipped_conflicts, created_at_ms, undo_payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        newSeq,
        uuidToBlob(batch.batch_id),
        uuidToBlob(batch.hlc.actor_id),
        uuidToBlob(batch.requested_by.actor_id),
        batch.requested_by.actor_kind,
        batch.label,
        batch.hlc.wall_ms,
        batch.hlc.counter,
        appliedCount,
        batch.skipped_conflicts,
        batch.server_now_ms,
        JSON.stringify(undo),
      );
      if (batch.group_id !== undefined) {
        this.sql.exec("INSERT INTO batch_groups (server_seq, group_id) VALUES (?, ?)", newSeq, uuidToBlob(batch.group_id));
      }
      this.pruneHistory();
      batch.on_applied();
      return { ack, delta: { from_seq: headSeq, to_seq: newSeq, has_more: false, assets, cells } };
    });
  }

  /**
   * Keeps the newest batches. A group stays whole for as long as one of its batches is among them,
   * because reverting half of it would leave the other half in the song.
   */
  private pruneHistory(): void {
    const oldest = this.sql
      .exec<{ server_seq: number }>(
        "SELECT server_seq FROM batch_history ORDER BY server_seq DESC LIMIT 1 OFFSET ?",
        L.MAX_HISTORY_BATCHES,
      )
      .toArray()[0];
    if (!oldest) return;
    this.sql.exec(
      `DELETE FROM batch_history WHERE server_seq <= ?1 AND server_seq NOT IN
         (SELECT server_seq FROM batch_groups WHERE group_id IN
           (SELECT group_id FROM batch_groups WHERE server_seq > ?1))`,
      oldest.server_seq,
    );
    this.sql.exec(
      "DELETE FROM batch_groups WHERE server_seq <= ? AND server_seq NOT IN (SELECT server_seq FROM batch_history)",
      oldest.server_seq,
    );
  }

  private reserveCells(newCells: number): void {
    if (newCells === 0) return;
    const total = (this.ctx.storage.kv.get<number>(TOTAL_CELLS_KEY) ?? 0) + newCells;
    if (total > L.MAX_TOTAL_CELLS) {
      throw new ProtocolError("limit_exceeded", `a song has at most ${L.MAX_TOTAL_CELLS} cells`);
    }
    this.ctx.storage.kv.put(TOTAL_CELLS_KEY, total);
  }

  /** Returns the stored asset when the merge changed it, else `null`. */
  private mergeAssetRow(incoming: AudioAsset, newSeq: number): AudioAsset | null {
    const hash = hexToBytes(incoming.hash).buffer;
    const row = this.sql
      .exec<{ meta_json: string }>("SELECT meta_json FROM audio_assets WHERE asset_hash = ?", hash)
      .toArray()[0];
    const merged = row ? mergeAsset(JSON.parse(row.meta_json) as AudioAsset, incoming) : incoming;
    if (!merged) return null;
    if (!row) {
      const { total } = this.sql.exec<{ total: number }>("SELECT COUNT(*) AS total FROM audio_assets").one();
      if (total >= L.MAX_TOTAL_ASSETS) {
        throw new ProtocolError("limit_exceeded", `a song has at most ${L.MAX_TOTAL_ASSETS} assets`);
      }
    }
    this.sql.exec(
      "INSERT OR REPLACE INTO audio_assets (asset_hash, meta_json, server_seq) VALUES (?, ?, ?)",
      hash,
      JSON.stringify(merged),
      newSeq,
    );
    return merged;
  }

  // ---------------------------------------------------------------- Storage access

  private song(): SongRow {
    return this.sql.exec<SongRow>("SELECT * FROM song_state WHERE id = 1").one();
  }

  private readCell(key: CellKey): CellEntry | null {
    const row = this.sql
      .exec<CellRow>(
        "SELECT * FROM crdt_cells WHERE table_id = ? AND entity_id = ? AND field_id = ?",
        key.table,
        uuidToBlob(key.entity_id),
        key.field_id,
      )
      .toArray()[0];
    return row ? rowToCell(row) : null;
  }

  private putCell({ key, value, hlc }: CellEntry, serverSeq: number): void {
    this.sql.exec(
      `INSERT OR REPLACE INTO crdt_cells
         (table_id, entity_id, field_id, value_json, hlc_wall_ms, hlc_counter, hlc_actor_id, server_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      key.table,
      uuidToBlob(key.entity_id),
      key.field_id,
      JSON.stringify(value),
      hlc.wall_ms,
      hlc.counter,
      uuidToBlob(hlc.actor_id),
      serverSeq,
    );
  }

  private batchRow(batchId: EntityId): BatchRow | undefined {
    return this.sql
      .exec<BatchRow>("SELECT * FROM batch_history WHERE batch_id = ?", uuidToBlob(batchId))
      .toArray()[0];
  }

  private cachedAck(batchId: EntityId): BatchAck | null {
    const row = this.batchRow(batchId);
    return row
      ? {
          batch_id: batchId,
          server_seq: row.server_seq,
          applied_count: row.applied_count,
          superseded_cells: [],
          skipped_conflicts: row.skipped_conflicts,
          warnings: [],
        }
      : null;
  }

  private groupOf(serverSeq: number): ArrayBuffer | undefined {
    return this.sql
      .exec<{ group_id: ArrayBuffer }>("SELECT group_id FROM batch_groups WHERE server_seq = ?", serverSeq)
      .toArray()[0]?.group_id;
  }

  /** Newest first. */
  private groupRows(groupId: ArrayBuffer): BatchRow[] {
    return this.sql
      .exec<BatchRow>(
        `SELECT h.* FROM batch_groups AS m JOIN batch_history AS h ON h.server_seq = m.server_seq
         WHERE m.group_id = ? ORDER BY h.server_seq DESC`,
        groupId,
      )
      .toArray();
  }

  /** The answer to a revert that was already done, over all of its batches. */
  private cachedRevert(newBatchId: EntityId): BatchAck | null {
    const ack = this.cachedAck(newBatchId);
    const rows = ack ? this.groupRows(uuidToBlob(newBatchId)) : [];
    if (!ack || rows.length === 0) return ack;
    const applied = rows.reduce((sum, row) => sum + row.applied_count, 0);
    return { ...ack, server_seq: rows[0]!.server_seq, applied_count: applied };
  }

  /** One page of changes after `sinceSeq`, cut only between whole `server_seq` buckets. */
  private readDelta(sinceSeq: number, headSeq: number): Delta {
    if (sinceSeq > headSeq) {
      throw new ProtocolError("invalid_cursor", `since_seq ${sinceSeq} is ahead of head_seq ${headSeq}`);
    }
    const cellRows = this.sql.exec<CellRow>(
      "SELECT * FROM crdt_cells WHERE server_seq > ? ORDER BY server_seq",
      sinceSeq,
    );
    const assetRows = this.sql.exec<AssetRow>(
      "SELECT meta_json, server_seq FROM audio_assets WHERE server_seq > ? ORDER BY server_seq",
      sinceSeq,
    );
    const delta: Delta = { from_seq: sinceSeq, to_seq: headSeq, has_more: false, assets: [], cells: [] };
    // Envelope: type tag, cursors, flags and brackets.
    let frameBytes = 256;
    let lastSeq = sinceSeq;
    let cell = cellRows.next();
    let asset = assetRows.next();
    while (!cell.done || !asset.done) {
      const seq = Math.min(cell.done ? Infinity : cell.value.server_seq, asset.done ? Infinity : asset.value.server_seq);
      const cells: CellEntry[] = [];
      const assets: AudioAsset[] = [];
      let bucketBytes = 0;
      for (; !cell.done && cell.value.server_seq === seq; cell = cellRows.next()) {
        const entry = rowToCell(cell.value);
        cells.push(entry);
        bucketBytes += utf8Length(JSON.stringify(entry)) + 1;
      }
      for (; !asset.done && asset.value.server_seq === seq; asset = assetRows.next()) {
        assets.push(JSON.parse(asset.value.meta_json) as AudioAsset);
        bucketBytes += utf8Length(asset.value.meta_json) + 1;
      }
      const overflows =
        delta.cells.length + cells.length > L.MAX_DELTA_CELLS || frameBytes + bucketBytes > L.MAX_DELTA_FRAME_BYTES;
      // A single bucket always fits (ADR 0002 §2.5.B), so every page makes progress.
      if (overflows && lastSeq > sinceSeq) return { ...delta, to_seq: lastSeq, has_more: true };
      delta.cells.push(...cells);
      delta.assets.push(...assets);
      frameBytes += bucketBytes;
      lastSeq = seq;
    }
    return delta;
  }

  private attempt<T>(run: () => T): Outcome<T> {
    try {
      return { ok: true, value: run() };
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      const body = error.toBody();
      return { ok: false, status: error.status, error: { ...body, server_now_ms: body.server_now_ms ?? Date.now() } };
    }
  }
}
