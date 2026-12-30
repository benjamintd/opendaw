# DAW Architecture Decision Records (ADRs)

*Codename: `garageblood` (working package/crate prefix: `daw-*`).*

This project is a collaborative, web-based, agent-malleable DAW built with a **Rust → WebAssembly** core and **Cloudflare Durable Objects + R2** sync/storage.

We design **TigerStyle**: safety, performance, and developer experience—in that order. Every major boundary, hard limit, invariant, and wire contract is ratified here before implementation begins.

---

## Engineering Principles (Applies to All Implementation Agents)

1. **Zero allocation & zero I/O on the real-time audio path.** Every `AudioWorklet` quantum (128 samples @ 48 kHz = 2.67 ms) executes strictly within pre-allocated buffers. No `Vec::push`, no `Box`, no `Mutex`, no JS `BigInt` or `MessagePort` allocations, no syscalls.
2. **Explicit upper bounds everywhere.** Every collection, track count, clip count, route count, ring buffer, and message size has a named compile-time constant limit (`MAX_*`). Never write unbounded loops or queues.
3. **Explicit units in every identifier.** Use `gain_db`, `sample_rate_hz`, `bpm_milli`, `start_samples`, `fade_in_samples`, `latency_samples`, `snrRatio`—never ambiguous `gain`, `time`, or `len`.
4. **Separate intent from execution.** The CRDT stores raw user/agent intent (which can briefly contain concurrent conflicts like routing cycles or orphaned clips). A pure deterministic compiler projects CRDT state into a guaranteed-valid audio graph.
5. **Single source of truth.** Rust defines the canonical domain model, `BUILTIN_PLUGINS`, CRDT merge semantics, graph compiler, and DSP engine (using pure-Rust `libm`, no FMA). Golden JSON validation vectors (`validation_v1.json`, `builtin_plugins_v1.json`) and golden PCM SHA-256 hashes keep Rust and TypeScript mechanically synchronized.
6. **Assert invariants loudly in dev & tests; handle untrusted inputs at boundaries.** Validate all external/network/agent inputs at entry; assert internal invariants aggressively; verify state machines with deterministic simulation testing (DST).

---

## ADR Index

| ADR | Title | Status |
| :--- | :--- | :--- |
| [0001](./0001-domain-model-timebase-and-invariants.md) | Domain Model, Timebase, Hard Limits & Invariants | **Accepted (v3)** |
| [0002](./0002-crdt-and-durable-objects-sync.md) | Relational HLC-CRDT & Durable Objects Sync Protocol | **Accepted (v3)** |
| [0003](./0003-audio-engine-memory-and-storage.md) | Audio Engine, Memory Layout, Live Overdubbing & OPFS/R2 Pipeline | **Accepted (v3)** |
| [0004](./0004-plugin-abi-and-vst-strategy.md) | Plugin ABI, WebCLAP/WAM2 & Local VST3 Bridge Strategy | **Accepted (v3)** |
| [0005](./0005-agent-interface-and-feedback-loop.md) | Agent Interface, File Projection, Headless Render & Audio Telemetry | **Accepted (v3)** |
| [0006](./0006-verification-and-dst.md) | Verification, Deterministic Simulation Testing & Parallel Agent Execution Plan | **Accepted (v2)** |
| [0007](./0007-web-ui-and-overdubbing-ux.md) | Web UI, Live Overdubbing UX & Client State Architecture | **Accepted (v2)** |
| [0008](./0008-ui-design-system-and-tokens.md) | UI Design System, Spatial Layout, Tokens & Copy Discipline | **Accepted (v2)** |
| [0009](./0009-midi-input-and-instruments.md) | MIDI Input, Note Clips & Instruments | **Implemented** (phase 5 as built in PRD 0016 §2.2; MIDI files in §2.10) |
| [0010](./0010-accounts-projects-and-sharing.md) | PRD: Accounts, Projects & Sharing | **Proposed** |
| [0011](./0011-audio-export-stems-and-bounce.md) | PRD: Audio Export, Stems & Bounce-in-Place | **Phases 1 & 2a implemented**; 2b–3 proposed |
| [0012](./0012-automation-lanes-and-live-write.md) | PRD: Automation Lanes, Live Write & Curve Editing | **Phases 1, 2a (per-track collapsible lanes + automate any param + white noise riser), 2b (live write) & fixed curve shapes implemented**; phase 3 remaining proposed |
| [0013](./0013-timeline-and-mixing-ergonomics.md) | PRD: Core Timeline & Mixing Ergonomics (Trim, Clip Gain, Reorder, Copy/Paste & Markers) | **Implemented** (Phases 1, 2 & 3) |
| [0014](./0014-recording-craft-tuner-comping-and-audio-quantize.md) | PRD: Recording Craft — Tuner, Loop-Punch Comping & In-Browser Audio Quantize | **Implemented** |
| [0015](./0015-collaboration-comments-checkpoints-and-agent-ux.md) | PRD: Collaborative Feedback, Song Checkpoints & First-Class Agent Workflow | **Proposed (v2 — Audited)** |
| [0016](./0016-sound-palette-fx-instruments-and-plugins.md) | PRD: Sound Palette — Essential Studio FX, Sampled Instruments & Third-Party Plugins | **Phases 1 & 2 implemented**; phases 3–4 proposed |
| [0017](./0017-agent-ergonomics-and-site-interface.md) | PRD: Agent Ergonomics — the Site Helps Like `daw` Does | **Proposed**; phase 1 and phase 2 implemented except the parts of §3.5 outside `daw` |
| [0018](./0018-drag-and-drop-fx-chain.md) | PRD: Drag-and-Drop Effects & Cross-Track Device Routing | **Implemented** |
| [0019](./0019-midi-effects-and-arpeggiator.md) | PRD: MIDI Effects & Arpeggiator | **Phase 1 implemented**; phases 2–3 proposed |
| [0020](./0020-grooves-and-midi-timing.md) | PRD: Ableton-Style Grooves & Non-Destructive MIDI Grid Timing | **Proposed**; phases 1 and 2 implemented |
| [0021](./0021-midi-mapping-and-automation-recording.md) | PRD: MIDI Controller Mapping (MIDI Learn) & Hardware Automation Recording | **Implemented** |
| [0022](./0022-spectrum-analyzer-and-eq-viewer.md) | PRD: Real-Time Spectrum Analyzer — EQ4 Overlay & Standalone `Spectrum` Utility | **Implemented** |
| [0023](./0023-multiplayer-presence-and-follow.md) | PRD: Multiplayer Presence, Collaborator Cursors & Follow Mode | **Implemented** |
| [0024](./0024-sound-library-and-instrument-parity.md) | PRD: Sound Library & Instrument Parity (Ableton Live Lite & GarageBand Bar) | **Phases 2 & 3 implemented** (Synth v2 + 104 presets; sound browser & patches); phases 1, 4–5 proposed |
| [0025](./0025-audio-warping.md) | Audio Warping (warp markers, time-stretching, quantize by warping) | **Proposed** |

---

## Workspace Topology & Parallel Agent Workstreams

All 8 ADRs (`0001`–`0008`) define the ratified system contract. Implementation is decomposed into 10 non-overlapping workstreams so multiple agents can execute cleanly in parallel waves:

```text
garageblood/
├── docs/adr/                     # Ratified design specs & contracts (ADRs 0001–0008)
├── fixtures/golden/              # [Chunk 4] Deterministic golden audio fixtures & SHA-256 hashes
├── crates/
│   ├── daw-model/                # [Chunk 1] Pure domain types, timebase, quantize, BUILTIN_PLUGINS, limits
│   ├── daw-crdt/                 # [Chunk 2] HLC, Relational LWW-CRDT, selective undo, DST, validation_v1.json
│   ├── daw-graph/                # [Chunk 3] Pure compile_into: cycle breaking, SIP, multi-tap PDC
│   ├── daw-dsp/                  # [Chunk 4] Zero-alloc libm DSP engine, built-in suite, OfflineRenderer
│   ├── daw-wasm/
│   │   ├── worklet/              # [Chunk 5] Raw C-ABI daw-worklet (zero wasm-bindgen / zero BigInt)
│   │   └── client/               # [Chunk 5] wasm-bindgen daw-client (Main Thread / Worker)
│   ├── daw-analysis/             # [Chunk 8b] Pure DSP: BS.1770-4 LUFS, 4× True Peak, onsets, slice-quantize
│   └── daw-cli/                  # [Chunk 8a] Stateless HTTP sync, TOML projection, import, render, telemetry
├── workers/
│   └── sync-server/              # [Chunk 6] Cloudflare Worker, SQLite DO, R2 chunk & peaks streaming API
├── web/                          # [Chunk 7b] Root config, contracts, SyncClient, Canvas/React UI
│   └── src/audio/                # [Chunk 7a] OPFS cache, IO/Import Worker, zero-GC Worklet, Overdubbing/RTL
└── e2e/                          # [Wave 4b] Playwright 2-tab + daw-cli live E2E & cross-crate DST→graph
```

### Strict Execution Wave DAG (Matches ADR 0006 §3)

```text
Wave 0:  [Workspace Skeleton + Chunk 1: daw-model (incl. builtin_plugins_v1.json)]
            │                 │                   │                    │
Wave 1:  [Chunk 2:       [Chunk 3:           [Chunk 8b:           [Chunk 6:
          daw-crdt]       daw-graph]          daw-analysis]        sync-server]
            │                 │                   │                (uses Chunk 2 vectors)
            │                 ▼                   │                    │
Wave 2:     │            [Chunk 4: daw-dsp]       │      [Chunk 7b: web UI + contracts + SyncClient]
            │            /         \              │                    │
            ▼           ▼           ▼             ▼                    │
Wave 3:  [Chunk 5: daw-wasm]    [Chunk 8a: daw-cli]                    │
         (worklet + client)     (also depends on Chunk 6)              │
            │                                                          │
            └──────────────────────────┬───────────────────────────────┘
                                       ▼
Wave 4:  [Chunk 7a: web/src/audio/] (depends on Chunks 5, 6, 7b)  ──►  [Wave 4b: Integration & Playwright E2E]
```
