# PRD 0012: Automation Lanes, Live Write & Curve Editing

- **Status:** Proposed (v2 — Audited)
- **Date:** 2026-12-29
- **Builds on:** ADR 0001 (`AutomationPoint`, `AutomationTarget`, `AutomationCurve::Linear | Step`), ADR 0002 (5-cell entity completeness & batch caps), ADR 0003 (`CompiledGraph` `MAX_AUTOMATION_LANES = 4_096`, `MAX_AUTOMATION_POINTS = 65_536`), ADR 0008 (Canvas, tokens & `tapers.ts`), ADR 0009 (MIDI instruments & computer keys precedence), PRD 0010 (`Listener`/`viewer` read-only role)

---

## 1. Summary

Automation is already wired through `daw-model`, `daw-crdt`, `daw-graph`, `daw-dsp`, and `daw-cli` TOML—so AI agents can already automate track gain, pan, sends, and plugin/instrument parameters. **In the browser UI, automation is completely invisible and uneditable.**

A human mixing a song—or reviewing a gain ride or synth sweep an AI agent just pushed—must be able to see, draw, edit, and live-record automation directly on the timeline.

### Where we are today

| Today | Why it has to change |
| :--- | :--- |
| `SongState.automation_points` plays back in `daw-dsp`, but nothing draws it in `web/src/ui/` | If an agent adds a gain ride or EQ sweep, the human hears it with zero visual explanation |
| No breakpoint editing in the browser | Humans cannot do basic vocal rides, fade-outs, reverb throws, or filter sweeps |
| Faders, knobs, and `BoolLed` do not visually follow active automation | Mixing feedback feels disconnected from what the engine is doing |
| No live automation write (`Touch` / `Latch`) | Musicians cannot ride a fader or synth cutoff while listening |

---

## 2. Principles

1. **Zero CRDT, WASM, or server changes in Phases 1–2.** Everything builds on ADR 0001's `AutomationPoint` (`TrackGain`, `TrackPan`, `PluginParam`, `RouteGain`, including `Master` gain/pan/FX and `Midi` instrument params) and `Linear | Step`.
2. **Inline overlay first (zero vertical scroll drift).** Phase 1 draws automation inline over existing fixed-height track lanes (`LANE_HEIGHT_PX`: `44/72/120 px`), preserving `laneTop()` / `trackAtY()` and zero-shear DOM/Canvas sync cleanly; stacked `+` sub-lanes arrive in Phase 2 with a shared `RowLayout[]` engine.
3. **Same Canvas, same `rAF`, zero React re-renders.** Automation curves draw in `TimelineCanvas`, and 60 Hz automated control readback evaluates cached per-lane arrays in pure TypeScript (`web/src/state/automation.ts`)—updating `FaderControl`, `ParamReadout`, `PluginGraph`, and `BoolLed` refs imperatively.
4. **Visual curve matches `daw-dsp` exactly.** Because `daw-dsp` interpolates `Linear` segments linearly in **physical parameter space** while the UI Y-axis uses perceptual tapers (`web/src/ui/tapers.ts`), non-linear lanes (`studio_fader`, `log`, `quadratic`) render piecewise-sampled polylines so the drawn line matches the exact heard value at every pixel.
5. **Respect ADR 0008 tokens & copy discipline.** Automation dots and curves use the **track accent** (`mixRgb24(track.color_rgb, COLORS.surface.inkBright, 0.25)` with `>= 0.25` luminance floor)—never `--sem-agent`—and strictly the 7 legal `ALPHAS` (`--alpha-22` area tint, `--alpha-38` dimmed clips & dashed baseline, `--alpha-92` active curve & handles).

---

## 3. Interaction Model

### 3.1 Automation View (`A`), Lane Picker & Track Header Fit (Phase 1)

- **Global Automation toggle:** Compact `20×20 px` **`A`** button (`data-tip="Automation (A)"`) in the track header spacer (or transport bar) and bare `A` hotkey (`!meta && !ctrl && !alt && !shift`, `!e.repeat`, enabled for both `editor` and `viewer`).
  - **ADR 0009 precedence:** When `keysEnabled === true` (`Shift+K`) on an instrument track, `PIANO_KEYS.KeyA` (C / Kick) takes precedence over `A` (matching `S`, `L`, `K` in ADR 0009 §2.4).
- **Per-track header (fits strictly inside `72 px` 2-row default & `44 px` compact!):**
  - When Automation View is OFF: any fader, pan, send, or plugin knob with `>= 1` active `AutomationPoint` shows a subtle `4 px` track-accent dot.
  - When Automation View is ON:
    - `72 px` Row 1: Name + `M/S/R/I` (unchanged). Row 2 replaces the static fader with `[Gain ▾]` parameter picker + live formatted value readout (`formatDb` / `formatPan` / `formatParamValue` from `web/src/ui/meters.ts`).
    - `44 px` compact: compact `[Gain ▾]` pill right of Name.
    - Parameter picker lists **active lanes first** (`Gain`, `Pan`, `EQ4: Mid Gain`, `Send → Reverb`, `Synth: Cutoff`), followed by all remaining targets on that track (`Master` omits Sends).
    - Clips in the lane dim to `--alpha-38` and pointer input targets the active automation curve.

```text
┌────────────────────┬──────────────────────────────────────────────────────┐
│ 3px │ Vocal  M S R │          ●───────────●                               │
│     │ [Gain ▾] -4dB│        ╱               ╲                             │
│     │              │ ●─────●                 ●──────────────────────────  │
└────────────────────┴──────────────────────────────────────────────────────┘
```

### 3.2 Breakpoint Editing (Phase 1)

- **Selection mutual exclusion (ADR 0009 §2.6):** Selecting automation points clears `selectedClipIds` and `selectedNoteIds` (and vice versa), so `Delete` / `Backspace` is always unambiguous.
- **Exact invariants on every edit:**
  - Clamp `tick` to integer `[0, MAX_SONG_TICKS]` and `value` via `Math.fround(clamp(v, min, max))` (`-0.0 -> 0.0`).
  - Both renderer and evaluator apply `daw-graph`'s exact same-tick dedup (highest `EntityId` wins). Dropping/moving a point onto an occupied tick tombstones (`deleted = true`) the overwritten active point(s) at that tick in the same `ChangeBatch`.
  - For `ParamUnit::Bool` (`eq4.hpf_enabled`) and stepped params (`step !== null`, e.g., `synth.engine`), Y-drags quantize to legal steps (`{0, 1}` / `min + k * step`) and default to `AutomationCurve::Step`.

| Gesture | Action |
| :--- | :--- |
| Click on curve (or dashed static baseline) | Insert `AutomationPoint` at snapped tick (raw tick with `Cmd/Ctrl` or Snap Off); first click on an empty lane also anchors the static value cleanly |
| Drag point | Move `(tick, value)` using `tapers.ts` (`Shift` for 10× vertical precision via `stepDragNorm`); live value tooltip |
| Drag segment between two points | Shift both endpoints vertically together (one atomic `ChangeBatch`) |
| Double-click point | Tombstone point (`deleted = true`) |
| Right-click point / segment | `Linear` / `Step` curve toggle, `Delete` |
| Marquee drag + `Delete` | Multi-point select, drag, or tombstone in one atomic `ChangeBatch` |

### 3.3 60 Hz Automated Control Readback (Phase 1)

- Pure-TS `web/src/state/automation.ts` builds cached per-lane sorted arrays on every `SongState` change and evaluates `evalAutomationAt(lane, sample)` inside `TimelineCanvas`'s existing `rAF` loop (both while playing **and** when stopped/seeking, matching `daw-dsp/src/engine.rs:1172`!).
- Dispatches directly to existing `previewTargetListeners` (`FaderControl`, `ParamReadout`, `PluginGraph`) **plus** an imperative ref subscription on `BoolLed`, yielding whenever a target has an active local drag, active `Latch` override, or active remote `LivePreview`.

### 3.4 Live Automation Write (`Read` / `Touch` / `Latch`) & Stacked Sub-Lanes (Phase 2)

Per-track local session mode (NOT CRDT-replicated):

| Mode | Behavior |
| :--- | :--- |
| **Read** (default) | Plays existing automation. On a target that already has active automation, dragging previews live and returns cleanly on release without mutating the unused static CRDT field. |
| **Touch** | During playback, holding a fader/knob writes live via `CommandParamSAB` + `heardSampleAt(e.timeStamp)`; on release, writes a punch-in anchor (pre-pass value just before `start_tick`), RDP-thinned points, and a `100 ms` punch-out return ramp back to the underlying curve. |
| **Latch** | Like `Touch`, but keeps the override pinned after `pointerup` (re-pushing across remote graph swaps and refreshing remote `LivePreview` before `REMOTE_PREVIEW_MS = 2_000` expires) until Stop, Seek, or `loopEnd` wrap. |

- **Exact 5-cell CRDT write budget (`TableId::Automation = 6` has 5 required cells/point!):**
  - One `ChangeBatch` (`MAX_WRITES_PER_BATCH = 1_024`) holds `tombstones + 5 * new_points <= 1_024` (**max `204` new points**).
  - Ramer–Douglas–Peucker thinning runs in **perceptual normalized `(tick, taper.valueToU(value))` space** (not raw Hz/dB!) and escalates epsilon automatically until the entire gesture fits in **1 atomic `ChangeBatch`** (falling back to entity-aligned `commitChunked` only if tombstoned existing points alone exceed `1_000`).
- Phase 2 also adds: stacked `+` sub-lanes (via a shared `RowLayout[]` table for DOM + Canvas), `Cmd+C`/`Cmd+V` automation range copy/paste, and `InlineRename`-style exact numeric entry (`"Set value…"`).

---

## 4. Edge Cases

| Situation | What happens |
| :--- | :--- |
| Track or plugin deleted while its lane is open | Lane switches cleanly back to `Gain` (or closes); points stay inert per ADR 0001 and reappear on undo |
| Song hits `MAX_AUTOMATION_LANES = 4_096` or `MAX_AUTOMATION_POINTS = 65_536` | Surface existing `CompileDiagnostic::LimitExceeded("automation_lanes" | "automation_points")` in Health pill |
| Loop wrap during `Touch` / `Latch` | Finalizes and commits the pass cleanly at `loopEnd` before starting a fresh pass at `loopStart` |
| `Listener` / `viewer` role | Can press `A` and switch the local lane picker read-only; all writes, context edits, and `Touch`/`Latch` disabled |

---

## 5. How It Fits the System

- **Phases 1–2:** Zero Rust schema, wire, DO, or WASM changes (`web/src/state/writes.ts` adds `newAutomationPointWrites()`, and `daw-cli`'s `automation/<track>.toml` already round-trips all 4 targets + `linear | step`).
- **Curve shapes (built, engine and data):** `AutomationCurve` has `Exponential`, `Logarithmic` and `Smooth` next to `Linear` and `Step`. They are fixed cubic shapes, `AutomationCurve::shape`, with only `+ - *`, so Rust, WASM and TypeScript agree to the bit, and no new field is needed. Tempo events have the same `curve` (field 3, optional, `Step` if absent); `TempoMap` divides a ramp into constant segments of at least 120 ticks, at most 256 per ramp and `MAX_TEMPO_SEGMENTS = 4_096` per song. The tempo lane offers the shapes on a right click; the automation lanes should use the same list (`web/src/state/curves.ts`).
- **Phase 3 (Curved Segment Tension), if fixed shapes are not enough:** Because `AutomationField.Curve` is a `CellValue::EnumTag(u8)`, adding curved tension requires a new `AutomationField.Tension` (`FiniteF32` in `[-1.0, 1.0]`, deterministic polynomial without `powf` NaN hazards), coordinated with a `PROTOCOL_VERSION` + `daw-graph` `FORMAT_VERSION` bump and `daw-cli` TOML field.

---

## 6. Phases

| # | Phase | Result | Done when |
| :-- | :--- | :--- | :--- |
| 1 | `A` inline overlay, parameter picker (`Gain`/`Pan`/FX/Sends), track-accent dots, taper-accurate Canvas curves, breakpoint/segment/marquee editing, pure-TS 60 Hz readback (`FaderControl` + `BoolLed`) | Humans see and edit every human and agent automation curve | Agent pushes an EQ sweep via `daw push` -> human sees the exact curve live, edits a point, and `daw pull` round-trips with 0 diff writes |
| 2 | Live `Touch` & `Latch` write with perceptual-space RDP thinning (<= 1 batch), stacked `+` sub-lanes (`RowLayout[]`), automation copy/paste, inline exact value | Ride faders & synth knobs live during playback | 8-bar `Touch` ride commits `<= 80` points in 1 undoable batch with punch-in/out anchors and plays back identically |
| 3 | "Move automation with clips" toggle + `AutomationField.Tension` deterministic curves | Full desktop-DAW mixing ergonomics | Curve math matches bit-for-bit across native `daw-dsp` and `daw-worklet` |

**Out of scope:** Per-clip MIDI CC / Pitch Bend lanes (follow-up to ADR 0009), modulation LFOs.
