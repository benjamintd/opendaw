# ADR 0003: Audio Engine, Memory Layout, Live Overdubbing & OPFS/R2 Pipeline

- **Status:** Accepted (v3 — Final Audit Complete)
- **Date:** 2026-12-29
- **Owned Crates / Packages:**
  - `crates/daw-graph` (Chunk 3 — Pure `SongState -> CompiledGraph` compiler, cycle breaking, SIP, multi-tap PDC)
  - `crates/daw-dsp` (Chunk 4 — Zero-alloc real-time DSP engine, built-in channel strip, metronome, deterministic offline renderer)
  - `crates/daw-wasm/worklet` (`daw-worklet`) & `crates/daw-wasm/client` (`daw-client`) (Chunk 5 — Two separate Cargo `cdylib` crates so zero `wasm-bindgen` leaks into `AudioWorklet`)
  - `web/src/audio/` (Chunk 7a — OPFS chunk cache, IO/Import/Upload Worker, zero-GC `AudioWorklet` shell, Live Overdubbing & Loopback RTL calibration)

---

## 1. Context & Problem

The audio engine is the hardest real-time boundary in the DAW. It must satisfy five constraints simultaneously:

1. **Hard real-time deadline**: `128` samples at `48_000 Hz` = **`2.667 ms`** per `AudioWorklet` callback. One GC pause (`BigInt` boxing, `MessagePort` deserialization), heap allocation, WASM subnormal spike, or OPFS/network stall causes an audible crackle.
2. **Live overdubbing in v0.1**: Sample-accurate RTL compensation (including Bar 1 count-in pre-roll `C < 0` and post-stop `TailDrain`), zero-hop input monitoring, mono/stereo interface routing, and progressive chunk + peaks upload.
3. **No full WAVs in RAM**: Songs with 24+ stereo stems play, loop, and scrub smoothly inside a **`< 100 MB`** pre-allocated audio memory footprint using OPFS chunk caching and R2 streaming.
4. **Stable Rust (zero nightly `-Z build-std`)**: Standard `wasm32-unknown-unknown` + `+simd128` with raw `extern "C"` exports inside `AudioWorkletGlobalScope` (where `TextDecoder`, `fetch`, `URL`, and in Safari `performance` do not exist).
5. **Bit-exact browser ↔ headless CLI parity**: Native `daw-cli render` and browser `daw-worklet` execute the exact same `daw-graph` + `daw-dsp` code using pure-Rust `libm` and no FMA.

---

## 2. Decisions

### 2.1 Three-Thread Browser Topology & Two-Crate Stable-Rust WASM Split

1. **No nightly shared WASM linear memory (`+atomics` / `-Z build-std`).** `daw-dsp` compiles on **stable Rust** (`wasm32-unknown-unknown` + `+simd128`) with exclusive, single-threaded, pre-allocated WASM linear memory owned solely by the `AudioWorklet` thread. Cross-thread lock-free ring buffers live in JS `SharedArrayBuffer`s (`Int32Array` / `Float32Array` only — **zero `BigInt64Array`**!). Copying `<= 16 KB`/quantum takes `< 2 µs` (< 0.08% of `2,667 µs`).
2. **Two separate Cargo `cdylib` crates under `crates/daw-wasm/`** (because one Cargo crate cannot emit two `cdylib`s with distinct dependency graphs):
   - **`crates/daw-wasm/worklet` (`daw-worklet`, raw C-ABI):** ~8 `#[no_mangle] pub extern "C"` functions with `i32` args/ptrs, **zero `wasm-bindgen`** dependency enforced structurally by Cargo. Main Thread compiles once (`WebAssembly.compileStreaming`) and transfers the `WebAssembly.Module` via `MessagePort` at boot.
   - **`crates/daw-wasm/client` (`daw-client`, `wasm-bindgen`):** Runs on Main Thread / Worker, exposing `daw-crdt`, `daw-graph` binary encoder, and `builtin_plugins_json()`.
3. **Zero runtime `MessagePort` traffic after boot:** `MessagePort` is used ONLY at init (passing `WebAssembly.Module` + SABs) and for transferring Resident One-Shot `ArrayBuffer`s. All live runtime control uses `CommandParamSAB` and `GraphTransferSAB`.

**Hardware sample-rate rule:** Instantiate `new AudioContext({ sampleRate: 48_000, latencyHint: "interactive" })`. IO Worker resampling is strictly for **external file imports** (44.1/96 kHz → `48_000 Hz`). Never resample playback chunks in the IO Worker; if hardware refuses `48_000 Hz`, v0.1 gates live recording with an explicit device warning (ADR 0007 §2.3.1).

**HTTP Isolation Headers:** App serves `COOP: same-origin` + `COEP: require-corp`; Worker R2 endpoints (`GET /assets/:hash` and `GET /peaks/:hash`, ADR 0002 §2.5.C) serve `Cross-Origin-Resource-Policy: cross-origin` + `Cache-Control: private, max-age=31536000, immutable`.

---

### 2.2 Lock-Free SharedArrayBuffer Layouts (100% `Int32Array` / `Float32Array` — Zero `BigInt`)

Because `MAX_SONG_SAMPLES = 172_800_000 < i32::MAX` (`2_147_483_647` ≈ 12.4 hrs), every sample position and clock counter in SABs and WASM FFI is a signed `i32` (`Int32Array`) — atomic, tear-free, unboxed Smi, and natively supporting negative count-in pre-roll.

*(Note: JS `Atomics.load`/`Atomics.store` are always `SeqCst`; explicit `Atomics.*` calls on control words publish/acquire plain typed-array reads/writes of metadata and audio payloads.)*

#### 1. Playback Streaming Pool SAB (`MAX_STREAMING_VOICES = 16`, `16.78 MB`)
16 independent SPSC slots prioritized by ADR 0001 §2.5.B.4 `(track.rank, track.id, clip.start_sample, clip.id)`. Each slot has a **64-byte (`16 × i32`) header** + `2 ch × 131_072 f32` (`2^17` samples ≈ `2.73 s`, mask `0x1FFFF`) planar payload:

- **Slot header (`Int32Array`, words `0..16`):**
  - `[0] epoch` (`Atomics`): **Odd = `SEEKING` (quiescing), Even = `READY` (playable)** (IO Worker).
  - `[1] ack_epoch` (`Atomics`): Echoed by AudioWorklet on odd `epoch`.
  - `[2] write_pos` (`Atomics`): Total samples written in current epoch (IO Worker maintains `write_pos - read_pos <= 131_072`).
  - `[3] read_pos` (`Atomics`): Total samples consumed/skipped in current epoch (AudioWorklet).
  - `[4] origin_clock`: Monotonic `playback_clock: i32` corresponding to sample index `0` of this slot's stream.
  - `[5] channels`: `1` (mono) or `2` (stereo).
  - `[6] underrun_count`: Incremented by AudioWorklet on underrun.
  - `[7..=10] clip_id[4]`: 16-byte `EntityId` binding this SAB slot to its `CompiledClip`.
  - `[11] stream_end_pos`: `-1` while streaming; exact total clip sample count once EOF is written (prevents false EOF underruns on non-128-aligned clips!).
  - `[12..=15]`: Reserved (`0`).
- **Deadlock-Free Quiesce-on-Seek Handshake (no `Atomics.notify` on RT thread!):**
  - Main Thread / Worklet maintains `worklet_running` (`0 | 1`) in `TelemetrySAB` (set `0` when `AudioContext.state !== "running"`).
  - When `worklet_running == 0`, IO Worker owns slots directly without waiting.
  - When `worklet_running == 1`: IO Worker writes `epoch = old_epoch + 1` (odd = `SEEKING`), polls `Atomics.load(ack_epoch) === odd_epoch` using `1 ms` `Atomics.wait` sleeps (never mutating metadata/payload until `ack_epoch === odd_epoch` or `worklet_running` transitions to `0`), then resets `read_pos = 0`, `write_pos = prefill`, `origin_clock`, `channels`, `clip_id[4]`, `stream_end_pos`, and writes `epoch = odd_epoch + 1` (even = `READY`).
- **Monotonic `playback_clock`, Negative `needed_pos` & Zero-Drift Underrun Recovery:**
  - `playback_clock: i32` advances strictly `+128` per playing quantum (even across loop wraps; resets only on `Play`/`Seek`/`LoopEdit`).
  - AudioWorklet computes `needed_pos = (playback_clock - origin_clock) | 0`:
    - If `needed_pos <= -len`: skip slot (clip starts later).
    - If `-len < needed_pos < 0`: zero-pad leading `-needed_pos` staging samples, then read `rem = len + needed_pos` starting at ring index `0`.
    - Clamp target read end to `stream_end_pos` when `stream_end_pos >= 0` (zero-padding natural EOF tail with **zero** `underrun_count` increment!).
    - Use wrapping signed availability check `((write_pos - target_end) | 0) >= 0`:
      - Available → **2-part wrap-safe copy** (`idx = pos & 0x1FFFF`, `first = min(n, 131_072 - idx)`, `second = n - first`) into WASM staging; update `read_pos = target_end`.
      - Underrun → output `0.0` silence, increment `underrun_count`, and advance `read_pos` to `min(target_end, write_pos)` (discarding late samples so tracks never drift permanently late).

#### 2. Capture Ring Buffer SAB (`2.10 MB`)
Single SPSC ring buffer written by AudioWorklet, drained by IO Worker:
- Payload: `2 ch × 262_144 f32` (`2^18` samples ≈ `5.46 s`, mask `0x3FFFF`, wrap-safe 2-part copy).
- Header (`Int32Array`, 16 words): `[0] session_id`, `[1] ack_session_id` (IO Worker echoes once Take N is fully drained before Take N+1 can reuse the ring!), `[2] capture_state` (`0=Idle, 1=CountIn, 2=Recording, 3=TailDrain`), `[3] capture_start_transport_sample: i32` (`C`, signed for Bar 1 count-in), `[4] punch_in_transport_sample: i32` (`S`), `[5] capture_end_transport_sample: i32` (`E`, stamped quantum-accurately by AudioWorklet on Stop!), `[6] rtl_samples: i32`, `[7] channels` (`1 | 2`), `[8] write_pos`, `[9] read_pos`, `[10] overrun_count`, `[13] loop_start`, `[14] loop_end` (both `0` for a linear take). On a loop take `E` counts on past `loop_end`: it is `C` plus the playback clock.

#### 3. CommandParamSAB (`64 KB`, Main → AudioWorklet)
Lock-free SPSC ring buffer of fixed **32-byte POD commands** — **every track/plugin/route target is addressed by stable 16-byte `EntityId`, NEVER positional `track_idx`** (`4 B opcode + 16 B EntityId + 4 B param_id + 4 B f32/i32 = 28 B <= 32 B`):
- Transport: `Play`, `Stop`, `Seek(sample_i32)`, `SetLoop(enabled, start_i32, end_i32)`, `SetMetronome(enabled, gain_f32)`.
- Recording: `ArmTrack(track_id, input_mode, monitor_enabled, low_latency_mode)`, `StartRecord(punch_in_i32, count_in_samples_i32, auto_punch_out_i32, rtl_samples_i32)`, `StopRecord`, `RunLoopbackChirp`.
- **60 Hz Live Parameter Overrides:** `SetTrackGain(track_id, db)`, `SetTrackPan(track_id, pan)`, `SetRouteGain(route_id, db)`, `SetPluginParam(plugin_id, param_id, val)`, and **`ClearParamOverride(target_kind, entity_id, param_id)`**. Additionally, `daw-dsp` atomically clears all active overrides whose `override_graph_seq <= swapped_graph_seq` whenever a new `CompiledGraph` swaps in (zero snap-back, zero stuck overrides!).

#### 4. GraphTransferSAB (`3 MB`, Main → AudioWorklet — Single-Slot SPSC)
Header (`Int32Array[4]`): `[0] write_seq`, `[1] read_seq`, `[2] byte_len`, `[3] reserved`.
- **Torn-read protection:** Main Thread writes encoded `CompiledGraph` bytes ONLY when `Atomics.load(read_seq) === write_seq`; if AudioWorklet is mid-decode, Main Thread sets a dirty flag and coalesces on the next frame!
- AudioWorklet sees `write_seq !== read_seq`, calls `wasm.decode_graph_into_inactive(ptr, byte_len)`, swaps active graph slot, sets `active_graph_seq = write_seq` in `TelemetrySAB`, and publishes `Atomics.store(read_seq, write_seq)`.
- *(Sized at `3 MB` to cover worst-case ADR 0001 limits: `65_536` automation points + `4_096` clips + `512 × 128` plugin params + `256` routes + `16_384` notes (ADR 0009) ≈ `~2.1–2.4 MB`.)*

#### 5. TelemetrySAB (`4 KB`, AudioWorklet → Main Thread, `Int32Array` only)
- `[0] worklet_running` (`0 | 1`), `[1] transport_sample: i32`, `[2] playback_clock: i32`, `[3] is_playing`, `[4] capture_state`, `[5] active_graph_seq`, `[6] quantum_us_max` (**`-1` sentinel** when `typeof globalThis.performance?.now !== "function"` in Safari!), `[7] xrun_count`, `[8] nan_guard_faults`, `[9] capture_overrun_count`.
- `[10..=11] input_peaks_fixed[2]`: Raw pre-record L/R input peak meters (populated whenever `inputs[0]` is active, even with `input_monitoring == false`!).
- `[12..140] track_peaks_fixed[128]`: `64 × 2` compiled track slot peak meters.
- **Clamping & Clear Rule (no negative wrap!):** Convert peaks to saturating fixed-point *before* integer truncation (`(Math.min(2147.0, Math.max(0.0, peak)) * 1_000_000) | 0`, or directly in Rust `daw-worklet`), and read-and-clear at 60 Hz on Main Thread via `Atomics.exchange(slot, 0)`.

---

### 2.3 Live Overdubbing & Exact RTL Compensation

- **Input setup:** `getUserMedia` MUST disable `echoCancellation`, `noiseSuppression`, and `autoGainControl` (`sampleRate: { ideal: 48000 }`). Guard `const chCount = inputs[0]?.length ?? 0` every quantum. `InputChannelMode = MonoCh0 | MonoCh1 | Stereo` (mono duplicates to L+R during monitoring and captures `channels: 1`).
- **Loopback RTL Calibration:** Fallback baseline `Math.round(((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 48_000)`. 1-click chirp cross-correlation requires linear SNR `peak / noise_rms >= 5.0` (rejecting silent/unplugged runs cleanly), bounded `0..=24_000` (500 ms), saved per `(inputDeviceId, outputDeviceId)` in `localStorage`.
- **4-State Capture FSM & Exact Signed Alignment:**
  - `Idle -> CountIn -> Recording -> TailDrain(remaining = rtl_samples) -> Idle`.
  - **Edge cases:** `StopRecord` during `CountIn` transitions directly to `Idle` (discard take, no `TailDrain`, no commit). Recording auto-stops cleanly if `transport_sample` reaches `MAX_SONG_SAMPLES`. With Loop on, recording goes round the loop and every pass becomes a take (PRD 0014 §2.2). Recording that starts at or after `loop_end` is linear. The loop cannot change until Stop.
  - Exact signed `i64` offset using AudioWorklet-stamped `C`, `S`, `E`, `rtl_samples`:
    ```rust
    let raw_offset: i64 = (S as i64 - C as i64) + rtl_samples as i64;
    let (clip_start_sample, asset_offset_samples) = if raw_offset >= 0 {
        (S as u64, raw_offset as u64)
    } else {
        ((C as i64 - rtl_samples as i64).max(0) as u64, 0)
    };
    let available = total_samples.saturating_sub(asset_offset_samples);
    let length_samples = (E as u64).saturating_sub(clip_start_sample).min(available);
    if length_samples == 0 { return Discard; } // Never violate ADR 0001 length_samples >= 1
    ```

---

### 2.4 OPFS Chunk Cache & Worker-Proxied R2 Streaming (`web/src/audio/`)

- **v0.1 Chunk Format:** Planar little-endian `AudioCodec::PcmF32Le` (`[ch0[0..N], ch1[0..N]]`, fixed `ASSET_CHUNK_SAMPLES = 96_000` = `384 KB` mono / `768 KB` stereo, matching ADR 0002's `MAX_CHUNK_BYTES = 786_432`). `AudioCodec::Flac` remains in ADR 0001's enum for v0.2 lossless compression.
- **Waveform Peaks Blob (`peaks_hash`):** 1 bin per `256` samples (`3 KB` stereo `i16` min/max per 2 s chunk), uploaded via `PUT /api/v1/songs/:song_id/peaks/:peaks_hash` (`MAX_PEAKS_BYTES = 6 MiB`, ADR 0002 §2.5.C).
- **OPFS Layout** (`FileSystemSyncAccessHandle` in IO Worker): `/chunks/<blake3_hex>`, `/peaks/<blake3_hex>`, `/cache_lru.json` (2 GB cap; never evicts chunks referenced by the open song).
- **Resident One-Shot Pool (`32 MB`, `MAX_RESIDENT_ASSETS = 256`):** Fixed lookup table for assets `<= 192_000` samples (≤ 4 s); longer stems stream via the 16 Playback SAB slots.
- **Progressive Upload-before-Commit:** Every 2 s recorded chunk writes to OPFS, hashes with BLAKE3, and uploads via `PUT /api/v1/songs/:song_id/assets/:hash` in the background; on Stop, IO Worker uploads the final partial chunk **and** `PUT /api/v1/songs/:song_id/peaks/:peaks_hash` (and uses `POST /assets/exists` to dedup on file imports) before emitting `RecordingFinalizedEvent { status: "ready", ... }` to Chunk 7b for CRDT commit.

---

### 2.5 `daw-graph`: Pure Compiler & Multi-Tap PDC (`crates/daw-graph`)

`daw_graph::compile_into(state: &SongState, opts: CompileOptions, out: &mut CompiledGraph) -> Vec<CompileDiagnostic>`
*(Populates a pre-allocated fixed-capacity POD `CompiledGraph` in-place — zero stack return on `wasm32`'s 1 MB stack! Also defines `EdgeId` and `CompileDiagnostic`.)*

1. **Deterministic Graph & Pool Allocation:** Uses `daw-model::plugins::BUILTIN_PLUGINS`. Allocates `MAX_DELAY_INSTANCES = 16` and `MAX_REVERB_INSTANCES = 16` deterministically across non-deleted, non-bypassed plugins surviving `MAX_PLUGINS_PER_TRACK` (invariant to `mute`/`solo`) ordered by `(track.rank, track.id, slot_rank, plugin.id)`, bypassing overflow with `CompileDiagnostic::DspPoolExhausted`. Unknown `plugin_uri`s compile as transparent bypass with `0` latency (`CompileDiagnostic::UnavailablePlugin`).
2. **Mute/Solo-Invariant Multi-Tap PDC:**
   - Computed over **all non-deleted, cycle-valid edges and non-bypassed known plugins regardless of `mute`/`solo`** (aligned with ADR 0004 §2.2).
   - `opts.low_latency_armed_track`'s direct path (the armed track plus its downstream main-output chain to Master) temporarily strips `latency_samples > 0` during Low-Latency Record Mode without mutating CRDT state.
   - `PreFader` tap is **post-inserts, pre-fader** (sharing `cumulative_latency(p)` with `PostFader`); post-fader gain/pan runs **before** the `PostFader` PDC delay line.
   - 64-slot multi-tap delay pool keyed by `(track_id, PreFader | PostFader)` is allocated ONLY when `max_outgoing_delay > 0`, in deterministic order `(track.rank, track.id, tap_point)` (`CompileDiagnostic::PdcPoolExhausted` on overflow).

---

### 2.6 `daw-dsp`: Zero-Alloc Real-Time Engine, `libm` Determinism & Offline Renderer

- **Pre-allocated upfront (`AudioEngine::new(config)`):** `Box<[CompiledGraph; 2]>` (fixed-capacity POD, zero `Vec`s), `512` `eq4` + `512` `comp` + `16` `delay` + `16` `reverb` state slots, and `64` PDC ring buffers (`16_512 = 16_384 + 128` samples each — prevents overwrite at `delay == 16_384`) **keyed by stable `EntityId`** (`plugin_id` / `(track_id, tap_point)`).
- **`AudioEngine::process_quantum(&mut self, transport: QuantumTransport, input: &[&[f32]; 2], voices: &dyn VoiceSource, output: &mut [&mut [f32]; 2])`:**
  - `QuantumTransport` carries `{ transport_sample: i64, playback_clock: i32, loop_enabled: bool, loop_start: u64, loop_end: u64, is_playing: bool, metronome_enabled: bool, metronome_gain: f32 }`.
  - When a quantum straddles `loop_end`, **only voice/clip + metronome rendering splits** across `loop_end` into the `[f32; 128]` track input buffers; `DspNode::process_stereo(&mut [f32; 128], &mut [f32; 128])` and PDC run once on the full 128-sample block.
  - **Topology swap de-click:** 128-sample master linear discontinuity decay (`prev_last_sample - new_first_sample`).
  - **Determinism & subnormal safety:** Pure-Rust **`libm`** (`sinf`, `cosf`, `tanf`, `expf`, `powf`, `logf`, `log10f`, `sqrtf`), no FMA (`mul_add`), explicit denormal flush (`if x.abs() < 1e-20 || !x.is_finite() { 0.0 } else { x }`) in all recursive DSP states, and Master guard flushing `NaN`/`±Inf` → `0.0` + `±2.0` (`+6.02 dBFS`) hard clamp (`EngineConfig { debug_assert_finite: bool }`).
- **`OfflineRenderer::render_range(graph, assets, start_sample, end_sample, track_tap)`:**
  - Hydrates DSP via `reset()` + `set_param_immediate(...)`; runs `start_sample .. align_up_128(end_sample + pdc_master_latency)` (feeding silence for `transport_sample >= MAX_SONG_SAMPLES`); discards the first `pdc_master_latency` master samples and emits the exact `end_sample - start_sample` samples.
  - **Exact `TrackTap` PDC trim:** Delivers each track's post-fader samples trimmed strictly to `[cumulative_latency(track) .. cumulative_latency(track) + (end_sample - start_sample)]` so per-track telemetry has zero leading/trailing PDC bleed!

---

## 3. Reconciled Audio Memory Budget (Strictly `< 100 MB`)

| Pool | Allocation Formula | Size |
| :--- | :--- | ---: |
| Track mix buffers | `64 × 2 ch × 128 f32` (+ scratch) | 0.07 MB |
| Double-buffered fixed-POD `CompiledGraph` | `2 × (~2.0 MB)` (worst-case 65k auto + 4k clips + params) | 4.00 MB |
| `GraphTransferSAB` + `CommandParamSAB` + `TelemetrySAB` | `3 MB + 64 KB + 4 KB` | 3.07 MB |
| Multi-tap PDC delay pool | `64 × 2 ch × 16_512 f32` (`16_384 + 128`) | 8.45 MB |
| Built-in DSP memory pool | `16 delays (12.29 MB) + 16 FDN reverbs (4.10 MB)` | 16.38 MB |
| Playback SAB ring buffers | `16 voices × 2 ch × 131_072 f32` | 16.78 MB |
| Capture SAB ring buffer | `2 ch × 262_144 f32` | 2.10 MB |
| Resident one-shot sample pool | Hard cap (`MAX_RESIDENT_ASSETS = 256`, ~87 s stereo) | 32.00 MB |
| WASM stack + staging buffers | Fixed linear memory headroom | 2.00 MB |
| **Total Pre-Allocated Audio Memory** | | **~84.4 MB** |

---

## 4. Implementation Chunk Contracts

- **Chunk 3 (`crates/daw-graph`):** Cycle breaking, SIP, Mute/Solo-invariant multi-tap PDC (post-fader + delayed pre-fader sends), `DspPoolExhausted`/`PdcPoolExhausted`/`UnavailablePlugin`, `low_latency_armed_track`, in-place `compile_into`.
- **Chunk 4 (`crates/daw-dsp`):** Dedicated single-threaded zero-alloc/zero-free test (`harness = false`), `delay == 16_384` ring safety, `EntityId`-keyed DSP persistence across swaps, subnormal silence benchmark, negative `transport_sample` count-in clicks, non-128-aligned loop split, `OfflineRenderer` PDC alignment at `start_sample == 0` + trimmed `TrackTap`, and bit-exact golden SHA-256 hashes.
- **Chunk 5 (`crates/daw-wasm/worklet` + `crates/daw-wasm/client`):** Stable-Rust `wasm32-unknown-unknown` + `+simd128` build of both sub-crates; mock `AudioWorkletGlobalScope` test (`TextDecoder`/`fetch`/`URL`/`performance`/`BigInt` undefined/trapped) passing golden audio hashes with constant linear memory `<= 100 MiB`.
- **Chunk 7a (`web/src/audio/`):** Implements `AudioEnginePort` (`web/src/contracts/`). Tests verify: `worklet_running` + odd/even `epoch` quiesce handshake, negative `needed_pos` + `stream_end_pos` EOF + zero-drift underrun skip, 2-part wrap copy, `GraphTransferSAB` `read_seq === write_seq` backpressure, `EntityId`-addressed `CommandParamSAB` + `ClearParamOverride`, pre-record `input_peaks_fixed` + peak clamp-before-`|0`, `inputs[0] == []`/mono/`MonoCh0`, signed `C < 0` count-in + `CountIn` abort + empty-take discard + `TailDrain`, loopback SNR `>= 5.0`, and progressive chunk + peaks `PUT` before `RecordingFinalizedEvent`.
