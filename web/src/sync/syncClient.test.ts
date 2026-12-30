import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PROTOCOL_VERSION,
  TableId,
  TrackField,
  type BatchAckDto,
  type CellEntryDto,
  type ChangeBatchDto,
  type DeltaDto,
  type PresenceDto,
  type Role,
  type ServerMessageDto,
  type SyncErrorBodyDto,
} from "../contracts";
import { createDemoSongState } from "../state/demoSong";
import { generateUuidV7 } from "../state/id";
import { MockCrdtEngine } from "../state/mockCrdtEngine";
import {
  MAX_PENDING_REQUESTS,
  SyncClient,
  WS_CLOSE_TOKEN_REVOKED,
  WS_READY_STATE_OPEN,
  type WebSocketLike,
} from "./syncClient";

const T0 = 1_700_000_000_000;
const actor = (n: number) => `01940000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const BASS = "01940000-0000-7000-8000-000000000003";
const PRESENCE: PresenceDto = {
  playhead_sample: 12.6,
  is_playing: true,
  is_recording: true,
  armed_track_id: BASS,
  recording_range: [0.4, 12.6],
  cursor: null,
};

class FakeWebSocket implements WebSocketLike {
  readyState = WS_READY_STATE_OPEN;
  onopen: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code?: number }) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  readonly sent: string[] = [];
  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
  }
  drop(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  emit(msg: ServerMessageDto): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  welcome(actorId: string, headSeq: number, role: Role = "editor", others: string[] = []): void {
    this.emit({
      type: "welcome",
      value: {
        server_now_ms: Date.now(),
        head_seq: headSeq,
        assigned_actor_id: actorId,
        peers: [actorId, ...others].map((actor_id) => ({
          actor_id,
          actor_kind: "human" as const,
          display_name: "P",
          role,
        })),
      },
    });
  }
  delta(from_seq: number, to_seq: number, extra: Partial<DeltaDto> = {}): void {
    this.emit({ type: "delta", value: { from_seq, to_seq, has_more: false, assets: [], cells: [], ...extra } });
  }
  ack(batch_id: string, server_seq: number, extra: Partial<BatchAckDto> = {}): void {
    this.emit({
      type: "batch_ack",
      value: { batch_id, server_seq, applied_count: 1, superseded_cells: [], skipped_conflicts: 0, ...extra },
    });
  }
  error(code: SyncErrorBodyDto["code"], extra: Partial<SyncErrorBodyDto> = {}): void {
    this.emit({ type: "error", value: { code, message: "no", server_now_ms: Date.now(), min_hlc: null, ...extra } });
  }
  messages(type: string): Array<{ value: unknown }> {
    return this.sent.filter((s) => s !== "ping").map((s) => JSON.parse(s)).filter((m) => m.type === type);
  }
  batches(): ChangeBatchDto[] {
    return this.messages("apply_batch").map((m) => (m.value as { batch: ChangeBatchDto }).batch);
  }
}

function gainBatch(value: number): ChangeBatchDto {
  return {
    batch_id: generateUuidV7(),
    hlc: { wall_ms: 0, counter: 0, actor_id: "" },
    label: "Gain",
    assets: [],
    writes: [
      [
        { table: TableId.Track, entity_id: BASS, field_id: TrackField.GainDb },
        { type: "finite_f32", value },
      ],
    ],
  };
}

function setup(respond?: (url: string) => Response | Promise<Response> | undefined) {
  const crdt = new MockCrdtEngine(createDemoSongState());
  const sockets: FakeWebSocket[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const custom = await respond?.(String(input));
    if (custom) return custom;
    if (String(input).endsWith("/ws-ticket")) return Response.json({ ticket: `ticket ${sockets.length}` });
    return Response.json({ entries: [], tokens: [] });
  });
  const client = new SyncClient({
    apiBaseUrl: "https://daw.example.com",
    crdt,
    fetchImpl: fetchMock as unknown as typeof fetch,
    random: () => 1,
    webSocketFactory: (url) => {
      const ws = new FakeWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });
  const gainDb = () => crdt.getSongState().tracks[BASS].gain_db;
  return { client, crdt, sockets, fetchMock, gainDb };
}

/** Connected and caught up at seq 1. */
async function connected(role: Role = "editor") {
  const ctx = setup();
  const done = ctx.client.connect("song-1", "jwt-abc");
  await vi.advanceTimersByTimeAsync(0);
  const ws = ctx.sockets[0];
  ws.onopen?.({});
  ws.welcome(actor(1), 1, role);
  await done;
  ws.delta(0, 1);
  return { ...ctx, ws };
}

async function reconnect(ctx: { sockets: FakeWebSocket[] }, actorId: string, headSeq: number) {
  ctx.sockets.at(-1)!.drop();
  await vi.advanceTimersByTimeAsync(500);
  const ws = ctx.sockets.at(-1)!;
  ws.onopen?.({});
  ws.welcome(actorId, headSeq);
  return ws;
}

describe("SyncClient (ADR 0002 §2.5)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("handshake", () => {
    it("trades the token for a ticket, then says hello", async () => {
      const { client, ws, fetchMock } = await connected();
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe("https://daw.example.com/api/v1/songs/song-1/ws-ticket");
      expect(init?.headers).toMatchObject({ Authorization: "Bearer jwt-abc" });
      expect(ws.url).toBe("wss://daw.example.com/api/v1/songs/song-1/ws?ticket=ticket%200");
      expect(JSON.parse(ws.sent[0])).toEqual({ type: "hello", value: { protocol_version: PROTOCOL_VERSION, since_seq: 0 } });
      expect(client.getConnectionStatus()).toBe("synced");
      expect(client.getAssignedActorId()).toBe(actor(1));
      expect(client.getRole()).toBe("editor");
    });

    it("gives up on a rejected token but keeps trying when the server is down", async () => {
      const denied = setup(() => Response.json({ code: "forbidden", message: "bad token" }, { status: 401 }));
      const fatal = vi.fn();
      denied.client.onFatalError(fatal);
      await expect(denied.client.connect("s", "t")).rejects.toMatchObject({ status: 401, code: "forbidden" });
      expect(fatal).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(denied.fetchMock).toHaveBeenCalledTimes(1);

      const down = setup(() => new Response("oops", { status: 503 }));
      const attempts: number[] = [];
      down.fetchMock.mockImplementation(async () => {
        attempts.push(Date.now());
        return new Response("oops", { status: 503 });
      });
      down.client.connect("s", "t").catch(() => undefined);
      await vi.advanceTimersByTimeAsync(130_000);
      const gaps = attempts.slice(1).map((t, i) => t - attempts[i]);
      expect(gaps.slice(0, 8)).toEqual([500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
      down.client.disconnect();
    });

    it("ends the session when access is revoked", async () => {
      const { client, ws, sockets } = await connected();
      const fatal = vi.fn();
      client.onFatalError(fatal);
      ws.drop(WS_CLOSE_TOKEN_REVOKED);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fatal).toHaveBeenCalledTimes(1);
      expect(sockets).toHaveLength(1);
      expect(client.getConnectionStatus()).toBe("offline");
    });

    it("stops for good when the server speaks a newer protocol", async () => {
      const { client, ws, sockets } = await connected();
      const fatal = vi.fn();
      client.onFatalError(fatal);
      ws.error("unsupported_protocol");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fatal).toHaveBeenCalledTimes(1);
      expect(fatal.mock.calls[0][0]).toMatchObject({ code: "unsupported_protocol" });
      expect(sockets).toHaveLength(1);
      expect(client.getConnectionStatus()).toBe("offline");
    });

    it("replaces a socket that stops answering pings", async () => {
      const { client, ws, sockets } = await connected();
      await vi.advanceTimersByTimeAsync(25_000);
      expect(ws.sent.at(-1)).toBe("ping");
      ws.onmessage?.({ data: "pong" });
      await vi.advanceTimersByTimeAsync(25_000);
      expect(client.getConnectionStatus()).toBe("synced");
      await vi.advanceTimersByTimeAsync(25_600);
      expect(sockets).toHaveLength(2);
      client.disconnect();
    });
  });

  describe("cursor", () => {
    it("pulls on a gap without advancing, then catches up", async () => {
      const { client, ws } = await connected();
      ws.delta(4, 5);
      expect(client.getLastSeenSeq()).toBe(1);
      expect(client.getConnectionStatus()).toBe("syncing");
      ws.delta(5, 6); // still one pull
      expect(ws.messages("sync_pull")).toEqual([{ type: "sync_pull", value: { since_seq: 1 } }]);
      ws.delta(1, 6);
      expect(client.getLastSeenSeq()).toBe(6);
      expect(client.getConnectionStatus()).toBe("synced");
    });

    it("keeps pulling while there is more", async () => {
      const { ws } = await connected();
      ws.delta(1, 500, { has_more: true });
      expect(ws.messages("sync_pull").at(-1)?.value).toEqual({ since_seq: 500 });
    });

    it("never advances on an ack with applied_count 0", async () => {
      const { client, ws } = await connected();
      const batch = gainBatch(-9);
      const acked = client.applyBatch(batch);
      ws.ack(batch.batch_id, 3, { applied_count: 0 });
      await acked;
      expect(client.getLastSeenSeq()).toBe(1);
      expect(ws.messages("sync_pull").at(-1)?.value).toEqual({ since_seq: 1 });
    });

    it("starts over when the server does not know the cursor", async () => {
      const { client, ws } = await connected();
      ws.error("invalid_cursor");
      expect(client.getLastSeenSeq()).toBe(0);
      expect(ws.messages("sync_pull").at(-1)?.value).toEqual({ since_seq: 0 });
    });
  });

  describe("edits", () => {
    it("stamps with its own clock and actor, and sends one at a time", async () => {
      const { client, ws } = await connected();
      const [a, b] = [gainBatch(-9), gainBatch(-12)];
      const acks = [client.applyBatch(a), client.applyBatch(b)];
      expect(ws.batches()).toHaveLength(1);
      expect(ws.batches()[0].hlc).toEqual({ wall_ms: T0, counter: 0, actor_id: actor(1) });
      expect(ws.batches()[0].writes[0][0].table).toBe(2);
      ws.ack(a.batch_id, 2);
      ws.ack(b.batch_id, 3);
      await Promise.all(acks);
      expect(ws.batches()[1].hlc).toEqual({ wall_ms: T0, counter: 1, actor_id: actor(1) });
      expect(client.getLastSeenSeq()).toBe(3);
    });

    it("queues offline edits and sends them after reconnecting, same id, new actor and HLC", async () => {
      const ctx = await connected();
      const batch = gainBatch(-9);
      ctx.ws.drop();
      const acked = ctx.client.applyBatch(batch);
      expect(ctx.gainDb()).toBe(-9);
      await vi.advanceTimersByTimeAsync(500);
      const ws = ctx.sockets[1];
      ws.onopen?.({});
      expect(JSON.parse(ws.sent[0]).value.since_seq).toBe(1);
      ws.welcome(actor(2), 5);
      expect(ws.batches()).toHaveLength(0); // not before catching up
      ws.delta(1, 5);
      expect(ws.batches()[0]).toMatchObject({
        batch_id: batch.batch_id,
        hlc: { wall_ms: T0 + 500, actor_id: actor(2) },
      });

      const calls: string[] = [];
      const apply = vi.spyOn(ctx.crdt, "applyLocalBatch").mockImplementation((b) => void calls.push(`apply ${b.batch_id}`));
      vi.spyOn(ctx.crdt, "ackLocalBatch").mockImplementation((id) => calls.push(`ack ${id}`) > 0);
      ws.ack(batch.batch_id, 6);
      await acked;
      expect(calls).toEqual([`apply ${batch.batch_id}`, `ack ${batch.batch_id}`]);
      expect(apply.mock.calls[0][0].hlc.actor_id).toBe(actor(2));
    });

    it("accepts a cached ack after reconnecting without re-stamping what is stored", async () => {
      const ctx = await connected();
      const batch = gainBatch(-9);
      const acked = ctx.client.applyBatch(batch); // committed as seq 2, but the ack is lost
      const ws = await reconnect(ctx, actor(2), 2);
      ws.delta(1, 2);
      const apply = vi.spyOn(ctx.crdt, "applyLocalBatch");
      const ack = vi.spyOn(ctx.crdt, "ackLocalBatch");
      ws.ack(batch.batch_id, 2);
      expect((await acked).server_seq).toBe(2);
      expect(apply).not.toHaveBeenCalled();
      expect(ack).toHaveBeenCalledWith(batch.batch_id);
      expect(ctx.crdt.discardLocalBatch(batch.batch_id)).toBe(false);
      expect(ctx.crdt.canUndo()).toBe(true);
    });

    it("leaves one undo step behind after an edit was re-stamped", async () => {
      const ctx = await connected();
      const batch = gainBatch(-9);
      const acked = ctx.client.applyBatch(batch);
      const ws = await reconnect(ctx, actor(2), 1);
      ws.delta(1, 1);
      ws.ack(batch.batch_id, 2);
      await acked;
      void ctx.client.undo();
      expect(ctx.gainDb()).toBe(-4);
      expect(ctx.client.canUndo()).toBe(false);
      expect(ctx.client.canRedo()).toBe(true);
    });

    it("refuses before touching local state when the queue is full or it was never connected", async () => {
      const { client, crdt, ws, gainDb } = await connected();
      ws.drop();
      for (let i = 0; i < MAX_PENDING_REQUESTS; i += 1) client.applyBatch(gainBatch(-9)).catch(() => undefined);
      await expect(client.applyBatch(gainBatch(-50))).rejects.toThrow("Too many unsynced edits");
      expect(gainDb()).toBe(-9);
      expect(MAX_PENDING_REQUESTS).toBeLessThanOrEqual(500);

      client.disconnect(); // nothing queued will ever be sent
      expect(gainDb()).toBe(-4);
      const apply = vi.spyOn(crdt, "applyLocalBatch");
      await expect(client.applyBatch(gainBatch(-50))).rejects.toThrow("offline");
      expect(apply).not.toHaveBeenCalled();
    });

    it("re-stamps and retries after a clock jump, then rolls forward", async () => {
      const { client, ws, gainDb } = await connected();
      const serverNow = T0 + 10;
      vi.setSystemTime(T0 + 600_000);
      const batch = gainBatch(-9);
      const acked = client.applyBatch(batch);
      ws.error("clock_skew_exceeded", {
        server_now_ms: serverNow,
        min_hlc: { wall_ms: serverNow, counter: 5, actor_id: actor(1) },
      });
      const [, retry] = ws.batches();
      expect(retry).toMatchObject({ batch_id: batch.batch_id, hlc: { wall_ms: serverNow, counter: 6 } });
      ws.ack(batch.batch_id, 2);
      await acked;
      expect(gainDb()).toBe(-9);
      // A peer's later edit must win: the bad local stamp is gone.
      ws.delta(2, 3, {
        cells: [
          {
            key: { table: TableId.Track, entity_id: BASS, field_id: TrackField.GainDb },
            value: { type: "finite_f32", value: -30 },
            hlc: { wall_ms: serverNow + 1, counter: 0, actor_id: actor(7) },
          },
        ],
      });
      expect(gainDb()).toBe(-30);
    });

    it("rolls a permanently rejected edit back and carries on with the next", async () => {
      const { client, ws, gainDb } = await connected();
      const changed = vi.fn();
      const [bad, good] = [gainBatch(-9), gainBatch(-12)];
      const rejected = client.applyBatch(bad);
      const accepted = client.applyBatch(good);
      client.onStateChange(changed);
      ws.error("invalid_batch");
      await expect(rejected).rejects.toMatchObject({ code: "invalid_batch" });
      expect(changed).toHaveBeenCalled();
      expect(gainDb()).toBe(-12);
      expect(ws.batches().at(-1)?.batch_id).toBe(good.batch_id);
      ws.error("invalid_batch");
      await expect(accepted).rejects.toThrow();
      expect(gainDb()).toBe(-4);
      expect(client.canUndo()).toBe(false);
    });

    it("merges what beat an edit, as reported in its ack", async () => {
      const { client, ws, gainDb } = await connected();
      const batch = gainBatch(-9);
      const acked = client.applyBatch(batch);
      const winner: CellEntryDto = {
        key: batch.writes[0][0],
        value: { type: "finite_f32", value: -20 },
        hlc: { wall_ms: T0 + 50, counter: 0, actor_id: actor(9) },
      };
      ws.ack(batch.batch_id, 2, { applied_count: 0, superseded_cells: [winner] });
      await acked;
      expect(gainDb()).toBe(-20);
    });

    it("reverts: the Delta comes first, then the ack; a retry reuses the id", async () => {
      const ctx = await connected();
      const target = generateUuidV7();
      const reverted = ctx.client.revertBatch(target, "Revert");
      const sent = ctx.ws.messages("revert_batch")[0].value as { new_batch_id: string };
      expect(sent).toMatchObject({ target_batch_id: target, label: "Revert" });
      const ws = await reconnect(ctx, actor(2), 1);
      ws.delta(1, 1);
      expect(ws.messages("revert_batch")[0].value).toEqual(sent);
      ws.delta(1, 2);
      ws.ack(sent.new_batch_id, 2, { skipped_conflicts: 3 });
      expect((await reverted).skipped_conflicts).toBe(3);
      expect(ctx.client.getLastSeenSeq()).toBe(2);
    });
  });

  describe("presence and previews", () => {
    it("sends integers, and tells new peers where it is", async () => {
      const { client, ws } = await connected();
      client.sendPresence(PRESENCE);
      expect(ws.messages("presence")[0].value).toMatchObject({ playhead_sample: 13, recording_range: [0, 13] });
      ws.emit({ type: "presence", value: { ...PRESENCE, actor_id: actor(3) } });
      expect(ws.messages("hello")).toHaveLength(2); // unknown sender: refresh the roster
      ws.welcome(actor(1), 1, "editor", [actor(3)]);
      expect(ws.messages("presence")).toHaveLength(2);
    });

    it("keeps presence by actor and forgets it when the roster drops them", async () => {
      const { client, ws } = await connected();
      const seen: number[] = [];
      client.onPresenceChange((peers) => seen.push(peers.filter((p) => p.presence).length));
      ws.welcome(actor(1), 1, "editor", [actor(3)]);
      ws.emit({ type: "presence", value: { ...PRESENCE, actor_id: actor(3) } });
      ws.welcome(actor(1), 1);
      expect(seen).toEqual([0, 1, 0]);
    });

    it("throttles previews below 30 Hz and always sends the last value", async () => {
      const { client, ws } = await connected();
      for (let i = 0; i < 20; i += 1) {
        client.sendLivePreview({ target: { kind: "track_gain", trackId: BASS }, value: -i });
        await vi.advanceTimersByTimeAsync(16);
      }
      await vi.advanceTimersByTimeAsync(100);
      const previews = ws.messages("live_preview");
      expect(previews.length).toBeLessThanOrEqual(11);
      expect(previews.at(-1)?.value).toEqual({
        target: { type: "track_gain", value: { track_id: BASS } },
        value: -19,
      });
    });

    it("takes turns between the parameters of one drag, at the same rate", async () => {
      const { client, ws } = await connected();
      for (let i = 0; i < 20; i += 1) {
        client.sendLivePreview({ target: { kind: "track_gain", trackId: BASS }, value: -i });
        client.sendLivePreview({ target: { kind: "track_pan", trackId: BASS }, value: i / 100 });
        await vi.advanceTimersByTimeAsync(16);
      }
      await vi.advanceTimersByTimeAsync(100);
      const previews = ws.messages("live_preview").map((m) => m.value as { target: { type: string }; value: number });
      expect(previews.length).toBeLessThanOrEqual(12);
      const of = (type: string) => previews.filter((p) => p.target.type === type).map((p) => p.value);
      expect(of("track_gain").length).toBeGreaterThanOrEqual(5);
      expect(of("track_pan").length).toBeGreaterThanOrEqual(5);
      expect([of("track_gain").at(-1), of("track_pan").at(-1)]).toEqual([-19, 0.19]);
    });

    it("serializes extended PRD 0023 presence fields and stays under the 512 B ephemeral limit", async () => {
      const { client, ws } = await connected();
      const pluginId = "01940000-0000-7000-8000-000000000101";
      client.sendPresence({
        playhead_sample: 48_000.4,
        is_playing: true,
        is_recording: false,
        armed_track_id: null,
        recording_range: null,
        cursor: { track_id: BASS, sample: 96_000.6, surface: "piano_roll", pitch: 60.4 },
        loop: { enabled: true, start_sample: 0, end_sample: 192_000.2 },
        selected_track_id: BASS,
        dock_tab: "notes",
        focused_plugin_id: null,
        viewport: { scroll_sample: 24_000.7, px_per_tick: 0.050000000000000003 },
        following_actor_id: null,
      });
      const sent = ws.messages("presence")[0].value as PresenceDto;
      expect(sent).toEqual({
        playhead_sample: 48_000,
        is_playing: true,
        is_recording: false,
        armed_track_id: null,
        recording_range: null,
        cursor: { track_id: BASS, sample: 96_001, surface: "piano_roll", pitch: 60 },
        loop: { enabled: true, start_sample: 0, end_sample: 192_000 },
        selected_track_id: BASS,
        dock_tab: "notes",
        viewport: { scroll_sample: 24_001, px_per_tick: 0.05 },
      });

      // Even with every UUID field populated simultaneously, the frame is trimmed to fit <= 512 B rather than dropped.
      client.sendPresence({
        playhead_sample: 172_800_000,
        is_playing: true,
        is_recording: true,
        armed_track_id: BASS,
        recording_range: [0, 172_800_000],
        cursor: { track_id: BASS, sample: 172_800_000, surface: "piano_roll", pitch: 127 },
        loop: { enabled: true, start_sample: 0, end_sample: 172_800_000 },
        selected_track_id: BASS,
        dock_tab: "fx",
        focused_plugin_id: pluginId,
        viewport: { scroll_sample: 172_800_000, px_per_tick: 0.1234 },
        following_actor_id: actor(9),
      });
      expect(ws.messages("presence")).toHaveLength(2);
      const rawFrame = ws.sent.at(-1)!;
      expect(rawFrame.length).toBeLessThanOrEqual(512);
      expect((JSON.parse(rawFrame).value as PresenceDto).following_actor_id).toBe(actor(9));
    });
  });

  it("holds viewers back from everything that edits", async () => {
    const { client, ws } = await connected("viewer");
    client.sendLivePreview({ target: { kind: "track_gain", trackId: BASS }, value: -2 });
    client.sendPresence(PRESENCE);
    expect(ws.messages("live_preview")).toHaveLength(0);
    expect(ws.messages("presence")[0].value).toMatchObject({ is_recording: false, armed_track_id: null });
    await expect(client.applyBatch(gainBatch(-9))).rejects.toThrow(/Forbidden/);
    await expect(client.revertBatch("x")).rejects.toThrow(/Forbidden/);
    await expect(client.listAgentTokens()).rejects.toThrow(/Forbidden/);
    expect(await client.undo()).toBeNull();
  });
});
