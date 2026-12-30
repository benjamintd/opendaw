# PRD 0019: MIDI Effects & Arpeggiator

- **Status:** Phases 1 and 2 implemented (§2.5 and §2.6 have what was built differently); phase 3 proposed
- **Date:** 2026-12-30
- **Builds on:** ADR 0001 (`TrackKind::Midi`, `MAX_PLUGINS_PER_TRACK = 8`, `MAX_NOTES = 16_384`), ADR 0003 (zero-alloc audio thread, `daw-worklet` memory gate), ADR 0004 (`PluginDescriptor`, `DspNode`), ADR 0008 (dark-studio hardware editors), ADR 0009 (MIDI clips, live Web MIDI/keyboard input, `NoteEvent`), PRD 0016 (`ParamUnit::Enum`, `set_tempo(bpm, beat)`, `LeftPane` browser), PRD 0018 (drag-and-drop FX zones), PRD 0020 (groove integration)

---

## 1. Summary

Today, a `TrackKind::Midi` track feeds notes directly from timeline clips and live Web MIDI / computer-keyboard input into its single `Instrument` plugin (`daw://builtin/synth`, `drums`, or `sampler`), followed by audio effects. Musicians cannot insert **MIDI Effects**—such as an **Arpeggiator**, **Chord**, **Scale Quantizer**, **Velocity**, or **Note Length**—ahead of the instrument.

MIDI effects unlock expressive live playing (hold a triad and hear a tempo-synced 16th-note arpeggio live), non-destructive composition (tweak Arp rate, octave range, gate, or scale live and automate them over time without destroying the underlying chords in the Piano Roll), and high-leverage agent composition via `daw-cli`.

### Where we are today

| Today | Why it has to change |
| :--- | :--- |
| `PluginCategory` has `Eq`, `Dynamics`, `Delay`, `Reverb`, `Utility`, `Instrument`, `Other` — no `MidiEffect` | No canonical way to distinguish pre-instrument MIDI processors from post-instrument audio effects |
| `daw-dsp/src/engine.rs` dispatches `NoteEvent` straight to `graph.track_instrument(track)` | Notes cannot flow through a serial chain of MIDI processors before hitting the instrument |
| Arpeggios, chords, or scale-locked parts must be manually hand-authored note-by-note | Changing an arpeggio's rhythm, octave span, or chord voicing means rewriting dozens of individual notes |
| Live keyboard / Web MIDI input has no real-time MIDI processing | Musicians cannot play live through an arpeggiator, chord trigger, or scale lock |

---

## 2. Architecture & Decisions

### 2.1 First-Class `PluginCategory::MidiEffect` & Three-Zone Track Chain

- Add **`PluginCategory::MidiEffect`** to `crates/daw-model/src/plugins.rs` (and regenerate `builtin_plugins_v1.json`).
- MIDI effects are ordinary **`PluginInstance`** rows on a `TrackKind::Midi` track—so parameters, automation lanes, presets, undo, collaboration, drag-and-drop (PRD 0018), and `daw-cli` TOML (`tracks/<track>.toml`) work out of the box with **zero new CRDT tables**!
- **Three-zone chain on `TrackKind::Midi`:**
  ```text
  [MIDI FX Zone (0..N)] ──► [Instrument Zone (1)] ──► [Audio FX Zone (0..M)]
  ```
  - All plugins still share `MAX_PLUGINS_PER_TRACK = 8` (ordered by `(slot_rank, plugin_id)`).
  - **Compiler rules (`daw-graph/src/compiler.rs`):**
    - Active `MidiEffect` plugins **preceding** the active `Instrument` on a `TrackKind::Midi` track compile into that track's ordered `midi_fx` chain.
    - A `MidiEffect` placed **after** the instrument on a `Midi` track, or placed on an `Audio`/`Bus`/`Master` track, is bypassed and emits `CompileDiagnostic::UnusedMidiEffect` (mirroring `UnusedInstrument`).
    - UI (`DeviceChain` in `BottomDock.tsx` + PRD 0018 drag-and-drop) renders a subtle zone separator between `[MIDI FX]`, `[Instrument]`, and `[Audio FX]`, automatically inserting new MIDI FX before the instrument.

### 2.2 Zero-Alloc Real-Time MIDI FX Pipeline (`daw-dsp`)

MIDI effects MUST run in real time inside `daw-dsp` (rather than only pre-expanding at graph-compile time) so they work identically for:
1. **Recorded timeline notes** (`CompiledNote`),
2. **Live Web MIDI & computer-keyboard input** (`AudioCommand::LiveNote`),
3. **Automated MIDI FX parameters** (e.g. automating Arp `rate` from `1/8` to `1/16` or sweeping `gate_pct` into a chorus), and
4. **Tempo changes / ramps** (via `DspNode::set_tempo(bpm, beat)` already invoked per quantum in `daw-dsp/src/engine.rs`).

**TigerStyle real-time guarantees (non-negotiable):**
- **Zero heap allocation on the audio thread:** Fixed-capacity stack/scratch event buffers (`MidiEventBuf` with `MAX_MIDI_EVENTS_PER_QUANTUM = 128` events per track quantum, ping-ponged across the track's MIDI FX chain).
- **Fixed pool limits:** `MAX_MIDI_FX_INSTANCES = 64` per song (total RAM `< 128 KB`, negligible inside the `<= 100 MiB` `daw-worklet` gate).
- **Deterministic note-ID allocation & zero hanging notes:**
  - Each `MidiEffectNode` receives incoming `MidiEvent { offset: u8, kind: NoteEvent, live: bool }` and emits transformed `MidiEvent`s into `out_buf`.
  - A per-track fixed-size **`DownstreamNoteTracker`** (capacity `MAX_INSTRUMENT_VOICES = 64`) tracks every sounding note emitted into the instrument. On transport **Stop**, **Seek**, **Loop wrap**, **Track mute**, **MIDI FX bypass toggle**, or **Graph swap**, the engine flushes deterministic `NoteEvent::Off` for every active generated note (while leaving `live: true` notes sounding on Stop/loop wrap per ADR 0009 §2.4, unless the MIDI FX itself is bypassed/removed).
  - **Fuzz gate:** Extend the existing 5,000-seed hanging-note fuzz test (`daw-dsp`) to cover arbitrary chains of `Arp` + `Chord` + `Scale` + live notes + seek/stop/bypass/graph swaps with **zero stuck notes**.
- **Cross-target bit-exactness:**
  - Pure-Rust `libm` / integer math only; any randomness (`Arp` `Random` style, `Velocity` humanize) uses a deterministic PRNG (`SplitMix64` / `PCG32`) seeded from `(plugin_id_hash, step_index)` or reset deterministically on seek/render start so native `daw render` and browser WASM produce **bit-exact identical SHA-256 golden audio hashes**.
- **Interaction with Grooves (PRD 0020):**
  - Timeline notes enter the MIDI FX chain with groove timing/velocity already applied by `daw-graph`.
  - Tempo-synced step generators (`daw://builtin/arp`) also accept the track's resolved swing/groove offset so arpeggiated 16th notes lock into the track or project groove pocket.

### 2.3 Built-In MIDI Effects Catalog

#### Phase 1 — Arpeggiator (`daw://builtin/arp`)

| Parameter Key | Type / Unit | Range & Default | Behavior |
| :--- | :--- | :--- | :--- |
| `style` | `Enum` | `Up | Down | UpDown | DownUp | Order | Random | Chord` (default `Up`) | Step traversal order over held notes (`Order` = chronological press order; `Chord` = rhythmic retrigger of all held notes) |
| `rate` | `Enum` | `1/2 | 1/4 | 1/4T | 1/8 | 1/8D | 1/8T | 1/16 | 1/16T | 1/32` (default `1/16`) | Musical step division synced to `TempoMap` beat phase |
| `gate_pct` | `Percent` | `5..=200 %` (default `65 %`) | Step note duration relative to step interval (`> 100%` creates legato overlap) |
| `octaves` | `Int` | `1..=4` (default `1`) | Number of octave transpositions spanned (`1` = held notes only, `2` = +1 oct, etc.) |
| `swing_pct` | `Percent` | `50..=75 %` (default `50 %`) | Delays even-indexed steps (`50%` = straight, `66.7%` = triplet swing); when PRD 0020 is enabled, optional `Track Groove` sync |
| `latch` | `Bool` | `false` | Holds the current chord pattern after keys are released until a new chord is pressed (or Stop/Clear) |
| `retrigger` | `Enum` | `Off | Note | Bar` (default `Note`) | Resets arp step index on new phrase (`Note`, when held count transitions `0 → 1`), at bar boundaries (`Bar`), or free-running (`Off`) |
| `velocity_mode` | `Enum` | `Input | Fixed | Accent` (default `Input`) | Preserves played velocity, uses `fixed_vel`, or accents step 1 of each cycle |
| `fixed_vel` | `Int` | `1..=127` (default `100`) | Velocity value when `velocity_mode == Fixed` |

- **Bespoke ADR 0008 Studio UI (`ArpEditor.tsx`):**
  - Compact dark-studio hardware card matching `Delay`/`Mod` width: animated/static step-order pattern visualization, segmented `RATE` & `STYLE` selectors, rotary `Gate` / `Octaves` / `Swing` knobs, `LATCH` LED toggle, and `RETRIG` selector.
  - Ships with factory presets in `crates/daw-model/src/presets.rs` (`16th Up Classic`, `8th Acid Pulse`, `Trance 3-Octave`, `Chord Stab 1/8`, `Swung Pluck`, `Random Sparkle`).

#### Phase 2 — Core MIDI FX Suite

| URI | Name | Pool Budget | Key Parameters |
| :--- | :--- | :--- | :--- |
| `daw://builtin/chord` | `Chord` | `64` slots | Up to 5 transpose voices (`shift_1..5`: `-24..+24` st, `0` = off), `vel_scale_pct`, `strum_ms` (`0..80 ms` deterministic chord roll), preset voicings (`Minor 7th`, `Major 9th`, `Power Fifth`, `Octave Stack`, `Sus2`) |
| `daw://builtin/scale` | `Scale` | `64` slots | `root` (`C..B`), `scale` (`Major | Minor | Dorian | Phrygian | Lydian | Mixolydian | Pent Maj | Pent Min | Blues | Harmonic Min`), `mode` (`Snap Down | Snap Up | Fold | Filter`), `transpose_st` (`-24..+24`) |
| `daw://builtin/velocity` | `Velocity` | `64` slots | `out_low` (`1..127`), `out_high` (`1..127`), `drive` (`-100..+100%` curve), `random` (`0..64` deterministic jitter), `fixed_mode` (`Bool`) |
| `daw://builtin/note_length` | `Note Length` | `64` slots | `sync` (`Bool`), `length_sync` (`1/32..1/1`), `length_ms` (`10..4000 ms`), `gate_pct` (`10..200%`), `trigger` (`NoteOn | NoteOff`) |

- Chainable in any order inside `[MIDI FX]`: e.g. `Scale → Chord → Arpeggiator → Velocity → Synth → Auto-Filter → Delay`.

#### Phase 3 — "Commit MIDI FX" (Print / Bake to Clip Notes)

- Musicians and agents often want to start with an `Arpeggiator` + `Chord`, then **print** the generated notes into the clip so they can hand-edit individual notes in the Piano Roll.
- **Offline deterministic runner (`daw-dsp`):** Steps the track's active `[MIDI FX]` chain across a selected MIDI clip's tick/sample range using the song's `TempoMap` and automation curves, producing concrete `Note`s (clamped to `MAX_NOTES_PER_CLIP = 4_096` and `MAX_NOTES = 16_384`).
- **Atomic commit:** Replaces the clip's source notes with the printed notes and bypasses the track's MIDI FX (or copies to a new clip/track option) in **one atomic `ChangeBatch`** (or sequential chunked batches >1,024 writes) — cleanly undoable with `Cmd+Z`.
- **UI & CLI:** `Commit MIDI FX` action in the MIDI FX zone header / clip context menu, and `daw commit-midi-fx --track <name> [--clip <id>] [--push]` in `daw-cli`.

### 2.4 `daw-cli` & Serialization Compatibility

- `CompiledGraph` `FORMAT_VERSION` bumps (`4 → 5`) to encode per-track `midi_fx` chain indices and new plugin kinds.
- `PROTOCOL_VERSION` stays unchanged (`3`) because MIDI FX are standard `PluginInstance` + `PluginParam` cells (no new CRDT tables or fields required!).
- `daw-cli` automatically projects MIDI FX in `tracks/<track>.toml` under `[[plugins]]` before the instrument, and `daw preset list` / `daw preset apply` include all MIDI FX presets automatically via `daw-model/src/presets.rs`.

### 2.5 Phase 1 as Built

- The compiled graph (format 5) has one byte per track, `midi_fx_mask`: bit `i` is the `i`th plugin of the track. A track with no active instrument has no MIDI effects and reports only `MissingInstrument`.
- While the song plays, steps lie on its beat grid from beat 0, so a render from any start has the same steps. While it stands still, the first key starts the grid.
- A chord held by hand plays on at Stop; a latched one ends. `release_live_notes` also ends latched notes. A muted track drops its latched chord.
- An edit that changes which MIDI effects or instrument a track has ends its generated notes, and held keys have to be pressed again. Edits to parameters or notes do not.
- A key tapped by hand between two steps still plays the next step. A note of a clip that ends before a step does not.
- `swing_pct` does not follow the track's groove yet (PRD 0020).

### 2.6 Phase 2 as Built

**Which note ends which.** Every note has an ID, and a note-off names the note it ends, not a pitch. So a change of settings cannot lose a note.

- Scale and Velocity keep no notes. A note passes with its ID, and so does its note-off. The note-off of a note that Filter dropped finds nothing.
- Chord and Note Length list the notes they started for each key, 64 at most. When there are more, the oldest ends. A note keeps the pitch, velocity, strum and length it got at the start.
- Two notes on one pitch are two notes, each with its own end, so the pitch sounds until the last one ends. The sampler restrikes a pitch, as a piano does, and has one voice for both. There `DownstreamNoteTracker` ends that voice with the last of its notes.
- A note-on is sent only if its note-off, and those of all notes that sound, still fit in the 128 events. A full buffer drops new notes.

**What the settings mean.**

- Chord: the played note always sounds, on time and at its own velocity. The added ones follow in the order of their voices, `strum_ms` apart, so the last of five starts up to 400 ms late. Equal pitches sound once. A new Chord is a major triad.
- Scale: `transpose_st` comes first, so what comes out is always in the scale. **Fold** takes the nearest note of the scale. Between two equally near ones it takes the one towards the nearest root: down up to six semitones above the root, else up. It moves no note by more than a semitone.
- Velocity: 1 becomes `out_low` and 127 becomes `out_high`, which may be the lower one. `fixed_mode` gives every note `out_high`. `random` comes last and may leave that range, but not 1 to 127.
- Note Length: `gate_pct` scales the synced and the ms length.
- Pitches outside 0 to 127 are dropped, and no velocity is ever 0.

**Notes that are still to come.**

| Event | Strum | Note length |
| :--- | :--- | :--- |
| Key up | Voices that have not started never do | The note goes on; with trigger Note Off it starts |
| Stop, mute | Ends for notes of the song, goes on for a held key | The same, and a live note whose key is up ends too |
| Seek, loop wrap | Ends for notes of the song | Ends for notes of the song |
| Bypass, new order, other instrument | Ends | Ends |
| Other edits | Goes on | Goes on |
| Tempo change | None: it is in ms | A synced note follows the tempo, one in ms does not |

**The same render from anywhere.** `random` depends on the plugin, the sample of the song and the pitch, not on what played before. While the song stands still it counts notes instead. The four effects see a tempo change at its own sample, and automation at the sample of each note. The arpeggiator still takes both at the start of the 128-sample quantum, because its golden render may not change. So an arpeggio next to a tempo change can still depend on where a render starts.

**Also.** The graph format stays at 5: there are only new plugin kinds. The IO worker works out which pitches and velocities a chain can reach, so that the samples are loaded (`web/src/audio/shared/midiFx.ts`). Phase 1 reset the arpeggiator at every edit of the song, which could leave a note on until Stop; that is fixed. All five kinds share the 64 slots, but each has a pool of its own. Together the pools take about 300 KB, not the 128 KB of §2.2.

---

## 3. Edge Cases

| Situation | What happens |
| :--- | :--- |
| Arpeggiator bypassed mid-chord while a generated note is sounding | `DownstreamNoteTracker` immediately sends `NoteEvent::Off` for every active generated note; zero stuck notes |
| Seek or loop wrap occurs mid-arpeggio | Arp step phase resets deterministically from the target beat position; all previous timeline generated notes receive `NoteEvent::Off` |
| `Chord` + `Arp` tries to emit > 128 events in one 128-sample quantum | Fixed `MidiEventBuf` caps cleanly at `MAX_MIDI_EVENTS_PER_QUANTUM = 128` without allocating or panicking |
| `Chord` transposes a pitch below `0` or above `127` | The note is dropped (never wraps `u8` or panics) |
| `MidiEffect` dropped on an `Audio`, `Bus`, or `Master` track (or via `daw push` after the instrument) | Compiler bypasses it and emits `CompileDiagnostic::UnusedMidiEffect`; UI displays a clear amber diagnostic badge |
| `Latch` is on and user presses Stop | Live latched notes stop cleanly on Stop/seek or when `Latch` is toggled off; `Panic` (`Cmd+.` / Stop twice) always clears latch memory |
| `Commit MIDI FX` generates `> 4_096` notes for a single clip | Fails closed with a clear message (`Clip exceeds 4,096 note limit — shorten clip or lower Arp rate`) without mutating CRDT state |

---

## 4. Phases

| # | Phase | Result | Done when |
| :-- | :--- | :--- | :--- |
| 1 | `PluginCategory::MidiEffect`, `[MIDI FX] \| [Instrument] \| [Audio FX]` compiler & UI zone, zero-alloc real-time MIDI FX pipeline in `daw-dsp` + `DownstreamNoteTracker`, and **`daw://builtin/arp`** (Arpeggiator DSP + `ArpEditor.tsx` + presets) | Play live chords or author simple block chords and hear a tempo-synced, automatable arpeggiator in browser & `daw render` | Zero heap allocs in `zero_alloc`; golden hash `midi_fx` matches native ↔ WASM bit-for-bit; 5,000-seed hanging-note fuzz passes with 0 stuck notes; live keyboard + timeline playback verified in Playwright |
| 2 | Core MIDI FX suite: **`Chord`**, **`Scale`**, **`Velocity`**, and **`Note Length`** (pure Rust, zero alloc, bespoke ADR 0008 editors + factory presets) | Chainable musical MIDI processing (`Scale → Chord → Arp → Velocity`) | All 4 plugins pass `zero_alloc`, deterministic golden hashes, hanging-note fuzz, and `tokens.test.ts` |
| 3 | **Commit MIDI FX** (offline deterministic print-to-notes in UI & `daw commit-midi-fx`) | Bake any MIDI FX chain into editable Piano Roll notes in 1 click or CLI command | Printed clip renders bit-exact identical audio to the live MIDI FX chain (null-test `-inf` / bit-exact) and undoes cleanly |

**Out of scope:** MIDI CC / Pitch Bend / MPE processing (follows ADR 0009), third-party `.wclap` MIDI FX (follows PRD 0016 Phase 3), hardware MIDI-out clock transmission.
