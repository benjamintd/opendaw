# ADR 0004: Plugin ABI, WebCLAP/WAM2 & Local VST3 Bridge Strategy

- **Status:** Accepted (v3 — Final Audit Complete)
- **Date:** 2026-12-29
- **Owned Crates / Packages:**
  - `crates/daw-model` (`plugins` module: descriptor types, canonical `BUILTIN_PLUGINS` const registry, lookup helpers, and `tests/vectors/builtin_plugins_v1.json` export)
  - `crates/daw-dsp` (`DspNode` trait + v0.1 built-in implementations)
  - Future v0.2/v0.3 adapters: `web/src/audio/plugins/` (WebCLAP/WAM2 host), `crates/daw-vst-bridge/` (optional desktop VST3/AU daemon)

---

## 1. Context & Problem

Users want two things that are naturally in tension on the web:

1. **Instant zero-install collaborative browser DAW** where every collaborator and every AI agent (`daw-cli render`) hears the **exact same mix**.
2. **Compatibility with existing plugins / VSTs** where possible—without breaking the browser sandbox, ruining cheap hosting (no cloud Windows VST VMs), or violating the `2.667 ms` real-time deadline.

From first principles, browsers **cannot** execute native desktop `.vst3` / `.component` / `.dll` binaries directly inside the browser sandbox (native x86/ARM machine code, OS GUI toolkits, DRM/iLok). Our plugin architecture acknowledges that boundary upfront while unifying built-in DSP, web-native WASM plugins, and optional local desktop VST3s behind one CLAP-aligned parameter and automation contract.

---

## 2. Decisions

### 2.1 Unified CLAP-Aligned `PluginDescriptor` (Zero-Alloc `const`-Friendly)

Defined in **`crates/daw-model/src/plugins.rs`** (Chunk 1) using `Cow<'static, ...>` so built-in descriptors are zero-alloc `const` statics while remaining `serde`-compatible for dynamic v0.2/v0.3 `.wclap`/VST3 descriptors:

```rust
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PluginDescriptor {
    pub uri: Cow<'static, str>,                      // Canonical stable URI (<= MAX_STRING_BYTES)
    pub name: Cow<'static, str>,                     // Human display name (<= MAX_NAME_BYTES)
    pub category: PluginCategory,                    // Eq | Dynamics | Delay | Reverb | Utility | Other (v0.2 adds Instrument)
    pub latency_samples: u32,                        // Single source of truth for PDC & Low-Latency Record Mode
    pub params: Cow<'static, [ParamDescriptor]>,     // Bounded: <= MAX_PARAMS_PER_PLUGIN (128)
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ParamDescriptor {
    pub param_id: u32,                               // Opaque stable ID (matches CLAP/VST3 stable param IDs)
    pub key: Cow<'static, str>,                      // ASCII snake_case slug for agents/TOML (e.g. "hpf_hz")
    pub name: Cow<'static, str>,                     // Human display label (e.g. "High-Pass Freq")
    pub unit: ParamUnit,                             // Db | Hz | Ms | Percent | Ratio | Linear | Bool | Enum (labels in enum_labels, PRD 0016 §2.1)
    pub min: f32,
    pub max: f32,
    pub default: f32,
    pub step: Option<f32>,                           // UI/authoring hint (Some(1.0) for Bool); None for continuous
}

#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum PluginCategory { Eq, Dynamics, Delay, Reverb, Utility, Other }

#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ParamUnit { Db, Hz, Ms, Percent, Ratio, Linear, Bool, Enum }
```

**Canonical Helpers & Descriptor Invariants (tested in Chunk 1):**
- Exported helpers: `find_builtin(uri: &str) -> Option<&'static PluginDescriptor>`, `PluginDescriptor::param_by_id(&self, id: u32) -> Option<&ParamDescriptor>`, and `PluginDescriptor::param_by_key(&self, key: &str) -> Option<&ParamDescriptor>`.
- Self-validation invariants enforced in `daw-model` tests: unique non-empty URIs `<= MAX_STRING_BYTES`, unique `param_id`s per plugin, unique ASCII snake_case `key`s matching `[a-z][a-z0-9_]*` and never `"param_<u32>"`, finite `min < max`, `min <= default <= max`, `step` finite and `> 0.0` when `Some`, and `params.len() <= MAX_PARAMS_PER_PLUGIN`.
- **Rust → TypeScript Delivery (Zero Wave-2 Drift):** Chunk 1 (`daw-model`) exports a canonical read-only JSON artifact `crates/daw-model/tests/vectors/builtin_plugins_v1.json` (verified against drift in CI, matching Chunk 2's golden vector pattern) consumed by Chunk 7b in Wave 2; Chunk 5 (`daw-client`) exposes `builtin_plugins_json()` in Wave 3/4.
  *(UI note: `reverb.pre_delay_ms` has `min = 0.0` with `ParamUnit::Ms`, so UI log-taper sliders MUST guard `min > 0.0` and fall back to linear/power taper when `min == 0.0`.)*

---

### 2.1.1 Canonical v0.1 Built-In Plugin Registry (`daw-model::plugins::BUILTIN_PLUGINS`)

All v0.1 built-ins run at `CANONICAL_SAMPLE_RATE_HZ = 48_000` with `latency_samples = 0`:

1. **`daw://builtin/eq4`** — Name: `"4-Band EQ"` (`Eq`, 9 params; 12 dB/oct HPF, Low Shelf, Mid Bell, High Shelf; TDF-II biquads):
   | `param_id` | `key` | `name` | `unit` | `min` | `max` | `default` | `step` |
   | ---: | :--- | :--- | :--- | ---: | ---: | ---: | :--- |
   | `1` | `hpf_enabled` | `High-Pass On` | `Bool` | `0.0` | `1.0` | `0.0` | `Some(1.0)` |
   | `2` | `hpf_hz` | `High-Pass Freq` | `Hz` | `20.0` | `500.0` | `80.0` | `None` |
   | `3` | `low_freq_hz` | `Low Freq` | `Hz` | `40.0` | `400.0` | `100.0` | `None` |
   | `4` | `low_gain_db` | `Low Gain` | `Db` | `-18.0` | `18.0` | `0.0` | `None` |
   | `5` | `mid_freq_hz` | `Mid Freq` | `Hz` | `200.0` | `6000.0` | `1000.0` | `None` |
   | `6` | `mid_gain_db` | `Mid Gain` | `Db` | `-18.0` | `18.0` | `0.0` | `None` |
   | `7` | `mid_q` | `Mid Q` | `Linear` | `0.3` | `10.0` | `1.0` | `None` |
   | `8` | `high_freq_hz` | `High Freq` | `Hz` | `2000.0` | `16000.0` | `8000.0` | `None` |
   | `9` | `high_gain_db` | `High Gain` | `Db` | `-18.0` | `18.0` | `0.0` | `None` |

2. **`daw://builtin/comp`** — Name: `"Compressor"` (`Dynamics`, 7 params; stereo-linked feed-forward detector):
   | `param_id` | `key` | `name` | `unit` | `min` | `max` | `default` | `step` |
   | ---: | :--- | :--- | :--- | ---: | ---: | ---: | :--- |
   | `1` | `threshold_db` | `Threshold` | `Db` | `-60.0` | `0.0` | `-18.0` | `None` |
   | `2` | `ratio` | `Ratio` | `Ratio` | `1.0` | `20.0` | `4.0` | `None` |
   | `3` | `attack_ms` | `Attack` | `Ms` | `0.5` | `100.0` | `10.0` | `None` |
   | `4` | `release_ms` | `Release` | `Ms` | `10.0` | `1000.0` | `100.0` | `None` |
   | `5` | `knee_db` | `Knee` | `Db` | `0.0` | `24.0` | `6.0` | `None` |
   | `6` | `makeup_db` | `Makeup Gain` | `Db` | `-12.0` | `24.0` | `0.0` | `None` |
   | `7` | `mix_pct` | `Mix` | `Percent` | `0.0` | `100.0` | `100.0` | `None` |

3. **`daw://builtin/delay`** — Name: `"Stereo Delay"` (`Delay`, 5 params; parallel L/R feedback with 1-pole low-pass `high_cut_hz` in feedback path; uses 1 slot from `MAX_DELAY_INSTANCES = 16`):
   | `param_id` | `key` | `name` | `unit` | `min` | `max` | `default` | `step` |
   | ---: | :--- | :--- | :--- | ---: | ---: | ---: | :--- |
   | `1` | `time_l_ms` | `Left Time` | `Ms` | `1.0` | `2000.0` | `250.0` | `None` |
   | `2` | `time_r_ms` | `Right Time` | `Ms` | `1.0` | `2000.0` | `375.0` | `None` |
   | `3` | `feedback_pct` | `Feedback` | `Percent` | `0.0` | `95.0` | `35.0` | `None` |
   | `4` | `high_cut_hz` | `High Cut` | `Hz` | `500.0` | `16000.0` | `6000.0` | `None` |
   | `5` | `mix_pct` | `Mix` | `Percent` | `0.0` | `100.0` | `25.0` | `None` |

4. **`daw://builtin/reverb`** — Name: `"FDN Reverb"` (`Reverb`, 4 params; deterministic 8-channel Feedback Delay Network; uses 1 slot from `MAX_REVERB_INSTANCES = 16`):
   | `param_id` | `key` | `name` | `unit` | `min` | `max` | `default` | `step` |
   | ---: | :--- | :--- | :--- | ---: | ---: | ---: | :--- |
   | `1` | `room_size_pct` | `Room Size` | `Percent` | `5.0` | `100.0` | `50.0` | `None` |
   | `2` | `damping_hz` | `Damping` | `Hz` | `500.0` | `16000.0` | `5000.0` | `None` |
   | `3` | `pre_delay_ms` | `Pre-Delay` | `Ms` | `0.0` | `100.0` | `15.0` | `None` |
   | `4` | `mix_pct` | `Mix` | `Percent` | `0.0` | `100.0` | `20.0` | `None` |

---

### 2.2 Internal Zero-Alloc `DspNode` Trait (`crates/daw-dsp`)

All in-process plugins run at fixed `CANONICAL_SAMPLE_RATE_HZ = 48_000` with **zero heap allocation during `process_stereo()`**:

```rust
pub trait DspNode: Send {
    /// Returns descriptor by borrowed reference (supports both 'static built-ins
    /// via lifetime coercion and dynamic v0.2/v0.3 plugin descriptors without leaking).
    /// Callers read latency strictly from `self.descriptor().latency_samples`.
    fn descriptor(&self) -> &PluginDescriptor;

    /// Clears internal DSP histories (biquads, delay/FDN lines, compressor envelopes)
    /// while PRESERVING current parameter targets.
    fn reset(&mut self);

    /// Sets target parameter value (smoothed across the next 128-sample quantum).
    /// MUST ignore non-finite values and unknown param_ids, and clamp to [min, max].
    fn set_param(&mut self, param_id: u32, value: f32);

    /// Sets parameter immediately without smoothing ramp (used on initial hydration,
    /// seeks, and post-reset un-bypass so renders/seeks never emit a 2.67 ms chirp).
    fn set_param_immediate(&mut self, param_id: u32, value: f32);

    fn process_stereo(
        &mut self,
        left: &mut [f32; RENDER_QUANTUM_SAMPLES],
        right: &mut [f32; RENDER_QUANTUM_SAMPLES],
    );
}
```

**Normative Execution & Safety Rules:**
- **Deterministic math & denormal guard:** All v0.1 `DspNode` implementations MUST use pure-Rust **`libm`** (`sinf`, `cosf`, `expf`, `powf`), MUST NOT call hardware FMA (`f32::mul_add`), and MUST flush recursive filter/delay/envelope states (`if x.abs() < 1e-20 { 0.0 } else { x }`) to guarantee cross-platform golden hash parity and prevent WASM subnormal CPU spikes.
- **Block-rate automation & smoothing (v0.1):** During playback, `Linear` automation, `Step` automation, and `CommandParamSAB` overrides all call `set_param(...)` once per 128-sample quantum (`2.67 ms` de-click ramp, zero extra buffers). `set_param_immediate(...)` is reserved for initial hydration, seeks, and post-`reset()` un-bypass.
- **Boolean & stepped params:** `ParamDescriptor.step` is a UI/authoring hint (not mandatory rounding on continuous DSP params). `ParamUnit::Bool` parameters (e.g., `eq4.hpf_enabled`) evaluate `value >= 0.5` as enabled (`1.0`) vs disabled (`0.0`), linearly crossfading the gated stage over 128 samples on transition and resetting the gated filter history on `false -> true`.
- **Bypass transitions & PDC rule:**
  - On `active -> bypassed`: host executes one final 128-sample wet→dry crossfade quantum before skipping `process_stereo`.
  - On `bypassed -> active`: host calls `reset()`, applies all active parameters via `set_param_immediate(...)`, and executes a 128-sample dry→wet crossfade.
  - **PDC alignment (aligned with ADR 0003 §2.5.2):** In v0.1, `node_own_latency(u)` sums **non-bypassed** known plugins (zero extra dry-path bypass delay buffers). Latency-compensated A/B bypass for latent v0.2 plugins is deferred to v0.2.
- **Deterministic delay/reverb pool caps (`MAX_DELAY_INSTANCES = 16`, `MAX_REVERB_INSTANCES = 16`):**
  - Eligibility is defined strictly as: non-deleted plugin on a non-deleted track, surviving `MAX_PLUGINS_PER_TRACK = 8` truncation, with `bypass == false` — **invariant to `track.mute` and `track.solo`** (Mute/Solo clicks must never steal pool slots across unrelated tracks!).
  - `daw-graph` assigns the 16 pool slots in ascending order `(track.rank, track.id, slot_rank, plugin.id)`, transparently bypasses overflow instances, and emits `CompileDiagnostic::DspPoolExhausted { plugin_id }`. Slot preemption de-clicks via ADR 0003 §2.6.A's master 128-sample discontinuity decay.

---

### 2.3 Three-Tier Phased Plugin Strategy

- **Tier 1 (v0.1 — Core):** Built-in Rust `daw://builtin/{eq4,comp,delay,reverb}` in `daw-dsp`. Zero latency, zero alloc, bit-exact browser ↔ headless `daw-cli` parity.
- **Tier 2 (v0.2 — Browser-Native Third-Party Plugins):**
  - **WebCLAP (`.wclap`, primary):** Open-source C++/Rust CLAP plugins compiled to `wasm32`, each isolated in its own WASM linear memory inside `AudioWorklet` (guarded by `NaN`/Inf flush + rolling CPU budget auto-bypass if `> 1.5 ms` for 5 consecutive quanta) and runnable headlessly in `daw-cli` via `wasmtime`.
  - **WAM 2.0 (`wam2://...`, secondary):** Browser-only `AudioWorkletNode` chain adapter; headless renders use track-prefix freeze stems.
- **Tier 3 (v0.3 — Optional Local Desktop VST3/AU Companion Bridge + Track-Prefix Freeze):**
  - Local `127.0.0.1` daemon (`crates/daw-vst-bridge`) with one-time pairing token hosting native desktop VST3/AU plugins for deterministic offline freeze/bounce (primary) and optional local WebRTC live monitoring.
  - Additive `TrackFreeze` CRDT table keyed by `track_id` storing `{ through_plugin_id: EntityId, asset_hash: AssetHash, start_sample: u64, length_samples: u64, input_fingerprint: AssetHash }` (anchored to stable **`through_plugin_id`** rather than `slot_rank` so sibling `Rank` rebalances never shift the frozen prefix!). Collaborators without the VST3 and `daw-cli` agents hear the frozen stem identically, with a `stale` indicator whenever upstream clips/automation/params change.

---

### 2.4 Missing-Plugin Fallback Behavior (v0.1+)

If `daw-graph::compile_into` encounters an active `PluginInstance` whose `plugin_uri` is unknown or unavailable in the current runtime (and no valid `TrackFreeze` covers it):
- Treat it as **transparent passthrough with `0` PDC latency** (never crash, never silence the track).
- Emit `CompileDiagnostic::UnavailablePlugin { plugin_id, plugin_uri }` so both the browser UI and `daw-cli` flag it explicitly.
