# ADR 0002: Relational HLC-CRDT & Durable Objects Sync Protocol

- **Status:** Accepted (v3 — Final Audit Complete)
- **Date:** 2026-12-29
- **Owned Crates / Packages:**
  - `crates/daw-crdt` (Chunk 2 — Pure CRDT engine, HLC, delta sync, local selective undo, golden validation vectors, DST fuzzer)
  - `workers/sync-server` (Chunk 6 — Cloudflare Worker, SQLite Durable Object, stateless R2 chunk & peaks API, auth & agent tokens)

---

## 1. Context & Problem

The DAW is **online-first** for live multiplayer and AI agent collaboration, while adopting a **CRDT** from first principles so concurrent humans, AI agents, and briefly disconnected tabs always converge without fragile rebase/rollback code.

The sync layer must guarantee:
1. **Bit-exact convergence with global audio invariants** (cycles, fades, deleted parents).
2. **Near-\$0 idle hosting** via Cloudflare Durable Object WebSocket Hibernation.
3. **Zero R2 egress, zero DO wakeups, BLAKE3 integrity, and `COEP`-safe chunk/peaks delivery**.
4. **High-frequency fader drags without SQLite bloat** via ephemeral `LivePreview`.
5. **Safe per-actor & per-agent selective undo/revert** without HLC collisions or clobbering concurrent work.
6. **Parallel Chunk 2 & Chunk 6 development** with zero Rust↔TS validation drift.

---

## 2. Decisions

### 2.1 Minimal CRDT Algebra: Two Primitives

#### Primitive A: Cell-Level LWW-Register Map (All Mutable Song State)
Every mutable field maps 1-to-1 to `(table_id: u8, entity_id: [u8; 16], field_id: u32)`:

```rust
#[repr(u8)]
pub enum TableId {
    SongMeta = 0, TempoEvent = 1, Track = 2, Clip = 3,
    Plugin = 4, PluginParam = 5, Automation = 6, Route = 7,
}

pub struct CellKey {
    pub table: TableId,       // u8
    pub entity_id: EntityId,  // UUIDv7 (EntityId::NIL for SongMeta; plugin_id for PluginParam)
    pub field_id: u32,        // Canonical numeric FieldId enum per table; opaque param_id for PluginParam
}

pub struct Hlc {
    pub wall_ms: u64,         // Physical UTC ms (bounded <= Number::MAX_SAFE_INTEGER)
    pub counter: u16,         // Monotonic logical tie-breaker within same ms
    pub actor_id: ActorId,    // Unsigned 16-byte lexicographic tie-breaker (matches SQLite BLOB memcmp)
}

pub struct CellEntry {
    pub key: CellKey,
    pub value: CellValue,
    pub hlc: Hlc,
}
```

- **Canonical JSON wire tagging (`#[serde(tag = "type", content = "value", rename_all = "snake_case")]`)** for `CellValue`, `TimelinePos`, `AutomationTarget`, `PreviewTarget`, and `SyncMessage`, frozen in Chunk 2's golden validation vectors:
  - `CellValue`: `Unset` (reverting newly-set `PluginParam`s to plugin defaults), `Bool(bool)`, `U8(u8)`, `U32(u32)`, `U64(u64)`, `FiniteF32(FiniteF32)`, `EntityId(EntityId)`, `OptEntityId(Option<EntityId>)`, `AssetHash(AssetHash)`, `Rank(Rank)`, `TimelinePos(TimelinePos)`, `AutomationTarget(AutomationTarget)`, `EnumTag(u8)` (using ADR 0001 §2.3 frozen `#[repr(u8)]` discriminants), `Str(String)`.
  - All JSON `u64` wire integers (`wall_ms`, `since_seq`, `CellValue::U64`) are bounded `0..=9_007_199_254_740_991` (`Number.MAX_SAFE_INTEGER`, or tighter ADR 0001 limits) so JS `JSON.parse` and SQLite signed `INTEGER` never lose precision.
  - `ClipKind::Audio` flattens to independent per-field cells (`KindTag`, `AssetHash`, `AssetOffsetSamples`, `LengthSamples`, `GainDb`, `FadeInSamples`, `FadeOutSamples`).

**Merge rule (commutative, associative, idempotent):**
```rust
pub fn merge_cell(current: &mut CellEntry, incoming: CellEntry) -> bool {
    if incoming.hlc > current.hlc {
        *current = incoming;
        true
    } else {
        debug_assert!(incoming.hlc < current.hlc || incoming.value == current.value);
        false
    }
}
```

#### Primitive B: Immutable `AudioAsset` Semilattice (G-Set + `max(peaks_hash)`)
- **Canonical BLAKE3 `AssetHash` preimage (using ADR 0001 `AudioCodec` `#[repr(u8)]`: `Flac = 0`, `PcmF32Le = 1`):**
  `BLAKE3("daw-asset-v1" || sample_rate_hz.to_le_bytes() || [channels] || total_samples.to_le_bytes() || [codec_tag] || (chunk_hashes.len() as u32).to_le_bytes() || chunk_hashes[0..N])`
- **Commutative merge on `AssetHash` collision:**
  1. Verify `incoming.hash == compute_asset_hash(&incoming)` and that all hashed fields (`sample_rate_hz`, `channels`, `total_samples`, `codec`, `chunk_hashes`) match `current` exactly.
  2. Merge `peaks_hash` via join-semilattice: `current.peaks_hash = max(current.peaks_hash, incoming.peaks_hash)`. In the DO, `server_seq` bumps **iff** `incoming.peaks_hash > current.peaks_hash`.

---

### 2.2 Hybrid Logical Clock (HLC) Rules & Clock-Skew Protection

Let `self.last = (l_wall, l_cnt)` for local actor `actor_id` with drift-adjusted physical clock `now_ms`:

1. **Local tick (`HlcClock::tick(now_ms) -> Result<Hlc, ClockError>`):**
   - If `now_ms > l_wall`: `(next_wall, next_cnt) = (now_ms, 0)`
   - Else: `next_wall = l_wall`; `next_cnt = l_cnt.checked_add(1).ok_or(ClockError::CounterOverflow)?`
   - Store `(next_wall, next_cnt)` and return `Hlc { wall_ms: next_wall, counter: next_cnt, actor_id }`.
2. **Remote observe (`HlcClock::observe(remote: Hlc, now_ms) -> Result<(), ClockError>`):**
   - *Design invariant:* `observe` does **not** mint a timestamp and MUST NOT increment `counter` (preventing `u16` `CounterOverflow` when catching up on 65k+ cells within 1 ms!).
   - Drift guard: if `remote.wall_ms > now_ms.saturating_add(MAX_CLOCK_DRIFT_MS)` return `Err(ClockError::ClockSkewExceeded)`.
   - Absorb without `+1`: `self.last = max(self.last, (remote.wall_ms, remote.counter))`. The subsequent `tick(now_ms)` satisfies all 4 Kulkarni et al. causality cases strictly above both `l` and `remote`.
   - When merging an authoritative DO `Delta`, always merge cells unconditionally into `CrdtStore` and only call `observe` if within drift (refreshing `clock_offset_ms` from `Welcome` / `GET /sync` / `Error.server_now_ms`).
3. **Server drift guard & client recovery:**
   - Hard limit: `MAX_CLOCK_DRIFT_MS = 60_000` (60 s).
   - DO rejects any `ChangeBatch` with `batch.hlc.wall_ms > server_now_ms + MAX_CLOCK_DRIFT_MS` (`SyncErrorCode::ClockSkewExceeded { server_now_ms, min_hlc }`). Client updates `clock_offset_ms`, re-stamps its un-acked queued batch via `tick()`, and retries.

---

### 2.3 Atomic `ChangeBatch`, Immutability & Materialization

```rust
pub struct ChangeBatch {
    pub batch_id: EntityId,                // UUIDv7 idempotency key
    pub hlc: Hlc,                          // Single hoisted HLC for all writes in this batch
    pub label: String,                     // Max 128 UTF-8 bytes, no NUL bytes
    pub assets: Vec<AudioAsset>,           // Bounded: MAX_ASSETS_PER_BATCH = 4
    pub writes: Vec<(CellKey, CellValue)>, // Bounded: MAX_WRITES_PER_BATCH = 1_024; unique CellKeys required
}
```

**Per-cell / per-batch ingress validation (`BatchValidator` scope — cross-cell/graph conflicts resolved in `daw-graph::compile_into`):**
- Raw JSON payload `<= MAX_BATCH_JSON_BYTES` (`524_288` B); no duplicate `CellKey`s in `writes`.
- `batch.hlc.actor_id` MUST match the caller's bound `actor_id` and strictly advance the caller's monotonic `last_hlc` (both WS and HTTP!).
- **Entity-creation completeness:** Creating a new entity MUST write all fields of that entity in the same batch (including `OptEntityId(None)`).
- **Immutable seeded & Master guards:**
  - Seeded at `server_seq = 1` with `Hlc { wall_ms: 0, counter: 0, actor_id: server_actor_id }` (so any valid client edit immediately overrides mutable defaults like `title` even under slight negative NTP skew!).
  - Reject any `ApplyBatch` modifying `SongMeta.{master_track_id, sample_rate_hz, ppq}`, modifying `Master.{kind, deleted, output_track_id}`, or setting `TrackField::Kind = TrackKind::Master` on any `entity_id != master_track_id`.

**Materialization (`daw_crdt::materialize(&CrdtStore) -> (SongState, Vec<MaterializeDiagnostic>)`):**
- Reconstructs canonical `daw_model::SongState`, omitting `CellValue::Unset` `PluginParam`s.
- Excludes incomplete entities (`MaterializeDiagnostic::IncompleteEntity(id)`); keeps clips referencing unhydrated assets (`MaterializeDiagnostic::MissingAsset(clip_id, asset_hash)`).

---

### 2.4 Durable Object SQLite Schema & Atomicity

1 SQLite-backed Durable Object per song (`env.SONG_DO.getByName(song_id)`). `server_seq` bumps **only when a batch produces `>= 1` winning cell or asset update** (no bump on duplicate `batch_id` or 0-win batches).

```sql
CREATE TABLE IF NOT EXISTS song_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    server_seq INTEGER NOT NULL DEFAULT 0,
    server_actor_id BLOB NOT NULL,        -- 16-byte UUIDv4 minted once at creation
    server_hlc_wall_ms INTEGER NOT NULL DEFAULT 0,
    server_hlc_counter INTEGER NOT NULL DEFAULT 0,
    master_track_id BLOB NOT NULL,        -- 16-byte immutable master track UUIDv7
    created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS crdt_cells (
    table_id INTEGER NOT NULL,
    entity_id BLOB NOT NULL,              -- 16 bytes
    field_id INTEGER NOT NULL,            -- u32
    value_json TEXT NOT NULL,
    hlc_wall_ms INTEGER NOT NULL,
    hlc_counter INTEGER NOT NULL,
    hlc_actor_id BLOB NOT NULL,           -- 16 bytes (unsigned memcmp order)
    server_seq INTEGER NOT NULL,
    PRIMARY KEY (table_id, entity_id, field_id)
);
CREATE INDEX IF NOT EXISTS idx_crdt_cells_seq ON crdt_cells (server_seq);

CREATE TABLE IF NOT EXISTS audio_assets (
    asset_hash BLOB PRIMARY KEY,          -- 32 bytes BLAKE3
    meta_json TEXT NOT NULL,
    server_seq INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audio_assets_seq ON audio_assets (server_seq);

-- Rolling history (pruned inline to MAX_HISTORY_BATCHES = 500; seed seq=1 & 0-win batches NOT recorded)
CREATE TABLE IF NOT EXISTS batch_history (
    server_seq INTEGER PRIMARY KEY,
    batch_id BLOB NOT NULL UNIQUE,        -- 16 bytes idempotency key
    actor_id BLOB NOT NULL,               -- HLC actor (server_actor_id for reverts)
    requested_by_actor_id BLOB NOT NULL,  -- Authenticated caller actor_id
    actor_kind TEXT NOT NULL,             -- 'human' | 'agent'
    label TEXT NOT NULL,
    hlc_wall_ms INTEGER NOT NULL,
    hlc_counter INTEGER NOT NULL,
    applied_count INTEGER NOT NULL,
    skipped_conflicts INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    undo_payload_json TEXT NOT NULL       -- Prior winning values/HLCs captured atomically on apply
);

-- Scoped, instantaneously revocable AI agent tokens (BLAKE3 hash of daw_agent_<secret>)
CREATE TABLE IF NOT EXISTS agent_tokens (
    token_id BLOB PRIMARY KEY,            -- 16 bytes; bound HTTP & WS actor_id for this token
    token_hash BLOB NOT NULL UNIQUE,      -- 32 bytes BLAKE3
    label TEXT NOT NULL,
    role TEXT NOT NULL,                   -- 'editor' | 'viewer'
    last_hlc_wall_ms INTEGER NOT NULL DEFAULT 0,
    last_hlc_counter INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    revoked_at_ms INTEGER
);
```

**DO Lifecycle Discipline:**
1. `constructor` runs `CREATE TABLE IF NOT EXISTS`, seeds `song_state` + `SongMeta` + `Master` (`color_rgb = 0x7B8794`, Slate per ADR 0008 §2.3.D) + `tick=0, 120_000` `TempoEvent` at `server_seq = 1` (`Hlc(0, 0, server_actor_id)`, **not** recorded in `batch_history`), and configures `setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"))` inside `blockConcurrencyWhile(...)`.
2. Every `ApplyBatch` / `RevertBatch` commits inside a single synchronous `this.ctx.storage.transactionSync(() => { ... })` with zero `await`s and zero `ws.send()` inside (enforcing storage caps `MAX_TOTAL_CELLS`, `MAX_TOTAL_ASSETS` and inline `batch_history` pruning).
3. Live `Delta` broadcasts (`from_seq = new_seq - 1, to_seq = new_seq, has_more = false`) send strictly post-commit to all **non-sender** connected WebSockets (sender receives `BatchAck`).

---

### 2.5 WebSocket Hibernation, Exact Sync Cursors & Stateless R2 API

#### A. WebSocket Hibernation & Bounded Attachments
- Route: `GET /api/v1/songs/:song_id/ws?ticket=<single_use_ticket>` (browser-compatible WS auth; ticket minted via `POST /api/v1/songs/:song_id/ws-ticket` with normal `Authorization: Bearer ...` header, 30 s TTL, bound to `{ song_id, user_id|token_id, actor_kind, role, display_name }`).
- Enforce `MAX_CONNECTED_PEERS = 32` using `this.ctx.getWebSockets().length` (returns HTTP `503 Service Unavailable` on upgrade if full).
- Accept via `this.ctx.acceptWebSocket(server)`. Attachment via `ws.serializeAttachment(...)` (`< 512 B` of Cloudflare's `2_048 B` limit):
  `{ actor_id, user_id?, token_id?, actor_kind: "human"|"agent", display_name (<= 64 B), role: "editor"|"viewer", last_hlc_wall_ms, last_hlc_counter }`
  **Rule:** Update attachment ONLY on durable `ApplyBatch` (never on 60 Hz `Presence`/`LivePreview`). Reconstruct `Welcome.peers` after hibernation via `ctx.getWebSockets().map(ws => ws.deserializeAttachment())`.
- Raw plain-text `"ping"` / `"pong"` frames sit outside the JSON envelope so Cloudflare auto-response never wakes the DO.

#### B. Wire Protocol (Canonical JSON, `protocol_version: 1`, `MAX_WS_FRAME_BYTES = 1_048_576`)

**Shared Ephemeral Types:**
- `PeerInfo`: `{ actor_id, actor_kind, display_name, role }`
- `CursorPos`: `{ track_id: Option<EntityId>, sample: i64 }`
- `PreviewTarget`: `TrackGain { track_id } | TrackPan { track_id } | RouteGain { route_id } | PluginParam { plugin_id, param_id }`

**Durable CRDT Channel:**
- `Client -> Server`:
  - `Hello { protocol_version: 1, since_seq: u64 }` *(returns `UnsupportedProtocol` if `!= 1`)*
  - `SyncPull { since_seq: u64 }` *(if `since_seq > head_seq`, returns `Error { code: InvalidCursor }`)*
  - `ApplyBatch { batch: ChangeBatch }`
  - `RevertBatch { target_batch_id: EntityId, new_batch_id: EntityId, label: Option<String> }`
- `Server -> Client`:
  - `Welcome { server_now_ms: u64, head_seq: u64, assigned_actor_id: ActorId, peers: Vec<PeerInfo> }`
  - `Delta { from_seq: u64, to_seq: u64, has_more: bool, assets: Vec<AudioAsset>, cells: Vec<CellEntry> }`
  - `BatchAck { batch_id: EntityId, server_seq: u64, applied_count: u32, superseded_cells: Vec<CellEntry>, skipped_conflicts: u32 }`
  - `Error { code: SyncErrorCode, message: String, server_now_ms: Option<u64>, min_hlc: Option<Hlc> }`
    (`InvalidBatch | ClockSkewExceeded | Forbidden | BatchNotFound | LimitExceeded | FrameTooLarge | UnsupportedProtocol | InvalidCursor`)

**Exact Whole-`server_seq` Pagination & Client Cursor Invariants:**
1. `MAX_WRITES_PER_BATCH (1_024) < MAX_DELTA_CELLS (2_048)` and `MAX_BATCH_JSON_BYTES (512 KiB) < MAX_DELTA_FRAME_BYTES (768 KiB)`, so every whole `server_seq` bucket fits safely in one `Delta` frame.
2. Paginate strictly on whole `server_seq` buckets; when `!has_more`, set `to_seq = head_seq` even if 0 rows matched.
3. **Client `last_seen_seq` advancement rule:**
   - Always merge incoming `Delta` assets/cells into `CrdtStore` immediately (commutative/idempotent).
   - Advance `last_seen_seq = delta.to_seq` **ONLY IF `delta.from_seq <= last_seen_seq`**.
   - Advance from `BatchAck` **ONLY IF `ack.applied_count > 0 && ack.server_seq == last_seen_seq + 1`** (after merging `superseded_cells`). Never advance when `applied_count == 0`!
   - If `delta.from_seq > last_seen_seq` or `ack.server_seq > last_seen_seq` (including `applied_count == 0`), keep `last_seen_seq` unchanged and send `SyncPull { since_seq: last_seen_seq }`.

**Ephemeral Presence Channel (`MAX_EPHEMERAL_FRAME_BYTES = 512`, Never Persisted):**
- `Presence { playhead_sample: i64, is_playing: bool, is_recording: bool, armed_track_id: Option<EntityId>, recording_range: Option<(i64, i64)>, cursor: Option<CursorPos> }` (`playhead_sample` / `recording_range` signed `i64` for count-in pre-roll; recording fields restricted to `role == editor`).
- `LivePreview { target: PreviewTarget, value: FiniteF32 }` (`role == editor` only).

#### C. HTTP Endpoints (Stateless Agents, History, Token Management & R2 Blobs)
HTTP status mapping: `400` malformed JSON/hash, `401` unauthenticated, `403` role/token forbidden, `404` missing batch/blob, `409` clock skew / monotonic HLC collision (`Error` JSON with `server_now_ms`/`min_hlc`), `413` frame/chunk/peaks too large, `422` validation/limit error, `503` peer cap full.

- **Auth & WS Ticket:**
  - `POST /api/v1/songs/:song_id/ws-ticket` (`human|agent`, `editor|viewer`) → `{ ticket }` (30 s single-use WS upgrade ticket).
- **Sync, Batches & History (DO RPC):**
  - `GET  /api/v1/songs/:song_id/sync?since_seq=<u64>` (`editor|viewer`) → `{ delta, server_now_ms, head_seq, assigned_actor_id, asset_token }` (`asset_token` = short-lived 15 min edge-HMAC token `{ song_id, role, exp }` enabling **zero-DO-wakeup** R2 blob requests!).
  - `GET  /api/v1/songs/:song_id/history?limit=<u32>&before_seq=<u64>` (`editor|viewer`, `limit <= 100`) → `{ entries: [{ server_seq, batch_id, actor_id, requested_by_actor_id, actor_kind, label, applied_count, created_at_ms }] }`.
  - `POST /api/v1/songs/:song_id/batches` (`editor` only) → Applies `ChangeBatch`, broadcasts `Delta`, returns `BatchAck`.
  - `POST /api/v1/songs/:song_id/batches/:batch_id/revert` (`editor` only) → Body `{ new_batch_id: EntityId, label?: String }`, returns `BatchAck`.
- **Agent Token Management (Human `editor` ONLY — returns `403` for `viewer` and for agent tokens!):**
  - `GET    /api/v1/songs/:song_id/agent-tokens` → `{ tokens: [{ token_id, label, role, created_at_ms, revoked_at_ms }] }`.
  - `POST   /api/v1/songs/:song_id/agent-tokens` → Body `{ label, role: "editor" | "viewer" }` → `{ token_id, secret_token, label, role, created_at_ms }` (plaintext `daw_agent_<secret>` returned once).
  - `DELETE /api/v1/songs/:song_id/agent-tokens/:token_id` → Sets `revoked_at_ms` and closes any matching live WS (`4003`).
- **Stateless Worker-Proxied R2 Chunk & Peaks Endpoints (Zero DO Wakeups, \$0 Egress, BLAKE3-Verified):**
  - Authenticated statelessly at the Worker edge via human JWT or short-lived `asset_token` (returned by `GET /sync`).
  - `POST /api/v1/songs/:song_id/assets/exists` (`editor|viewer`) → Body `{ chunk_hashes: [AssetHash], peaks_hashes: [AssetHash] }` (total `<= 128`) → `{ missing_chunks: [...], missing_peaks: [...] }`.
  - `PUT  /api/v1/songs/:song_id/assets/:hash` (`editor` only) → Reads body incrementally into `Uint8Array`, aborting immediately with `413` if bytes exceed `MAX_CHUNK_BYTES` (`786_432` B, regardless of `Content-Length`), verifies `blake3(bytes) == hash` (`400` on mismatch — preventing R2 cache poisoning!), **then** writes `env.AUDIO_BUCKET.put("songs/<song_id>/chunks/<hash>", bytes)`.
  - `GET  /api/v1/songs/:song_id/assets/:hash` (`editor|viewer`) → Zero-copy streams `env.AUDIO_BUCKET.get("songs/<song_id>/chunks/<hash>")` with `Cross-Origin-Resource-Policy: cross-origin` and `Cache-Control: private, max-age=31536000, immutable`.
  - `PUT  /api/v1/songs/:song_id/peaks/:hash` (`editor` only) → Same incremental read + BLAKE3 verification capped at **`MAX_PEAKS_BYTES = 6_291_456` (6 MiB, covering 1-hour stereo peaks = `5.15 MiB` + header)**, writing `songs/<song_id>/peaks/<hash>`.
  - `GET  /api/v1/songs/:song_id/peaks/:hash` (`editor|viewer`) → Zero-copy streams `songs/<song_id>/peaks/<hash>` with `Cross-Origin-Resource-Policy: cross-origin` and `immutable` caching.

**Upload-before-Commit Invariant & Retention:** Clients MUST finish `PUT`ting all chunks + peaks blob before committing `AudioAsset` + `Clip`. Immutable R2 blobs are retained in v0.1 (\$0.015/GB-month) so undo/revert never breaks audio; orphan GC defers to a v0.2 DO Alarm.

---

### 2.6 Unified Two-Mode Selective Undo

Both **Mode 1 (local human `daw-crdt::build_selective_undo`, 0 RTT offline-capable)** and **Mode 2 (DO-side historical `RevertBatch`)** apply the exact same 4 cell-revert rules:
1. For Mode 2 (`RevertBatch`), check `new_batch_id` idempotency in `batch_history` **first** (returning cached `BatchAck` with `superseded_cells: []` immediately); return `BatchNotFound` if `target_batch_id` was pruned or is the unrevertible `server_seq = 1` seed; advance `song_state.server_hlc` strictly past `max(server_now_ms, target.hlc)` under `server_actor_id`.
2. For each modified cell in the target batch whose current HLC still equals `target.hlc`:
   - **Newly created entity** (table has `Field::Deleted` and `Field::Deleted` had `prev_value == None`): emit **only** `(entity, Field::Deleted) = Bool(true)` so **Redo** resurrects a complete entity.
   - **Newly written `PluginParam`** (`prev_value == None`): emit `CellValue::Unset`.
   - **Modified existing field** (`prev_value == Some(v)`): restore `v`.
   - **Overwritten by another collaborator** (`current_hlc != target.hlc`) or unexpected `prev_value == None` on a non-`PluginParam`, non-create cell: skip and increment `skipped_conflicts`.
3. `AudioAsset` G-Set entries are never removed by undo/revert.

---

### 2.7 Parallel Validation Strategy & Hard Limits

Chunk 2 (`daw-crdt`) exports `crates/daw-crdt/tests/vectors/validation_v1.json` (read-only drift-checked in CI). Chunk 6 (`workers/sync-server`) implements `BatchValidator` in TypeScript mechanically verified against those vectors (optional Chunk 5 WASM drop-in post-integration).

| Constant | Value | Rationale |
| :--- | :--- | :--- |
| `MAX_CLOCK_DRIFT_MS` | `60_000` (60 s) | Prevents future-clock poisoning while tolerating NTP skew. |
| `MAX_WRITES_PER_BATCH` | `1_024` | Strictly `< MAX_DELTA_CELLS`; guarantees atomic whole-seq pagination. |
| `MAX_ASSETS_PER_BATCH` | `4` | Keeps worst-case 1-hour asset batch under `512 KiB`. |
| `MAX_BATCH_JSON_BYTES` | `524_288` (512 KiB) | Guarantees every single `server_seq` bucket fits inside 1 MiB WS frame. |
| `MAX_DELTA_CELLS` | `2_048` | Paginated catch-up cap per `Delta` frame. |
| `MAX_DELTA_FRAME_BYTES` | `786_432` (768 KiB) | Leaves safe headroom below `MAX_WS_FRAME_BYTES`. |
| `MAX_WS_FRAME_BYTES` | `1_048_576` (1 MiB) | Hard DO WebSocket frame cap. |
| `MAX_EPHEMERAL_FRAME_BYTES` | `512` B | Caps unpersisted `Presence` / `LivePreview` frames. |
| `MAX_CHUNK_BYTES` | `786_432` (768 KiB) | `96_000 samples × 2 ch × 4 B` (`PcmF32Le` ceiling). |
| `MAX_PEAKS_BYTES` | `6_291_456` (6 MiB) | Covers 1-hour stereo peaks (`5.15 MiB`) + header/mipmaps. |
| `MAX_HISTORY_BATCHES` | `500` | Inline-pruned rolling undo/revert history in DO SQLite. |
| `MAX_CONNECTED_PEERS` | `32` | Checked via `ctx.getWebSockets().length` (hibernation-safe). |
| `MAX_TOTAL_CELLS` | `500_000` | Prevents unbounded tombstoned DO SQLite growth. |
| `MAX_TOTAL_ASSETS` | `4_096` | Prevents unbounded `audio_assets` table growth. |
| `MAX_AGENT_TOKENS_PER_SONG` | `32` | Bounds active + revoked tokens per song. |

---

### 2.8 Auth, Identity & Anti-Spoofing Boundary

- **Human JWTs (verified statelessly at Worker edge):** Bind `{ song_id, user_id, role: "editor"|"viewer", display_name, exp }`. Edge validates `song_id` format and `jwt.song_id === params.song_id` (prevents cross-song IDOR and arbitrary DO spam!).
- **Agent tokens (`daw_agent_<secret>`):** BLAKE3-hashed and verified inside Song DO `agent_tokens`. `GET /sync` mints a 15-min edge-HMAC `asset_token` so R2 `GET`/`PUT` never wakes the DO.
- **`actor_id` & monotonic HLC enforcement (BOTH WS and HTTP):**
  - Human WS: DO mints a fresh random UUIDv4 `assigned_actor_id` on every WS upgrade and enforces monotonic `last_hlc` stored in `ws.serializeAttachment()`.
  - Agent WS & HTTP: `actor_id` is strictly bound to `agent_tokens.token_id`, enforcing and advancing `agent_tokens.(last_hlc_wall_ms, last_hlc_counter)` on both WS and HTTP `ApplyBatch`.
  - Revoking a token updates `revoked_at_ms` and closes any matching live WS with `4003`.
- **Role enforcement:** `viewer` cannot call `ApplyBatch`, `RevertBatch`, `LivePreview`, recording presence fields, or R2 `PUT`. Agent tokens receive `403` on `/agent-tokens` endpoints.

---

## 3. Implementation Chunk Contracts

### Chunk 2: `crates/daw-crdt`
- **Owned Paths:** `crates/daw-crdt/**`
- **Dependencies:** `daw-model`, `blake3`, `serde`, `serde_json` (pure deterministic Rust).
- **Acceptance Criteria:**
  - `HlcClock::observe` never increments `counter` (verified catching up on 70k cells at 1 ms without `CounterOverflow`); `tick()` satisfies full 4-way causality.
  - DST fuzzer (`DST_SEEDS=10000` in `--release`) proves canonical `CrdtStore` + `SongState` bit-equality across all peers after explicit heal-and-drain, including `peaks_hash` collisions, create→revert→redo resurrection, clock skew recovery, and agent monotonic HLC checks.
  - Read-only CI drift check on `tests/vectors/validation_v1.json`. Compiles cleanly native + `wasm32-unknown-unknown`.

### Chunk 6: `workers/sync-server`
- **Owned Paths:** `workers/sync-server/**`
- **Dependencies:** Cloudflare Workers runtime (SQLite DO + `R2Bucket`), `BatchValidator` TS adapter verified against Chunk 2's `validation_v1.json`.
- **Acceptance Criteria:**
  - Cloudflare Vitest DO tests pass for: cross-song JWT IDOR rejection, WS ticket upgrade, hibernation attachment restoration (`< 512 B`), whole-`server_seq` pagination under concurrent writes, `applied_count == 0` cursor safety, `actor_id` + monotonic HLC enforcement on WS & HTTP, `RevertBatch` idempotency + seed non-revertability, `/agent-tokens` human-editor-only CRUD + `4003` live revocation, `PUT /assets/:hash` & `PUT /peaks/:hash` incremental byte-cap + BLAKE3 verification before R2 write, `Cross-Origin-Resource-Policy: cross-origin` headers, and 100% pass on `validation_v1.json`.
