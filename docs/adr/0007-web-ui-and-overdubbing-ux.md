# ADR 0007: Web UI, Live Overdubbing UX & Client State Architecture

- **Status:** Accepted (v2 — Final Audit Complete)
- **Date:** 2026-12-29
- **Owned Paths (Chunk 7b):** `web/package.json`, `web/vite.config.ts`, `web/index.html`, `web/tsconfig.json`, `web/public/_headers`, `web/src/main.tsx`, `web/src/contracts/**`, `web/src/state/**`, `web/src/sync/**`, `web/src/ui/**` *(Chunk 7a strictly owns `web/src/audio/**`; Chunk 7b stubs the `test:audio` script in `web/package.json` so Chunk 7a never edits root config.)*

---

## 1. Context & Problem

A browser DAW UI must feel as responsive as a native desktop DAW (60 fps playhead, peak meters, waveform zoom/scroll, and fader drags), make live overdubbing and latency calibration foolproof, expose multiplayer + AI agent edits transparently, and stay cleanly decoupled so **Chunk 7b** can be built and tested in **Wave 2** before `daw-wasm` and `web/src/audio/` land in **Wave 3**.

Three classic frontend traps break browser DAWs:
1. **Rendering waveforms, clip lanes, and 60 Hz peak meters in the React DOM** causes layout thrashing and main-thread jank that starves WebSocket/Worker messaging.
2. **Routing 60 Hz fader drags and playhead ticks through React state or durable CRDT mutations** drops frames, spams `batch_history`, and fragments `Cmd+Z`.
3. **Tight coupling to `daw-client` WASM, `AudioWorklet`, or live Cloudflare DOs** blocks parallel Wave 2 development and makes UI/protocol unit testing brittle.

---

## 2. Decisions

### 2.1 Frontend Stack & Rendering Split (Canvas 2D + Thin Reactive Shell)

- **Design System & Copy Discipline:** All layout geometry, color/opacity/spacing/typography tokens, meter ballistics, keyboard shortcuts, and zero-unnecessary-copy rules are normatively specified in **[ADR 0008](./0008-ui-design-system-and-tokens.md)** (`web/src/ui/tokens.css` & `tokens.ts`).
- **Stack:** TypeScript + Vite + React 19 (minimal dependencies; zero heavy UI/DAW frameworks).
- **Mandatory COOP/COEP Isolation Headers & Boot Guard:**
  - `web/vite.config.ts` (`server.headers` **and** `preview.headers`, used in CI/Playwright E2E) and `web/public/_headers` (Cloudflare Static Assets) MUST serve:
    - `Cross-Origin-Opener-Policy: same-origin`
    - `Cross-Origin-Embedder-Policy: require-corp`
  - On boot, the UI MUST check `window.crossOriginIsolated` **synchronously before calling `AudioEnginePort.init()`**. If `false`, render a blocking diagnostic banner explaining `SharedArrayBuffer` isolation is missing; `AudioEnginePort.init()` MUST also short-circuit before touching `SharedArrayBuffer`.
- **Strict 60 Hz Imperative Canvas/Ref vs. Low-Frequency React DOM Split:**
  - **HTML5 Canvas 2D (single shared `requestAnimationFrame` loop reading `TelemetrySAB` directly — zero React re-renders):**
    - Multi-track timeline grid (bars/beats computed via `CrdtEnginePort` / `TempoMap` + zoomable time ruler)
    - Clip waveforms rendered from precomputed `peaks_hash` min/max mipmaps (`3 KB` per 2 s chunk, fetched via `AudioEnginePort.getAssetPeaks`) + fade handles + unhydrated-asset loading indicator
    - Live red recording waveform growing smoothly at 60 fps from `AudioEnginePort.onLiveRecordingPeaks`
    - Moving playhead, loop brace, and remote collaborator playheads/recording bars
    - Per-track, Master, and pre-record raw input peak/clip meters rendered into lightweight `<canvas>` elements driven by the same `rAF` loop (avoiding vertical scroll desync with React track headers)
  - **Imperative DOM refs for 60 Hz controls:** Track Gain/Pan/Route/Plugin sliders update via imperative DOM refs / CSS `transform` during both local drags and incoming `LivePreview` frames — bypassing React `useState`.
  - **React DOM (low-frequency structural UI):**
    - Transport bar: Play/Stop, Record, Count-in (`0 | 1 | 2` bars), Loop toggle, Metronome toggle + gain, Tempo/Time-Sig display, **Snap grid selector** (`Off | 1 bar | 1/4 | 1/8 | 1/16` — controls timeline drag/split/loop-brace snapping; audio slice-quantization stays CLI-only in v0.1).
    - Track headers: Name, Mute, Solo, Record-Arm, Input Monitor, `InputChannelMode` (`MonoCh0 | MonoCh1 | Stereo`), Gain/Pan faders, Output Bus & Send routing.
      - *Track-kind UI invariants:* `Master` hides Delete, Solo, Record-Arm, and Output-Bus controls; `Bus` hides Record-Arm; only `TrackKind::Audio` tracks can be record-armed; mixer dims solo-muted tracks per ADR 0001 §2.5.B SIP rules; `role === "viewer"` disables all mutating controls and fader drags.
    - Plugin rack drawer: auto-generated from the canonical `BUILTIN_PLUGINS` descriptors (`crates/daw-model/tests/vectors/builtin_plugins_v1.json` in Wave 2 / `CrdtEnginePort.getBuiltinPlugins()` in Wave 4) — exact physical units, min/max/step.
    - Collaboration & Agent Activity Rail: connected peers, human-editor-only **Agent Token Drawer** (create, list, 1-click **Revoke**), recent `batch_history` list with 1-click **Revert**, and live health/diagnostics pill.

---

### 2.2 Three-Tier Client State Architecture

Client state is partitioned strictly by durability and update frequency:

1. **Durable CRDT State (`SyncClient` + injected `CrdtEnginePort`):**
   - `web/src/sync/` implements the **pure-TS protocol & WebSocket `SyncClient`** (`Hello`/`Welcome`, `last_seen_seq` gap recovery via `SyncPull`, `ClockSkewExceeded` re-stamp retry, raw `"ping"`/`"pong"`, `<= 30 Hz` `LivePreview` throttle, HTTP `/history` & `/agent-tokens`) against an injected **`CrdtEnginePort`** (mocked in Wave 2, bound to `daw-client` WASM in Wave 4).
   - Mutated ONLY by committing atomic `ChangeBatch`es (button clicks, drag end, clip edit, recording finalize).
   - On every durable state change, `CrdtEnginePort.compileGraph({ lowLatencyArmedTrackId })` produces `{ binaryGraph, trackSlotById, diagnostics }` and pushes `binaryGraph` into `GraphTransferSAB` via `AudioEnginePort.applyCompiledGraph`.
   - Local `Cmd+Z` / `Cmd+Shift+Z` delegates to `CrdtEnginePort.buildSelectiveUndo()` / `redo()` (0 RTT optimistic commit).
2. **60 Hz Ephemeral Override State (Zero React Re-render, Zero Graph Recompile):**
   - Allowed only for `role === "editor"`. While dragging a fader, pan knob, route gain, or plugin parameter:
     - Writes immediately to **`CommandParamSAB`** (ADR 0003 §2.2.3) so audio updates within 1 quantum (`2.67 ms`) with zero `CompiledGraph` recompile.
     - Throttles ephemeral `LivePreview` WS frames at `<= 30 Hz`.
   - **Commit & Clear Lifecycle (Zero Stuck Overrides, Zero Snap-Back):**
     - Commit **exactly 1** durable `ChangeBatch` on `pointerup | pointercancel | lostpointercapture` (never mid-drag!).
     - The durable commit compiles and writes a new `CompiledGraph` at `commit_graph_seq`. `daw-dsp` atomically clears active parameter overrides when it swaps in a graph with `write_seq >= commit_graph_seq` (eliminating 1-quantum snap-back!). On error/abort/offline rejection, UI sends an explicit `ClearParamOverride` command to `CommandParamSAB`.
3. **Local Session & Device State (Never Persisted to CRDT):**
   - Transport play/stop/loop/metronome, zoom/scroll viewport, selected track/clips, `record_armed` track, `input_monitoring`, `low_latency_record_mode`, `InputChannelMode`, selected audio input/output devices, and per-device `rtl_samples` in `localStorage`.

---

### 2.3 Live Overdubbing UX & Latency Calibration Flow (v0.1 First-Class)

1. **Audio Setup & Calibration Drawer (Right Drawer `⚙`, per ADR 0008 §2.2):**
   - Kept in the collapsible Right Drawer (never a blocking modal) so the live pre-record input meter stays visible during calibration.
   - Input/output device selector + `InputChannelMode` (`MonoCh0` / `Ch1` default for mic/guitar, `MonoCh1` / `Ch2`, `Stereo` / `St`) + `Auto-mute overlapped clips` toggle (default ON).
   - Displays `AudioContext.sampleRate` and current RTL offset (`ms` + `samples`).
   - **Hardware Sample-Rate Mismatch Policy (v0.1):** If `sampleRateHz !== 48_000`, **disable Record** with concise inline badge `Device ${rateKhz} kHz — switch to 48 kHz` so RTL compensation and pitch can never silently drift.
   - **1-Click Loopback Calibration**: Invokes `AudioEnginePort.runLoopbackCalibration()`, shows measured `rtlSamples` + linear `snrRatio` pass/fail (`>= 5.0`), saves to `localStorage`, and offers manual `±sample` fine-tune nudge.
2. **Arming & Pre-Record Metering:**
   - Arming an `Audio` track calls `AudioEnginePort.openInputStream(deviceId)` (`echoCancellation: false, noiseSuppression: false, autoGainControl: false`) and drives a live pre-record input meter directly from `TelemetrySAB.inputPeaksFixed[0..2]` (works even when `input_monitoring == false`!).
   - Enabling **Monitor** displays a concise inline warning ("Use headphones to prevent feedback") and defaults **Low-Latency Record Mode** ON.
3. **Recording, Loop Rule & Atomic Take Commit:**
   - **v0.1 Loop-Recording Rule:** When Loop is enabled during recording, recording runs **linearly past `loop_end`** (bypassing loop wrap until Stop; multi-take loop comping is deferred to v0.2).
   - Hit **Record** (`R`): displays visual count-in (`1 — 2 — 3 — 4` if count-in enabled), draws live red waveform at 60 fps, broadcasts `Presence.recording_range`.
   - Hit **Stop** (`Space`): Chunk 7a completes `TailDrain` + final chunk `PUT` to R2 and emits **`RecordingFinalizedEvent`** (`status: "ready" | "discarded" | "error"`).
   - **Chunk 7b owns the CRDT commit** (never Chunk 7a):
     - On `"discarded"` (`empty_take` / `aborted`) or `"error"`, clears recording UI and displays non-blocking feedback without committing invalid clips.
     - On `"ready"`, commits `AudioAsset` + new `Clip` in a single atomic `ChangeBatch`.
     - **Auto-mute overlapped clips (toggle, default ON):** Resolves all active unmuted clips (`!clip.deleted && !clip.mute`) on the same `track_id` into sample intervals `[cStart, cEnd)` via `TempoMap`; any clip whose half-open interval intersects `[newStart, newEnd)` has whole-clip `Clip.mute = true` bundled into the same batch. To guarantee the recording commit can never exceed `MAX_WRITES_PER_BATCH = 1_024`, if overlapped clips exceed remaining batch budget, commit `AudioAsset` + new `Clip` + first `K` mutes in batch 1 and emit remaining mutes in a follow-up batch.
     - If `overrunCount > 0`, displays a persistent warning badge on the take ("Capture buffer overrun detected — audio may have dropped samples").

---

### 2.4 Collaboration, Diagnostics & Agent Transparency UX

1. **Presence & Live Preview:**
   - Collaborator avatars in the top bar (`human` vs. `agent` badge), colored playheads (suppressing own `assignedActorId`), armed-track indicators, and dashed live-recording bars.
   - Incoming `onLivePreview` events animate remote faders smoothly via imperative DOM refs without touching CRDT state.
2. **Agent Activity Rail & 1-Click Revert:**
   - Hydrates from `GET /api/v1/songs/:song_id/history`. Because ADR 0002 `Delta` frames carry only compacted cells (no `batch_id`/`label`), incoming `Delta`s with `to_seq > lastHistorySeq` trigger a **debounced re-fetch** of `/history`.
   - Each batch row exposes a **1-click "Revert"** button calling `SyncClientPort.revertBatch(targetBatchId, label)` (showing a `skipped_conflicts` toast if a collaborator subsequently overwrote some fields).
   - **Agent Token Drawer (Human `editor` only — hidden for `viewer`):** Uses `GET/POST/DELETE /api/v1/songs/:song_id/agent-tokens` (ADR 0002 §2.5.C) to mint a `daw_agent_<secret>` token (shown once for copying into `DAW_AGENT_TOKEN`), list active tokens, and **Revoke** instantaneously (closing live agent WS with `4003`).
3. **Always-Visible Health & Diagnostics Pill:**
   - Shows connection status (`Synced` / `Syncing` / `Offline`), audio load (`quantum_us_max / 2667 µs`, displaying **`"N/A"`** when `hasPerfTimer === false` in Safari), `xrun_count`, `nan_guard_faults`, and clickable `CompileDiagnostic` warnings (`CycleSuppressed`, `DspPoolExhausted`, `PdcPoolExhausted`, `UnavailablePlugin`).

---

### 2.5 Frozen Decoupling Contracts (`web/src/contracts/`)

All DTOs and ports are frozen in `web/src/contracts/types.ts` and `ports.ts` (owned by Chunk 7b; consumed by Chunk 7a and Wave 4 wiring):

```ts
export type EntityId = string;  // UUIDv7 lowercase hyphenated
export type AssetHash = string; // 64-char lowercase BLAKE3 hex
export type ActorId = string;   // UUIDv4/v7 lowercase hyphenated
export type InputChannelMode = "mono_ch0" | "mono_ch1" | "stereo";

export type PreviewTarget =
  | { kind: "track_gain"; trackId: EntityId }
  | { kind: "track_pan"; trackId: EntityId }
  | { kind: "route_gain"; routeId: EntityId }
  | { kind: "plugin_param"; pluginId: EntityId; paramId: number };

export interface TelemetryView {
  transportSample: number;         // i32
  playbackClock: number;           // i32
  isPlaying: boolean;
  captureState: 0 | 1 | 2 | 3;     // Idle | CountIn | Recording | TailDrain
  quantumUsMax: number;            // -1 when performance.now() unavailable (Safari)
  activeGraphSeq: number;          // matches GraphTransferSAB write_seq once swapped
  xrunCount: number;
  nanGuardFaults: number;
  captureOverrunCount: number;
  inputPeaksFixed: Int32Array;     // length 2 (L, R raw pre-record input peaks; atomic exchange->0)
  trackPeaksFixed: Int32Array;     // length 128 (64 × 2 compiled slot peaks; atomic exchange->0)
}

export interface LivePeaksPacket {
  sessionId: number;
  startSample: number;
  samplesPerBin: 256;
  channels: 1 | 2;
  bins: Int16Array;                // interleaved [min, max] per bin per channel
}

export type RecordingFinalizedEvent =
  | {
      status: "ready";
      asset: AudioAssetDto;
      trackId: EntityId;
      clipStartSample: number;
      assetOffsetSamples: number;
      lengthSamples: number;
      overrunCount: number;
    }
  | { status: "discarded"; reason: "empty_take" | "aborted" }
  | { status: "error"; message: string };

export interface AudioEnginePort {
  init(cfg: { songId: string; apiBaseUrl: string; getAuthToken: () => string }): Promise<{
    sampleRateHz: number;
    crossOriginIsolated: boolean;
    hasPerfTimer: boolean;
  }>;
  resume(): Promise<void>;
  setDevices(cfg: { inputDeviceId?: string; outputDeviceId?: string }): Promise<void>;
  openInputStream(deviceId?: string): Promise<void>;
  closeInputStream(): void;
  syncSongAssets(assets: AudioAssetDto[]): void;
  getAssetPeaks(peaksHash: AssetHash): Promise<Int16Array | null>;
  onAssetHydrationChange(cb: (unhydratedHashes: ReadonlySet<AssetHash>) => void): () => void;
  importAudioFile(file: File): Promise<AudioAssetDto>;
  applyCompiledGraph(binaryGraph: Uint8Array, writeSeq: number): void;
  sendCommand(cmd: AudioCommand): void;
  readTelemetry(out: TelemetryView): void; // Atomics.exchange(..., 0) on peak words
  runLoopbackCalibration(): Promise<
    | { ok: true; rtlSamples: number; snrRatio: number }
    | { ok: false; reason: string }
  >;
  onLiveRecordingPeaks(cb: (peaks: LivePeaksPacket) => void): () => void;
  onRecordingFinalized(cb: (ev: RecordingFinalizedEvent) => void): () => void;
}

export interface CrdtEnginePort {
  getBuiltinPlugins(): readonly PluginDescriptorDto[];
  getSongState(): SongStateDto;
  tickToSample(tick: number): number;
  sampleToTick(sample: number): number;
  mergeDelta(delta: DeltaDto): void;
  applyLocalBatch(batch: ChangeBatchDto): void;
  buildSelectiveUndo(): ChangeBatchDto | null;
  buildSelectiveRedo(): ChangeBatchDto | null;
  canUndo(): boolean;
  canRedo(): boolean;
  compileGraph(opts: { lowLatencyArmedTrackId: EntityId | null }): {
    binaryGraph: Uint8Array;
    trackSlotById: ReadonlyMap<EntityId, number>;
    diagnostics: CompileDiagnosticDto[];
  };
}

export interface SyncClientPort {
  connect(songId: string, token: string): Promise<void>;
  disconnect(): void;
  getConnectionStatus(): "synced" | "syncing" | "offline";
  getRole(): "editor" | "viewer";
  getAssignedActorId(): ActorId | null;
  getSongState(): SongStateDto;
  getDiagnostics(): CompileDiagnosticDto[];
  applyBatch(batch: ChangeBatchDto): Promise<BatchAckDto>;
  revertBatch(targetBatchId: EntityId, label?: string): Promise<BatchAckDto>; // Internally mints/caches new_batch_id
  undo(): Promise<BatchAckDto | null>;
  redo(): Promise<BatchAckDto | null>;
  canUndo(): boolean;
  canRedo(): boolean;
  fetchHistory(limit?: number): Promise<HistoryEntryDto[]>;
  listAgentTokens(): Promise<AgentTokenSummaryDto[]>;
  createAgentToken(label: string, role: "editor" | "viewer"): Promise<{ tokenId: EntityId; secretToken: string }>;
  revokeAgentToken(tokenId: EntityId): Promise<void>;
  sendPresence(presence: PresenceDto): void;
  sendLivePreview(preview: LivePreviewDto): void;
  onStateChange(cb: () => void): () => void;
  onStatusChange(cb: (status: "synced" | "syncing" | "offline") => void): () => void;
  onPresenceChange(cb: (peers: PeerStateDto[]) => void): () => void;
  onLivePreview(cb: (peerId: ActorId, preview: LivePreviewDto) => void): () => void;
}
```

---

## 3. Implementation Chunk Contract — Chunk 7b

- **Owned Paths:** `web/package.json`, `web/vite.config.ts`, `web/index.html`, `web/tsconfig.json`, `web/public/_headers`, `web/src/main.tsx`, `web/src/contracts/**`, `web/src/state/**`, `web/src/sync/**`, `web/src/ui/**`.
- **Dependencies:** React 19, Vite, TypeScript, Vitest + Testing Library, `builtin_plugins_v1.json` (exported by Chunk 1); `daw-client` WASM wired behind `CrdtEnginePort` in Wave 4.
- **Acceptance Criteria (Chunk 7b Done When):**
  - Renders multi-track Canvas timeline, mixer strip (respecting Master/Bus/Audio & `viewer` invariants), auto-generated `BUILTIN_PLUGINS` rack, Live Overdubbing controls + Right Drawer Audio Setup/Calibration (disabling Record on `sampleRate !== 48_000`), Agent Activity Rail (debounced `/history` refresh on `Delta`, 1-click Revert, human-editor-only Token Drawer), and Diagnostics pill (`"N/A"` when `quantumUsMax === -1`) cleanly against mock `AudioEnginePort` + `CrdtEnginePort` + `SyncClientPort`.
  - Unit tests prove: 60 Hz fader drag sends `CommandParamSAB` + throttled `LivePreview` and emits **exactly 1 `applyBatch`** on `pointerup | pointercancel | lostpointercapture` (never mid-drag); `crossOriginIsolated == false` renders blocking banner without calling `init()`; `overrunCount > 0` surfaces take warning; auto-mute overlapped clips computes half-open sample intersections and splits follow-up mute batches if `> MAX_WRITES_PER_BATCH`; `SyncClient` `last_seen_seq` gap-recovery triggers `SyncPull` per ADR 0002 §2.5.B.
  - `pnpm --filter web typecheck && pnpm --filter web test:ui && pnpm --filter web build` pass with zero warnings.
