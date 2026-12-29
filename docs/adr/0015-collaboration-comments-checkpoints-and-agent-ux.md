# PRD 0015: Collaborative Feedback, Song Checkpoints & First-Class Agent Workflow

- **Status:** Proposed (v2 — Audited)
- **Date:** 2026-12-29
- **Builds on:** ADR 0002 (`batch_history`, `RevertBatch`, `PcmF32Le`/`Flac` R2), ADR 0005 (`daw-cli`), ADR 0008 (UI tokens & shortcuts), PRD 0010 (Accounts, Projects, Sharing & 10 GB quota), PRD 0011 (shared 24-bit FLAC encoder)

---

## 1. Summary

Collaborators and AI agents can already edit a song together in real time—but four workflow gaps surface as soon as a band or producer uses the DAW over a week:

1. **No visual diff for agent edits** (Activity shows 1 line `#42` without showing what changed), and `daw mcp` is not yet wired.
2. **History rolls off after 500 batches** (`MAX_HISTORY_BATCHES = 500`), with no named milestones or read-only A/B preview.
3. **No time-stamped comments** pinned to bars/tracks for human review or as an actionable agent task queue.
4. **R2 still stores uncompressed `PcmF32Le`** (`1.38 GB/hr` stereo ≈ `7.2 hr` in PRD 0010's 10 GB quota instead of `~15–18 hr` with lossless 24-bit FLAC).

### Where we are today

| Today | Why it has to change |
| :--- | :--- |
| `batch_history.undo_payload_json` stores `{ key, prev_value }` only; `/history` returns metadata only | Humans cannot inspect what tracks, clips, or EQ bands an agent just touched |
| `batch_history` prunes after 500 batches; no named versions | Users cannot safely checkpoint before a mix pass or ambitious agent session |
| Feedback happens outside the DAW | "Cut muddy 300 Hz on guitar at bar 17" loses bar/track context and is invisible to AI agents |
| `daw-cli` has shell subcommands only (no `daw mcp`) | MCP-first hosts still need manual bash discovery |
| `web/src/audio/io/library.ts` & `daw-cli/src/chunks.rs` accept `PcmF32Le` only | ~2.0–2.4× larger storage & slower downloads than lossless 24-bit FLAC |

---

## 2. Capabilities

### 2.1 Visual Agent Diff Highlighting & `daw mcp`

- **Server diff data path (`workers/sync-server`):**
  - Extend `batch_history.undo_payload_json` entries from `{ key, prev_value }` to **`{ key, prev_value, new_value }`** (backward-compatible reader when `new_value` is absent on older rows).
  - Add lazy endpoint **`GET /api/v1/songs/:song_id/history/:batch_id/diff`** (`editor | viewer`) → `{ batch_id, server_seq, actor_kind, label, created_at_ms, changes: [{ key, prev_value, new_value }] }` (`404 batch_not_found` if pruned). Cached client-side on hover/click so `GET /history` stays lightweight.
- **Browser Visual Diff Pulse:**
  - When debounced `/history` discovers a new `server_seq` with `actor_kind === "agent"` (or when hovering any batch in Activity), fetch `/history/:batch_id/diff`, highlight touched tracks/clips/plugin cards with a `2 px` `--sem-agent` (`#A855F7`) outline, and show compact physical field deltas (`Guitar · EQ4 mid_gain_db: 0.0 → -3.0 dB`) right beside **Revert**.
- **Thin Stdio `daw mcp` (10 focused tools):**
  - Wraps in-process `daw-cli` library functions while holding `.daw/lock`, reserving `stdout` strictly for JSON-RPC frames (all logs/panics to `stderr`).
  - Accepts `--workspace <DIR>` server flag and per-tool `workspace` override.
  - Tools (with MCP `readOnlyHint`/`destructiveHint`/`idempotentHint` annotations and `isError` mapped from CLI exit codes `1..4`):
    `daw_pull`, `daw_inspect`, `daw_diff`, `daw_push`, `daw_history`, `daw_revert`, `daw_render`, `daw_analyze`, `daw_compare`, `daw_comments`.
  - `daw pull` writes a concise workspace guide to **`.daw/AGENT.md`** (never overwriting user-edited `CLAUDE.md`).

### 2.2 Named Song Checkpoints & Read-Only A/B Preview

*(Linear immutable snapshots + forward-diff restore — NOT version branches, staying consistent with PRD 0010 §8.)*

- **DO SQLite table `checkpoints` (`MAX_CHECKPOINTS = 64` per song, never pruned by `MAX_HISTORY_BATCHES`):**
  ```sql
  CREATE TABLE IF NOT EXISTS checkpoints (
      id BLOB PRIMARY KEY,                 -- 16-byte UUIDv7
      name TEXT NOT NULL,                  -- 1..=64 UTF-8 bytes, no NUL
      server_seq INTEGER NOT NULL,
      r2_key TEXT NOT NULL,                -- songs/<song_id>/checkpoints/<id>.json.gz
      size_bytes INTEGER NOT NULL,         -- <= MAX_CHECKPOINT_GZ_BYTES (4 MiB)
      blake3_hash BLOB NOT NULL,           -- 32 bytes BLAKE3 of compressed blob
      created_by_actor_id BLOB NOT NULL,
      created_by_name TEXT NOT NULL,
      created_by_kind TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
  );
  ```
- **Async R2 safety (ADR 0002 §2.4):** Snapshot `crdt_cells` + `audio_assets` synchronously in SQLite → gzip + BLAKE3 outside the tx (reject `413` if `> 4 MiB`; embed `{ snapshot_version: 1, protocol_version, song_id, server_seq, store }`) → `await env.AUDIO_BUCKET.put(r2_key, gzBytes)` → `transactionSync` verifying `COUNT(*) < 64` and inserting the row (deleting the R2 blob on cap race).
- **HTTP Endpoints:**
  - `GET    /api/v1/songs/:song_id/checkpoints` (`editor | viewer`) → metadata list.
  - `POST   /api/v1/songs/:song_id/checkpoints` (`editor`, `{ id?, name }`) → creates checkpoint (`422 limit_exceeded` at 64).
  - `GET    /api/v1/songs/:song_id/checkpoints/:cp_id` (`editor | viewer`) → verifies BLAKE3 / streams R2 `.json.gz` with `Cross-Origin-Resource-Policy: cross-origin`, `Cache-Control: private, max-age=31536000, immutable`.
  - `DELETE /api/v1/songs/:song_id/checkpoints/:cp_id` (`editor`, or `owner` under PRD 0010).
- **Shortcut:** `Cmd/Ctrl+Shift+S` saves a checkpoint (respecting ADR 0008 §2.5's rule against intercepting `Cmd+S`, guarded by `role === "editor"` and `!previewing`).
- **Isolated Read-Only A/B Preview (Zero Live-Store Mutation):**
  - Add stateless `compileSnapshotGraph(snapshotJson, opts)` to `daw-client` WASM so `SyncClient` keeps merging live WS deltas into the real `CrdtStore` untouched!
  - Push the union of live + preview `audio_assets` to `AudioEnginePort.syncSongAssets()` (preventing OPFS eviction), load the preview `CompiledGraph` into `AudioWorklet`, lock all mutating UI/shortcuts/recording/`LivePreview`, and display a `--sem-solo` / `--ink-on-accent` banner `Preview: Rough Mix v1 · Exit`.
- **Chunked Forward-Diff Restore:**
  - Auto-saves a pre-restore checkpoint (`"Before Restore: <name>"`), computes the minimal forward diff (skipping immutable `SongMeta`/`Master` fields and `TableId::Comment`, emitting `Deleted = true` for post-checkpoint entities and `CellValue::Unset` for post-checkpoint `PluginParam`s), and commits in sequential chunked batches (`<= 1_024` writes & `<= 512 KiB` each, matching ADR 0009 §2.5). Reverting a Restore simply restores `"Before Restore: <name>"`.

### 2.3 Time-Stamped Comments & Agent Task Queue

- **Role alignment with PRD 0010:** Keeps PRD 0010's 3 roles unchanged in Phase 1 (`Listener`/`viewer` stays strictly read-only; commenting requires `Editor`/`Owner`). A 4th `Commenter` role (invited accounts only, per-table ACL) is an optional future extension if client review demands it.
- **CRDT Table `Comment = 10`** (explicitly reserving `TableId = 9` for PRD 0013 `Marker`; bumps `PROTOCOL_VERSION` cleanly — `3` if bundled with `Marker`, or `4` if shipped after; `MAX_COMMENTS = 1_024` active):
  ```rust
  pub struct Comment {
      pub tick: Tick,                     // 0..=MAX_SONG_TICKS
      pub track_id: Option<EntityId>,     // None = song-level mix note
      pub parent_id: Option<EntityId>,    // 1-level reply (parent_id != self; depth > 1 flattened on materialize)
      pub author_id: String,              // Server-bound user_id / token_id (immutable after creation)
      pub author_name: String,            // Server-bound display_name, 1..=64 B (immutable after creation)
      pub author_kind: ActorKind,         // #[repr(u8)] Human = 0 | Agent = 1 (immutable after creation)
      pub body: String,                   // 1..=512 UTF-8 B, no NUL (per-field cap; validator.ts lifts generic str cap to 512 while keeping title/uri/label at 128)
      pub resolved: bool,
      pub deleted: bool,
  }
  ```
  *(Creation timestamp reads directly from `body` cell's drift-guarded `Hlc.wall_ms` — zero spoofable `created_at_ms` cell! `SongDurableObject.applyBatch` verifies `author_id/name/kind` against the authenticated caller on creation and rejects any post-creation mutation of those 3 cells. `TableId::Comment` is excluded from musical `Cmd+Z` and Checkpoint Restore diffs.)*
- **UI (Zero Ruler Collision with PRD 0013 Markers):**
  - Track-pinned comments show a neutral raised pin (`--ink-bright` for humans, `--sem-agent` for agents; `--alpha-38` when resolved) in the track lane header strip; song-level comments sit in an expandable `6 px` note strip beneath the Time Ruler.
  - Right Drawer `Activity` sub-tabs: `History | Checkpoints | Comments` (plus `Tokens` until PRD 0010 moves Tokens to Share).
- **Agent CLI:** `daw pull` projects unresolved + recent comments to **read-only** `comments.toml` for context; mutations go through `daw comments list [--unresolved] | add | reply | resolve --json`.

### 2.4 Lossless 24-Bit `AudioCodec::Flac` in R2 (Shared Encoder with PRD 0011)

- Uses one shared pure-Rust MIT/Apache-2.0 encoder/decoder module (e.g., `flacenc` + `symphonia`/`claxon`) across PRD 0011 Phase 3 (FLAC export) and PRD 0015 Phase 4 (R2 chunks).
- **Rollout order (zero client breakage):**
  1. Ship **FLAC decode** in both browser IO Worker (`web/src/audio/io/library.ts` — keeping compressed FLAC in OPFS for BLAKE3 integrity and decoding on-demand into a bounded 16-chunk `12 MB` planar `Float32Array` LRU, validating `sample_rate_hz == 48_000` and exact chunk frame count) and `daw-cli/src/chunks.rs` **before** enabling FLAC encode.
  2. Pin exact deterministic `f32 ↔ i24` conversion in `daw-model` for browser ↔ CLI parity:
     - Encode: `libm::roundf(x.clamp(-1.0, 1.0) * 8_388_608.0).clamp(-8_388_608.0, 8_388_607.0) as i32`
     - Decode: `(s as f32) * (1.0 / 8_388_608.0)`
     *(Bit-exact for 24-bit PCM sources; `-144 dBFS` quantized for arbitrary `f32`.)*
  3. **Per-asset codec consistency:** Live `getUserMedia` capture is bounded `[-1.0, 1.0]` and records to local OPFS as `PcmF32Le` first (0 ms RT CPU), transcoding asynchronously to `AudioCodec::Flac` before `PUT /assets/:hash`. Whole-file imports & offline bounces check peak upfront before uploading chunk 0 (`> 1.0` uses `PcmF32Le`, else `Flac`).
  4. **Storage math:** `PcmF32Le` stereo = `1.38 GB/hr` (~7.2 hr / 10 GB); 24-bit FLAC typically compresses ~2.0–2.4× (`~0.57–0.67 GB/hr` → **~15–18 hours** in PRD 0010's 10 GB quota), always well under `MAX_CHUNK_BYTES = 786_432 B`.

---

## 3. Edge Cases & PRD 0010 Lifecycle Alignment

| Situation | What happens |
| :--- | :--- |
| Song deleted (30-day Trash purge, PRD 0010 §6) | Purge also deletes `songs/<song_id>/checkpoints/*` in R2 |
| Song duplicated (PRD 0010 §7) | Copies current live state + audio, **not** old checkpoints |
| Future v0.2 R2 orphan audio GC | Treats all saved checkpoints' `audio_assets` as GC roots so restoring a checkpoint never hits a 404 |
| Two comments at the exact same tick | Render as a stacked pin count badge (`2`) |

---

## 4. Phases

| # | Phase | Result | Done when |
| :-- | :--- | :--- | :--- |
| 1 | `undo_payload_json` `new_value` + `GET /history/:batch_id/diff` + Visual Agent Diff Highlight + 10-tool `daw mcp` + `.daw/AGENT.md` | Agents connect over MCP and humans see exact visual deltas | Hovering an agent batch highlights modified tracks/plugins with exact field diffs; MCP passes all 10 tools with zero stdout pollution |
| 2 | Named Checkpoints (DO `checkpoints` + R2 `.json.gz` + stateless WASM A/B Preview + chunked Restore) | Safe milestones beyond 500 batches with instant A/B compare | Preview switches mixes in `< 50 ms` without touching live `CrdtStore`; Restore chunks cleanly above 1,024 writes |
| 3 | Time-Stamped Comments (`TableId = 10`, server-enforced author cells, pins, `daw comments`) | Band & agent review loop lives inside the timeline | Server rejects spoofed `author_*`; agent resolves comment via `daw comments` and replies |
| 4 | Shared 24-bit FLAC codec (decode first, then encode) in IO Worker & `daw-cli` | ~2.0–2.4× smaller R2 storage & faster song loads | Browser & `daw-cli` decode FLAC chunks to bit-identical SHA-256 hashes |

**Out of scope:** Live voice/video calls, song branching/merge PRs, anonymous public commenting.
