/**
 * WebSocket + HTTP `SyncClientPort` (ADR 0002 §2.2–2.8, ADR 0007 §2.2.1).
 *
 * Durable requests go through one FIFO queue with a single request in flight. Server errors
 * carry no batch id, and re-stamping a batch must never reorder it after a later one, so
 * stop-and-wait is what makes both unambiguous. Local edits are merged optimistically before
 * they are queued, and the queue survives reconnects.
 */

import {
  MAX_CLOCK_DRIFT_MS,
  MAX_WRITES_PER_BATCH,
  PROTOCOL_VERSION,
  previewTargetFromWire,
  previewTargetKey,
  previewTargetToWire,
  type ActorId,
  type AgentTokenSummaryDto,
  type BatchAckDto,
  type ChangeBatchDto,
  type ClientMessageDto,
  type CompileDiagnosticDto,
  type ConnectionStatus,
  type CrdtEnginePort,
  type DeltaDto,
  type EntityId,
  type HistoryEntryDto,
  type HlcDto,
  type LivePreviewDto,
  type PeerStateDto,
  type PresenceDto,
  type Role,
  type ServerMessageDto,
  type SongStateDto,
  type SyncClientPort,
  type SyncErrorBodyDto,
  type WelcomeDto,
} from "../contracts";
import { generateUuidV7 } from "../state/id";

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number }) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export const WS_READY_STATE_OPEN = 1;
export const WS_CLOSE_TOKEN_REVOKED = 4003;
/** Must not exceed the 500 unacknowledged batches that the engine can still roll back. */
export const MAX_PENDING_REQUESTS = 256;
export const RECONNECT_BASE_MS = 500;
export const RECONNECT_MAX_MS = 30_000;

const MAX_EPHEMERAL_FRAME_BYTES = 512;
const MAX_HISTORY_PAGE_ENTRIES = 100;
const MAX_HLC_COUNTER = 0xffff;
const MAX_CLOCK_SKEW_RETRIES = 3;
const LIVE_PREVIEW_INTERVAL_MS = 34; // 29.4 Hz, under the 30 Hz cap
const PING_INTERVAL_MS = 25_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const ROSTER_REFRESH_MIN_MS = 1_000;

export interface SyncClientOptions {
  apiBaseUrl: string;
  crdt: CrdtEnginePort;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: string) => WebSocketLike;
  nowMs?: () => number;
  uuidFactory?: () => EntityId;
  random?: () => number;
  pingIntervalMs?: number;
  livePreviewIntervalMs?: number;
  /** Role assumed until `Welcome` says otherwise. */
  initialRole?: Role;
}

/** Non-2xx response, with the server's `{ code, message }` body when it has one. */
export class SyncHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SyncHttpError";
  }
}

/** Rejection of a durable request by the server. */
export class SyncProtocolError extends Error {
  constructor(
    readonly code: SyncErrorBodyDto["code"],
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "SyncProtocolError";
  }
}

type PendingRequest = {
  batchId: EntityId;
  /** `head_seq` known when last sent: an ack at or below it is a cached duplicate. */
  headSeqAtSend: number;
  resolve: (ack: BatchAckDto) => void;
  reject: (err: Error) => void;
} & (
  | { kind: "apply"; batch: ChangeBatchDto; localHlc: HlcDto; skewRetries: number }
  | { kind: "revert"; targetBatchId: EntityId; label: string | null }
);

interface HlcStamp {
  wall_ms: number;
  counter: number;
}

function compareStamp(a: HlcStamp, b: HlcStamp): number {
  return a.wall_ms - b.wall_ms || a.counter - b.counter;
}

const ZERO_STAMP: HlcStamp = { wall_ms: 0, counter: 0 };

class Emitter<Args extends unknown[]> {
  private readonly listeners = new Set<(...args: Args) => void>();
  readonly on = (cb: (...args: Args) => void): (() => void) => {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  };
  emit(...args: Args): void {
    for (const cb of [...this.listeners]) cb(...args);
  }
}

export class SyncClient implements SyncClientPort {
  private readonly apiBaseUrl: string;
  private readonly crdt: CrdtEnginePort;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketFactory: (url: string) => WebSocketLike;
  private readonly nowMs: () => number;
  private readonly uuidFactory: () => EntityId;
  private readonly random: () => number;
  private readonly pingIntervalMs: number;
  private readonly livePreviewIntervalMs: number;

  private songId = "";
  private token = "";
  /** Bumped by connect/disconnect so stale async work can tell that it is stale. */
  private epoch = 0;
  private wantConnected = false;
  private connectWaiter: { resolve: () => void; reject: (err: Error) => void } | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private ws: WebSocketLike | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private heardSincePing = true;
  /** This socket's `Welcome` has arrived, so `assignedActorId` is current. */
  private welcomed = false;
  /** The first catch-up on this socket is complete, so queued batches may be sent. */
  private caughtUp = false;
  private pullOutstanding = false;

  private status: ConnectionStatus = "offline";
  private role: Role;
  private assignedActorId: ActorId | null = null;
  /** Stamps edits made before the first `Welcome`; never sent. */
  private readonly provisionalActorId: ActorId;
  private lastSeenSeq = 0;
  private headSeq = 0;
  private clockOffsetMs = 0;
  private lastHlc: HlcStamp = ZERO_STAMP;
  private lastSentHlc: HlcStamp = ZERO_STAMP;
  private peers = new Map<ActorId, PeerStateDto>();
  private lastPresence: PresenceDto | null = null;
  private lastRosterRefreshMs = -Infinity;

  private queue: PendingRequest[] = [];
  private inFlight = false;
  private readonly revertBatchIds = new Map<EntityId, EntityId>();

  private lastPreviewSentMs = -Infinity;
  /** Latest unsent value per target; the one that has waited longest goes first. */
  private readonly pendingPreviews = new Map<string, LivePreviewDto>();
  private previewTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly stateChange = new Emitter<[]>();
  private readonly statusChange = new Emitter<[ConnectionStatus]>();
  private readonly presenceChange = new Emitter<[PeerStateDto[]]>();
  private readonly livePreview = new Emitter<[ActorId, LivePreviewDto]>();
  private readonly seqAdvance = new Emitter<[number]>();
  private readonly fatalError = new Emitter<[Error]>();

  readonly onStateChange = this.stateChange.on;
  readonly onStatusChange = this.statusChange.on;
  readonly onPresenceChange = this.presenceChange.on;
  readonly onLivePreview = this.livePreview.on;
  /** Extension: `server_seq` of every committed batch heard of, for `/history` refresh. */
  readonly onDeltaSeq = this.seqAdvance.on;
  /** Extension: the session ended for good (auth failure or revocation); no more retries. */
  readonly onFatalError = this.fatalError.on;

  constructor(opts: SyncClientOptions) {
    this.apiBaseUrl = opts.apiBaseUrl.replace(/\/+$/, "");
    this.crdt = opts.crdt;
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.webSocketFactory = opts.webSocketFactory ?? ((url) => new WebSocket(url) as unknown as WebSocketLike);
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.uuidFactory = opts.uuidFactory ?? (() => generateUuidV7(this.nowMs()));
    this.random = opts.random ?? Math.random;
    this.pingIntervalMs = opts.pingIntervalMs ?? PING_INTERVAL_MS;
    this.livePreviewIntervalMs = opts.livePreviewIntervalMs ?? LIVE_PREVIEW_INTERVAL_MS;
    this.role = opts.initialRole ?? "viewer";
    this.provisionalActorId = this.uuidFactory();
  }

  // ─── Connection lifecycle ──────────────────────────────────────────────────

  /**
   * Resolves on the first `Welcome`. Transient failures keep retrying in the background;
   * rejects only when retrying cannot help (auth, unknown song) or on `disconnect()`.
   */
  connect(songId: string, token: string): Promise<void> {
    this.disconnect();
    if (songId !== this.songId) {
      this.lastSeenSeq = 0;
      this.headSeq = 0;
    }
    this.songId = songId;
    this.token = token;
    this.wantConnected = true;
    return new Promise<void>((resolve, reject) => {
      this.connectWaiter = { resolve, reject };
      void this.openSocket();
    });
  }

  disconnect(): void {
    this.stop(new Error("Disconnected"));
  }

  private async openSocket(): Promise<void> {
    const epoch = this.epoch;
    this.setStatus("syncing");
    let ticket: string;
    try {
      ({ ticket } = await this.request<{ ticket: string }>("POST", "ws-ticket"));
    } catch (err) {
      if (epoch !== this.epoch) return;
      const retryable =
        !(err instanceof SyncHttpError) || err.status >= 500 || err.status === 408 || err.status === 429;
      if (retryable) this.scheduleReconnect();
      else this.fail(err);
      return;
    }
    if (epoch !== this.epoch) return;

    const ws = this.webSocketFactory(this.wsUrl(ticket));
    this.ws = ws;
    // A failed upgrade or a dead network may never report back on its own.
    this.handshakeTimer = setTimeout(() => this.dropSocket(ws), HANDSHAKE_TIMEOUT_MS);
    ws.onopen = () => {
      this.sendHello();
      this.startPingLoop(ws);
    };
    ws.onmessage = (ev) => {
      if (ws === this.ws) this.handleRawMessage(ev.data);
    };
    ws.onclose = (ev) => {
      if (ws !== this.ws) return;
      if (ev.code === WS_CLOSE_TOKEN_REVOKED) this.fail(new SyncHttpError(401, "forbidden", "Access revoked"));
      else this.dropSocket(ws);
    };
  }

  /** Forgets the socket but keeps the queue; everything un-acked is sent again. */
  private dropSocket(ws: WebSocketLike): void {
    if (ws !== this.ws) return;
    this.detachSocket(1000);
    this.scheduleReconnect();
  }

  private detachSocket(code: number): void {
    const ws = this.ws;
    this.ws = null;
    this.welcomed = false;
    this.caughtUp = false;
    this.pullOutstanding = false;
    this.inFlight = false;
    if (this.pingTimer !== null) clearInterval(this.pingTimer);
    if (this.handshakeTimer !== null) clearTimeout(this.handshakeTimer);
    if (this.previewTimer !== null) clearTimeout(this.previewTimer);
    this.pingTimer = null;
    this.handshakeTimer = null;
    this.previewTimer = null;
    this.pendingPreviews.clear();
    if (this.peers.size > 0) {
      this.peers.clear();
      this.emitPeers();
    }
    ws?.close(code);
  }

  private scheduleReconnect(): void {
    this.setStatus("offline");
    const ceilingMs = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.min(this.reconnectAttempt, 16));
    this.reconnectAttempt += 1;
    // Half jitter, so that peers do not return in lockstep after an outage.
    const delayMs = ceilingMs * (0.5 + 0.5 * this.random());
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.openSocket();
    }, delayMs);
  }

  /** Ends the session for good. */
  private fail(err: Error): void {
    this.stop(err);
    this.fatalError.emit(err);
  }

  private stop(reason: Error): void {
    this.epoch += 1;
    this.wantConnected = false;
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.detachSocket(1000);
    const queued = this.queue;
    this.queue = [];
    // They will never be sent, so they must not stay visible as if they had been.
    if (this.discardLocally(queued)) this.stateChange.emit();
    for (const req of queued) req.reject(reason);
    this.connectWaiter?.reject(reason);
    this.connectWaiter = null;
    this.setStatus("offline");
  }

  private startPingLoop(ws: WebSocketLike): void {
    if (this.pingIntervalMs <= 0) return;
    this.heardSincePing = true;
    this.pingTimer = setInterval(() => {
      if (!this.heardSincePing) {
        this.dropSocket(ws);
        return;
      }
      this.heardSincePing = false;
      // Peers leave without a message, so refresh the roster while there is one to refresh.
      // Alone, use the plain-text ping, which does not wake a hibernating DO.
      if (this.peers.size > 1) this.sendHello();
      else if (this.isOpen()) ws.send("ping");
    }, this.pingIntervalMs);
  }

  private isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === WS_READY_STATE_OPEN;
  }

  private wsUrl(ticket: string): string {
    const base = this.apiBaseUrl.replace(/^http/, "ws");
    return `${base}/api/v1/songs/${encodeURIComponent(this.songId)}/ws?ticket=${encodeURIComponent(ticket)}`;
  }

  // ─── State accessors ───────────────────────────────────────────────────────

  getConnectionStatus(): ConnectionStatus {
    return this.status;
  }

  getRole(): Role {
    return this.role;
  }

  getAssignedActorId(): ActorId | null {
    return this.assignedActorId;
  }

  getSongState(): SongStateDto {
    return this.crdt.getSongState();
  }

  getDiagnostics(): CompileDiagnosticDto[] {
    return this.crdt.compileGraph({ lowLatencyArmedTrackId: null }).diagnostics;
  }

  getLastSeenSeq(): number {
    return this.lastSeenSeq;
  }

  // ─── Durable requests ──────────────────────────────────────────────────────

  /**
   * Stamps the batch, merges it locally (0 RTT) and queues it. The caller's HLC is ignored:
   * this client owns the clock, because only it knows the server offset and remote HLCs.
   * Resolves on the server's ack, which may come after a reconnect.
   */
  async applyBatch(batch: ChangeBatchDto): Promise<BatchAckDto> {
    this.requireEditor("apply batches");
    this.requireQueueRoom();
    if (batch.writes.length > MAX_WRITES_PER_BATCH) {
      throw new Error(`Batch exceeds ${MAX_WRITES_PER_BATCH} writes`);
    }
    const hlc = this.tick();
    const stamped: ChangeBatchDto = { ...batch, hlc };
    this.crdt.applyLocalBatch(stamped);
    const acked = new Promise<BatchAckDto>((resolve, reject) => {
      this.queue.push({
        kind: "apply",
        batchId: stamped.batch_id,
        batch: stamped,
        localHlc: hlc,
        skewRetries: 0,
        headSeqAtSend: 0,
        resolve,
        reject,
      });
    });
    this.flushQueue();
    this.stateChange.emit();
    return acked;
  }

  async revertBatch(targetBatchId: EntityId, label?: string): Promise<BatchAckDto> {
    this.requireEditor("revert batches");
    this.requireQueueRoom();
    // A retry after an unknown outcome must reuse the id so that the server deduplicates it.
    const batchId = this.revertBatchIds.get(targetBatchId) ?? this.uuidFactory();
    this.revertBatchIds.set(targetBatchId, batchId);
    if (this.queue.some((req) => req.batchId === batchId)) throw new Error("Revert already in progress");
    const ack = await new Promise<BatchAckDto>((resolve, reject) => {
      this.queue.push({
        kind: "revert",
        batchId,
        targetBatchId,
        label: label ?? null,
        headSeqAtSend: 0,
        resolve,
        reject,
      });
      this.flushQueue();
    });
    this.revertBatchIds.delete(targetBatchId);
    return ack;
  }

  async undo(): Promise<BatchAckDto | null> {
    if (this.role !== "editor") return null;
    this.requireQueueRoom();
    const batch = this.crdt.buildSelectiveUndo();
    return batch && this.applyBatch(batch);
  }

  async redo(): Promise<BatchAckDto | null> {
    if (this.role !== "editor") return null;
    this.requireQueueRoom();
    const batch = this.crdt.buildSelectiveRedo();
    return batch && this.applyBatch(batch);
  }

  canUndo(): boolean {
    return this.role === "editor" && this.crdt.canUndo();
  }

  canRedo(): boolean {
    return this.role === "editor" && this.crdt.canRedo();
  }

  private requireEditor(action: string): void {
    if (this.role !== "editor") throw new Error(`Forbidden: viewers cannot ${action}`);
  }

  /** Must pass before anything is merged locally, or the edit would exist only here. */
  private requireQueueRoom(): void {
    if (!this.wantConnected) throw new Error("SyncClient is offline");
    if (this.queue.length >= MAX_PENDING_REQUESTS) throw new Error("Too many unsynced edits");
  }

  private flushQueue(): void {
    const req = this.queue[0];
    if (!req || this.inFlight || !this.caughtUp || !this.isOpen()) return;
    this.inFlight = true;
    req.headSeqAtSend = this.headSeq;
    if (req.kind === "revert") {
      this.sendJson({
        type: "revert_batch",
        value: { target_batch_id: req.targetBatchId, new_batch_id: req.batchId, label: req.label },
      });
      return;
    }
    // Stale after a reconnect (new actor) or when an earlier batch was re-stamped past it.
    const { hlc } = req.batch;
    if (hlc.actor_id !== this.assignedActorId || compareStamp(hlc, this.lastSentHlc) <= 0) {
      req.batch = { ...req.batch, hlc: this.tick() };
    }
    this.lastSentHlc = req.batch.hlc;
    this.sendJson({ type: "apply_batch", value: { batch: req.batch } });
  }

  // ─── HTTP ──────────────────────────────────────────────────────────────────

  async fetchHistory(limit = 50): Promise<HistoryEntryDto[]> {
    const pageSize = Math.min(MAX_HISTORY_PAGE_ENTRIES, Math.max(1, Math.floor(limit)));
    return (await this.request<{ entries: HistoryEntryDto[] }>("GET", `history?limit=${pageSize}`)).entries;
  }

  async listAgentTokens(): Promise<AgentTokenSummaryDto[]> {
    this.requireEditor("manage agent tokens");
    return (await this.request<{ tokens: AgentTokenSummaryDto[] }>("GET", "agent-tokens")).tokens;
  }

  async createAgentToken(label: string, role: Role): Promise<{ tokenId: EntityId; secretToken: string }> {
    this.requireEditor("manage agent tokens");
    const created = await this.request<{ token_id: EntityId; secret_token: string }>("POST", "agent-tokens", {
      label,
      role,
    });
    return { tokenId: created.token_id, secretToken: created.secret_token };
  }

  async revokeAgentToken(tokenId: EntityId): Promise<void> {
    this.requireEditor("manage agent tokens");
    await this.request("DELETE", `agent-tokens/${encodeURIComponent(tokenId)}`);
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.token}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await this.fetchImpl(
      `${this.apiBaseUrl}/api/v1/songs/${encodeURIComponent(this.songId)}/${path}`,
      { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
    );
    if (!res.ok) {
      const error = (await res.json().catch(() => null)) as { code?: string; message?: string } | null;
      throw new SyncHttpError(res.status, error?.code ?? "http_error", error?.message ?? `HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  }

  // ─── Ephemeral channel ─────────────────────────────────────────────────────

  /** Remembered and sent again whenever a peer appears that has not heard it. */
  sendPresence(presence: PresenceDto): void {
    this.lastPresence = presence;
    if (!this.caughtUp) return;
    const editor = this.role === "editor";
    const range = editor ? presence.recording_range : null;
    const value: PresenceDto = {
      playhead_sample: Math.round(presence.playhead_sample),
      is_playing: presence.is_playing,
      is_recording: editor && presence.is_recording,
      armed_track_id: editor ? presence.armed_track_id : null,
      recording_range: range && [Math.round(range[0]), Math.round(range[1])],
      cursor: presence.cursor
        ? {
            track_id: presence.cursor.track_id,
            sample: Math.round(presence.cursor.sample),
            ...(presence.cursor.surface !== undefined ? { surface: presence.cursor.surface } : {}),
            ...(presence.cursor.pitch !== undefined
              ? { pitch: Math.max(0, Math.min(127, Math.round(presence.cursor.pitch))) }
              : {}),
          }
        : null,
    };
    if (presence.loop) {
      value.loop = {
        enabled: presence.loop.enabled,
        start_sample: Math.max(0, Math.round(presence.loop.start_sample)),
        end_sample: Math.max(0, Math.round(presence.loop.end_sample)),
      };
    }
    if (presence.selected_track_id) value.selected_track_id = presence.selected_track_id;
    if (presence.dock_tab) value.dock_tab = presence.dock_tab;
    if (presence.focused_plugin_id) value.focused_plugin_id = presence.focused_plugin_id;
    if (presence.viewport && Number.isFinite(presence.viewport.px_per_tick) && presence.viewport.px_per_tick > 0) {
      value.viewport = {
        scroll_sample: Math.max(0, Math.round(presence.viewport.scroll_sample)),
        px_per_tick: Math.round(presence.viewport.px_per_tick * 10_000) / 10_000,
      };
    }
    if (presence.following_actor_id) value.following_actor_id = presence.following_actor_id;

    // Stay within MAX_EPHEMERAL_FRAME_BYTES by dropping lower-priority hints only if needed.
    const msg: ClientMessageDto = { type: "presence", value };
    if (JSON.stringify(msg).length > MAX_EPHEMERAL_FRAME_BYTES) delete value.viewport;
    if (JSON.stringify(msg).length > MAX_EPHEMERAL_FRAME_BYTES) delete value.focused_plugin_id;
    if (JSON.stringify(msg).length > MAX_EPHEMERAL_FRAME_BYTES) value.cursor = null;
    this.sendEphemeral(msg);
  }

  sendLivePreview(preview: LivePreviewDto): void {
    if (this.role !== "editor" || !this.isOpen()) return;
    this.pendingPreviews.set(previewTargetKey(preview.target), preview);
    this.schedulePreview();
  }

  private schedulePreview(): void {
    if (this.previewTimer !== null || this.pendingPreviews.size === 0) return;
    const waitMs = this.lastPreviewSentMs + this.livePreviewIntervalMs - this.nowMs();
    if (waitMs <= 0) this.flushLivePreview();
    else {
      this.previewTimer = setTimeout(() => {
        this.previewTimer = null;
        this.flushLivePreview();
      }, waitMs);
    }
  }

  private flushLivePreview(): void {
    const [next] = this.pendingPreviews;
    if (!next) return;
    const [key, preview] = next;
    this.pendingPreviews.delete(key);
    this.lastPreviewSentMs = this.nowMs();
    this.sendEphemeral({
      type: "live_preview",
      value: { target: previewTargetToWire(preview.target), value: preview.value },
    });
    this.schedulePreview();
  }

  private sendEphemeral(msg: ClientMessageDto): void {
    // An oversized frame would come back as an error that looks like a rejected batch.
    if (JSON.stringify(msg).length <= MAX_EPHEMERAL_FRAME_BYTES) this.sendJson(msg);
  }

  // ─── Incoming messages ─────────────────────────────────────────────────────

  private handleRawMessage(raw: unknown): void {
    this.heardSincePing = true;
    // Plain-text pong sits outside the JSON envelope (ADR 0002 §2.5.A).
    if (typeof raw !== "string" || raw === "pong") return;
    let msg: ServerMessageDto;
    try {
      msg = JSON.parse(raw) as ServerMessageDto;
    } catch {
      return;
    }
    switch (msg.type) {
      case "welcome":
        return this.handleWelcome(msg.value);
      case "delta":
        return this.handleDelta(msg.value);
      case "batch_ack":
        return this.handleBatchAck(msg.value);
      case "error":
        return this.handleError(msg.value);
      case "presence": {
        const { actor_id, ...presence } = msg.value;
        const peer = this.peers.get(actor_id);
        // Nobody announces a join: an unknown sender means the roster is out of date.
        if (!peer) return this.refreshRoster();
        this.peers.set(actor_id, { ...peer, presence });
        return this.emitPeers();
      }
      case "live_preview": {
        const { actor_id, target, value } = msg.value;
        return this.livePreview.emit(actor_id, { target: previewTargetFromWire(target), value });
      }
    }
  }

  private refreshRoster(): void {
    const nowMs = this.nowMs();
    if (nowMs - this.lastRosterRefreshMs < ROSTER_REFRESH_MIN_MS) return;
    this.lastRosterRefreshMs = nowMs;
    this.sendHello();
  }

  /** Answers the handshake and every later roster refresh on the same socket. */
  private handleWelcome(welcome: WelcomeDto): void {
    this.clockOffsetMs = welcome.server_now_ms - this.nowMs();
    if (welcome.assigned_actor_id !== this.assignedActorId) {
      this.assignedActorId = welcome.assigned_actor_id;
      this.lastSentHlc = ZERO_STAMP;
    }
    this.headSeq = this.welcomed ? Math.max(this.headSeq, welcome.head_seq) : welcome.head_seq;
    this.welcomed = true;

    const known = this.peers;
    this.peers = new Map(
      welcome.peers.map((info) => {
        const presence = known.get(info.actor_id)?.presence;
        return [info.actor_id, presence ? { ...info, presence } : { ...info }];
      }),
    );
    const self = this.peers.get(welcome.assigned_actor_id);
    if (self) this.role = self.role;

    if (this.handshakeTimer !== null) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = null;
    this.reconnectAttempt = 0;
    this.emitPeers();
    if (this.caughtUp && this.lastPresence && welcome.peers.some((p) => !known.has(p.actor_id))) {
      this.sendPresence(this.lastPresence);
    }
    // Role and actor have changed even when the status has not.
    this.statusChange.emit(this.status);
    this.connectWaiter?.resolve();
    this.connectWaiter = null;
  }

  /** Merge always; advance the cursor only when contiguous, else pull (ADR 0002 §2.5.B.3). */
  private handleDelta(delta: DeltaDto): void {
    this.crdt.mergeDelta(delta);
    for (const cell of delta.cells) this.observe(cell.hlc);
    this.headSeq = Math.max(this.headSeq, delta.to_seq);

    if (delta.from_seq <= this.lastSeenSeq) {
      this.pullOutstanding = false;
      this.lastSeenSeq = Math.max(this.lastSeenSeq, delta.to_seq);
      if (delta.has_more) this.sendSyncPull();
    } else {
      this.sendSyncPull();
    }
    this.settle();
    if (delta.cells.length > 0 || delta.assets.length > 0) this.stateChange.emit();
    this.seqAdvance.emit(delta.to_seq);
  }

  private handleBatchAck(ack: BatchAckDto): void {
    const index = this.queue.findIndex((req) => req.batchId === ack.batch_id);
    const [req] = index >= 0 ? this.queue.splice(index, 1) : [];
    let changed = ack.superseded_cells.length > 0;
    if (changed) {
      this.crdt.mergeDelta({
        from_seq: ack.server_seq,
        to_seq: ack.server_seq,
        has_more: false,
        assets: [],
        cells: ack.superseded_cells,
      });
      for (const cell of ack.superseded_cells) this.observe(cell.hlc);
    }
    // The server now stores the new stamp, so the local cells need it too. Not before this
    // ack: a cached one means the server kept the original stamp, which is still local.
    if (
      req?.kind === "apply" &&
      req.batch.hlc !== req.localHlc &&
      ack.applied_count > 0 &&
      ack.server_seq > req.headSeqAtSend
    ) {
      this.crdt.applyLocalBatch(req.batch);
      changed = true;
    }
    // Last, because a re-stamp of an acknowledged batch would count as a new edit.
    if (req?.kind === "apply") this.crdt.ackLocalBatch(req.batchId);

    this.headSeq = Math.max(this.headSeq, ack.server_seq);
    if (ack.applied_count > 0 && ack.server_seq === this.lastSeenSeq + 1) {
      this.lastSeenSeq = ack.server_seq;
    } else if (ack.server_seq > this.lastSeenSeq) {
      this.sendSyncPull();
    }
    if (req) {
      this.inFlight = false;
      req.resolve(ack);
    }
    this.settle();
    if (changed) this.stateChange.emit();
    this.seqAdvance.emit(ack.server_seq);
  }

  /** Errors carry no id: the ones that are not about cursors belong to the request in flight. */
  private handleError(err: SyncErrorBodyDto): void {
    if (err.server_now_ms !== null) this.clockOffsetMs = err.server_now_ms - this.nowMs();
    if (err.code === "invalid_cursor") {
      // The server's history is shorter than ours (e.g. restored); merging is idempotent.
      this.pullOutstanding = false;
      if (this.lastSeenSeq === 0) return;
      this.lastSeenSeq = 0;
      this.headSeq = 0;
      return this.sendSyncPull();
    }
    if (err.code === "unsupported_protocol") return this.fail(new SyncProtocolError(err.code, err.message));

    const req = this.inFlight ? this.queue[0] : undefined;
    if (!req) return;
    this.inFlight = false;
    if (err.code === "clock_skew_exceeded" && req.kind === "apply" && req.skewRetries < MAX_CLOCK_SKEW_RETRIES) {
      req.skewRetries += 1;
      // Forget a local clock that ran ahead, but stay past our own last accepted stamp.
      if (this.lastHlc.wall_ms > this.serverNowMs() + MAX_CLOCK_DRIFT_MS) this.lastHlc = ZERO_STAMP;
      if (err.min_hlc && compareStamp(err.min_hlc, this.lastHlc) > 0) this.lastHlc = err.min_hlc;
      req.batch = { ...req.batch, hlc: this.tick() };
      this.lastSentHlc = ZERO_STAMP;
    } else {
      this.queue.shift();
      if (req.kind === "revert") this.revertBatchIds.delete(req.targetBatchId);
      const changed = this.discardLocally([req]);
      req.reject(new SyncProtocolError(err.code, err.message));
      if (changed) this.stateChange.emit();
    }
    this.flushQueue();
  }

  /** Takes optimistic edits back, newest first. Returns whether any were applied. */
  private discardLocally(requests: readonly PendingRequest[]): boolean {
    let changed = false;
    for (const req of [...requests].reverse()) {
      if (req.kind === "apply" && this.crdt.discardLocalBatch(req.batchId)) changed = true;
    }
    return changed;
  }

  /** Re-evaluates status after a cursor change and releases the queue once caught up. */
  private settle(): void {
    if (!this.welcomed || this.lastSeenSeq < this.headSeq) {
      this.setStatus("syncing");
    } else {
      const firstCatchUp = !this.caughtUp;
      this.caughtUp = true;
      this.setStatus("synced");
      if (firstCatchUp && this.lastPresence) this.sendPresence(this.lastPresence);
    }
    this.flushQueue();
  }

  // ─── Hybrid logical clock (ADR 0002 §2.2) ──────────────────────────────────

  private serverNowMs(): number {
    return Math.max(0, Math.floor(this.nowMs() + this.clockOffsetMs));
  }

  private tick(): HlcDto {
    const nowMs = this.serverNowMs();
    const { wall_ms, counter } = this.lastHlc;
    if (nowMs > wall_ms) this.lastHlc = { wall_ms: nowMs, counter: 0 };
    else if (counter < MAX_HLC_COUNTER) this.lastHlc = { wall_ms, counter: counter + 1 };
    else this.lastHlc = { wall_ms: wall_ms + 1, counter: 0 };
    const { wall_ms: wall, counter: count } = this.lastHlc;
    return { wall_ms: wall, counter: count, actor_id: this.assignedActorId ?? this.provisionalActorId };
  }

  private observe(remote: HlcDto): void {
    if (remote.wall_ms > this.serverNowMs() + MAX_CLOCK_DRIFT_MS) return;
    if (compareStamp(remote, this.lastHlc) > 0) {
      this.lastHlc = { wall_ms: remote.wall_ms, counter: remote.counter };
    }
  }

  // ─── Outgoing helpers ──────────────────────────────────────────────────────

  private sendHello(): void {
    this.sendJson({ type: "hello", value: { protocol_version: PROTOCOL_VERSION, since_seq: this.lastSeenSeq } });
  }

  /** One pull at a time: its reply covers every delta that arrived before it. */
  private sendSyncPull(): void {
    if (this.pullOutstanding) return;
    this.pullOutstanding = true;
    this.sendJson({ type: "sync_pull", value: { since_seq: this.lastSeenSeq } });
  }

  private sendJson(msg: ClientMessageDto): void {
    if (this.isOpen()) this.ws!.send(JSON.stringify(msg));
  }

  private setStatus(next: ConnectionStatus): void {
    if (this.status === next) return;
    this.status = next;
    this.statusChange.emit(next);
  }

  private emitPeers(): void {
    this.presenceChange.emit([...this.peers.values()]);
  }
}
