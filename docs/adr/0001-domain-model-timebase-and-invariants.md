# ADR 0001: Domain Model, Timebase, Hard Limits & Invariants

- **Status:** Accepted (v3 — Final Audit Complete)
- **Date:** 2026-12-29
- **Owned Crate:** `crates/daw-model` (Chunk 1)

---

## 1. Context & Problem

A DAW's domain model sits underneath every subsystem: the CRDT sync protocol (`daw-crdt`), the audio graph compiler (`daw-graph`), the real-time `AudioWorklet` DSP engine (`daw-dsp`), live overdubbing with latency compensation, and AI agent editing tools (`daw-cli`).

Three classic mistakes poison DAWs if not solved from first principles on day 1:

1. **Nested document trees** (e.g., `song.tracks[i].clips[j]`) cause duplicate clips, lost updates, and dangling references under concurrent CRDT edits, and force fragile positional indexing on AI agents.
2. **Single-timebase models** either snap audio clips to coarse musical ticks (causing audible phase/click glitches on audio splits and breaking sample-accurate latency compensation) or store everything in raw samples (breaking musical tempo changes, grids, and agent beat-based reasoning).
3. **Unbounded dynamic structures** make memory budgets unpredictable inside `wasm32` / `AudioWorklet` and invite OOMs or real-time dropouts.

This ADR locks in the canonical timebase, flat relational entity schema, frozen `#[repr(u8)]` wire discriminants, hard static limits, deterministic materialization/compilation rules, and `daw-model` crate contract.

---

## 2. Decisions

### 2.1 Canonical Audio Format

| Parameter | Canonical Value | Rationale |
| :--- | :--- | :--- |
| Internal sample rate | `48_000 Hz` (`CANONICAL_SAMPLE_RATE_HZ`) | Web Audio / video standard; matches most USB interfaces; exact integer frames per beat at 120 BPM (`24_000`). |
| Sample representation | Planar `f32` in DSP; planar `PcmF32Le` chunks in R2 (v0.1), `Flac` in v0.2 | Planar `f32` matches `AudioWorklet` channel buffers and WASM SIMD `f32x4` lanes with zero de-interleave copy. |
| Render quantum | `128` samples (`RENDER_QUANTUM_SAMPLES`) | Fixed by the Web Audio `AudioWorklet` specification (`2.667 ms` @ 48 kHz). |
| Channel layout (v0.1) | Mono (`1`) or Stereo (`2`) assets; Stereo (`2`) internal track/bus signal path | Keeps DSP buffer pools uniform and predictable; mono assets pan cleanly into stereo buses. |

**v0.1 validation rule:** `SongMeta.sample_rate_hz` and `SongMeta.ppq` are serialized for forward compatibility, but v0.1 validation strictly requires `sample_rate_hz == 48_000` and `ppq == 960`.

**Hardware sample-rate rule (aligned with ADR 0003 §2.1 & ADR 0007 §2.3.1):** All persisted `AudioAsset` chunks in R2 use `48_000 Hz`. External file imports (`44.1/96 kHz` WAV/FLAC/MP3) are resampled to `48_000 Hz` once at import time (never on playback decode in the IO Worker, which would desync graph coordinates, DSP cutoffs, and RTL math). The browser requests `new AudioContext({ sampleRate: 48_000, latencyHint: "interactive" })`; if hardware still forces a non-`48_000 Hz` rate in v0.1, live recording is gated with an explicit device warning.

---

### 2.2 Dual Timebase: Unsigned Musical Ticks + Sample-Exact Coordinates

We use **two explicit unsigned integer coordinate type aliases** (`pub type Tick = u64; pub type SampleFrame = u64;`) for persisted timeline positions, and signed offsets (`pub type TickOffset = i64; pub type SampleOffset = i64;`) strictly for ephemeral deltas and count-in pre-roll:

1. **Musical Time (`Tick = u64`, bounded `0..=MAX_SONG_TICKS`)**:
   - Resolution: **`PPQ = 960`** ticks per quarter note (`1 beat = 960`, `1 sixteenth = 240`, `1 bar in 4/4 = 3_840`).
   - At 120 BPM and 48 kHz, `1 tick = 25 samples` (exact integer).
2. **Audio Time (`SampleFrame = u64`, bounded `0..=MAX_SONG_SAMPLES`)**:
   - Exact 1-sample resolution (`20.83 µs` @ 48 kHz).
   - Used for audio slicing (`asset_offset_samples`), clip lengths (`length_samples`), fades (`fade_in_samples`, `fade_out_samples`), latency compensation (`latency_samples`), and the compiled transport clock.
3. **Tempo Representation (`bpm_milli: u32`)**:
   - Integer milli-BPM (`120_000` = `120.000 BPM`), bounded `[MIN_BPM_MILLI, MAX_BPM_MILLI] = [20_000, 400_000]`.
   - Eliminates floating-point drift in tempo-to-sample conversion.

#### How Clips Anchor to the Timeline

```rust
pub enum TimelinePos {
    /// Locked to a musical grid position (`0..=MAX_SONG_TICKS`).
    /// Moves cleanly when tempo changes (v0.1 is position-only; no audio time-stretching).
    Ticks(Tick),

    /// Locked to an absolute sample frame from timeline origin (`0..=MAX_SONG_SAMPLES`).
    /// Ideal for arbitrary sample-accurate audio splits, crossfades, and free-time stems.
    Samples(SampleFrame),
}
```

**Hot-path invariant:** `daw-graph::compile_into` resolves every `TimelinePos` through `TempoMap` into integer `u64` sample ranges **off the audio thread**. The `AudioWorklet` never evaluates a tempo map during `process()`.

#### Exact `TempoMap` Canonicalization, Bounds & Closed-Form Math

v0.1 uses piecewise-constant (step) tempo changes. `TempoMap::from_events` builds a canonical segment list deterministically:
1. Ignore `deleted == true` events.
2. Deduplicate active `TempoEvent`s sharing the same `tick` by keeping the **highest `EntityId`**.
3. Ensure an anchor exists at `tick == 0` (fallback `120_000` milli-BPM if absent).
4. **Coalesce consecutive segments with identical `bpm_milli`** so inserting a redundant same-BPM event never introduces ±1 sample rounding drift.
5. Enforce `MAX_TEMPO_EVENTS = 256` **after** deduplication & coalescing: always preserve the winning `tick == 0` anchor, then keep the first `MAX_TEMPO_EVENTS - 1` remaining anchors by ascending `tick` (emitting `CompileDiagnostic::LimitExceeded` if truncated).

For each segment with `NUM = CANONICAL_SAMPLE_RATE_HZ as u128 * 60_000` (`2_880_000_000`) and `DEN = bpm_milli as u128 * PPQ as u128`:
- **Forward (`tick_to_sample(&self, tick: Tick) -> Result<u64, TimebaseError>`)**:
  - Returns `Err(TimebaseError::TickOutOfBounds)` iff `tick > MAX_SONG_TICKS`.
  - Otherwise computes per-segment `delta_samples = (delta_ticks * NUM) / DEN` in `u128` (guaranteed `<= 3_456_000_000` even at 20 BPM — never overflows `u64`; strictly monotonic since `NUM / DEN >= 7.5` even at 400 BPM). Note that clips whose resolved `start_sample >= MAX_SONG_SAMPLES` are dropped by `daw-graph` (`ClipPastSongEnd`).
- **Exact Galois Inverse (`sample_to_tick(&self, sample: u64) -> Tick`)**:
  - Computes per-segment `delta_ticks = ((delta_samples + 1) * DEN - 1) / NUM` in `u128` and clamps the final result to `0..=MAX_SONG_TICKS`.
  - Guarantees exact round-trip `sample_to_tick(tick_to_sample(t).unwrap()) == t` for every `t in 0..=MAX_SONG_TICKS`.

#### Exact Deterministic Grid Quantization (`daw_model::quantize_tick`)

```rust
pub fn quantize_tick(tick: Tick, grid_ticks: u64, swing_bp: u16, strength_bp: u16) -> Tick
```
- If `grid_ticks == 0`, returns `tick.min(MAX_SONG_TICKS)` (never panics).
- Clamps `swing_bp` to `5_000..=7_500` (50%–75% swing) and `strength_bp` to `0..=10_000` (0%–100% pull).
- In `u128` (overflow-free):
  - `pair = 2 * (grid_ticks as u128)`
  - `base = (tick as u128 / pair) * pair`
  - `swung_mid = base + (pair * swing_bp as u128) / 10_000`
  - `next = base + pair`
  - Pick `target` = nearest of `{base, swung_mid, next}` (ties break upward to the higher tick).
- Interpolate in `i128`: `delta = target as i128 - tick as i128`; `step = (delta * strength_bp as i128) / 10_000` (truncation toward zero); return `(tick as i128 + step).clamp(0, MAX_SONG_TICKS as i128) as u64`.
- Guarantees idempotency at `strength_bp == 10_000` (even with 75% swing!) and exact identity for all `tick <= MAX_SONG_TICKS` at `strength_bp == 0`.

---

### 2.3 Flat Normalized Entity Schema, Frozen Discriminants & `SongState`

All song state lives in a single canonical container **`SongState`** exported by `daw-model` using **`BTreeMap`** (deterministic iteration across native and `wasm32`):

```rust
pub struct SongState {
    pub meta: SongMeta,
    pub tempo_events: BTreeMap<EntityId, TempoEvent>,
    pub tracks: BTreeMap<EntityId, Track>,
    pub audio_assets: BTreeMap<AssetHash, AudioAsset>,
    pub clips: BTreeMap<EntityId, Clip>,
    pub plugins: BTreeMap<EntityId, PluginInstance>,
    pub plugin_params: BTreeMap<(EntityId, u32), FiniteF32>,
    pub automation_points: BTreeMap<EntityId, AutomationPoint>,
    pub routes: BTreeMap<EntityId, Route>,
}
```
*(Storing `plugin_params` directly as `BTreeMap<(EntityId, u32), FiniteF32>` eliminates redundant duplicated `param_id` fields.)*

#### Core Value Types & Frozen `#[repr(u8)]` Wire Discriminants
- **`EntityId([u8; 16])`**: UUIDv7 (time-ordered) + `pub const NIL: EntityId = EntityId([0u8; 16])` (used as `SongMeta` key in ADR 0002). `serde` `is_human_readable()` → canonical lowercase hyphenated UUID in JSON/TOML, raw `[u8; 16]` in binary.
- **`ActorId([u8; 16])`**: Per-session / per-agent UUIDv4/v7; same `serde` `is_human_readable()` format as `EntityId`.
- **`AssetHash([u8; 32])`**: BLAKE3 hash (opaque `[u8; 32]` in `daw-model`; lowercase 64-char hex in JSON/TOML, raw `[u8; 32]` in binary). Excludes `peaks_hash` (canonical BLAKE3 preimage frozen in ADR 0002 §2.1).
- **`FiniteF32(f32)`**: Guarantees `v.is_finite()` and canonicalizes `-0.0 -> 0.0` at construction and deserialization.
- **`Rank(String)`**: Lexicographic fractional-index key (`1..=MAX_RANK_BYTES` = `64`, ASCII base-62 `'0'..'9' < 'A'..'Z' < 'a'..'z'`, **must not end with `'0'`**).
  - `Rank::first() -> Rank` returns canonical `"V"` (midpoint index 31 of base-62).
  - `Rank::before(&Rank) -> Option<Rank>`, `Rank::after(&Rank) -> Option<Rank>`, and `Rank::between(&Rank, &Rank) -> Option<Rank>` (MUST return `None` when `a >= b` or on `> MAX_RANK_BYTES` overflow so callers trigger sibling rebalancing). Ordering ties break by `EntityId`.
- **Frozen `#[repr(u8)]` wire discriminants** (shared across Chunk 1 Rust, Chunk 2 CRDT `CellValue::EnumTag(u8)`, and Chunk 6 TS `BatchValidator`):
  - `TrackKind`: `Audio = 0`, `Bus = 1`, `Master = 2` *(v0.2 adds `Midi = 3`)*
  - `AudioCodec`: `Flac = 0`, `PcmF32Le = 1`
  - `AutomationCurve`: `Linear = 0`, `Step = 1`

#### Local-Only Ephemeral Session State (Explicitly NOT in `SongState`)
- Transport playhead, play/stop state, loop range, metronome on/off, count-in bars, UI snap grid.
- Per-track `record_armed`, `input_monitoring`, `low_latency_record_mode`, `InputChannelMode`.
- Per-audio-device measured `rtl_samples` latency calibration offset.

#### Entity Tables

1. **`SongMeta`** (singleton per song):
   - `title: String` (`0..=MAX_STRING_BYTES`, no NUL bytes)
   - `sample_rate_hz: u32` (`== 48_000` in v0.1)
   - `ppq: u32` (`== 960` in v0.1)
   - `time_sig_num: u8` (`1..=32`, default `4`)
   - `time_sig_den: u8` (`{1, 2, 4, 8, 16, 32}`, default `4`)
   - `master_track_id: EntityId` (immutable singleton master bus created with song)

2. **`TempoEvent`** (keyed by `EntityId`):
   - `tick: Tick` (`0..=MAX_SONG_TICKS`)
   - `bpm_milli: u32` (`MIN_BPM_MILLI..=MAX_BPM_MILLI`)
   - `deleted: bool`

3. **`Track`** (keyed by `EntityId`):
   - `name: String` (`0..=MAX_NAME_BYTES`, no NUL bytes)
   - `kind: TrackKind` (`Audio | Bus | Master`)
   - `rank: Rank`
   - `color_rgb: u32` (`0..=0x00FF_FFFF`)
   - `gain_db: FiniteF32` (`-96.0..=+12.0`; `<= -96.0` => exact `0.0` linear silence)
   - `pan: FiniteF32` (`-1.0..=+1.0`; `-1.0` = hard left, `0.0` = center, `+1.0` = hard right; constant-power `-3 dB` center)
   - `mute: bool`
   - `solo: bool` (ignored on `Master`)
   - `output_track_id: Option<EntityId>` (`None` on `Master`; may be `None` on non-master tracks for sends-only routing; otherwise must target a `Bus` or `Master`)
   - `deleted: bool`

4. **`AudioAsset`** (immutable G-Set + `max(peaks_hash)` semilattice, keyed by `AssetHash`):
   - `hash: AssetHash`
   - `sample_rate_hz: u32` (`== CANONICAL_SAMPLE_RATE_HZ`)
   - `channels: u8` (`1` or `2`)
   - `total_samples: u64` (`1..=MAX_ASSET_SAMPLES`)
   - `chunk_hashes: Vec<AssetHash>` (fixed chunk size `ASSET_CHUNK_SAMPLES = 96_000`; length MUST equal `total_samples.div_ceil(ASSET_CHUNK_SAMPLES as u64)`, bounded `1..=MAX_CHUNKS_PER_ASSET`)
   - `peaks_hash: AssetHash` (precomputed waveform peaks blob)
   - `codec: AudioCodec` (`Flac | PcmF32Le`; v0.1 defaults to `PcmF32Le` per ADR 0003 §2.4)
   - *Live overdubbing lifecycle:* In-progress recording is local ephemeral state (Capture SAB + OPFS). Immutable `AudioAsset` + `Clip` commit to the CRDT on stop after chunks + peaks finish uploading to R2. Remote peers render silence for unhydrated chunks without blocking the audio thread.

5. **`Clip`** (keyed by `EntityId`):
   - `track_id: EntityId` (must reference a `TrackKind::Audio` track)
   - `name: String` (`0..=MAX_NAME_BYTES`, no NUL bytes)
   - `start: TimelinePos`
   - `mute: bool`
   - `kind: ClipKind`:
     ```rust
     pub enum ClipKind {
         Audio {
             asset_hash: AssetHash,
             asset_offset_samples: u64,
             length_samples: u64,         // >= 1
             gain_db: FiniteF32,          // -96.0..=+24.0; <= -96.0 => 0.0 silence
             fade_in_samples: u32,        // equal-power quarter-sine fade-in
             fade_out_samples: u32,       // equal-power quarter-sine fade-out
         },
         // v0.2: Midi { length_ticks: u64, ... }
     }
     ```
   - `deleted: bool`
   - *Overlap & comping semantics (v0.1):* All unmuted overlapping audio clips on a track **mix (sum)** cleanly. Comping simply toggles `Clip.mute`.
   - *Audio quantization semantics (v0.1):* Non-stretched **slice-and-crossfade** quantization splits a clip at detected transients into sub-clips referencing the same immutable `AudioAsset` with shifted `asset_offset_samples`, snaps `TimelinePos::Ticks` via `daw_model::quantize_tick`, and applies equal-power crossfades as one atomic `ChangeBatch`. Elastic time-stretching (`warp_markers`) is deferred to v0.2+.
   - *Pinned clip fade curve formula (v0.1):* Equal-power quarter-sine evaluated via `libm`: for sample index `i in 0..fade_len`, `t = (i as f32 + 0.5) / (fade_len as f32)`, fade-in gain `libm::sinf(t * FRAC_PI_2)`, fade-out gain `libm::cosf(t * FRAC_PI_2)`.

6. **`PluginInstance`** (keyed by `EntityId`):
   - `track_id: EntityId`
   - `slot_rank: Rank` (serial insert order on the track)
   - `plugin_uri: String` (`1..=MAX_STRING_BYTES`, no NUL bytes; e.g., `daw://builtin/eq4`, `daw://builtin/comp`, `daw://builtin/delay`, `daw://builtin/reverb`)
   - `bypass: bool`
   - `deleted: bool`

7. **`AutomationPoint`** (keyed by `EntityId`):
   - `target: AutomationTarget` (`TrackGain(EntityId) | TrackPan(EntityId) | PluginParam { plugin_id: EntityId, param_id: u32 } | RouteGain(EntityId)`)
   - `tick: Tick` (`0..=MAX_SONG_TICKS`)
   - `value: FiniteF32`
   - `curve: AutomationCurve` (`Linear | Step`)
   - `deleted: bool`

8. **`Route`** (keyed by `EntityId` — auxiliary sends; main track output remains `Track.output_track_id`):
   - `src_track_id: EntityId` (must not be `master_track_id`)
   - `dst_track_id: EntityId` (must be `Bus` or `Master`)
   - `gain_db: FiniteF32` (`-96.0..=+12.0`; `<= -96.0` => `0.0` silence)
   - `pre_fader: bool`
   - `mute: bool`
   - `deleted: bool`

---

### 2.4 Hard TigerStyle Static Limits & Audio Memory Budget (v0.1)

All limits are compile-time constants in `daw-model::limits`:

| Constant | Value | Justification |
| :--- | :--- | :--- |
| `CANONICAL_SAMPLE_RATE_HZ` | `48_000` | Canonical internal & R2 sample rate. |
| `RENDER_QUANTUM_SAMPLES` | `128` | Fixed Web Audio `AudioWorklet` quantum (`2.667 ms`). |
| `PPQ` | `960` | Exact musical subdivisions; 25 samples/tick @ 120 BPM. |
| `MIN_BPM_MILLI` / `MAX_BPM_MILLI` | `20_000` / `400_000` | 20.000–400.000 BPM; guarantees `NUM/DEN >= 7.5`. |
| `MAX_SONG_DURATION_SECONDS` | `3_600` (1 hour) | Prevents runaway timeline/render OOMs. |
| `MAX_SONG_SAMPLES` | `172_800_000` | `MAX_SONG_DURATION_SECONDS * CANONICAL_SAMPLE_RATE_HZ` (`< i32::MAX`). |
| `MAX_SONG_TICKS` | `23_040_000` | 1 hour @ 400 BPM (`60 min * 400 * 960`). |
| `ASSET_CHUNK_SAMPLES` | `96_000` (2.0 s) | Fixed immutable chunk size; eliminates variable-chunk DoS/OOM. |
| `MAX_ASSET_SAMPLES` | `172_800_000` | 1 hour max per audio asset. |
| `MAX_CHUNKS_PER_ASSET` | `1_800` | `MAX_ASSET_SAMPLES / ASSET_CHUNK_SAMPLES`. |
| `MAX_TRACKS` | `64` | Active tracks including Master; 64 stereo quantum buffers = `64 KB`. |
| `MAX_CLIPS` | `4_096` | Bounded active clip table. |
| `MAX_SIMULTANEOUS_VOICES` | `64` | Hard cap on concurrent clips per quantum (streaming + resident). |
| `MAX_STREAMING_VOICES` | `16` | Hard cap on concurrent OPFS/SAB streaming slots. |
| `MAX_PLUGINS_PER_TRACK` | `8` | Up to 512 plugin instances total. |
| `MAX_DELAY_INSTANCES` | `16` | Caps heavy stereo delay buffer slots (`12.29 MB`). |
| `MAX_REVERB_INSTANCES` | `16` | Caps heavy 8-ch FDN reverb slots (`4.10 MB`). |
| `MAX_RESIDENT_ASSETS` | `256` | Fixed lookup table cap for the `32 MB` resident one-shot sample pool. |
| `MAX_PARAMS_PER_PLUGIN` | `128` | Caps distinct parameters per plugin instance. |
| `MAX_ROUTES` | `256` | Bounded auxiliary send fan-out. |
| `MAX_AUTOMATION_POINTS` | `65_536` | Bounded automation lane state. |
| `MAX_TEMPO_EVENTS` | `256` | Binary search in `<= 8` comparisons. |
| `MAX_TOTAL_PDC_LATENCY_SAMPLES` | `16_384` (~341 ms) | Caps cumulative path delay compensation across tracks + buses. |
| `MAX_NAME_BYTES` | `64` | Bounded track/clip names. |
| `MAX_RANK_BYTES` | `64` | Bounded fractional-index key length. |
| `MAX_STRING_BYTES` | `128` | Bounded song title / plugin URI / batch labels. |

**Reconciled Pre-Allocated Audio Memory Budget (detailed in ADR 0003 §3):**
- Track mix buffers + Double-buffered fixed-POD `CompiledGraph` (`4.00 MB`) + `GraphTransferSAB` (`2.50 MB`) + `CommandParamSAB`/`TelemetrySAB`: **6.67 MB**
- Multi-tap PDC delay-line pool (`64 × 2 ch × 16_512 f32`): **8.45 MB**
- Built-in DSP pool (`16 delays + 16 FDN reverbs`): **16.38 MB**
- Playback SAB streaming ring buffers (`16 voices × 2 ch × 131_072 f32`): **16.78 MB**
- Capture SAB recording ring buffer (`2 ch × 262_144 f32`): **2.10 MB**
- Resident one-shot sample pool (`MAX_RESIDENT_ASSETS = 256` hard cap): **32.00 MB**
- WASM stack + staging headroom: **2.00 MB**
- **Total pre-allocated audio memory: ~84.4 MB** (strictly under 100 MB on desktop & mobile).

---

### 2.5 Non-Negotiable Invariants

#### A. Boundary Validation (`daw-model::validate_song` & `validate_*`)
Scalar/field invariants are enforced on **all** entries; cross-entity reference checks and `MAX_*` table caps count **active (`!deleted`)** entries (with `Master` counting toward `MAX_TRACKS = 64`):
1. All `f32` values wrapped in `FiniteF32` and within entity-specific bounds; `Track.color_rgb <= 0x00FF_FFFF`; `TimelinePos::Ticks <= MAX_SONG_TICKS`; `TimelinePos::Samples <= MAX_SONG_SAMPLES`.
2. String byte lengths within `MAX_*_BYTES` and containing **no NUL (`\0`) bytes**.
3. **Singleton Master invariant:** `SongMeta.master_track_id` MUST reference an active (`!deleted`) track with `kind == TrackKind::Master` and `output_track_id == None`, and **no other track** may have `kind == TrackKind::Master`.
4. **Routing & clip target invariants:** Active `Route.src_track_id != master_track_id`; active `Route.dst_track_id` and `Some(Track.output_track_id)` target active `Bus | Master` tracks; active `Clip.track_id` targets an active `TrackKind::Audio` track.
5. `ClipKind::Audio`: `length_samples >= 1`, `u64::from(fade_in_samples) + u64::from(fade_out_samples) <= length_samples` (checked in `u64`), and `asset_offset_samples.checked_add(length_samples) <= Some(asset.total_samples)`.
6. `AudioAsset`: map key `== asset.hash`, `sample_rate_hz == 48_000`, `channels in {1, 2}`, `1..=MAX_ASSET_SAMPLES`, `chunk_hashes.len() == total_samples.div_ceil(ASSET_CHUNK_SAMPLES as u64)`.
7. `SongMeta`: `sample_rate_hz == 48_000`, `ppq == 960`.

#### B. Deterministic Graph Compilation Invariants (`daw-graph::compile_into`)
`daw-graph::compile_into(state: &SongState, opts: CompileOptions, out: &mut CompiledGraph) -> Vec<CompileDiagnostic>` resolves concurrent CRDT conflicts **deterministically** with zero HLC dependency:

1. **Strict DAG (Zero Routing Cycles):**
   - Valid destinations are strictly active `TrackKind::Bus | TrackKind::Master`. Invalid targets or `Route.src_track_id == master_track_id` are dropped (`CompileDiagnostic::InvalidRouteTarget`).
   - Insert edges in canonical order: active `Track.output_track_id` edges first (ascending `src_track_id`), then active `Route` edges (ascending `route.id`). Skip any cycle-closing edge (`CompileDiagnostic::CycleSuppressed(EdgeId)` — `EdgeId` defined in `daw-graph`).
   - A track whose `output_track_id` is suppressed or dangling is **disconnected/silent** (never silently routed to Master).
2. **Solo-in-Place (SIP) & Mute Truth Table:**
   - `Master.solo` is ignored; `Master.mute == true` silences all output.
   - An **active send** for SIP propagation means `!route.deleted && !route.mute` and not cycle-suppressed.
   - If **no** active non-master track has `solo == true`: a track is audible iff `!track.mute`.
   - If **at least one** active non-master track has `solo == true`: a track is **solo-active** iff it is soloed itself, OR is an **ancestor** routing into a soloed bus (via valid main output or active send), OR is a **descendant** bus/master receiving from a soloed track. On a soloed track itself, `solo` overrides `mute`; on non-soloed ancestor/descendant tracks, `mute == true` still silences them; non-solo-active tracks silence both main output and all (pre- and post-fader) sends.
3. **Cross-Field CRDT Clamping (Exact Order):**
   - **Clip length & asset bounds:** If `length_samples == 0` or `asset_offset_samples >= asset.total_samples`, drop clip (`CompileDiagnostic::ClipOutOfAssetBounds`). Otherwise `effective_len = min(length_samples, asset.total_samples - asset_offset_samples)`.
   - **Timeline bounds:** If resolved `start_sample >= MAX_SONG_SAMPLES`, drop clip (`CompileDiagnostic::ClipPastSongEnd`). Otherwise `end_sample = min(start_sample.saturating_add(effective_len), MAX_SONG_SAMPLES)`; let `clamped_len = end_sample - start_sample` (drop if `0`).
   - **Fade overflow (clamped against `clamped_len`!):** Let `fade_sum = u64::from(fade_in) + u64::from(fade_out)`. If `fade_sum > clamped_len`, scale proportionally in `u128`: `eff_out = (u128::from(fade_out) * u128::from(clamped_len) / u128::from(fade_sum)) as u32`, `eff_in = (clamped_len as u32).saturating_sub(eff_out)`.
   - **Same-tick automation duplicates:** Per `AutomationTarget`, keep the active point with the **highest `EntityId`**, and clamp interpolated values to the target's legal domain.
4. **Deterministic Truncation on Limit Overflow:**
   - `MAX_TRACKS`: preserve `master_track_id`, then keep first `MAX_TRACKS - 1` active tracks by ascending `EntityId`.
   - `MAX_TEMPO_EVENTS`: deduplicate & coalesce per §2.2 first, preserve `tick == 0` anchor, then keep first `MAX_TEMPO_EVENTS - 1` by ascending `tick`.
   - `MAX_PLUGINS_PER_TRACK`: keep first `8` active plugins per track by ascending `(slot_rank, plugin_id)`.
   - `MAX_PARAMS_PER_PLUGIN`: keep first `128` parameters per plugin by ascending `param_id`.
   - `MAX_CLIPS`, `MAX_ROUTES`, `MAX_AUTOMATION_POINTS`: keep first `MAX_*` active records by ascending `EntityId`.
   - `MAX_SIMULTANEOUS_VOICES` / `MAX_STREAMING_VOICES`: prioritize by ascending `(track.rank, track.id, clip.start_sample, clip.id)`.
   - All truncations emit `CompileDiagnostic::LimitExceeded` (or voice-steal diagnostic).
5. **Master Output Safety:**
   - Final stage flushes any non-finite sample (`NaN`/`±Inf`) to `0.0` (incrementing `nan_guard_faults`; debug-asserting unless disabled by `EngineConfig::debug_assert_finite = false` in fault-injection tests) and hard-clamps at **`±2.0` linear (`+6.02 dBFS`)**.

---

### 2.6 Contract for Chunk 1 (`crates/daw-model`)

**Owned Paths:** `crates/daw-model/**`
**Dependencies:** `serde` only (`serde_json` and `proptest` in `[dev-dependencies]`). Compiles cleanly for native and `wasm32-unknown-unknown`.

**Exported Surface:**
- `limits` module with every constant in §2.4.
- `plugins` module exporting `PluginDescriptor`, `ParamDescriptor`, `PluginCategory`, `ParamUnit`, canonical `pub const BUILTIN_PLUGINS: &[PluginDescriptor]`, `find_builtin`, `param_by_id`, `param_by_key`, plus read-only JSON vector export `tests/vectors/builtin_plugins_v1.json` (ADR 0004 §2.1).
- Type aliases & value types: `Tick`, `SampleFrame`, `TickOffset`, `SampleOffset`, `EntityId` (with `EntityId::NIL`), `AssetHash`, `ActorId`, `FiniteF32`, `Rank` (`first`, `before`, `after`, `between`), `TimelinePos`, and `#[repr(u8)]` enums `TrackKind`, `AudioCodec`, `AutomationCurve`.
- Entity types + `SongState` (`BTreeMap`-backed).
- `TempoMap` (`from_events`, `tick_to_sample`, `sample_to_tick`, `TimebaseError`).
- `quantize` module (with `daw_model::quantize_tick` re-exported at crate root).
- `validate_song(&SongState)` and per-entity `validate_*` returning structured `ValidationError` enums.

**Acceptance Criteria (Chunk 1 Done When):**
- Property tests (`proptest` with deterministic seed) verify:
  - `tick_to_sample` is strictly monotonic and never overflows across `0..=MAX_SONG_TICKS`; `sample_to_tick(tick_to_sample(t).unwrap()) == t` holds for all valid `t`.
  - Coalescing redundant same-BPM `TempoEvent`s yields bit-identical `tick_to_sample` outputs.
  - `Rank::between(a, b)` returns `None` if `a >= b` or on length overflow; whenever `Some(mid)`, satisfies `a < mid < b` and never ends with `'0'`; `Rank::before`/`after` return `None` at 64-byte extremes.
  - `quantize_tick` is idempotent at `strength_bp == 10_000` (including 75% swing), identity at `strength_bp == 0` for `tick <= MAX_SONG_TICKS`, bounded `0..=MAX_SONG_TICKS`, and never panics on `grid_ticks == 0`.
- Boundary tests verify singleton Master enforcement, `#[repr(u8)]` tags, `NaN`/`-0.0` handling, NUL byte rejection, `u64` fade-sum & asset-slice overflow checks, `BUILTIN_PLUGINS` self-validation + `builtin_plugins_v1.json` drift check.
- `cargo test -p daw-model` and `cargo check -p daw-model --target wasm32-unknown-unknown` pass with zero warnings.
