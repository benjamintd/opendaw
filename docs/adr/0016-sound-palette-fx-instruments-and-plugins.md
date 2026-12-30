# PRD 0016: Sound Palette — Essential Studio FX, Sampled Instruments & Third-Party Plugins (WebCLAP / VST3 Bridge)

- **Status:** In progress. Built: phase 1 (1a–1d: the studio effects, the editors and presets of all built-ins, external sidechain, tempo sync, Auto-Filter and Tape) and phase 2 (2a: acoustic drum kit, pad settings and own samples on pads; 2b: sampler with Grand Piano, Electric Piano, Fingered Bass and Acoustic Guitar). Next: 3 & 4, each behind its own ADR.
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
  - Retroactively migrate `synth.engine` (`["Analog", "FM", "Waveshaper", "Strings"]`, and since PRD 0024 also `"Noise"` and `"Supersaw"`), regenerate `builtin_plugins_v1.json`, and update `BottomDock.tsx`, `tapers.ts`, `meters.ts`, and `daw-cli` TOML formatting.
- **Five new pure-Rust `libm` built-ins (`PLUGIN_KINDS: 8 → 13`, `CompiledGraph` `FORMAT_VERSION: 2 → 3`):**

| URI | Name | Category | Latency | Pool & RAM Budget | Key Parameters |
| :--- | :--- | :--- | ---: | :--- | :--- |
| `daw://builtin/limiter` | `True-Peak Limiter` | `Dynamics` | **`64` smp** (`1.33 ms`) | `MAX_LIMITER_INSTANCES = 64` (`122 KB`) | `ceiling_db`, `gain_db`, `release_ms`. **4× oversampling in sidechain detector only**, absorbed into the `64`-sample lookahead so audio latency `== 64` exact. |
| `daw://builtin/gate` | `Noise Gate` | `Dynamics` | `0` | `512` slots (`33 KB`) | `threshold_db`, `range_db`, `attack_ms`, `hold_ms`, `release_ms` |
| `daw://builtin/drive` | `Amp & Drive` | `Dynamics` | `0` | `512` slots (`209 KB`) | `model` (`Enum`: `Clean/Crunch/Tube/Fuzz`), `drive_db`, `tone_hz`, `cab_sim` (`Bool`, cascaded `<= 4` biquads), `output_db`, `mix_pct` (2× oversampled anti-aliased waveshaper) |
| `daw://builtin/mod` | `Chorus / Tremolo` | `Delay` | `0` | **Dedicated `MAX_MOD_INSTANCES = 32` (`16 KB`/slot = `0.53 MB`)** — NOT sharing `MAX_DELAY_INSTANCES = 16`! | `mode` (`Enum`: `Chorus/Flanger/Tremolo`), `rate_hz` (free-running, or synced to the tempo: §2.1c), `depth_pct`, `mix_pct` |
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
- **Presets** set every parameter in one batch: those that a preset leaves out go to their defaults. They live in `daw-model` since batch 2 (see §2.2).
- **Benchmark:** `perf … fx` and `perf_wasm.mjs … 1200` (`crates/daw-integration-tests`), 32 tracks with all five effects and the cabinet on, plus a limiter on Master. WASM p95 was `0.51 ms` on a busy M-series laptop. It is run by hand, like the one of ADR 0006.

### 2.1b AAA Studio UI Parity for All 12 Built-In Plugins (Batch 1)

`EQ4`, `Comp`, `Delay`, `Reverb`, `Synth`, and `Drums` already ship bespoke dark-studio hardware editors (`KnobControl` 60 Hz vector rotary dials, glowing graphs, badged draggable handles, live HUDs, live scopes, playable 4×4 pads). Upgrade the remaining **6 built-in plugins** (`Sampler`, `Limiter`, `Gate`, `Drive`, `Mod`, `Utility`) to the exact same ADR 0008 hardware bar (zero generic slider fallbacks, zero hardcoded colors, live browser visual audit):

- **`Sampler` (`SamplerEditor.tsx`, *new*):** Pack selector + required CC license credit pill (`SamplePack.credit`), live zone download/loading progress indicator, **playable velocity-sensitive mini keyboard** highlighting live/incoming notes, and sculpted rotary knobs (`Tone`, `Release`, `Level`).
- **`True-Peak Limiter`:** FabFilter Pro-L–style glowing transfer curve, badged `G`/`C` nodes, live `CEIL · GAIN` HUD, hero `lg` `Gain` & `Ceiling` dials + `Release` dial, and dimmed `--sem-monitor` `LL` badge when stripped in Low-Latency Record Mode.
- **`Noise Gate`:** Glowing threshold/range curve with `T`/`R` badges, live HUD, `DETECTOR` (`Thresh`, `Range`) & `ENVELOPE` (`Attack`, `Hold`, `Release`) bays.
- **`Amp & Drive`:** Segmented `CLEAN | CRUNCH | TUBE | FUZZ` selector + `CAB` LED toggle + glowing waveshaper transfer curve + `AMP` (`Drive`, `Tone`) & `OUT` (`Output`, `Mix`) bays.
- **`Chorus / Flanger / Tremolo` (`Mod`):** Segmented `CHORUS | FLANGER | TREMOLO` selector + glowing LFO/depth visual + hero `Rate` / `Depth` / `Mix` dials.
- **`Utility`:** Stereo width & mono-bass crossover visual + `L Ø` / `R Ø` phase-invert switches + hero `Gain` / `Width` dials + `Mono <` knob.

**As built, where it differs from the above or adds to it:**

- Each editor is a file of its own, on `editorKit.tsx` (knobs, segments and toggles by parameter key).
- The sampler's keyboard has 88 keys. The lower a key is hit, the harder it sounds. It marks what is held (pointer, MIDI, computer keys) and, in another way, what the clips play. `Dynamics` and `Width` have knobs too. The pack selector lists `SAMPLE_PACKS`, and stays off until the sampler has a parameter with the key `pack`.
- `Drive` has a second graph: the DC blocker, `Tone` and the cabinet, against frequency. The waveshaper curve shows neither.
- No editor shows a gain reduction, a gate state or the position of an LFO: the engine does not report them.
- The card can only be dragged by its header now. Before, dragging a knob with the mouse began to drag the card after a few pixels, in every editor.

### 2.1c External Sidechain Routing, Tempo-Sync & Wave 2 Musical FX (Batch 4)

- **External Sidechain & Detector Filter (`daw://builtin/comp`, `daw://builtin/gate`, WebCLAP Aux):**
  - **CRDT & Model (`daw-model`, `daw-crdt`, `daw-cli`):** Add optional sidechain fields on `PluginInstance` (`sidechain_track_id: Option<EntityId>`, `sidechain_pre_fader: bool`; defaults to `None` / `false` = internal detector) — zero new CRDT tables, coordinated with `PROTOCOL_VERSION` / `FORMAT_VERSION` bump. Projected in `daw-cli` `tracks/<track>.toml` as `sidechain = "<track_name>"` and `sidechain_tap = "pre" | "post"`.
  - **DAG Ordering, Cycle Breaking & Multi-Tap PDC (`daw-graph`):** Every active sidechain source adds a directed edge `source_track → target_track` into the existing topological sort and deterministic cycle breaker (mutual sidechains or `Master → track` break cleanly with `CompileDiagnostic::CycleBroken`). Allocate a `sidechain_pdc_slot` + `sidechain_pdc_delay` via the existing `CompiledPdcSlot` ring-buffer pool so the detector key stays sample-aligned with the plugin's main input even when lookahead limiters or upstream latency plugins sit on either path. Muted tracks feeding an active `pre_fader` sidechain render for sidechain detection without summing to Master (ghost-kick support).
  - **Zero-Alloc DSP & Detector Filter (`daw-dsp`):** Add defaulted `DspNode::process_stereo_sidechain(&mut self, left, right, sc_left, sc_right)` forwarding to `process_stereo` for non-sidechain nodes; `CompNode` and `GateNode` read `sc_left`/`sc_right` when `Some(...)` while applying gain reduction to `left`/`right`. Retain source track buffers in a fixed scratch pool (`64 tracks × 2 ch × 128 f32 = 64 KB`, zero heap allocs). Add lightweight detector HPF/LPF (`sc_hpf_hz` / optional `sc_lpf_hz`) to prevent sub-bass pumping or isolate a kick inside a full stereo `Drums` track.
  - **UI:** Compact `SC` source selector (`Int` / track list + `Pre`/`Post` toggle) and detector filter control inside the `DETECTOR` bay — zero modal dialogs.
- **Tempo-Synced Delay & Mod (`daw://builtin/delay`, `daw://builtin/mod`):**
  - Add `sync` (`ParamUnit::Enum`: `Free | 1/4 | 1/8 | 1/8D | 1/16`) wired through `DspNode::set_tempo_bpm(&mut self, bpm: f32)` (default no-op), updating `delayGraph` tap markers to musical grid subdivisions when synced.
- **Two Wave 2 Pure-Rust `libm` Musical FX (each ships with bespoke AAA UI + `daw-cli` support from day one):**

| URI | Name | Category | Latency | Pool & RAM Budget | Key Parameters & UI |
| :--- | :--- | :--- | ---: | :--- | :--- |
| `daw://builtin/filter` | `Auto-Filter` | `Eq` | `0` | `512` slots (`~64 KB`) | `mode` (`Enum`: `LP/BP/HP/Notch`), `cutoff_hz`, `resonance_pct`, `lfo_rate_hz`, `lfo_depth_pct`, `env_amount_pct`, `mix_pct`. Interactive XY frequency/resonance graph with live LFO/envelope sweep preview + segmented mode selector. |
| `daw://builtin/tape` | `Tape / Lo-Fi` | `Dynamics` | `0` | `MAX_TAPE_INSTANCES = 32` (`~256 KB` delay/flutter lines) | `drive_db`, `wow_pct`, `flutter_pct`, `tone_hz`, `noise_pct`, `mix_pct`. Bespoke tape saturation/transfer visual + rotary `DRIVE / WARBLE / TONE` bays. |

**As built (1d), where it differs from the above or adds to it:**

- **Versions:** `CompiledGraph` `FORMAT_VERSION` is 4. `PROTOCOL_VERSION` stays 2: the two sidechain cells are optional, and a plugin without them is complete. A Worker from before this batch refuses writes to them, so the Worker and the web app must be deployed together.
- **Loops:** the diagnostic is the existing `CycleSuppressed`, on the plugin. Outputs and sends come first and sidechains after them in the order of plugin ids, so a sidechain never breaks a route. Master cannot be a source. A deleted source gives `InvalidRouteTarget`. In both cases the plugin listens to its own track again, and its card shows a badge. The list of sources in the editor leaves out what would loop.
- **Delay compensation works both ways:** if the key arrives later than the track, the input of the plugin waits for it, which adds to the latency of the track. An armed track in Low-Latency Record Mode does not wait.
- **What the detector hears:** a pre-fader key ignores the fader and the mute of its source. A post-fader key follows both. The solo of another track silences neither, so that a bass ducks in solo as it does in the mix. A bus as the source still loses what the solo silences in the tracks that feed it.
- **Detector filters:** `sc_hpf_hz` (20 Hz is off) and `sc_lpf_hz` (20 kHz is off), 12 dB per octave each. They also work without a sidechain. Off by default, and then skipped, so old songs sound the same.
- **`daw`** writes `sidechain = "<id>" # "Drums"`, like every other reference to a track, and reads an id or a name. `sidechain_tap` is `post` by default.
- **Sync:** `DspNode::set_tempo(bpm, beat)` also gives the position, so that a synced modulation is in the same place on every pass. Tempo ramps are followed; a jump of the tempo crossfades over one quantum. A note longer than the 2 s of the delay is halved until it fits. Both sides of the delay use the same note.
- **Tape:** the hiss comes from a fixed seed and plays only while the song plays. Without wow and flutter there is no delay, so a partial mix does not comb.
- **Editors:** the sidechain has a bay of its own next to `DETECTOR` in `Comp` and `Gate`: there was no room for four more controls inside it. While synced, the times of the delay and the rate of the modulation show what the tempo makes of them and cannot be dragged. The Auto-Filter draws the lowest and highest position of the LFO and where a loud input takes the cutoff, and moves them with every drag; it does not animate, as the engine does not report where the LFO is.
- **Presets:** five each for Auto-Filter and Tape. A preset does not hold a sidechain source.
- **Benchmark:** 32 tracks with all seven effects and a limiter on Master, without sidechains: WASM p95 `0.95 ms`, native `0.77 ms`, on a busy M-series laptop.

### 2.2 Factory Presets, Sampled Instruments & Left Pane Sound Browser (Split into Phase 2a & Phase 2b)

- **Factory Preset Catalog & Collapsible Left Pane Preset Browser (Ableton Live Operator–Style):**
  - **Collapsible `220 px` Left Pane** (toggled from the top bar or `Cmd/Ctrl+Opt+B`, aligned with ADR 0008 §2.2) hosting a searchable category tree:
    - **`Synth` (24 Operator-style factory patches across the 4 Plaits engines Analog, FM, Waveshaper and Strings + SVF + Ensemble chorus):**
      - *Bass:* `Sub Sine`, `FM Donk Bass`, `Reese Growl`, `Acid Pluck`, `West Coast Sub`
      - *Keys & Bells:* `FM E-Piano`, `Glass Marimba`, `DX Tine Bell`, `Wurlitzer Bite`, `Toy Celeste`
      - *Lead:* `Sync Screamer`, `Square Fifth Lead`, `Folded Mono Lead`, `FM Metallic Lead`
      - *Pluck:* `Koto String`, `Analog Zap`, `Kalimba FM`, `Muted Synth Guitar`
      - *Pad & Strings:* `Solina Ensemble`, `Warm Juno Pad`, `Hollow Fifth Pad`, `Dark Fold Drone`
      - *Brass & FX:* `Polysynth Brass`, `Laser Riser`
    - **`Drums`:** kit presets (`808 Sub`, `909 Punch`, `Electro Crisp`, `Lo-Fi Dusty`)
    - **`Sampler`:** sample packs (`Grand Piano`, plus Phase 2b `Electric Piano`, `Fingered Bass`, `Acoustic Guitar`)
    - **`Effects`:** starter curves for `EQ4`, `Comp`, `Delay`, `Reverb`, Phase 1 FX (`Limiter`, `Gate`, `Drive`, `Mod`, `Utility`), and Wave 2 FX (`Auto-Filter`, `Tape / Lo-Fi`)
    - **`User Presets`:** personal & project-shared presets saved from a `Save` icon in every plugin card header (`PresetStore` interface backed by local browser storage now, syncing to D1 per PRD 0010 §5.7 once accounts ship)
  - **Hot-swap & copy-on-load:** Clicking a preset (or stepping with `↑`/`↓`) copies its flat `Record<param_key, number>` map into the focused plugin in a single atomic CRDT `commitBatch` (one undo step, instant collaborator sync, zero live foreign key), or spawns an instrument track when none is focused. Agents can list and apply presets via `daw-cli`.
- **As built (1c, preset browser), where it differs from the above or adds to it:**
  - **One table:** `crates/daw-model/src/presets.rs`. `daw` reads it directly, the web app through `factory_presets_v1.json`, like the plugin catalog. The browser groups by plugin and folder from the data alone, so presets of a new plugin are only rows in that table. Sample packs come from `SAMPLE_PACKS`; from the second pack on they need a sampler parameter with the key `pack`.
  - **Level:** the synth and drum presets all measure `-19 LUFS` (within 1 dB) on a short phrase that suits each, below `-1 dBTP`. `factory_presets.rs` in `daw-integration-tests` checks this, and that no two are near the same spectrum and envelope.
  - **Focus:** the card last clicked or loaded into, while its track is selected. A track's instrument counts as in focus without a click. An effect that is not in focus is added to the selected track. The bottom of the pane says where a preset will go.
  - **Stepping** with `↑`/`↓` loads only when a plugin of that kind is in focus; otherwise it only moves, as each step would add a track or an effect. `Enter` or a click loads. A held arrow key loads where it stops, as one undo step.
  - **User presets** hold every parameter of the plugin, at most 500, in this browser. Names are unique per plugin: saving under the same name replaces. Viewers can save, but not load. Not saved: anything of a plugin that is not a parameter (kit samples, sidechain source).
  - **Not built:** presets shared in a project (needs accounts), and a note that plays when a preset loads: play with the song running, or with the computer keys.
  - **`daw preset list` and `daw preset apply <name> --track <t> [--push]`**; `daw inspect plugins` lists each plugin's presets.
- **As built (2b, grand piano): recordings stay outside WASM memory.** The first draft put them in a 16 MiB `SamplerPool` or streamed them from disk. A good piano needs about 87 MiB, and streaming can run dry. Instead:
  - Each pack is one `SharedArrayBuffer` of `i16` stereo, filled once by the IO worker and read by the `AudioWorklet`. The module has one import, `daw_read_pack` (worklet ABI 3), which copies the few frames a voice needs per quantum. WASM memory is unchanged by the pack; the browser holds up to `MAX_SAMPLE_PACK_BYTES = 96 MiB` next to it, and only while a song uses the pack.
  - `MAX_SAMPLER_INSTANCES = 8`, within the shared `MAX_INSTRUMENT_VOICES = 64` budget.
  - A zone that is not loaded yet falls back to the nearest loaded recording of the same key, then to silence. The CLI fails instead, so a render is never quietly wrong.
- **Hosting:** each recording is one FLAC file in R2 under `packs/<BLAKE3>`, shared by all songs and never changed. `tools/packs/upload.mjs` writes them; `GET /api/v1/packs/:hash` serves them. The browser fetches the recordings that the song's notes need first, then the rest in the background, and keeps them on disk (OPFS), so each is downloaded once.
- **Phase 2a — ADR 0009 Phase 5 (Acoustic Drum Kit & 16-Pad Sample Upgrades, Batch 3):**
  - Ship a CC0 multi-velocity **Acoustic Drum Kit** (Virtuosity/VCSL) hosted on the same `SharedArrayBuffer` (`daw_read_pack`) + R2 FLAC (`GET /api/v1/packs/:hash`) pipeline (`<= 12 MiB` `i16`, `<= 6–8 MB` FLAC download).
  - Extend `DrumEditor.tsx` (which already provides the playable 4×4 MPC pad matrix) with: Electronic / Acoustic kit selector, per-pad gain/pan/tune/choke groups, and drag-and-drop custom one-shot WAV drops onto any of the 16 pads.
  - **As built, where it differs from the above or adds to it:**
    - **Kit:** 12 recorded sounds with 3 velocities each, 9.8 MiB in memory and 3.7 MB of FLAC. The two toms of the recording serve the six tom pads, retuned. It is in `DRUM_KITS`, apart from the packs of the sampler. Loaded only when a drum machine plays it (`kit = "Acoustic"`, or automation of the kit). The knobs of the synthesized drums do nothing on it, so the editor hides them.
    - **Pad settings are 64 plugin parameters**, `<pad>_gain_db`, `<pad>_pan`, `<pad>_tune_st` and `<pad>_choke` (Off, A to D), so automation, undo, presets and TOML need nothing new. `drums` has 76 parameters of the 128 allowed. The defaults leave the electronic kit bit-identical: the hats are in choke group A. `daw` prints one comment line per setting instead of one per pad.
    - **Custom samples are the table `PadSample` (id 12)**, not `PluginAssetSlot`: the entity is the plugin, the field is the pad, and the value is an `AssetHash` or `Unset`. TOML has `[plugins.pad_samples]`, and `daw import <file> --track <name> --pad snare` uploads one. The sample replaces the sound of the pad in both kits. This made the sync protocol version 3 and the graph format version 4.
    - **Limits:** 4 s per sample, checked before the upload, and 24 MiB decoded for all pad samples of a song. They stay in the resident pool of the worklet, where they go before clips and are never evicted while in use. Two people who add samples at the same moment can pass the second limit: then a sample is silent while playing, and still right in exports.
    - A sample that is not loaded yet is silent. `daw render` and the browser's export stop with an error instead.
    - The names of the pads moved from the web app to `daw_model::drum_kit`.
- **Phase 2b — Additional `daw://builtin/sampler` Packs & Left Browser Integration (Batch 3):**
  - Expand `SAMPLE_PACKS` beyond `Grand Piano` with CC0/CC-BY multi-velocity starter packs on the same FLAC/R2 pipeline: **Electric Piano (Rhodes/Wurlitzer)**, **Fingered Electric Bass**, and **Warm Acoustic Guitar** (keeping each pack well within `MAX_SAMPLE_PACK_BYTES = 96 MiB`).
  - **`daw-cli` parity:** the zone table (root, tuning, gain, length, hash) is compiled into `daw_model::packs`, so browser and CLI resolve the same files without any CRDT change. Custom user one-shot pad overrides use an additive CRDT binding (`PluginAssetSlot`) or song `audio_assets`.
  - **As built (2b, all packs):**
    - **Choice:** the sampler has an enum parameter `pack` (id 6), whose value is the place in `SAMPLE_PACKS` and whose labels are the names. Undo, sync, automation and `daw` (`pack = "Electric Piano"`) work as for any parameter. The default 0 is the grand piano, so old songs sound the same. The table may only grow at its end. A ringing note keeps its pack when the parameter changes.
    - **Packs:** Electric Piano (jRhodes3d, CC BY 4.0; 15 keys, 5 velocities; 39.7 MiB decoded, 10.3 MB FLAC), Fingered Bass (Black And Blue Basses, CC0; 14 keys, 4 velocities; 23.5 MiB, 3.1 MB), Acoustic Guitar (Meta Steel Guitar, CC0; 14 keys, 3 velocities; 37.0 MiB, 11.2 MB). With the piano: 187 MiB decoded.
    - **Memory:** 96 MiB is the limit of one pack, not of a song: a song that plays all four holds 187 MiB outside WASM memory. The browser loads only packs that a track plays (or that automation can reach), the needed recordings of all of them first. An unused pack stays for undo until another is loaded. The export loads only the recordings that notes use.
    - **Not done:** the bass and guitar have no slides, harmonics or loops; a held note ends with its recording (bass 4.5 s).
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
| Mutual sidechain (`Kick → Bass` and `Bass → Kick`) or muted ghost kick (`pre_fader`) | Cycle breaker drops the conflicting sidechain edge deterministically (`CycleSuppressed`) and falls back to internal detection; muted `pre_fader` ghost kick still renders its buffer for the detector without summing to Master |

---

## 4. Phases

| # | Phase | Result | Done when |
| :-- | :--- | :--- | :--- |
| 1a *(Done)* | `ParamUnit::Enum` + 5 studio built-in FX (`limiter`, `gate`, `drive`, `mod`, `utility`) + base graphs & `<select>` presets (`FORMAT_VERSION = 3`) | Complete mixing & live guitar/vocal tracking DSP toolkit | Zero heap allocs in `zero_alloc`; golden hashes match native ↔ WASM; `limiter` exercises real 64-sample PDC; 32-track WASM benchmark `< 1.2 ms` p95 (`0.51 ms` measured) |
| 1b *(Done)* | AAA Studio UI parity for all 6 remaining built-ins (`SamplerEditor.tsx` with mini-keyboard, plus bespoke editors/segmented switches/glow graphs/HUDs for `Limiter`, `Gate`, `Drive`, `Mod`, `Utility`) | All 12 built-in plugins share one cohesive FabFilter/Valhalla/Vital/Ableton hardware bar | Zero generic slider fallbacks across all 12 built-ins; passes `tokens.test.ts` + live browser visual verification with zero clipping |
| 1c *(Done)* | Collapsible `220 px` Left Pane Preset Browser (`Cmd/Ctrl+Opt+B`) + 24 Operator-style Synth presets + Drum/FX factory presets + header `Save` & local `PresetStore` (PRD 0010 §5.7 ready) | Fast Ableton-style preset discovery, hot-swap audition, and personal preset saving | `↑`/`↓` hot-swap commits 1 atomic undo step; saved user presets persist across reloads and copy-on-load cleanly for collaborators |
| 2a *(Done)* | ADR 0009 Phase 5: CC0 Acoustic Drum Kit on `SharedArrayBuffer`/R2 FLAC pipeline + `DrumEditor` kit mode, per-pad gain/pan/tune/choke, and custom one-shot WAV pad drops | Realistic acoustic & customizable sampled drums out of the box | `worklet_golden.mjs` stays `<= 100 MiB` WASM RAM; second collaborator hears full acoustic kit & custom pads from R2 |
| 2b *(Done)* | `daw://builtin/sampler` (`Grand Piano`, `Electric Piano`, `Fingered Bass`, `Acoustic Guitar`) + Left Browser sample pack audition | Complete sampled acoustic instrument suite for browser & `daw-cli` | `daw render` and browser produce bit-exact SHA-256 on a multisampled piano + EP + bass + acoustic drum song |
| 1d *(Done)* | External sidechain routing & detector HPF/LPF (`Comp`, `Gate`) + tempo-synced `Delay`/`Mod` (`set_tempo`) + Wave 2 FX (`Auto-Filter`, `Tape / Lo-Fi`) with bespoke AAA UIs | Kick-to-bass pumping, synced delays/mod, resonant filter sweeps & tape/lo-fi character | Mutual sidechain breaks cleanly with `CycleSuppressed`; sidechain across `64`-sample latency stays sample-aligned; `zero_alloc` passes with `<= 64 KB` scratch RAM |
| 3 | *(Gate on dedicated ADR)* WebCLAP (`.wclap`) fuel-instrumented isolated WASM host + `wasmtime` fuel in `daw-cli` | Permissively licensed third-party plugins run safely in Chrome/Firefox/Safari & CLI | Infinite-loop / `NaN` `.wclap` trips fuel trap/guard cleanly without crashing `AudioWorklet` |
| 4 | *(Gate on dedicated ADR)* Subprocess-isolated `daw-vst-bridge` + `TableId::TrackFreeze = 11` | Commercial desktop VST3/AU plugins collaborate via frozen stems | Collaborator without the VST3 hears the exact frozen mix; upstream edit flags `Stale · Re-freeze` |

**Out of scope:** Cloud-hosted Windows VST virtual machines (breaks cheap hosting), proprietary plugin DRM/iLok inside the browser, vendoring GPL plugins into the MIT repo, plugin marketplace billing.
