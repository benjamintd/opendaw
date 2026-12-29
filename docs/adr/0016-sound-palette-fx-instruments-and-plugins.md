# PRD 0016: Sound Palette — Essential Studio FX, Sampled Instruments & Third-Party Plugins (WebCLAP / VST3 Bridge)

- **Status:** Proposed (v2 — Audited)
- **Date:** 2026-12-29
- **Builds on:** ADR 0003 (`<= 100 MiB` WASM linear memory gate, `< 100 MB` audio RAM), ADR 0004 (Plugin ABI, WebCLAP, Local VST3 Bridge + `TrackFreeze`), ADR 0008 (UI tokens & `280 px` Right Drawer), ADR 0009 (Phase 5 Acoustic Drum Kit & Instruments), PRD 0015 (FLAC decode)

---

## 1. Summary

Today the DAW ships with **4 built-in effects** (`eq4`, `comp`, `delay`, `reverb`) and **2 synthesized instruments** (`synth`, electronic `drums`), with ADR 0009 Phase 5 (acoustic sampled drum kit + drum pad UI) not yet built.

Musicians tracking guitars, vocals, and beats—and mixing a full song to release quality—hit three sound-palette walls: missing core studio FX (limiter, gate, guitar amp/drive, modulation, utility), missing sampled acoustic instruments (drum kit, piano, electric bass), and no way to load third-party plugins (WebCLAP `.wclap` or desktop VST3/AU).

### Where we are today

| Today | Why it has to change |
| :--- | :--- |
| No Master Limiter or Track Noise Gate | Vocal/guitar room noise bleeds into mixes, and masters cannot hit competitive loudness without hitting the `+6.02 dBFS` hard safety clip |
| No Guitar Amp / Saturation or Modulation FX | Live guitar overdubbing sounds dry/direct; mixes lack warmth, chorus, and stereo utility |
| `ParamDescriptor` lacks `ParamUnit::Enum` + `enum_labels` | Discrete mode selectors (already `synth.engine`, soon `drive.model` & `mod.mode`) render as raw numbers instead of crisp labels |
| No acoustic drum kit or sampled piano/bass (ADR 0009 Phase 5 unbuilt) | Songs sound exclusively electronic unless every acoustic part is mic'd live |
| No third-party plugin host (ADR 0004 Tiers 2 & 3 unbuilt) | Power users cannot bring open-source WebCLAP synths/FX or their desktop VST3/AU plugins |

---

## 2. Capabilities & Hard Budgets

### 2.1 `ParamUnit::Enum` + Five Studio Built-In FX (`daw://builtin/*`, Pure Rust `libm`, Zero Alloc)

- **First-class `ParamUnit::Enum` (Phase 1 prerequisite):**
  - Add `ParamUnit::Enum` and `enum_labels: Cow<'static, [&'static str]>` to `ParamDescriptor` in `daw-model` (validated: `min == 0.0`, `step == Some(1.0)`, `enum_labels.len() == (max - min + 1) as usize`).
  - Retroactively migrate `synth.engine` (`["Poly", "Mono", "Bass"]`), regenerate `builtin_plugins_v1.json`, and update `BottomDock.tsx`, `tapers.ts`, `meters.ts`, and `daw-cli` TOML formatting.
- **Five new pure-Rust `libm` built-ins (`PLUGIN_KINDS: 8 → 13`, `CompiledGraph` `FORMAT_VERSION: 2 → 3`):**

| URI | Name | Category | Latency | Pool & RAM Budget | Key Parameters |
| :--- | :--- | :--- | ---: | :--- | :--- |
| `daw://builtin/limiter` | `True-Peak Limiter` | `Dynamics` | **`64` smp** (`1.33 ms`) | `MAX_LIMITER_INSTANCES = 64` (`~64 KB`) | `ceiling_db`, `gain_db`, `release_ms`. **4× oversampling in sidechain detector only**, absorbed into the `64`-sample lookahead so audio latency `== 64` exact. |
| `daw://builtin/gate` | `Noise Gate` | `Dynamics` | `0` | `512` slots (`~70 KB`) | `threshold_db`, `range_db`, `attack_ms`, `hold_ms`, `release_ms` |
| `daw://builtin/drive` | `Amp & Drive` | `Dynamics` | `0` | `512` slots (`~90 KB`) | `model` (`Enum`: `Clean/Crunch/Tube/Fuzz`), `drive_db`, `tone_hz`, `cab_sim` (`Bool`, cascaded `<= 4` biquads), `output_db`, `mix_pct` (2× oversampled anti-aliased waveshaper) |
| `daw://builtin/mod` | `Chorus / Tremolo` | `Delay` | `0` | **Dedicated `MAX_MOD_INSTANCES = 32` (`16 KB`/slot = `0.51 MB`)** — NOT sharing `MAX_DELAY_INSTANCES = 16`! | `mode` (`Enum`: `Chorus/Flanger/Tremolo`), `rate_hz` (free-running in Phase 1; optional defaulted `DspNode::set_tempo_bpm(&mut self, _bpm: f32) {}` for sync), `depth_pct`, `mix_pct` |
| `daw://builtin/utility` | `Utility` | `Utility` | `0` | `512` slots (`~50 KB`) | `gain_db` (`-36..+36`), `invert_l`, `invert_r`, `width_pct` (`0..200`), `mono_below_hz` |

- **Total new FX pool RAM:** `~0.79 MB` (well within the `<= 100 MiB` `daw-worklet` memory gate).
- **PDC Bypass & Low-Latency Record Mode (`LL`) semantics:**
  - When bypassing a plugin with `latency_samples > 0` (`limiter`), **skip wet/dry crossfade** and rely on the master topology crossfade de-click (avoiding a 64-sample comb filter!).
  - When Low-Latency Record Mode strips `limiter` on the armed path to Master, render a dimmed `--sem-monitor` `LL` badge on the plugin card.
- **CPU budget gate:** Add a benchmark test asserting `< 1.2 ms` p95 quantum time on a 32-track mix using all 5 new FX in WASM.

### 2.1b External Sidechain Routing & Detector Filter (`daw://builtin/comp`, `daw://builtin/gate`, WebCLAP Aux)

- **CRDT & Model (`daw-model`, `daw-crdt`, `daw-cli`):**
  - Add optional sidechain fields on `PluginInstance` (`sidechain_track_id: Option<EntityId>`, `sidechain_pre_fader: bool`; defaults to `None` / `false` = internal detector) — zero new CRDT tables, coordinated with `PROTOCOL_VERSION` / `FORMAT_VERSION` bump.
  - Projected in `daw-cli` `tracks/<track>.toml` as `sidechain = "<track_name>"` and `sidechain_tap = "pre" | "post"`.
- **DAG Ordering, Cycle Breaking & Multi-Tap PDC (`daw-graph`):**
  - Every active sidechain source adds a directed edge `source_track → target_track` into the existing topological sort and deterministic cycle breaker (mutual sidechains or `Master → track` break cleanly with `CompileDiagnostic::CycleBroken`).
  - Allocate a `sidechain_pdc_slot` + `sidechain_pdc_delay` via the existing `CompiledPdcSlot` ring-buffer pool so the detector key stays sample-aligned with the plugin's main input even when lookahead limiters or upstream latency plugins sit on either path.
  - **Ghost-trigger tracks:** A muted track feeding an active `pre_fader` sidechain is marked render-needed for sidechain detection without summing to Master (matching Ableton Live / Logic ghost-kick workflows).
- **Zero-Alloc DSP & Detector Filter (`daw-dsp`):**
  - Add defaulted `DspNode::process_stereo_sidechain(&mut self, left, right, sc_left, sc_right)` forwarding to `process_stereo` for non-sidechain nodes; `CompNode` and `GateNode` read `sc_left`/`sc_right` when `Some(...)` while applying gain reduction to `left`/`right`.
  - Fixed per-track quantum scratch buffer pool (`64 tracks × 2 ch × 128 f32 = 64 KB`, zero heap allocs) retains source track audio until downstream sidechain consumers execute.
  - **Detector Filter (`sc_hpf_hz` / optional `sc_lpf_hz`):** Lightweight 1-pole/biquad filter on the compressor/gate detector path prevents sub-bass from over-pumping bus compressors and lets users key off a kick inside a full stereo `Drums` track without multi-out drum routing.
- **UI (`Compressor` & `Noise Gate` cards):**
  - Compact `SC` source selector (`Int` / track list + `Pre`/`Post` toggle) and detector filter control inside the `DETECTOR` bay — zero modal dialogs, obeying ADR 0008 density and copy rules.

### 2.2 Factory Presets, Sampled Instruments & Left Pane Sound Browser (Split into Phase 2a & Phase 2b)

- **Factory Preset Catalog & Collapsible Left Pane Preset Browser (Ableton Live Operator–Style):**
  - **Collapsible `220 px` Left Pane** (toggled from the top bar or `Cmd/Ctrl+Opt+B`, aligned with ADR 0008 §2.2) hosting a searchable category tree:
    - **`Synth` (24 Operator-style factory patches across the 4 Plaits engines + SVF + Ensemble chorus):**
      - *Bass:* `Sub Sine`, `FM Donk Bass`, `Reese Growl`, `Acid Pluck`, `West Coast Sub`
      - *Keys & Bells:* `FM E-Piano`, `Glass Marimba`, `DX Tine Bell`, `Wurlitzer Bite`, `Toy Celeste`
      - *Lead:* `Sync Screamer`, `Square Fifth Lead`, `Folded Mono Lead`, `FM Metallic Lead`
      - *Pluck:* `Koto String`, `Analog Zap`, `Kalimba FM`, `Muted Synth Guitar`
      - *Pad & Strings:* `Solina Ensemble`, `Warm Juno Pad`, `Hollow Fifth Pad`, `Dark Fold Drone`
      - *Brass & FX:* `Polysynth Brass`, `Laser Riser`
    - **`Drums`:** kit presets (`808 Sub`, `909 Punch`, `Electro Crisp`, `Lo-Fi Dusty`)
    - **`Effects`:** starter curves for EQ, Compressor, Delay, Reverb, and Phase 1 FX
    - **`User Presets`:** personal & project-shared presets saved from any plugin card header (`Save` action); stored in D1 per PRD 0010 §5.7 (local browser storage fallback until accounts ship)
  - **Hot-swap & copy-on-load:** Clicking a preset (or stepping with `↑`/`↓`) copies its flat `Record<param_key, number>` map into the focused plugin in a single atomic CRDT `commitBatch` (one undo step, instant collaborator sync, zero live foreign key), or spawns an instrument track when none is focused. Agents can list and apply presets via `daw-cli`.
- **Strict `SamplerPool` RAM Budget (`<= 100 MiB` `daw-worklet` gate):**
  - Store multisample and drum-kit PCM in **`i16`** (halving RAM vs `f32`) inside a bounded `SamplerPool` (`MAX_SAMPLER_RAM_BYTES = 16 MiB`, or `8 MiB` `i16` attack heads + OPFS Direct-from-Disk sustain streaming).
  - Cap `MAX_SAMPLER_INSTANCES = 8` sharing the existing `MAX_INSTRUMENT_VOICES = 64` budget; if needed, trim `ResidentPool` from `32 → 24 MiB` so total audio memory stays `< 100 MB` and `worklet_golden.mjs`'s `wasm.memory.buffer.byteLength <= 100 MiB` gate never fails!
- **Phase 2a — ADR 0009 Phase 5 (Acoustic Drum Kit & 16-Pad UI):**
  - Complete ADR 0009 §2.2's 16-pad editor (drag-and-drop custom one-shot WAVs onto pads, per-pad gain/pan/tune/choke groups, velocity layers) + ship the CC0 Virtuosity/VCSL acoustic kit (`<= 12 MiB` `i16` in RAM, `<= 6–8 MB` FLAC download; explicitly depends on FLAC decode from PRD 0015 Phase 4).
- **Phase 2b — `daw://builtin/sampler` & Sample Packs in Left Browser:**
  - Multisampler supporting velocity layers and keyzones (CC0/MIT starter packs: **Acoustic Piano**, **Electric Piano**, **Fingered Bass**).
  - **CRDT persistence & `daw-cli` parity:** Because `PluginParam` is `FiniteF32`-only, store custom pad/pack `AssetHash` bindings via an explicit additive CRDT table/field (e.g., `PluginAssetSlot`) or copy referenced pack chunks into `audio_assets` + expose a shared read-only `GET /api/v1/packs/:hash` endpoint so `daw-cli` headless renders resolve the exact same samples as the browser!
  - **Sample Pack Audition:** Multisampled kits and project audio samples appear alongside factory & user presets in the collapsible `220 px` Left Pane Browser with click-to-audition.

### 2.3 WebCLAP (`.wclap`) Third-Party Plugin Host (Phase 3 — Dedicated ADR Required Before Implementation)

- Load permissively licensed (MIT/BSD/Apache/CC0 — **never vendor GPL `.wclap` binaries like OB-Xf in this MIT repo!**) `.wclap` WASM plugins from a verified registry or content-addressed R2 bundle (`wclap://<blake3>`).
- **Cross-browser Safety & Watchdog Invariants (fixes Safari `performance.now()` blind spot):**
  - Separate isolated WASM linear memory per `.wclap` instance (zero shared memory with `daw-worklet`).
  - **Compile-time WASM instruction-fuel instrumentation** (rewriting `.wclap` WASM loops/calls before instantiation to decrement a fuel counter and trap on exhaustion) catches infinite loops deterministically on **Chrome, Firefox, AND Safari**, paired with `wasmtime` fuel metering in `daw-cli` and a Main-Thread heartbeat watchdog.
  - Rolling CPU budget auto-bypass (`> 1.5 ms` for 5 consecutive quanta → `--sem-solo` pill `Plugin bypassed — CPU limit`).
  - Output `NaN`/`±Inf` flush + `±2.0` clamp before re-entering `daw-dsp`.
  - Parameter descriptors auto-populate the Device Chain rack and `daw-cli` TOML.

### 2.4 Local Desktop VST3 / AU Companion Bridge + `TrackFreeze` (Phase 4 — Dedicated ADR Required Before Implementation)

- Optional macOS/Windows native tray helper (`daw-vst-bridge`) with **per-plugin subprocess isolation** (so a crashing commercial VST3 never takes down the bridge), bound strictly to `127.0.0.1` with one-time pairing token, strict `Host`/`Origin` allowlist, Private Network Access (`Access-Control-Allow-Private-Network`), and `Cross-Origin-Resource-Policy: cross-origin` (explicitly documenting Safari's mixed-content restriction on `https://` → `http://127.0.0.1`).
- Introduces additive **`TableId::TrackFreeze = 11`** (`MAX_TRACK_FREEZES = 64`) implementing all ADR 0004 §2.3 fields (`track_id`, `through_plugin_id`, `asset_hash`, `peaks_hash`, `input_fingerprint` preimage covering track clips, notes, automation, upstream plugin params, and tempo map, plus `deleted`).
- Offline bounce from `daw-vst-bridge` → OPFS + R2 chunks → collaborators without the VST3 and `daw-cli` agents hear the exact frozen stem seamlessly; upstream edits flip a compact `Stale · Re-freeze` badge.

---

## 3. Edge Cases

| Situation | What happens |
| :--- | :--- |
| `limiter` (`64` samples latency) inserted on Master during live overdub | Low-Latency Record Mode (`LL`) strips `latency_samples > 0` plugins on the armed path and renders a dimmed `--sem-monitor` `LL` badge |
| Bypass toggled on `limiter` during playback | Skips wet/dry crossfade (avoids 64-sample comb filter); master topology crossfade de-clicks cleanly |
| Sampled piano pack loaded on a song with 20 audio tracks | `i16` `SamplerPool` stays strictly within `MAX_SAMPLER_RAM_BYTES` (`<= 16 MiB`) and total WASM memory `<= 100 MiB`; background OPFS fetch shows subtle loading pill without blocking other tracks |
| `.wclap` plugin fails to download or hits infinite loop on Safari | Download failure falls back to `UnavailablePlugin` 0-latency bypass with retry; infinite loop trips WASM fuel trap and auto-bypasses cleanly |
| Preset saved for `synth`, `eq4`, or `drive` | Plain `Record<param_key, number>` map — readable and applicable by agents via `daw-cli` |
| Mutual sidechain (`Kick → Bass` and `Bass → Kick`) or muted ghost kick (`pre_fader`) | Cycle breaker drops the conflicting sidechain edge deterministically (`CycleBroken`) and falls back to internal detection; muted `pre_fader` ghost kick still renders its buffer for the detector without summing to Master |

---

## 4. Phases

| # | Phase | Result | Done when |
| :-- | :--- | :--- | :--- |
| 1 | `ParamUnit::Enum` + 5 studio built-in FX (`limiter`, `gate`, `drive`, `mod`, `utility`) + visual graphs + Left Pane Preset Browser & 24 factory synth presets (`FORMAT_VERSION = 3`) | Complete mixing, preset discovery & live guitar/vocal tracking toolkit | Zero heap allocs in `zero_alloc`; golden hashes match native ↔ WASM; `limiter` exercises real 64-sample PDC; 32-track WASM benchmark `< 1.2 ms` p95 |
| 1b | External sidechain routing (`PluginInstance.sidechain_track_id`, `pre/post` tap, cycle-safe DAG + sample-accurate PDC, `DspNode::process_stereo_sidechain`, detector HPF/LPF, `SC` UI picker) | Kick-to-bass pumping, rhythmic gating & ghost-kick workflows in browser and `daw-cli` | Mutual sidechain breaks cleanly with `CycleBroken`; sidechain across a `64`-sample latency plugin stays sample-aligned; `zero_alloc` passes with `<= 64 KB` scratch RAM |
| 2a | ADR 0009 Phase 5 (16-Pad Drum UI + CC0 Acoustic Kit in `i16` `SamplerPool`, after FLAC decode) | Realistic acoustic & electronic drums out of the box | `worklet_golden.mjs` stays `<= 100 MiB` WASM RAM; second collaborator hears full acoustic kit from R2 |
| 2b | `daw://builtin/sampler` (Piano, EP, Bass) + CRDT pack binding + `GET /api/v1/packs/:hash` + sample packs in Left Browser | Sampled acoustic instruments for browser & `daw-cli` | `daw render` and browser produce bit-exact SHA-256 on a multisampled piano + drum song |
| 3 | *(Gate on dedicated ADR)* WebCLAP (`.wclap`) fuel-instrumented isolated WASM host + `wasmtime` fuel in `daw-cli` | Permissively licensed third-party plugins run safely in Chrome/Firefox/Safari & CLI | Infinite-loop / `NaN` `.wclap` trips fuel trap/guard cleanly without crashing `AudioWorklet` |
| 4 | *(Gate on dedicated ADR)* Subprocess-isolated `daw-vst-bridge` + `TableId::TrackFreeze = 11` | Commercial desktop VST3/AU plugins collaborate via frozen stems | Collaborator without the VST3 hears the exact frozen mix; upstream edit flags `Stale · Re-freeze` |

**Out of scope:** Cloud-hosted Windows VST virtual machines (breaks cheap hosting), proprietary plugin DRM/iLok inside the browser, vendoring GPL plugins into the MIT repo, plugin marketplace billing.
