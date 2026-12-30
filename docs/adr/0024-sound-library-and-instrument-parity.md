# PRD 0024: Sound Library & Instrument Parity (Ableton Live Lite & GarageBand Bar)

- **Status:** In Progress (Phases 2 & 3 shipped)
- **Date:** 2026-12-30
- **Builds on:** ADR 0003 (`<= 100 MiB` WASM RAM, `SharedArrayBuffer` sample packs), ADR 0004 (`PluginDescriptor`), ADR 0009 (MIDI instruments & open-source licensing rules), PRD 0014 (`daw-analysis` onset detector & YIN pitch tracker), PRD 0016 (Built-in FX, `LeftPane` browser, `daw://builtin/sampler`, `tools/packs/`), PRD 0018 (DnD FX), PRD 0019 (MIDI FX), PRD 0022 (Spectrum)

---

## 1. Benchmark: Garageblood Today vs. Ableton Live 12 Lite & GarageBand

### Honest Side-by-Side Comparison

| Area | Garageblood Today | Ableton Live 12 Lite | GarageBand (macOS) | Key Gaps to Close |
| :--- | :--- | :--- | :--- | :--- |
| **Audio FX** | **11 studio FX** (`EQ4`, `Comp` w/ SC, `Delay` w/ sync, `Reverb`, `Limiter`, `Gate` w/ SC, `Drive` w/ cab, `Mod` Chorus/Flanger/Tremolo, `Utility`, `Auto-Filter`, `Tape/Lo-Fi`) | ~21 FX (adds Spectrum, Phaser, Auto-Pan, Redux/Erosion, Multiband/OTT, Shifter, Tuner) | ~25+ FX (adds EQ Analyzer, Pedalboard/Bass Amp, IR Reverb, Phaser, Bitcrusher, Multipressor, Pitch Correction) | **Strong baseline (~80% parity).** Missing: Spectrum (PRD 0022), **Phaser & Auto-Pan**, **Bitcrusher/Redux**, **3-Band Multiband/OTT**, **Vocal Pitch Correction**. |
| **MIDI FX & Grooves** | 0 shipped *(PRDs 0019 & 0020 specced)* | Arpeggiator, Chord, Scale, Velocity, Note Length, Pitch, Random + Groove Pool | Arpeggiator, Quantize/Swing | Closed by PRDs 0019 & 0020. |
| **Synthesizers** | **1 synth** (`daw://builtin/synth`, 4 Plaits engines: `Analog`, `FM`, `Waveshaper`, `Strings`) + 24 presets. **No LFO, no Glide/Mono, no Supersaw/Unison, no Sub-Osc, no Noise engine.** | **Drift** (2-osc VA + LFO + Unison + Glide), **Instrument Rack**, 1,500+ Core Library presets | **Alchemy**, **Retro Synth**, **Vintage B3/Clav/EP**, 100s of modern Bass/Lead/Pad/Riser patches | **Major gap in expressive synth depth & preset breadth** (missing Supersaw, Noise, Sub-Osc, Mono/Glide for 808s/leads, LFO, Pitch Env, and 100+ curated Bass/Lead/Pad/Pluck/FX presets). |
| **Sampled Acoustic & Orchestral** | **4 packs** (`Grand Piano`, `Electric Piano`, `Fingered Bass`, `Acoustic Guitar`). **No sustain loop points** (notes cut off at recording end, e.g. bass 4.5 s). | Grand/EP/Organ, Guitars, Electric & Upright Bass, **Orchestral Strings, Brass, Woodwinds, Choir, Mallets** | Full Apple Sound Library (**Orchestral Strings, Solo Strings, Brass, Organs, Clean/Crunch Guitars, Upright/Slap Bass, Choir, Mallets**) | **Biggest musical gap.** Zero Strings, Brass, Organ, Clean Electric Guitar, Upright Bass, Mallets, or Choir—and `Sampler` needs **sustain loop crossfading** so bowed/held instruments can sustain indefinitely! |
| **Drums & User Sampling** | 1 synth kit (4 presets) + 1 `Acoustic Kit` + 4s WAV pad drops. **No chromatic user sampler (Simpler).** | **Drum Rack** (~30+ kits across genres) + **Simpler** (Classic / One-Shot / Transient Slice chromatic sampler) | **Drum Kit Designer** (multi-room kits) + Electronic kits (Trap, House, Boom Bap) + Quick Sampler | Needs **3–4 additional curated drum/percussion kits** (Jazz/Brush, Lo-Fi/Boom-Bap, Latin Percussion) + **Simpler-style chromatic & transient-slicing user sampler**. |
| **Sound Discovery & Patches** | Plugin-grouped tree (`Synth > Bass`, `Sampler > Grand Piano`). Presets configure **1 plugin only**. | Category-first browser + **Instrument Racks** (Instrument + MIDI FX + Audio FX + Macros) | **Channel-Strip Patches** (Instrument + Amp/EQ/Comp/Chorus/Reverb loaded in 1 click, grouped by musical role) | Users browse by musical role (**Strings, Basses, Leads, Guitars, Pads**) and expect **1-click production-ready Channel-Strip Patches** (Instrument + FX chain together), not raw dry single-plugin presets. |

---

## 2. Licensing Discipline (Non-Negotiable, Mirrors ADR 0009 §2.9)

Garageblood is MIT-licensed. Every bundled or R2-hosted sample pack MUST use a verified permissive license (**CC0**, **CC BY 3.0/4.0**, **MIT**, or **Apache-2.0**) with exact source commit/URL and attribution in `SamplePack.credit` and `THIRD_PARTY_NOTICES.md`. Never vendor GPL/NC/non-commercial-only libraries.

Verified permissive upstream sources for `tools/packs/recipes.py`:
- **VSCO 2 Community Edition (CC0)** — Orchestral Strings Ensemble, Solo Violin/Cello, Pizzicato Strings, French Horns / Brass, Woodwinds, Orchestral Percussion
- **VCSL — Versilian Community Sample Library (CC0)** — Vibraphone, Marimba, Harp, Latin/World Percussion (congas, bongos, shakers, tambourine, clave, cowbell), Upright/Acoustic elements
- **Karoryfer Samples (CC0)** — Upright/Acoustic Bass, additional electric basses, solo strings
- **Permissive SFZ Instruments (`sfzinstruments/*`, CC0 / CC BY)** — Clean Electric Guitar, Tonewheel Organ, Felt/Upright Piano, Choir

---

## 3. Architectural Upgrades & Phases

### Phase 1 — Sustain-Looping `Sampler` + Essential Acoustic/Orchestral Packs & Drum Kits

1. **Sustain Loop Points & ADSR in `daw://builtin/sampler`:**
   - Extend `daw_model::packs::Zone` with optional `loop_start: u32`, `loop_end: u32`, `loop_xfade: u32` (`0` = one-shot, keeping existing 4 packs 100% bit-identical).
   - Implement click-free equal-power/linear crossfade looping inside `crates/daw-dsp/src/instruments/sampler.rs` (zero heap allocs, pure `libm`).
   - Add `attack_ms` (`0..=2000 ms`, default `0` so existing songs sound identical!) to `sampler_params` so sustained Strings, Choir, and Brass can swell smoothly.
2. **Wave 1 Essential Sample Packs (append-only in `SAMPLE_PACKS`, built via `tools/packs/build.py` -> R2 FLAC + OPFS + `SharedArrayBuffer`):**
   - `Strings Ensemble` (sustained bowed section, looped)
   - `Pizzicato Strings` (plucked orchestral strings)
   - `Solo Cello` (expressive bowed cello, looped)
   - `Brass Section` (warm orchestral horns/brass, looped)
   - `Tonewheel Organ` (Hammond B3-style sustained organ, looped)
   - `Upright Bass` (acoustic jazz/indie/hip-hop bass)
   - `Clean Electric Guitar` (DI/clean Strat-style guitar — pairs with `daw://builtin/drive` cab sim!)
   - `Vibraphone & Marimba` (mallet percussion)
   - `Choir Pad` (sustained airy vocal pad, looped)
3. **Additional Drum Kits (`DRUM_KITS`):**
   - `Jazz / Brush Kit` (CC0)
   - `Boom-Bap / Lo-Fi Kit` (CC0/curated dusty acoustic hits)
   - `Latin & World Percussion` (conga, bongo, shaker, tambourine, clave, cowbell, rim, cabasa — VCSL CC0)

### Phase 2 — `daw://builtin/synth` v2 (Modern Basses, Leads, Pads & Risers) + 100+ Factory Presets *(Built — BEN-85)*

Upgrade `daw://builtin/synth` with additive, backward-compatible parameters (defaults preserve every existing song bit-for-bit):
- **New engines:**
  - `Noise` (`4`): deterministic per-voice white/pink/bandpass noise (also serves PRD 0012 P2a white-noise risers!)
  - `Supersaw` (`5`): 7-voice stereo-detuned saw stack (`Harmonics` = detune spread, `Timbre` = mix/balance, `Morph` = sub/octave blend) for modern EDM/pop leads & huge pads
- **Sub-Oscillator:** `sub_level_pct` (`0..=100%`, default `0`, `-1` octave pure sine/square locked to voice phase for instant heavy bass weight)
- **Mono / Legato & Glide:** `voice_mode` (`Enum`: `Poly | Mono | Legato`, default `Poly`) + `glide_ms` (`0..=1000 ms`, default `0`) — essential for 808 bass slides, acid basslines, and singing leads!
- **Modulation LFO & Pitch Env:**
  - `lfo_rate_hz` + `lfo_sync` (`Free | 1/4 | 1/8 | 1/16`), `lfo_to_cutoff_pct`, `lfo_to_pitch_cents` (vibrato / wobble bass / moving pads)
  - `pitch_env_st` (`-24..+24 st`, default `0`) + `pitch_env_ms` (punchy 808 kicks, synth zaps, risers)
- **Expand Synth Factory Presets from 24 -> 100+** (all loudness-normalized to `-19 LUFS` via `factory_presets.rs` test):
  - **Basses (20+):** 808 Glide Sub, Acid 303, Moog Punch, Dark Reese, UKG Organ Bass, Wobble Sub, Funk Mono, House Pluck...
  - **Leads (20+):** Supersaw Anthem, Portamento Sine, Sync Screamer, Fluty Mono, Retro Brass Lead, Synthwave Saw, Chiptune Square...
  - **Pads & Strings (20+):** Warm Juno, Lush Supersaw Pad, Solina Strings, Lo-Fi Tape Pad, Shimmer Swell, Dark Cinema Drone...
  - **Keys, Plucks, Brass & FX/Risers (40+):** Classic Organ, Clavinet Synth, Harp Pluck, Mallet Bell, White Noise Riser, Downlifter, Sub Drop, Sweep Impact...

### Phase 3 — Category-First Sound Browser & Multi-Plugin Channel-Strip "Patches" *(Built — BEN-86)*

Close the UX gap with GarageBand's Library and Ableton's Instrument Racks with **zero CRDT schema changes**:
- **Musical Category Browser in `LeftPane`:** Top-level musical categories (`Bass`, `Drums`, `Keys`, `Strings`, `Brass`, `Guitars`, `Leads`, `Pads`, `Plucks`, `FX & Risers`, `Audio Effects`, `MIDI Effects`, `Grooves`) alongside `By Plugin` view.
- **Channel-Strip Patches (`crates/daw-model/src/patches.rs` + `factory_patches_v1.json`):**
  - Each `FactoryPatch` declares an instrument + preset + ordered audio/MIDI FX chain with parameter values (e.g. `Guitars -> Indie Crunch Guitar` = `Clean Electric Guitar` + `Drive (Crunch + Cab)` + `Mod (Wide Chorus)` + `Reverb (Tight Room)`; `Keys -> Dusty Lo-Fi Rhodes` = `Electric Piano` + `Tape (Worn Cassette)` + `EQ4` + `Reverb`; `Strings -> Cinematic Swell` = `Strings Ensemble` + `Auto-Filter` + `Reverb (Large Hall)`).
  - Loading a patch writes the instrument + FX chain in **1 atomic `ChangeBatch`** (1 `Cmd+Z` undo, instant collaborator sync).
  - **`Save Patch`** button on a track header/FX chain saves the track's full instrument + FX chain to local `PresetStore` (and D1 once PRD 0010 ships).
  - **`daw patch list` & `daw patch apply <name> --track <t> [--push]`** in `daw-cli`.
- **Click-to-Audition Preview:** Selecting/hovering a sound in `LeftPane` can trigger a brief deterministic preview note/chord on the focused instrument so users hear sounds immediately while browsing.

**As built:**

- 30 factory patches, from the plugins and sample packs of today: the guitars start from `Acoustic Guitar` and the strings and brass from the synth. Phase 1's packs can take their place. A patch names a factory preset for each device and the values it changes. `factory_presets.rs` holds each whole patch to `-19 LUFS` within 1.5 dB, below `-1 dBTP`.
- Presets keep their own category; `web/src/state/soundCategories.ts` maps it to a role. A category with nothing in it is not shown, so `MIDI Effects` and `Grooves` appear with their first entry.
- A click replaces every plugin of the selected instrument track, or makes a track. Plugins are marked deleted, not reused, so undo brings back their automation too. Stepping with the arrow keys only plays patches; presets are still swapped in.
- `Save Patch…` is in the FX panel's header. User patches are in the browser's storage under a key of their own (`garageblood:patches:v1`), as an open tab of an older version would drop them from the presets' key. Samples on drum pads and sidechain sources are not saved.
- A preview is a few notes in a one-track song of its own, which a worker renders with the exporter's engine and the page plays beside the worklet. It never reaches the song. It is silent while the song plays or records, for effects, and when turned off.

### Phase 4 — Chromatic & Slicing User Sampler (`daw://builtin/simpler`, Ableton Simpler Parity)

- New built-in instrument `daw://builtin/simpler` (`MAX_SIMPLER_INSTANCES = 8`, sharing `MAX_INSTRUMENT_VOICES = 64` and resident/R2 asset storage):
  - Drop any WAV/FLAC one-shot or loop (e.g. an 808 hit, vocal chop, or drum break) onto a MIDI track or `SimplerEditor.tsx` waveform view.
  - **Three modes:**
    - `Classic`: chromatic pitch playback with start/end trim, sustain loop + crossfade, ADSR, and SVF filter.
    - `One-Shot`: trigger full sample decay regardless of note length (ideal for 808s & vocal hits).
    - `Slice`: automatic transient slicing powered by PRD 0014's `daw-analysis` onset detector, mapping each slice to consecutive MIDI keys (`C1` upward) for instant MPC/Ableton chopping!
  - Sample asset stored via existing content-addressed `AudioAsset` + R2 chunks (reusing `PadSample`-style CRDT binding) so collaborators and `daw render` play the exact same sample bit-for-bit.

### Phase 5 — Remaining Audio FX Parity

Close the remaining audio FX gaps vs. Ableton Live Lite & GarageBand (pure-Rust `libm`, zero alloc, bespoke ADR 0008 editors):
- **Extend `daw://builtin/mod`:** Add `Phaser` (4/6-stage all-pass cascade) and `Auto-Pan` (stereo LFO panner, tempo-synced) to `mod_mode`.
- **`daw://builtin/bitcrush` (Bitcrusher / Redux):** Sample-rate downsampling (`100 Hz..48 kHz`), bit-depth reduction (`1..16 bit`), jitter, pre/post filter, and mix.
- **`daw://builtin/multiband` (3-Band Multiband Dynamics / OTT):** Linkwitz-Riley 3-band crossover (`Low / Mid / High`) with per-band upward/downward compression, depth/mix macro, and an iconic `OTT` factory preset.
- **`daw://builtin/pitch` (Vocal Pitch Correction / Auto-Tune, follow-up):** Monophonic pitch tracking (Rust port of PRD 0014 YIN) + scale-locked retune speed & formant-preserving pitch shift.

---

## 4. Phases Summary

| # | Phase | Result | Done when |
| :-- | :--- | :--- | :--- |
| 1 | Sustain-looping `Sampler` (`loop_start`/`loop_end`/`loop_xfade`, `attack_ms`) + 9 essential CC0/CC-BY sample packs (Strings Ensemble, Pizzicato, Solo Cello, Brass, Organ, Upright Bass, Clean Guitar, Mallets, Choir) + 3 new Drum Kits (Jazz, Boom-Bap, Latin Perc) | Rich acoustic & orchestral palette comparable to GarageBand/Live Lite | Sustained string/organ/brass notes loop seamlessly with 0 clicks; `daw render` & browser match bit-exact SHA-256; all packs verify permissive licenses & RAM budgets |
| 2 | `daw://builtin/synth` v2 (`Noise`, `Supersaw`, Sub-Osc, Mono/Legato/Glide, LFO, Pitch Env) + 100+ loudness-matched factory presets (Basses, Leads, Pads, Plucks, Brass, FX/Risers) | Modern electronic & pop synth depth with 808 glides, supersaws, wobbles & risers | Existing songs stay bit-exact; `zero_alloc` passes; `factory_presets.rs` verifies all 100+ presets hit `-19 LUFS` within 1 dB and distinct spectra |
| 3 | Category-first Sound Browser (`LeftPane`), Channel-Strip Patches (`patches.rs`, 1-click Instrument + FX chains), `Save Patch`, `daw patch`, and click-to-audition preview | GarageBand/Ableton-level sound discovery—click *"Lo-Fi Rhodes"* or *"Indie Guitar"* and play immediately | Loading any patch commits in 1 `Cmd+Z`; zero CRDT schema changes; `daw patch apply` round-trips cleanly |
| 4 | `daw://builtin/simpler` (Ableton Simpler parity: Classic, One-Shot & onset-based Slice modes for user audio) | Play any 808, vocal chop, or drum loop chromatically or sliced across MIDI keys | Dropped WAV syncs via R2 to collaborators & `daw render` with bit-exact parity and zero audio-thread allocs |
| 5 | Audio FX parity: `Mod` (`Phaser` + `Auto-Pan`), `Bitcrusher / Redux`, `3-Band Multiband / OTT`, and follow-up `Vocal Pitch Correction` | Full mixing & sound-design FX parity with Live Lite & GarageBand | All new FX pass `zero_alloc`, golden hashes, 32-track WASM CPU budget, and bespoke ADR 0008 UI checks |
