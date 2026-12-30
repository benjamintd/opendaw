# ADR 0005: Agent Interface, File Projection, Headless Render & Audio Telemetry

- **Status:** Accepted (v3 — Final Audit Complete)
- **Date:** 2026-12-29
- **Owned Crates / Sub-Chunks:**
  - **Chunk 8a (`crates/daw-cli`):** Stateless HTTP sync, on-demand R2 chunk cache + `daw import`, lossless TOML workspace projection & diff, `daw render`, core audio telemetry & `daw compare` (`--json` on every command).
  - **Chunk 8b (`crates/daw-analysis`, parallel/pure DSP):** ITU-R BS.1770-4 gated LUFS, 4× polyphase FIR True Peak, spectral-flux `detect-onsets`, and `quantize --mode slice`.

---

## 1. Context & Problem

Making a DAW malleable by coding agents (Claude Code, Codex, Antigravity) requires:
1. **Lossless, diffable local TOML files & `--json` CLI subcommands** usable directly with standard bash and file tools.
2. **A fast, deterministic verification loop ("ears")**: local headless rendering + objective audio telemetry so agents measure the effect of an edit *before* pushing to a human's live session.
3. **Zero-fear safety**: dry-run speculative edits, strict validation errors, atomic labeled commits, and 1-click browser revert.

**v0.1 Scope Discipline (YAGNI Cuts):**
- **`daw watch` (live 3-way TOML merge daemon) is deferred to v0.2.** Agents work in discrete `pull → edit → analyze → push` turns; rewriting dirty TOML files in the background races with agent edits and breaks 3-way delete detection. `daw-cli` v0.1 is pure stateless HTTP (`GET /api/v1/songs/:song_id/sync`, `GET /api/v1/songs/:song_id/history`, `POST /api/v1/songs/:song_id/batches`, `POST /api/v1/songs/:song_id/batches/:batch_id/revert`, `POST /api/v1/songs/:song_id/assets/exists`, `GET/PUT /api/v1/songs/:song_id/assets/:hash`, `GET/PUT /api/v1/songs/:song_id/peaks/:hash`).
- **`daw mcp` is deferred to v0.2.** Every `daw` subcommand supports `--json` cleanly with a uniform error envelope and deterministic exit codes.

---

## 2. Decisions

### 2.1 Stateless HTTP Sync, Agent Identity & Multi-Process Lock

- `.daw/config.json` stores `{ server_url, song_id, token_env: "DAW_AGENT_TOKEN" }` — **never raw secrets**.
- `.daw/store.json` stores `{ last_seen_seq, assigned_actor_id, clock_offset_ms, hlc_last_wall_ms, hlc_last_counter, asset_token, asset_token_exp_ms, crdt_store }` (written atomically via temp file + rename).
- `.daw/staged_assets.json` stores uncommitted `AudioAsset` descriptors created by `daw import` (consumed & cleared on `daw push`).
- `.daw/lock` is an OS advisory file lock acquired by all mutating CLI commands so concurrent agent invocations sharing one workspace/token (`actor_id == agent_tokens.token_id`) serialize HLC ticks cleanly.
- **Sync & Push Correctness Invariants:**
  - **`daw pull [<song_id>] [--server <url>] [--with-audio] [--force]`**: Refuses to overwrite if local TOML has uncommitted diffs unless `--force`; loops `GET /sync?since_seq=...` while `has_more == true`; updates `clock_offset_ms` from `server_now_ms`; calls `HlcClock::observe` on fetched cells (no counter inflation per ADR 0002 §2.2); re-projects TOML and removes obsolete `tracks/*.toml` / `automation/*.toml` files from deleted/renamed tracks.
  - **`daw push -m "<label>"`**: Pre-flight checks `MAX_WRITES_PER_BATCH (1_024)`, `MAX_ASSETS_PER_BATCH (4)`, and `MAX_BATCH_JSON_BYTES (512 KiB)`; writes newly minted UUIDv7 `id`s back to TOML *before* `POST /batches` (persisting pending `batch_id` so network retries never duplicate entities); on `ClockSkewExceeded` (`server_now_ms` / `min_hlc`), advances local HLC and retries once; advances `last_seen_seq` strictly per ADR 0002 §2.5.B (`applied_count > 0 && ack.server_seq == last_seen_seq + 1`); and **loudly surfaces `BatchAck.superseded_cells`** in both human and `--json` output whenever a collaborator's newer HLC won a cell race!
  - **`daw revert <batch_id> [-m "<label>"] [--force]`**: Refuses if workspace is dirty unless `--force`, calls `POST /api/v1/songs/:song_id/batches/:batch_id/revert`, and automatically runs `pull` to keep local TOML immediately coherent.

---

### 2.2 Lossless Deterministic TOML Workspace Projection

```text
<song-workspace>/
├── .daw/
│   ├── config.json
│   ├── store.json                           # Base CrdtStore + HLC state at last_seen_seq
│   ├── staged_assets.json                   # Uncommitted AudioAssets from `daw import`
│   └── lock                                 # Advisory file lock for HLC monotonicity
├── song.toml                                # SongMeta + [[tempo_events]]
├── tracks/
│   ├── master.toml                          # Always master.toml for master_track_id
│   ├── drums-a1b2c3d4.toml                  # <safe_ascii_slug>-<id_last_8_hex>.toml
│   └── guitar-overdub-e5f60718.toml
└── automation/
    └── guitar-overdub-e5f60718.toml         # Emitted only for tracks with >= 1 active point
```

#### Exact Lossless Schema & Diff Rules
1. **Safe Filenames & Filename-Independent Identity:**
   - Entity identity is **strictly the `id` field inside TOML**, never the filename.
   - Track/automation filenames use `<safe_ascii_slug>-<id_tail8>.toml` (last 8 hex chars of UUIDv7 random tail, stripping non-`[a-z0-9-]`, fallback `"track"`). `master_track_id` always projects to `tracks/master.toml`.
2. **Exact Field Bijections:**
   - **`song.toml`**: `title`, `sample_rate_hz`, `ppq`, `time_sig_num`, `time_sig_den`, `master_track_id`, `[[tempo_events]]` (`id`, `tick`, `bpm_milli`, `curve`).
   - **`tracks/<track>.toml`**: `id`, `name`, `kind` (`"audio" | "bus" | "master"`), **`rank`** (canonical base-62 string; optional on newly created track files where `daw push` synthesizes `Rank::after(max_rank)` or `Rank::first()`), `color_rgb` (projected lowercase `"#rrggbb"`, parsed case-insensitively `#RRGGBB`), `gain_db`, `pan`, `mute`, `solo`, `output_track_id = "<uuid>" # "Name"` (omitted when `None`; accepts `output_track = "<name_or_uuid>"` shorthand on input, rejecting ambiguous names or both keys).
   - **`[[clips]]`** (flattened `ClipKind::Audio`): `id`, `name`, mutually exclusive `start_ticks: u64` OR `start_samples: u64` (reject both, neither, or negative ints), `mute`, `asset_hash`, `asset_offset_samples`, `length_samples`, `gain_db`, `fade_in_samples`, `fade_out_samples`.
   - **`[[routes]]`**: `id`, `dst_track_id` (or `dst_track` shorthand on input), `gain_db`, `pre_fader`, `mute`.
   - **`[[plugins]]` & `[plugins.params]`**: `id`, `plugin_uri`, `bypass`. `slot_rank` is derived from TOML array order (preserving existing `slot_rank`s from `.daw/store.json` when relative order is unchanged; synthesizing `Rank::first` / `before` / `after` / `between` for inserted/moved plugins, automatically rebalancing sibling `slot_rank`s within the same `ChangeBatch` if any `Rank::*` returns `None`). `[plugins.params]` emits **only explicitly set `SongState.plugin_params`** using `ParamDescriptor.key` (fallback `"param_<id>"`), printing unset defaults as inline comments (`# hpf_hz = 80.0  # default (Hz)`). Choices (`ParamUnit::Enum`) are written as their label (`model = "Tube"`) and read as a label in any letter case or a number. Removing a previously-set key emits `CellValue::Unset`.
   - **Numeric & Bool Coercion:** `FiniteF32` serializes via shortest exact `f32::to_string()` (accepting TOML int or float on input); `ParamUnit::Bool` projects as `0.0` / `1.0` (accepting TOML `true|false` or `0|1|0.0|1.0` on input).
   - **`automation/<track>.toml`**: **MUST include top-level `track_id = "<uuid>"`** (preserving filename-independent identity!), plus flat `[[points]]` with `id`, `target` (`"track_gain" | "track_pan" | { plugin = "<plugin_id>", param = "<key_or_id>" } | { route = "<route_id>" }`), `tick`, `value`, `curve` (`"linear" | "step" | "exponential" | "logarithmic" | "smooth"`; the `tempo_events` of `song.toml` have one too). Deleting an `automation/*.toml` file tombstones all active `AutomationPoint`s owned by that track/its plugins/its outgoing routes.
3. **Workspace-Wide Minimal Cell Diffing & Orphan Safety:**
   - `daw diff` diffs globally by `EntityId` against `.daw/store.json`: moving a `[[clips]]` block between two track files emits **1 `TrackId` cell update**; moving a `[[plugins]]` block emits `TrackId` (+ `SlotRank` / sibling rebalance if position changed).
   - **Pre-existing CRDT orphan safety:** Missing-entity tombstoning scopes strictly to entities whose owning track/plugin/route is active in `.daw/store.json` (never spuriously tombstoning unprojected pre-existing CRDT orphans!).
   - **Validation scope:** Validate all created/modified entities via `daw-model::validate_*` plus workspace invariants (no duplicate `EntityId`s, no master deletion, no immutable field edits), while running full `daw_graph::compile_into` to surface any pre-existing cross-field CRDT anomalies as `CompileDiagnostic`s rather than bricking unrelated edits.

---

### 2.3 Audio Import, Lazy Chunk Cache & Speculative Render/Analysis

#### A. Audio Import & Fail-Closed Lazy Chunk Cache (`~/.cache/daw/chunks/<blake3_hex>`)
- **`daw import <file.mid> (--at-ticks | --at-samples | --at-bar) [--track <name_or_id>]`** and **`daw export-midi --out <path> [--track <name_or_id> | --clip <id>] [--local|--synced]`**: MIDI files (ADR 0009 §2.10).
- **`daw import <file.wav|flac> --track <name_or_id> (--at-ticks <u64> | --at-samples <u64> | --at-bar <u32>) [--push -m "..."]`**:
  - Decodes via `symphonia`, resamples to `48_000 Hz` via `rubato` (if input rate `!= 48_000 Hz`), slices into fixed `96_000`-sample **planar `AudioCodec::PcmF32Le`** chunks (v0.1 canonical codec per ADR 0003 §2.4 so browser Chunk 7a plays imported clips natively!), builds the `peaks_hash` blob, deduplicates via `POST /api/v1/songs/:song_id/assets/exists`, uploads missing chunks (`PUT .../assets/:hash`) **and** peaks (`PUT .../peaks/:peaks_hash`), and records the `AudioAsset` in `.daw/staged_assets.json` + new `[[clips]]` block (or commits immediately with `--push`).
- **Lazy, Fail-Closed Chunk Fetch (Covering the PDC Tail!):**
  - `daw render`, `daw analyze`, `daw compare`, `daw detect-onsets`, and `daw quantize` compute the exact chunk hashes overlapping `[start_sample, align_up_128(end_sample + pdc_master_latency))`, download missing chunks via `GET /api/v1/songs/:song_id/assets/:hash` with BLAKE3 verification (unless `--offline`), and **exit with code `4` if any required chunk is missing or corrupt** (never silently rendering zeros into telemetry!).

#### B. Range Syntax, Speculative Dry-Run & Exit Codes
- **Explicit mutually exclusive half-open range flags:**
  - `--bars <start>..<end>` (`start >= 1`, `end > start`; `ticks_per_bar = time_sig_num * (4 * ppq / time_sig_den)` resolved via `TempoMap`)
  - `--seconds <start>..<end>` or `--samples <start>..<end>` (`end > start`, `end_sample <= MAX_SONG_SAMPLES`)
  - *(If omitted on `render`/`analyze`/`compare`, defaults to `[0, max_active_clip_end)`.)*
- **`daw render [--bars|--seconds|--samples] [--out <path.wav>] [--track <id_or_name>] [--format wav24|wavf32] [--local|--synced] [--json]`**:
  - Executes `daw_graph::compile_into` + `daw-dsp::OfflineRenderer`. `--track` captures that track's exact PDC-trimmed post-fader `TrackTap` buffer directly (dry stem); `--out` is optional when `--json` is used solely to inspect `render_sha256` & `compile_diagnostics`.
- **Uniform `--json` error envelope & exit codes:** On error with `--json`, emits `{ "ok": false, "error": { "code", "message", "details" } }`. Exit codes: `0` ok, `1` network/runtime/I/O, `2` validation/usage/dirty-workspace, `3` auth/`403`, `4` missing/corrupt audio chunk.

#### C. Objective Audio Telemetry (`daw analyze` & `daw compare`)
- **Silence / short-window JSON safety:** All JSON numbers are guaranteed finite (never `NaN`/`-inf`). On zero-energy ranges: `*_dbfs`, `*_lufs`, `lr_balance_db`, and `side_to_mid_db` serialize as `null`; `correlation` and `crest_factor_db` serialize as `0.0`. Ranges `< 4_096` samples zero-pad for FFT; ranges `< 3.0 s` emit `short_term_lufs_max: null`.
- **Chunk 8a (Core Telemetry):**
  - `daw analyze [--bars|--seconds|--samples] [--local|--synced] [--per-track] [--json]`
  - Outputs `sample_peak_dbfs`, `rms_dbfs`, `crest_factor_db`, `clipped_samples`, `dc_offset`, `nan_guard_faults`, `stereo` (`lr_balance_db`, `correlation`, `side_to_mid_db`), 7-band `spectrum_db` (`4_096`-pt Hann radix-2 FFT, 50% overlap), and (when `--per-track` is passed) single-pass PDC-trimmed `per_track` RMS/peak/spectral centroid via `OfflineRenderer`'s `TrackTap`.
  - **`daw compare [--bars|--seconds|--samples] [--per-track] [--json]`**: Renders `--synced` vs `--local` and prints exact deltas (`local - synced`) for every metric in one call.
- **Chunk 8b (`crates/daw-analysis` — pure DSP):**
  - Adds `integrated_lufs` (ITU-R BS.1770-4 K-weighted + 400 ms gating), `bar_lufs`, `short_term_lufs_max` (true 3.0 s sliding window), and `true_peak_dbtp` (4× polyphase FIR oversampled) into `daw analyze` / `daw compare`.
  - **`daw detect-onsets --clip <id> --grid <1/4|1/8|1/16|1/32|1/8t|1/16t> [--json]`**: Spectral-flux onset timestamps + timing error in ms relative to grid. The browser runs the same code (PRD 0014 §2.3), so it uses a scalar FFT, not `rustfft`.
  - **`daw quantize --clip <id> --mode slice --grid <token> [--swing 50..75] [--strength 0..100] [--crossfade-ms 0..50] [--push -m "..."]`**:
    - Deduplicates onsets snapping to the same tick, tombstones the original clip (`deleted = true`), creates quantized sub-clips overlapping by `crossfade_samples` (trimmed to `next_slice_start + crossfade_samples`, clamped to `asset.total_samples` and `fade_in + fade_out <= length_samples`) via `daw_model::quantize_tick`, and fails closed (exit `2`) if the resulting batch would exceed `MAX_WRITES_PER_BATCH = 1_024`.

#### D. Complete v0.1 CLI Surface (All Support `--json`)
- **Workspace & Sync:** `daw pull`, `daw diff`, `daw push -m "..."`, `daw history [--limit <u32>]`, `daw revert <batch_id> [-m "..."]`, `daw import <file>`
- **Inspect:** `daw inspect [song|track <id>|plugins|diagnostics]`
- **Listen & Measure:** `daw render`, `daw analyze`, `daw compare`
- **Timing (Chunk 8b):** `daw detect-onsets`, `daw quantize`

---

## 3. Implementation Chunk Contracts

### Chunk 8a: `crates/daw-cli`
- **Owned Paths:** `crates/daw-cli/**`
- **Dependencies:** `daw-model`, `daw-crdt`, `daw-graph`, `daw-dsp`, `daw-analysis` (Chunk 8b), `clap`, `toml`, `serde`, `serde_json`, `reqwest`, `blake3`, `rustfft`, `hound`, `symphonia`, `rubato`.
- **Acceptance Criteria:**
  - **Lossless Round-Trip:** Arbitrary valid `SongState` (including `Track.rank`, duplicate track names, `output_track_id = None`, Unicode/slash names, unset vs set `PluginParam`s, both `Ticks` & `Samples` clips, all 4 `AutomationTarget`s, AND pre-existing orphaned deleted-parent entities) → project TOML → parse → diff yields **0 cell writes**.
  - **Minimal Diff & Cross-File Moves:** Editing 1 track's `gain_db` emits 1 write; moving `[[clips]]` across track files emits 1 `TrackId` write; removing a `[plugins.params]` key emits `CellValue::Unset`; `BatchAck.superseded_cells` surfaced loudly.
  - **Headless Render Parity & Fail-Closed Cache:** Matches `daw-dsp::OfflineRenderer` SHA-256 bit-for-bit; fetches chunks across `[start, align_up_128(end + pdc_master_latency))`; exits `4` when any required chunk is missing/corrupt.
  - **Core Telemetry & Silence Safety:** `1 kHz` sine at `-14 dBFS` → `sample_peak_dbfs ≈ -14.0`, `correlation == +1.0`; inverted L/R → `-1.0`; silent buffer produces valid finite JSON (`null` dBFS, `0.0` correlation); `100 Hz` vs `6 kHz` isolate into `bass_60_250hz` vs `presence_4k_8khz`.
  - **Mock DO E2E:** `pull → import → edit TOML → compare → push → history → revert` passes cleanly against Chunk 6's HTTP API.

### Chunk 8b: `crates/daw-analysis`
- **Owned Paths:** `crates/daw-analysis/**`
- **Dependencies:** `daw-model`, `rustfft` (zero network/CLI deps; pure deterministic DSP).
- **Acceptance Criteria:**
  - `1 kHz` stereo sine at `-14 dBFS` measures `integrated_lufs` within `±0.2 LU` of analytical BS.1770-4 value and `true_peak_dbtp ≈ -14.0`; silence returns `null` LUFS without `NaN`/`-inf`.
  - Intersample peak test (`fs/4` phase-shifted sine) detects `+3.0 dB` true-peak overshoot above sample peak.
  - Synthetic delayed impulse train detects onsets within `±2 ms` of ground truth and emits valid crossfade-overlapped quantized slices (`fade_in + fade_out <= length_samples`, original clip tombstoned) via `daw_model::quantize_tick`.
