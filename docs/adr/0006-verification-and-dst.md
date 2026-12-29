# ADR 0006: Verification, Deterministic Simulation Testing & Parallel Agent Execution Plan

- **Status:** Accepted (v2 — Final Audit Complete)
- **Date:** 2026-12-29
- **Scope:** Cross-cutting testing architecture, CI gates, golden hashes, and parallel implementation playbook across all 8 chunks (10 parallelizable workstreams: `1`–`6`, `7a`/`7b`, `8a`/`8b`).

---

## 1. Context & Problem

TigerStyle systems earn reliability by **making bugs impossible to hide**: deterministic simulation testing (DST) for distributed state, single-threaded zero-allocation enforcement for real-time audio, bit-exact golden render hashes across native and WASM targets, and mechanical acceptance gates for every parallel implementation chunk.

Because multiple autonomous agents will implement all 10 workstreams concurrently against frozen crate and wire contracts, every chunk requires unambiguous file ownership (zero merge-conflict overlap), strict DAG-clean wave scheduling, and deterministic local verification commands.

---

## 2. Verification Architecture (Four Pillars)

### Pillar 1: Property-Based & Mathematical Invariant Verification (`daw-model`, `daw-graph`)
- **Tooling:** Rust unit tests + deterministic `proptest` (`TestRunner::deterministic()` with explicit ChaCha seed + `PROPTEST_CASES` env override).
- **Mandatory invariants proved mechanically:**
  - `TempoMap`: `tick_to_sample(t)` strictly monotonic and overflow-free across `0..=MAX_SONG_TICKS`; `sample_to_tick(tick_to_sample(t).unwrap()) == t` for all valid `t`; coalescing redundant same-BPM events yields bit-identical mappings.
  - `Rank`: `Rank::between(a, b)` returns `None` on `a >= b` or `> MAX_RANK_BYTES`, and whenever `Some(mid)` satisfies `a < mid < b` with no trailing `'0'`; `Rank::before`/`after` return `None` at 64-byte extremes.
  - `quantize_tick`: idempotent at `strength_bp == 10_000` (including 75% swing), identity at `strength_bp == 0` for `tick <= MAX_SONG_TICKS`, never panics on `grid_ticks == 0`.
  - `BUILTIN_PLUGINS`: self-validates all descriptor invariants + read-only CI drift check against `crates/daw-model/tests/vectors/builtin_plugins_v1.json` (`UPDATE_VECTORS=1` to regenerate).
  - `daw-graph::compile_into`: arbitrary random directed graphs (self-loops, multi-bus cycles, dangling refs, cross-field fade/asset overflows, same-tick automation duplicates, `MAX_*` truncations) ALWAYS compile in-place to a strict topological DAG with deterministic diagnostics, full Solo-in-Place (SIP) truth table, **Mute/Solo-invariant multi-tap PDC** (including delayed pre-fader sends & `delay == 16_384`), `DspPoolExhausted` / `PdcPoolExhausted` / `UnavailablePlugin`, and `low_latency_armed_track`.

### Pillar 2: Deterministic Simulation Testing — DST (`daw-crdt`)
Inspired directly by TigerBeetle's VOPR simulator (strictly scoped inside `daw-crdt` — **no `daw-graph` dependency** so Chunk 2 runs in Wave 1!):
- `daw_crdt::dst::SimWorld` runs $N \in [2, 8]$ virtual actors (`human` + `agent`) + 1 simulated Durable Object hub in **2 explicit phases**:
  1. **Fault-injection phase ($T$ ticks):** Random valid edits, `peaks_hash` collisions, concurrent routing/fade edits, packet drops/duplication/reordering, partitions, paginated `Delta` catch-up + interleaved live broadcasts (`SyncPull` gap recovery), clock skew across `[-60 s, +60 s]` plus `> +60 s` `ClockSkewExceeded` re-stamping, agent monotonic `last_hlc` checks, and local selective undo + server `RevertBatch` → redo chains.
  2. **Explicit heal-and-drain phase:** Heal all partitions, stop new edits/faults, drain all in-flight packets/retries/pagination, and assert every peer reaches `last_seen_seq == hub.head_seq` within a bounded tick budget (`<= 1_000` ticks).
- **Hard post-drain assertions:**
  1. Every peer's canonical serialized `CrdtStore` is **byte-for-byte identical** to the hub and every sibling peer.
  2. Every peer's materialized `SongState` + `Vec<MaterializeDiagnostic>` are **bit-for-bit identical**.
  3. Zero panics, zero HLC collisions, zero `CounterOverflow` during 70k-cell catch-up, complete entity resurrection on create→revert→redo.
  4. Failing seeds print a single reproducible replay command:
     `DST_SEED=<u64> cargo test -p daw-crdt --release dst_replay -- --nocapture`
- **CI scaling:** `DST_SEEDS` defaults to `100` in debug PR CI (`cargo test --workspace`) and `10_000` in release Chunk 2 handoff / nightly (`DST_SEEDS=10000 cargo test -p daw-crdt --release`).
- *(Cross-crate `DST SongState -> daw-graph::compile_into` convergence runs in Wave 4 workspace integration tests.)*

### Pillar 3: Real-Time Audio Safety & Cross-Target Golden Audio Hashes (`daw-dsp`, `daw-wasm`, `daw-cli`)
1. **Single-Threaded Zero-Allocation Gate (`crates/daw-dsp/tests/zero_alloc.rs`, `harness = false`):**
   - Dedicated single-threaded integration binary (never races with multi-threaded `cargo test` harness!).
   - Uses a `thread_local!` guard and **atomically counts** `alloc_count` & `dealloc_count` inside `GlobalAlloc` (never panicking inside `alloc`/`dealloc`, which would double-panic abort).
   - Pre-allocates encoded `CompiledGraph` hot-swap bytes before flipping the guard ON, runs `10_000` calls to `process_quantum()` + `decode_graph_into_inactive()` across all 4 built-in plugins, automation ramps, metronome clicks, and live input monitoring, flips the guard OFF, then asserts `(alloc_count, dealloc_count) == (0, 0)`.
2. **Real-Time Invariants & Dedicated Perf Benchmark (`daw-dsp`, `daw-worklet`):**
   - Deterministic PR tests verify: `delay == 16_384` PDC ring safety, `EntityId`-keyed DSP state persistence across track insert/delete/reorder swaps, subnormal silence decay test (`< 1e-20 -> 0.0` flush), negative `transport_sample` count-in clicks, non-128-aligned loop wrap, `OfflineRenderer` PDC alignment at `start_sample == 0` + trimmed `TrackTap`, and constant WASM linear memory `<= 100 MiB` across `1_000+` quanta.
   - Dedicated release perf benchmark (non-flaky nightly/handoff gate, reporting p50/p95 after warmup): `32` stereo tracks = `16` streaming voices each with `eq4 + comp + delay + reverb` (saturating `MAX_DELAY_INSTANCES = 16` & `MAX_REVERB_INSTANCES = 16`) + `16` resident/bus tracks with `eq4 + comp` + active buses + PDC. Targets: native `>= 20×` real-time (`< 133 µs`/quantum), WASM `+simd128` `< 1.0 ms`/quantum.
3. **Bit-Exact Golden Audio Hashes (`fixtures/golden/`, owned by Chunk 4):**
   - Canonicalized PCM SHA-256 (`-0.0_f32 -> +0.0_f32`, explicit `f32::to_le_bytes()`, pure-Rust `libm`, no FMA) checked identically across **Chunk 4 (`daw-dsp::OfflineRenderer`)**, **Chunk 5 (`node crates/daw-wasm/tests/worklet_golden.mjs` in Node `vm.createContext` with `TextDecoder`/`fetch`/`URL`/`performance`/`BigInt` undefined/trapped)**, and **Chunk 8a (`daw-cli render`)**:
     1. `unity_passthrough` — bit-exact clip slicing, gain, zero phase error.
     2. `crossfade_and_pan` — overlapping clips with quarter-sine equal-power fades + constant-power pan.
     3. `pdc_parallel_bus` — dry track + parallel delayed bus using feature-gated test plugin `#[cfg(feature = "test-plugins")]` (`daw://test/fixed_latency_64`, `latency_samples = 64`), proving exact phase alignment at `start_sample == 0`.
     4. `full_channel_strip` — `eq4` + `comp` + `delay` + `reverb` + automation ramps.
     5. `fault_injection` — raw `PcmF32Le` buffer containing injected `NaN`/`Inf` with `EngineConfig { debug_assert_finite: false }`, verifying `nan_guard_faults > 0` and finite output clamped to `±2.0` (`+6.02 dBFS`).

### Pillar 4: Cross-Boundary Contract, CLI/Analysis & Browser Gates
1. **Rust ↔ TypeScript Validation Golden Vectors:** `daw-crdt` read-only CI drift check on `crates/daw-crdt/tests/vectors/validation_v1.json`; `workers/sync-server` Vitest asserts 100% parity on `BatchValidator`.
2. **Durable Object Integration Suite (`@cloudflare/vitest-pool-workers`):** Real SQLite DO + R2 tests verifying WebSocket Hibernation API discipline (`ctx.acceptWebSocket`, `< 512 B` `serializeAttachment`/`deserializeAttachment`, `ctx.getWebSockets()` peer reconstruction, zero volatile RAM assumptions via `runInDurableObject`), cross-song JWT IDOR rejection, whole-`server_seq` pagination, `actor_id` + monotonic HLC on WS & HTTP, `RevertBatch` idempotency, `/agent-tokens` human-editor CRUD + `4003` live revocation, incremental-read BLAKE3-verified `PUT /assets/:hash` & `PUT /peaks/:hash`, and `Cross-Origin-Resource-Policy: cross-origin` headers.
3. **CLI & Audio Analysis Gates (Chunks 8a & 8b):** Lossless TOML round-trip (`0` writes, including pre-existing orphans), cross-file clip move (`1` write), `CellValue::Unset` param removal, fail-closed exit `4` on missing/corrupt chunk across PDC tail, BS.1770-4 LUFS (`±0.2 LU`), 4× True Peak (`+3.0 dB` at `fs/4`), onset accuracy (`±2 ms`), and crossfade-overlapped slice-quantize.
4. **Browser Audio, Overdubbing & Wave 4 E2E (`web/`, `e2e/`):**
   - Chunk 7a Vitest: `worklet_running` + odd/even `epoch` quiesce, `needed_pos < 0` + `stream_end_pos` EOF + zero-drift underrun skip, 2-part wrap copy, `inputs[0] == []`/mono/`MonoCh0`, signed `C < 0` count-in + `CountIn` abort + empty-take discard + `TailDrain`, Safari `outputLatency`/`performance` guards, loopback SNR `>= 5.0`.
   - Chunk 7b Vitest: 60 Hz fader drag (`<= 30 Hz` `LivePreview`, exactly `1` `applyBatch` on `pointerup|pointercancel|lostpointercapture`), `crossOriginIsolated == false` blocking banner, `overrunCount > 0` badge, auto-mute overlap split, `SyncClient` gap recovery.
   - Wave 4 Playwright E2E (`e2e/**`, Chromium with `--autoplay-policy=no-user-gesture-required`, `--use-fake-ui-for-media-stream`, `--use-fake-device-for-media-stream` against Vite `preview` COOP/COEP headers): asserts `crossOriginIsolated === true`, `transport_sample` advances, `nan_guard_faults === 0`, 2-tab live sync, and live UI update on `daw-cli push` (no flaky `xrun_count == 0` assertion on shared CI VMs).

---

## 3. Parallel Agent Execution Playbook

### File Ownership Matrix (Zero Merge Conflicts)

| Workstream | Owner Scope | Depends On | Primary Verification Command |
| :--- | :--- | :--- | :--- |
| **Wave 0** (Skeleton) | `Cargo.toml`, `.cargo/config.toml` (`+simd128`), `pnpm-workspace.yaml`, root `package.json`, `CONTEXT.md` | ADRs 0001–0008 | Workspace check |
| **Chunk 1** (`daw-model`) | `crates/daw-model/**` (incl. `builtin_plugins_v1.json`) | Wave 0 | `cargo test -p daw-model && cargo check -p daw-model --target wasm32-unknown-unknown` |
| **Chunk 2** (`daw-crdt`) | `crates/daw-crdt/**` (incl. `validation_v1.json`) | Chunk 1 | `DST_SEEDS=10000 cargo test -p daw-crdt --release` |
| **Chunk 3** (`daw-graph`) | `crates/daw-graph/**` | Chunk 1 | `cargo test -p daw-graph && cargo check -p daw-graph --target wasm32-unknown-unknown` |
| **Chunk 8b** (`daw-analysis`) | `crates/daw-analysis/**` | Chunk 1 | `cargo test -p daw-analysis` |
| **Chunk 6** (`sync-server`) | `workers/sync-server/**` | ADR 0002 + Chunk 2 vectors | `pnpm --filter sync-server typecheck && pnpm --filter sync-server test` |
| **Chunk 4** (`daw-dsp`) | `crates/daw-dsp/**`, `fixtures/golden/**` | Chunks 1, 3 | `cargo test -p daw-dsp --features test-plugins --release && cargo test -p daw-dsp --test zero_alloc --release` |
| **Chunk 7b** (`web-ui`) | `web/{package.json,vite.config.ts,index.html,tsconfig.json}`, `web/public/_headers`, `web/src/{main.tsx,contracts/**,state/**,sync/**,ui/**}` | Chunk 1 (`builtin_plugins_v1.json`) + ADRs 0002, 0007, 0008 | `pnpm --filter web typecheck && pnpm --filter web test:ui && pnpm --filter web build` |
| **Chunk 5** (`daw-wasm`) | `crates/daw-wasm/{worklet,client,tests}/**` | Chunks 1, 2, 3, 4 | `cargo build -p daw-worklet -p daw-client --target wasm32-unknown-unknown --release && node crates/daw-wasm/tests/worklet_golden.mjs` |
| **Chunk 8a** (`daw-cli`) | `crates/daw-cli/**` | Chunks 1, 2, 3, 4, 6, 8b | `cargo test -p daw-cli` |
| **Chunk 7a** (`web-audio`) | `web/src/audio/**` | Chunks 5, 6, 7b (contracts & `package.json`) | `pnpm --filter web typecheck && pnpm --filter web test:audio` |
| **Wave 4b** (Integration) | `e2e/**`, `crates/daw-integration-tests/**` | All chunks | Playwright E2E + cross-crate DST→`daw-graph` suite |

### Strict DAG-Clean Execution Waves

- **Wave 0 (Contract Freeze & Foundation):** Ratify ADRs 0001–0008; commit workspace skeleton (`.cargo/config.toml` pinning `[target.wasm32-unknown-unknown] rustflags = ["-C", "target-feature=+simd128"]`) + **Chunk 1 (`daw-model`)**.
- **Wave 1 (4 Parallel Agents):**
  - Agent A → **Chunk 2 (`daw-crdt` + DST + `validation_v1.json`)**
  - Agent B → **Chunk 3 (`daw-graph`)**
  - Agent C → **Chunk 8b (`daw-analysis` pure DSP)**
  - Agent D → **Chunk 6 (`workers/sync-server`)** (starts immediately against ADR 0002; runs Chunk 2's `validation_v1.json` once Agent A finishes)
- **Wave 2 (2 Parallel Agents):**
  - Agent E → **Chunk 4 (`daw-dsp` + `fixtures/golden/` + zero-alloc gate)**
  - Agent F → **Chunk 7b (`web` root config + contracts + `SyncClient` + Canvas/React UI against mock ports)**
- **Wave 3 (2 Parallel Agents):**
  - Agent G → **Chunk 5 (`daw-worklet` + `daw-client` + `worklet_golden.mjs`)**
  - Agent H → **Chunk 8a (`daw-cli` + TOML projection + `import`/`render`/`analyze`/`compare`)**
- **Wave 4 (Chunk 7a + Full Integration & E2E):**
  - Agent I → **Chunk 7a (`web/src/audio/` OPFS + IO Worker + zero-GC Worklet shell + Live Overdubbing/RTL calibration)**
  - Wire `web` ↔ `daw-worklet`/`daw-client` ↔ `sync-server` ↔ `daw-cli`, run cross-crate DST→`daw-graph` tests, Playwright E2E, and real-hardware overdub loopback verification.

### PR CI Gate Summary (Deterministic & Fast)
*(Requires `web/package.json` `"test": "pnpm test:audio && pnpm test:ui"` and `workers/sync-server/package.json` `"typecheck"` + `"test"`.)*
1. `cargo fmt --check && cargo clippy --workspace --all-targets -- -D warnings`
2. `cargo test --workspace --features daw-dsp/test-plugins` (unit + deterministic `proptest` + `DST_SEEDS=100` smoke + golden hashes + `zero_alloc` binary)
3. `cargo check -p daw-model -p daw-crdt -p daw-graph -p daw-dsp -p daw-worklet -p daw-client --target wasm32-unknown-unknown`
4. `node crates/daw-wasm/tests/worklet_golden.mjs` (native ↔ WASM golden hash parity in mock `AudioWorkletGlobalScope`)
5. `pnpm -r typecheck && pnpm -r test` (DO Vitest + `validation_v1.json` parity + `web` audio & UI tests)
6. **Nightly / Handoff Gate:** `DST_SEEDS=10000 cargo test -p daw-crdt --release` + `daw-dsp` release perf benchmark + Wave 4 Playwright E2E.
