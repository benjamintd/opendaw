# DAW — Project Context & Domain Language

*Repository codename: `garageblood` | Package/crate prefix: `daw-*`*

This is a collaborative, web-based, agent-malleable Digital Audio Workstation (DAW) with **Rust → WebAssembly** core DSP/CRDT, **Cloudflare SQLite Durable Objects + R2** sync/storage, **live overdubbing in v0.1**, and a **stateless agent CLI (`daw`)**.

## Issue Tracking

- **Linear board**: https://linear.app/benjamintd/team/BEN/overview (team `BEN`, project `Garageblood` / `P-BEN-3`) — source of truth for feature tickets, backlog, and ongoing work.

## Authoritative Specifications

Every architectural contract, hard limit, invariant, wire schema, and chunk boundary is frozen in `docs/adr/`:

- [docs/adr/README.md](docs/adr/README.md) — TigerStyle engineering rules, workspace topology, and execution wave DAG
- [ADR 0001](docs/adr/0001-domain-model-timebase-and-invariants.md) — Domain model (`SongState`), dual integer timebase (`960 PPQ` + `48_000 Hz`), `quantize_tick`, `Rank`, `limits`, invariants (`crates/daw-model`)
- [ADR 0002](docs/adr/0002-crdt-and-durable-objects-sync.md) — Cell-level LWW-CRDT + HLC, `AudioAsset` BLAKE3 semilattice, Durable Object SQLite + WebSocket Hibernation + streaming R2 chunk/peaks API (`crates/daw-crdt`, `workers/sync-server`)
- [ADR 0003](docs/adr/0003-audio-engine-memory-and-storage.md) — Stable-Rust two-crate WASM split (`daw-worklet` raw C-ABI + `daw-client`), zero-`BigInt` SAB ring buffers, live overdubbing + RTL calibration, multi-tap PDC, `libm` zero-alloc DSP (`crates/daw-graph`, `crates/daw-dsp`, `crates/daw-wasm/{worklet,client}`, `web/src/audio/`)
- [ADR 0004](docs/adr/0004-plugin-abi-and-vst-strategy.md) — `PluginDescriptor`, canonical `BUILTIN_PLUGINS` (`eq4`, `comp`, `delay`, `reverb`), `DspNode` trait, v0.2 `.wclap`/WAM2 & v0.3 VST3 bridge strategy
- [ADR 0005](docs/adr/0005-agent-interface-and-feedback-loop.md) — Stateless HTTP `daw-cli`, lossless TOML projection, `daw import`, fail-closed render, objective audio telemetry (`crates/daw-cli`, `crates/daw-analysis`)
- [ADR 0006](docs/adr/0006-verification-and-dst.md) — Four verification pillars (proptest, DST, single-threaded zero-alloc gate + bit-exact golden hashes, DO/browser E2E) & parallel agent ownership matrix
- [ADR 0007](docs/adr/0007-web-ui-and-overdubbing-ux.md) — Web UI, Canvas 2D + React 19 split, `AudioEnginePort`/`CrdtEnginePort`/`SyncClientPort` contracts (`web/src/{contracts,state,sync,ui}/`)
- [ADR 0008](docs/adr/0008-ui-design-system-and-tokens.md) — Logic/Ableton dark-studio design system, `tokens.ts` SSOT, strict 7-alpha scale, zero unnecessary copy, exact meter/taper math, keyboard shortcuts

## Non-Negotiable TigerStyle Rules

1. **Zero allocation & zero I/O on the audio thread** (`128` samples @ `48_000 Hz` = `2.667 ms`). No `BigInt` or `MessagePort` in `AudioWorklet.process()`.
2. **Explicit units in every identifier** (`gain_db`, `sample_rate_hz`, `bpm_milli`, `start_samples`, `fade_in_samples`, `latency_samples`, `snrRatio`).
3. **Explicit static upper bounds everywhere** (`daw_model::limits::MAX_*`).
4. **Pure-Rust `libm` and no FMA (`mul_add`) in `daw-dsp`** + explicit `< 1e-20` denormal flushing for cross-target bit-exact golden audio hashes.
5. **Respect chunk ownership boundaries** in ADR 0006 §3 so parallel agents never conflict.
