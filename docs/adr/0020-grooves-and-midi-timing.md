# PRD 0020: Ableton-Style Grooves & Non-Destructive MIDI Grid Timing

- **Status:** Proposed; phase 1 implemented (§5), phase 2 implemented (§6)
- **Date:** 2026-12-30
- **Builds on:** ADR 0001 (`PPQ = 960`, `TempoMap`, `quantize_tick`, `SongMeta`, `Track`), ADR 0002 (flat CRDT tables, `ChangeBatch`), ADR 0005 (`daw-cli` TOML), ADR 0008 (dark-studio tokens & Left Pane browser), ADR 0009 (`Note`, `ClipKind::Midi`, `PianoRoll`), PRD 0014 (`daw-analysis` onset detector), PRD 0018 (drag-and-drop onto tracks), PRD 0019 (MIDI FX / Arp tempo sync)

---

## 1. Summary

Straight 16th-note grids sound robotic, yet permanently shifting notes by hand destroys editability and makes it painful to try different rhythmic feels ("MPC 58% swing vs. 64% swing vs. laid-back Dilla pocket") across a whole beat.

Inspired by **Ableton Live's Groove Pool**, this PRD introduces **non-destructive Grooves** at the **project (song)** and **track** level (with optional per-clip overrides in Phase 3). A Groove is a reusable periodic grid transformation—shifting note timing, applying pre-quantization, shaping velocity accents, and adding deterministic micro-timing humanization—applied transparently at graph-compile time in `daw-graph` while keeping the underlying CRDT `Note`s crisp and editable on the grid until the musician chooses **Commit Groove**.

### Where we are today

| Today | Why it has to change |
| :--- | :--- |
| `daw_model::quantize_tick` supports swing (`5000..=7500 bp`), but browser MIDI quantize (`web/src/state/notes.ts`) is straight-grid only | Musicians cannot even swing a MIDI beat in the browser without nudging notes manually |
| Quantize is destructive-only | Trying a different swing percentage or pocket across drums, bass, and keys requires undoing or re-recording |
| No project-wide groove or shared pocket | Every instrument track would need individual manual tweaks to lock together into one rhythmic feel |
| No groove templates (MPC, SP-1200, Funk, Latin, Push/Layback) or velocity-accent grooves | Real groove is more than uniform 16th swing—it includes per-step micro-timing offsets and dynamic velocity accents |

---

## 2. Decisions & Exact Math

### 2.1 Groove Concept (Inspired by Ableton Live's Groove Pool)

A **Groove** defines a repeating rhythmic feel over a loop length (`length_ticks`, typically 1 bar = `3_840` ticks or 1/2 bar = `1_920` ticks at `PPQ = 960`) subdivided at a base grid resolution (`base_ticks`, e.g. `1/16` = `240` ticks, `1/8` = `480` ticks, `1/8T` = `320` ticks, `1/32` = `120` ticks):

- **Template steps:** Up to `MAX_GROOVE_STEPS = 64` steps per groove. Each step `i` stores:
  - `tick_offset: i16` — signed timing shift in ticks relative to the straight grid (`-480..=+480`, where `+40` ticks on odd 16th steps ≈ `58.3%` swing at `PPQ = 960`).
  - `velocity_delta: i8` — signed velocity shaping offset (`-127..=+127`) representing that step's accent or ghost-note feel.
- **Ableton's 5 Groove Pool Parameters (stored per `Groove` in the song's Groove Pool, all integer basis points for determinism):**
  1. **`base_ticks: u16`** — grid division (`120` = 1/32, `160` = 1/16T, `240` = 1/16, `320` = 1/8T, `480` = 1/8, `960` = 1/4).
  2. **`quantize_bp: u16` (`0..=10_000`, default `0`)** — straight pre-quantization strength applied to each note *before* applying the groove timing shift (lets loosely played live takes lock into the groove without losing 100% of their human feel).
  3. **`timing_bp: u16` (`0..=10_000`, default `10_000`)** — scales how strongly the template's `tick_offset` pulls each note.
  4. **`random_bp: u16` (`0..=10_000`, default `0`)** — deterministic micro-timing humanization (`±MAX_GROOVE_RANDOM_TICKS = 30` ticks at `100%`, ~15 ms at 120 BPM).
  5. **`velocity_bp: i16` (`-10_000..=+10_000`, default `0`)** — scales how strongly the template's `velocity_delta` shapes note velocity (negative values invert the groove's accents, matching Ableton Live!).
- **Global Groove Amount (`SongMeta.groove_amount_bp: u16`, `0..=13_000`, default `10_000` = `100%`):**
  - Song-wide master intensity macro (Ableton's Global Groove Amount in the control bar) that scales `timing_bp`, `random_bp`, and `velocity_bp` across every grooved track in the song—dialing it from `100%` to `0%` instantly A/B-compares straight vs. grooved playback for the whole arrangement!

### 2.2 Per-Project & Per-Track Resolution Hierarchy

```text
Clip Groove (Phase 3 optional)  ──►  Track Groove  ──►  Project Default Groove  ──►  Straight (None)
```

- **Project-level (Song) default groove:** `SongMeta.default_groove_id: Option<EntityId>`. Setting a project groove automatically gives every `TrackKind::Midi` track in `Inherit` mode the same pocket.
- **Per-track groove (`Track.groove_mode`):**
  - `Inherit` *(default)* — uses `SongMeta.default_groove_id` (if any).
  - `None` — explicitly straight / ignores the project groove (e.g. a straight 4-on-the-floor kick or arp that shouldn't swing).
  - `Custom(groove_id)` — uses a specific `Groove` from the song's Groove Pool (e.g. `Drums` on `MPC 16 Swing 62`, `Hi-Hats` on `Dilla Layback`, `Bass` on `Inherit`).
- **Per-clip groove override (Phase 3):** Optional `ClipKind::Midi.groove_mode` following the same `Inherit | None | Custom(EntityId)` tri-state, allowing one breakdown clip to switch grooves mid-song.

### 2.3 Deterministic Transform Algorithm (`crates/daw-model/src/grooves.rs`)

Implemented as a single pure-Rust, integer-only function shared by `daw-graph` (live playback, export, `daw render`), `daw-wasm/client` (Piano Roll ghost overlay & Commit), and `daw-cli`:

Given a note `(note_id, song_start_tick, length_ticks, velocity)` and an active `Groove` + `global_amount_bp`:
1. **Find nearest base grid index:**
   - `grid_idx = (song_start_tick + base_ticks / 2) / base_ticks`
   - `snapped_tick = grid_idx * base_ticks`
2. **Pre-quantize (`quantize_bp`):**
   - `q_tick = song_start_tick + ((snapped_tick as i128 - song_start_tick as i128) * quantize_bp as i128) / 10_000`
3. **Lookup periodic template step:**
   - `step_idx = (grid_idx % steps.len() as u64) as usize`
   - `eff_timing_bp = (timing_bp as u32 * global_amount_bp as u32) / 10_000`
   - `timing_shift = (steps[step_idx].tick_offset as i128 * eff_timing_bp as i128) / 10_000`
4. **Deterministic micro-timing humanize (`random_bp`):**
   - Hash `(note_id, grid_idx)` with `SplitMix64` → uniform `r ∈ [-10_000, +10_000]`.
   - `eff_random_bp = (random_bp as u32 * global_amount_bp as u32) / 10_000`
   - `random_shift = (r * MAX_GROOVE_RANDOM_TICKS as i128 * eff_random_bp as i128) / 100_000_000`
5. **Final tick & clamping:**
   - `final_tick = clamp(q_tick + timing_shift + random_shift, 0, MAX_SONG_TICKS)`
   - **Clip-boundary safety:** Notes shifted slightly early before `clip_start_tick` (e.g. a pushed beat-1 downbeat) clamp at `max(0, clip_start_tick)` (or remain audible within clip bounds without underflowing `u64`). `length_ticks` is preserved (clamped to `>= 1`).
6. **Velocity shaping (`velocity_bp`):**
   - `eff_vel_bp = (velocity_bp as i32 * global_amount_bp as i32) / 10_000`
   - `vel_shift = (steps[step_idx].velocity_delta as i32 * eff_vel_bp) / 10_000`
   - `final_velocity = clamp(velocity as i32 + vel_shift, 1, 127) as u8`

**Why `daw-graph` compilation is ideal:**
- Applying this function inside `crates/daw-graph/src/compiler.rs` (step 10b, immediately before `tempo_map.tick_to_sample`) adds **zero CPU overhead and zero RAM to the real-time `AudioWorklet` thread**, works with tempo ramps automatically, and guarantees **bit-exact parity** between live playback, browser export, and `daw render`!
- **Note on MIDI FX (PRD 0019):** If a track also has a tempo-synced MIDI FX like `daw://builtin/arp`, the compiled track passes its resolved groove step offsets (`<= 64` `i16` values) so arpeggiated notes can optionally follow the exact same groove pocket.

### 2.4 CRDT Schema & Limits

Coordinated with a `PROTOCOL_VERSION` bump (batchable with PRD 0013 `Marker = 9` / PRD 0015 `Comment = 10` if desired):

- **New CRDT table `TableId::Groove = 13`** (`MAX_GROOVES = 64` per song; `MAX_GROOVE_STEPS = 64` per groove):
  ```rust
  pub struct GrooveStep {
      pub tick_offset: i16,     // -480..=+480 ticks
      pub velocity_delta: i8,   // -127..=+127
  }

  pub struct Groove {
      pub name: String,         // 1..=64 B
      pub base_ticks: u16,      // 120 | 160 | 240 | 320 | 480 | 960
      pub steps: Vec<GrooveStep>, // 1..=MAX_GROOVE_STEPS (64)
      pub quantize_bp: u16,     // 0..=10_000
      pub timing_bp: u16,       // 0..=10_000
      pub random_bp: u16,       // 0..=10_000
      pub velocity_bp: i16,     // -10_000..=+10_000
      pub deleted: bool,
  }
  ```
- **Additive fields on `SongMeta`:**
  - `default_groove_id: Option<EntityId>` (default `None`)
  - `groove_amount_bp: u16` (`0..=13_000`, default `10_000`)
- **Additive field on `Track`:**
  - `groove_mode: GrooveMode` (`Inherit` | `None` | `Custom(EntityId)`, default `Inherit`)

### 2.5 Factory Groove Catalog (`crates/daw-model/src/grooves.rs`)

Ship ~20 curated, zero-license-risk mathematical & studio-pocket factory grooves compiled into `daw-model` and exported as `factory_grooves_v1.json` (same SSOT pipeline as `factory_presets_v1.json`):

- **MPC 16-Bit Swing:** `MPC 16 Swing 54`, `58`, `62`, `66`, `70` (1/16 base, classic Akai off-beat push + subtle backbeat accent)
- **MPC 8th Swing:** `MPC 8 Swing 56`, `62`, `68` (1/8 base, jazz/boom-bap bounce)
- **Classic Drum Machines:** `SP-1200 Crunch 16`, `Logic 16 Swing B`, `Logic 16 Swing D`, `Triplet Shuffle`
- **Human Pocket & Feel:** `Dilla Drunk Pocket` (multi-bar asymmetrical push/drag + ghost velocities), `Laid-Back Snare` (+18 ticks on beats 2 & 4), `Pushed Rush` (-10 ticks forward lean), `Funk 16th Ghost` (syncopated velocity accents)
- **World / Genre:** `Bossa Clave 16`, `Afrobeat Bounce`, `House Garage 16`, `Humanize Subtle` (0 offset + velocity/random defaults)

Adding a factory groove to the song copies its template into the song's `Groove` table (copy-on-load, identical to presets in PRD 0016), so tweaking `Timing`, `Quantize`, `Random`, or `Velocity` in the Groove Pool affects every track using that pool entry—and syncs live to collaborators and `daw-cli`!

### 2.6 UI & Commit Workflow (ADR 0008 Aligned)

- **Left Pane Browser → `Grooves` folder:** Searchable factory grooves. Clicking assigns to the selected MIDI track (or project default if toggled); **dragging a groove onto a MIDI track header** assigns it directly (reusing PRD 0018's `DragSession`).
- **Song Groove Pool panel:** Collapsible section at the bottom of the Left Pane (or dedicated tab/popover) listing active grooves in the song with inline compact controls for `Base`, `Quantize %`, `Timing %`, `Random %`, and `Velocity %`.
- **Transport Bar Global Groove %:** Compact readout/drag control (`Grv 100%`) visible whenever the song has an active groove (zero chrome when unused).
- **Track Header / Piano Roll Groove Selector & `Commit`:**
  - Compact groove pill in the Piano Roll toolbar (`Groove: Inherit (MPC 16 Swing 58)` / `None` / pool picker) + **`Commit`** button.
  - **Ghost preview in `PianoRoll.tsx`:** When a groove is active on the track, draw subtle translucent markers (`--ink-3` / dashed edge) showing each note's grooved onset position while keeping the solid note editable on the grid.
  - **Commit Groove:** Runs the exact Rust groove transform over the selected clips (or track's MIDI clips), writes the transformed `start_tick` and `velocity` to the `Note` cells, and sets the track/clip groove to `None` in **one atomic `ChangeBatch`** (undoable in 1 `Cmd+Z`).

### 2.7 Extract Groove (Phase 3)

- **From any MIDI clip:** Quantizes note onsets against the chosen `base_ticks` over 1–2 bars, averages per-step `tick_offset` and normalized `velocity_delta`, and creates a new `Groove` in the song's Groove Pool.
- **From any Audio clip:** Reuses PRD 0014's `daw-analysis` onset detector (`detect_onsets`) to measure transient deviations from the straight grid and extract a `Groove` template—so a live drum break or shaker loop can impart its exact pocket onto every MIDI track in the song!

### 2.8 `daw-cli` Integration

- `song.toml`:
  ```toml
  [groove]
  default = "MPC 16 Swing 58"
  amount_pct = 100

  [[grooves]]
  name = "MPC 16 Swing 58"
  base = "1/16"
  quantize_pct = 25
  timing_pct = 100
  random_pct = 10
  velocity_pct = 35
  steps = [[0, 10], [38, -12], [0, 0], [38, -8]]
  ```
- `tracks/<track>.toml`: `groove = "inherit" | "none" | "MPC 16 Swing 58"`.
- Commands: `daw groove list`, `daw groove apply <name> [--track <t> | --project] [--push]`, `daw groove commit --track <t> [--push]`, `daw groove extract --track <t> --clip <id> --name <n> [--push]`.

---

## 3. Edge Cases

| Situation | What happens |
| :--- | :--- |
| Beat-1 note at `tick = 0` receives negative `tick_offset` or negative `random` shift | Clamps cleanly at `0` (never underflows `Tick` / `u64`) |
| Track has `groove_mode = Custom(id)` and that `Groove` is later deleted | Compiler falls back cleanly to straight (`None`) with no crash or diagnostic spam |
| Project sets `default_groove_id` while a drum track has `groove_mode = None` | Drum track stays strictly straight; all tracks in `Inherit` mode pick up the project groove |
| Global `groove_amount_bp` dragged to `0` (`0%`) | `timing_shift`, `random_shift`, and `vel_shift` all evaluate to `0` (note: `quantize_bp` pre-quantize still obeys its own knob, matching Ableton Live) |
| Two users edit the same Groove Pool entry's `timing_bp` concurrently | Cell-level LWW-CRDT merges cleanly; all clients recompile deterministically to the same groove |
| `Commit Groove` runs on a clip whose note shifts past `clip.length_ticks` | Transformed note stays within `[0, clip_content_end)` (clamped inside clip window so no note silently disappears on commit) |

---

## 4. Phases

| # | Phase | Result | Done when |
| :-- | :--- | :--- | :--- |
| 1 | `TableId::Groove = 13`, `SongMeta` project groove + `groove_amount_bp`, `Track.groove_mode`, factory groove catalog (`grooves.rs` + `factory_grooves_v1.json`), deterministic compiler transform in `daw-graph`, and `daw-cli` TOML + `daw groove` commands | Project-wide and per-track non-destructive grooves work end-to-end across CRDT, server, engine, and CLI | DST covers `Groove` table; golden hash `grooves` matches native ↔ WASM bit-for-bit; zero audio-thread overhead; `daw pull`/`push` round-trips grooves cleanly |
| 2 | Groove UI: Left Pane `Grooves` browser (click & drag-to-track via PRD 0018), Song Groove Pool editor, Transport Global Groove %, Track/Piano Roll groove selector, Piano Roll ghost preview & 1-click **Commit Groove** | Full Ableton-style groove workflow in the browser | Changing Global Groove % or Pool parameters updates playback live; Piano Roll ghost markers match compiled onset ticks; Commit Groove writes notes in 1 `Cmd+Z` and null-tests identically |
| 3 | **Extract Groove** from MIDI clips and audio clips (via `daw-analysis` onset detector) + optional per-clip `groove_mode` override + MIDI FX (PRD 0019 Arp) groove-pocket sync | Steal the pocket from any drum loop or MIDI take and apply it across tracks or clips | Extracted groove from a swung MIDI or audio loop reproduces the pocket within `<= 2` ticks and passes Playwright E2E |

**Out of scope:** Real-time audio clip warping to a groove template (depends on future Elastic Audio / Warp Markers ADR; today audio tracks can use PRD 0014 slice-quantize + extracted groove offsets).

## 5. Phase 1 as Built

- The steps of a groove are one LWW cell, so two people editing one groove's steps at once keep one version.
- A groove that is deleted or missing plays straight, without a diagnostic. `quantize_bp` applies at any global amount.
- A grooved note start stays inside its clip's window and its length does not change. Notes outside the window are left alone, by the compiler and by a commit.
- The new `SongMeta` and `Track` cells are optional: songs from before grooves have none, load with the defaults and need no migration. Undoing the first write of one writes its default.
- `PROTOCOL_VERSION` is 5. A browser tab with version 4 gets `unsupported_protocol` and stops until it is reloaded. `daw` now sends `X-Daw-Protocol`; one that does not is refused with `unsupported_protocol` when it syncs a song with groove cells, which it could not read, and keeps working on other songs.

## 6. Phase 2 as Built

- `daw_model::grooved_notes` is what `daw groove commit` writes. `daw-wasm/client` exposes it as `groovedNotesJson`, for the marks in the piano roll and for `Commit`. The browser has no groove maths of its own.
- A held slider compiles the song with the new value in place of the stored one (`GroovePreviewDto`), at most once per 50 ms. Nothing is written, or seen by others, until it is let go: one undo step.
- `Track | Song` at the head of the Groove Pool says who gets a groove that is clicked. A drag always goes to the track under it. Like `daw groove apply`, a factory groove whose name is in the pool is not copied again, and keeps the changes made to it.
- When a new graph moves a note that is sounding, the engine keeps the voice if the note still spans the playhead and moved by at most a second. Before, it was cut off. A note whose start jumps over the playhead at that moment can be skipped, or play twice.
- The marks show starts, not velocities. A note being dragged has none until it is dropped, as its groove depends on where it lands.
- A commit of more than 1,024 writes is several batches with one `group_id`: one entry in the history, but one `Cmd+Z` for each batch. A notice tells how many.
- Deleting a groove leaves the tracks that use it as they are. They play straight, show `Deleted groove`, and get it back when the delete is undone.
