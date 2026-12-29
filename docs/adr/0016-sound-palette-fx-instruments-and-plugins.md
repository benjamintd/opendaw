# PRD 0016: Sound Palette — Essential Studio FX, Sampled Instruments & Third-Party Plugins (WebCLAP / VST3 Bridge)

- **Status:** In progress. Built: phase 1, and of 2b the sampler and the grand piano (without the `Sound` tab, electric piano and bass). Not built: 2a, 3, 4.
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
  - Add `ParamUnit::Enum` and `enum_labels: Cow<'static, [Cow<'static, str>]>` (owned labels, so that descriptors still deserialize) to `ParamDescriptor` in `daw-model` (validated: `min == 0.0`, `step == Some(1.0)`, `enum_labels.len() == (max - min + 1) as usize`).
  - Retroactively migrate `synth.engine` (`["Analog", "FM", "Waveshaper", "Strings"]`), regenerate `builtin_plugins_v1.json`, and update `BottomDock.tsx`, `tapers.ts`, `meters.ts`, and `daw-cli` TOML formatting.
- **Five new pure-Rust `libm` built-ins (`PLUGIN_KINDS: 8 → 13`, `CompiledGraph` `FORMAT_VERSION: 2 → 3`):**

| URI | Name | Category | Latency | Pool & RAM Budget | Key Parameters |
| :--- | :--- | :--- | ---: | :--- | :--- |
| `daw://builtin/limiter` | `True-Peak Limiter` | `Dynamics` | **`64` smp** (`1.33 ms`) | `MAX_LIMITER_INSTANCES = 64` (`122 KB`) | `ceiling_db`, `gain_db`, `release_ms`. **4× oversampling in sidechain detector only**, absorbed into the `64`-sample lookahead so audio latency `== 64` exact. |
| `daw://builtin/gate` | `Noise Gate` | `Dynamics` | `0` | `512` slots (`33 KB`) | `threshold_db`, `range_db`, `attack_ms`, `hold_ms`, `release_ms` |
| `daw://builtin/drive` | `Amp & Drive` | `Dynamics` | `0` | `512` slots (`209 KB`) | `model` (`Enum`: `Clean/Crunch/Tube/Fuzz`), `drive_db`, `tone_hz`, `cab_sim` (`Bool`, cascaded `<= 4` biquads), `output_db`, `mix_pct` (2× oversampled anti-aliased waveshaper) |
| `daw://builtin/mod` | `Chorus / Tremolo` | `Delay` | `0` | **Dedicated `MAX_MOD_INSTANCES = 32` (`16 KB`/slot = `0.53 MB`)** — NOT sharing `MAX_DELAY_INSTANCES = 16`! | `mode` (`Enum`: `Chorus/Flanger/Tremolo`), `rate_hz` (free-running; tempo sync is not built), `depth_pct`, `mix_pct` |
| `daw://builtin/utility` | `Utility` | `Utility` | `0` | `512` slots (`45 KB`) | `gain_db` (`-36..+36`), `invert_l`, `invert_r`, `width_pct` (`0..200`), `mono_below_hz` |

- **Total new FX pool RAM:** `0.94 MB` (well within the `<= 100 MiB` `daw-worklet` memory gate).
- **PDC Bypass & Low-Latency Record Mode (`LL`) semantics:**
  - When bypassing a plugin with `latency_samples > 0` (`limiter`), **skip wet/dry crossfade** and rely on the master topology crossfade de-click (avoiding a 64-sample comb filter!).
  - When Low-Latency Record Mode strips `limiter` on the armed path to Master, render a dimmed `--sem-monitor` `LL` badge on the plugin card.
- **CPU budget gate:** Add a benchmark test asserting `< 1.2 ms` p95 quantum time on a 32-track mix using all 5 new FX in WASM.

**As built (phase 1), where it differs from the above or adds to it:**

- **Limiter true peak:** measured, not proven, for signals up to 20 kHz: the worst case that `fx_tests.rs` measures, with a stricter meter, stays `0.036 dB` under the ceiling. The usual 12-tap 4x detector was up to 0.8 dB off there, so it has 16 taps and a parabola through the highest points. Energy between 20 and 24 kHz can still exceed the ceiling between samples (white noise: up to 1.7 dB). No sample ever does.
- **Bypass of a latent plugin** switches at once on the way out. On the way in, the wet signal fades in after the first 64 samples, which are silent: otherwise it would cut in after the de-click.
- **Gate:** 3 dB of hysteresis, and `hold_ms` starts at 15: without it the gate follows the waveform of a bass note.
- **Drive:** half of the drive is taken back after the shaper. The dry part of the mix goes through the same resampling filters as the wet one, as it would comb otherwise. `cab_sim` is four biquads and not an impulse response.
- **Presets** set every parameter in one batch: those that a preset leaves out go to their defaults. They live in the web UI (`presets.ts`), so `daw-cli` cannot list them yet.
- **Benchmark:** `perf … fx` and `perf_wasm.mjs … 1200` (`crates/daw-integration-tests`), 32 tracks with all five effects and the cabinet on, plus a limiter on Master. WASM p95 was `0.51 ms` on a busy M-series laptop. It is run by hand, like the one of ADR 0006.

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
- **As built (2b, grand piano): recordings stay outside WASM memory.** The first draft put them in a 16 MiB `SamplerPool` or streamed them from disk. A good piano needs about 87 MiB, and streaming can run dry. Instead:
  - Each pack is one `SharedArrayBuffer` of `i16` stereo, filled once by the IO worker and read by the `AudioWorklet`. The module has one import, `daw_read_pack` (worklet ABI 3), which copies the few frames a voice needs per quantum. WASM memory is unchanged by the pack; the browser holds up to `MAX_SAMPLE_PACK_BYTES = 96 MiB` next to it, and only while a song uses the pack.
  - `MAX_SAMPLER_INSTANCES = 8`, within the shared `MAX_INSTRUMENT_VOICES = 64` budget.
  - A zone that is not loaded yet falls back to the nearest loaded recording of the same key, then to silence. The CLI fails instead, so a render is never quietly wrong.
- **Hosting:** each recording is one FLAC file in R2 under `packs/<BLAKE3>`, shared by all songs and never changed. `tools/packs/upload.mjs` writes them; `GET /api/v1/packs/:hash` serves them. The browser fetches the recordings that the song's notes need first, then the rest in the background, and keeps them on disk (OPFS), so each is downloaded once.
- **Phase 2a — ADR 0009 Phase 5 (Acoustic Drum Kit & 16-Pad UI):**
  - Complete ADR 0009 §2.2's 16-pad editor (drag-and-drop custom one-shot WAVs onto pads, per-pad gain/pan/tune/choke groups, velocity layers) + ship the CC0 Virtuosity/VCSL acoustic kit (`<= 12 MiB` `i16` in RAM, `<= 6–8 MB` FLAC download; explicitly depends on FLAC decode from PRD 0015 Phase 4).
- **Phase 2b — `daw://builtin/sampler` & Sample Packs in Left Browser:**
  - Multisampler supporting velocity layers and keyzones (CC0/MIT starter packs: **Acoustic Piano**, **Electric Piano**, **Fingered Bass**).
  - **`daw-cli` parity:** the zone table (root, tuning, gain, length, hash) is compiled into `daw_model::packs`, so browser and CLI resolve the same files without any CRDT change. Custom user packs would need a CRDT table such as `PluginAssetSlot`; they are not built.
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
| Sampled piano pack loaded on a song with 20 audio tracks | The recordings live outside WASM memory, which stays `<= 100 MiB`; the plugin card shows `Loading 40%` and other tracks keep playing |
| `.wclap` plugin fails to download or hits infinite loop on Safari | Download failure falls back to `UnavailablePlugin` 0-latency bypass with retry; infinite loop trips WASM fuel trap and auto-bypasses cleanly |
| Preset saved for `synth`, `eq4`, or `drive` | Plain `Record<param_key, number>` map — readable and applicable by agents via `daw-cli` |
| Mutual sidechain (`Kick → Bass` and `Bass → Kick`) or muted ghost kick (`pre_fader`) | Cycle breaker drops the conflicting sidechain edge deterministically (`CycleBroken`) and falls back to internal detection; muted `pre_fader` ghost kick still renders its buffer for the detector without summing to Master |

---

## 4. Phases

| # | Phase | Result | Done when |
| :-- | :--- | :--- | :--- |
| 1 (effects and preset picker implemented, not the preset browser) | `ParamUnit::Enum` + 5 studio built-in FX (`limiter`, `gate`, `drive`, `mod`, `utility`) + visual graphs + Left Pane Preset Browser & 24 factory synth presets (`FORMAT_VERSION = 3`) | Complete mixing, preset discovery & live guitar/vocal tracking toolkit | Zero heap allocs in `zero_alloc`; golden hashes match native ↔ WASM; `limiter` exercises real 64-sample PDC; 32-track WASM benchmark `< 1.2 ms` p95 |
| 1b | External sidechain routing (`PluginInstance.sidechain_track_id`, `pre/post` tap, cycle-safe DAG + sample-accurate PDC, `DspNode::process_stereo_sidechain`, detector HPF/LPF, `SC` UI picker) | Kick-to-bass pumping, rhythmic gating & ghost-kick workflows in browser and `daw-cli` | Mutual sidechain breaks cleanly with `CycleBroken`; sidechain across a `64`-sample latency plugin stays sample-aligned; `zero_alloc` passes with `<= 64 KB` scratch RAM |
| 2a | ADR 0009 Phase 5 (16-Pad Drum UI + CC0 Acoustic Kit in `i16` `SamplerPool`, after FLAC decode) | Realistic acoustic & electronic drums out of the box | `worklet_golden.mjs` stays `<= 100 MiB` WASM RAM; second collaborator hears full acoustic kit from R2 |
| 2b | `daw://builtin/sampler` (Piano, EP, Bass) + CRDT pack binding + `GET /api/v1/packs/:hash` + sample packs in Left Browser | Sampled acoustic instruments for browser & `daw-cli` | `daw render` and browser produce bit-exact SHA-256 on a multisampled piano + drum song |
| 3 | *(Gate on dedicated ADR)* WebCLAP (`.wclap`) fuel-instrumented isolated WASM host + `wasmtime` fuel in `daw-cli` | Permissively licensed third-party plugins run safely in Chrome/Firefox/Safari & CLI | Infinite-loop / `NaN` `.wclap` trips fuel trap/guard cleanly without crashing `AudioWorklet` |
| 4 | *(Gate on dedicated ADR)* Subprocess-isolated `daw-vst-bridge` + `TableId::TrackFreeze = 11` | Commercial desktop VST3/AU plugins collaborate via frozen stems | Collaborator without the VST3 hears the exact frozen mix; upstream edit flags `Stale · Re-freeze` |

**Out of scope:** Cloud-hosted Windows VST virtual machines (breaks cheap hosting), proprietary plugin DRM/iLok inside the browser, vendoring GPL plugins into the MIT repo, plugin marketplace billing.
