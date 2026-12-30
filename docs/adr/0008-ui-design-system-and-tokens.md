# ADR 0008: UI Design System, Spatial Layout, Tokens & Copy Discipline

- **Status:** Accepted (v2 — Final Audit Complete)
- **Date:** 2026-12-29
- **Owned Paths (Chunk 7b):** `web/src/ui/tokens.ts` (sole canonical source of truth), `web/src/ui/tokens.css`, `web/src/ui/**`

---

## 1. Context & Problem

Most browser DAWs fail visually for one of two reasons: either they copy SaaS web-app aesthetics (oversized padding, verbose onboarding sentences, low information density), or they improvise ad-hoc colors, opacities, and pixel dimensions across DOM and Canvas until the interface feels incoherent and fatiguing.

Musicians coming from **Logic Pro** and **Ableton Live** expect a **precision dark-studio instrument**:
1. **Immediate spatial familiarity** (top transport LCD, aligned left track headers, zoomable timeline canvas, bottom dockable Mixer / horizontal Device Chain, right collapsible Activity/Audio drawer).
2. **High information density without visual noise** (11–13 px typography, `4 px` spatial grid, `tabular-nums` readouts, crisp `1 px` hairlines).
3. **Zero unnecessary copy** — controls communicate through universal DAW glyphs, physical unit readouts, and color/shape states rather than prose paragraphs.
4. **One canonical token source of truth** (`web/src/ui/tokens.ts`) driving both CSS custom properties and Canvas 2D draw calls with mechanical parity enforcement.

---

## 2. Decisions

### 2.1 Copy Discipline ("Instrument, Not a Website")

Every component in `web/src/ui/**` MUST obey these hard copy rules:

1. **Zero explanatory prose in persistent chrome.** Never render helper sentences, welcome copy, or instructional subtitles (`"Drag clips here"`, `"Click Record to start overdubbing"`, `"Adjust EQ bands below"`).
2. **Universal DAW micro-abbreviations & icons only:**
   - Track toggles: **`M`** (Mute), **`S`** (Solo), **`R`** (Record Arm), **`I`** (Input Monitor).
   - Transport buttons: pure vector glyphs (`|<`, `■`, `▶`, `●`, Loop arrows, Metronome icon joined with a menu for its volume and the count-in) — **zero text labels**, except `Auto` and `Keys`.
   - Inline numeric readouts carry physical units directly:
     - `Db`: `-3.5 dB` (`<= -96.0 dB` displays `-∞ dB`)
     - `Hz`: `100 Hz` (`>= 1000 Hz` displays `1.20 kHz`)
     - `Ms`: `14.2 ms`
     - `Percent`: `35%`
     - `Ratio`: `4.0:1`
     - `Linear`: `1.00`
     - `Pan`: `L35` / `C` / `R20`
   - Compact status/control pills: `LL` (Low-Latency Record Mode), `Snap: 1/16` (`Off | 1 bar | 1/4 | 1/8 | 1/16`), `Ch1` (`mono_ch0`) / `Ch2` (`mono_ch1`) / `St` (`stereo`), `Mst`, `View` (when `role === "viewer"`), `N/A` (when `quantumUsMax === -1` in Safari).
3. **Tooltips carry full names + hotkeys** (on `400 ms` hover, never cluttering idle layout): e.g., `Record (R)`, `Record Arm (Shift+R)`, `Low-Latency Record Mode`, `Revert batch`.
4. **Permitted short copy (strictly `<= 8 words`):**
   - Blocking / safety / fault states ONLY:
     - `Cross-origin isolation required — reload` (5 words)
     - `Device ${rateKhz} kHz — switch to 48 kHz` (7 words)
     - `Use headphones to avoid feedback` (5 words; inline non-modal badge when `I` enabled)
     - `Capture overrun — samples dropped` (4 words)
     - `Loopback SNR too low — check input` (6 words)
   - Empty states render a single compact action button (`+ Track`, `+ Plugin`, `+ Token`) — zero prose or illustrations.

---

### 2.2 Spatial Architecture & Fixed Geometry (`100vw × 100vh`, Zero Page Scroll)

The viewport is locked to `100vw × 100vh; overflow: hidden` on a strict **`4 px` grid**:

```text
┌────────────────────────────────────────────────────────────────────────────────────────┐
│ TOP TRANSPORT BAR (44 px fixed; [Title] has min-width: 0; text-overflow: ellipsis)     │
│ [Title][↩ ↪] │ [|< ■ ▶ ● Auto] 5.1.000 120.00 4/4 [▲▾][⟳][C3▾][1/16▾] │ [LL][Peers][● 1.2 ms][▁ ▕ ⇪ …]
├────────────────────┬────────────────────────────────────────────────────┬──────────────┤
│ HEADER BAR (24 px) │ TIME RULER (24 px; top 8 px loop brace)            │ RIGHT DRAWER │
│ [+ Track] [S M L]  │   1        2        3        4        5            │ (0 | 280 px) │
├────────────────────┼────────────────────────────────────────────────────┤              │
│ TRACK HEADERS      │ TIMELINE CANVAS (Canvas 2D, flex: 1, DPR-scaled)   │ [Activity]   │
│ (240 px, 200–320)  │                                                    │  • History   │
│ ┌────────────────┐ │ ┌────────────────────────────────────────────────┐ │  • Tokens*   │
│ │3px│Drums  MSRI▌│ │ │ Track 1 Lane (72 px) — Clips + Waveforms       │ │              │
│ │   │━━● -3dB C  │ │ │ Track 2 Lane (72 px) — Live Red Take / CountIn │ │ [Audio ⚙]    │
│ ├────────────────┤ │ │ ...                                            │ │  • Devices   │
│ │3px│Guitar MSRI▌│ │ │                                                │ │  • Ch1/2/St  │
│ └────────────────┘ │ └────────────────────────────────────────────────┘ │  • Calibrate │
│                    │                                                    │  • Auto-mute │
├────────────────────┴────────────────────────────────────────────────────┴──────────────┤
│ BOTTOM DOCK (0 px collapsed | 276 px open — [Mixer | Effects | Notes / Clip])        │
│ • Effects: Horizontal Device Chain (208 px cards, graphs wider; 228 px tall)           │
│ • Mixer: 112 px channel strips (2×2 M/S + R/I, >= 100 px fader; Master pinned R)       │
└────────────────────────────────────────────────────────────────────────────────────────┘
```
*(`Tokens` tab hidden when `role === "viewer"`.)*

#### Frozen Layout Dimensions & Pixel-Sync Rules
| Region / Control | Dimension | Notes |
| :--- | :--- | :--- |
| Top Transport Bar | `44 px` height | Single row of `28 px` controls: how to play in the middle, what is on screen at the right. One toggle per panel; the tabs are in the panels. `…` holds what is seldom changed (low latency, cursors, audio setup). A mode that changes the sound, such as `LL`, still shows in the bar while it is on. `[Title]` truncates with ellipsis (`min-width: 0`) so bar never wraps at `1024 px`. |
| Top-Left Header Spacer | `24 px` height | Matches Time Ruler height (`24 px`) pixel-for-pixel; houses the `Add track` menu, the automation toggle and the track height menu (`44/72/120 px`). |
| Track Header Column | `240 px` default (`200–320 px` resizable) | Left `3 px` track-color strip; synchronized vertical `scrollTop` read inside single `rAF` loop (zero frame shear). |
| Track Lane Height | `72 px` default (`44 px` compact / `120 px` expanded) | `44 px` = 1 row (Name + `M/S/R/I` + mini meter); `72 px` = 2 rows (Row 1: Name + `M/S/R/I`; Row 2: Fader + dB + Pan + `Ch1` badge if `R`-armed); `120 px` adds Output Bus & Sends. |
| Take Lane *(PRD 0014)* | `40 px` height | Under its track, one per take, while the take lanes are open. Header: `3 px` track-color strip + number + name. Canvas: heard parts tinted, the rest at `38%`. |
| Time Ruler | `24 px` height | Top `8 px` draggable loop brace; bottom `16 px` bar numbers & beat ticks. Canvas scales by `devicePixelRatio` with `0.5 px` hairline snapping. |
| Clip Header Bar | `16 px` height | Clip name on the clip's one flat tint; remainder draws min/max waveform. |
| Bottom Dock (`Mixer` / `Effects` / `Notes`, or `Clip` for audio) | `276 px` height, `352 px` for Notes (collapsible to `0 px`) | `40 px` tab row + content (`228 px` device cards, `>= 100 px` mixer fader throw). |
| Mixer Channel Strip | `112 px` width, `8 px` apart | From the top: `Sends` with their count, output bus by its full name; round-capped vertical fader (`>= 100 px`), dual `5 px` L/R peak meters with `-18`/`-6`/`0` dB ticks + `4 px` clip LED cap, `28 px` pan knob over its value, `2×2` `M/S` + `R/I` (`20×20 px`); track color, name and level. The sends open above the strips. `Master` pinned right. |
| Notes | keys `56 px` wide, velocity lane `54 px` | Quantize, strength and transpose at the left, together with the keys as wide as the track headers. The softer a note, the duller its color; selected notes are `--ink-1` and show their pitch. The keyboard is the one light surface (`PIANO_KEYS`). |
| Device Chain Plugin Card | `208 px` width (bespoke built-in editors: as wide as their controls) × `228 px` height | Built-in effects & instruments render bespoke dark-studio vector graphs, 60 Hz rotary knobs (`KnobControl`), scopes, and playable pads using DSP formulas. Header: power, name, preset, `…`. Others: 2-column compact parameter grid. See §2.3.G. |
| Left Preset Browser *(PRD 0016)* | `220 px` width (collapsible to `0 px`) | Optional Ableton-style left pane (`Cmd/Ctrl+Opt+B`) housing searchable factory presets, user presets (PRD 0010 §5.7), and sample packs; pushes Track Headers + Timeline cleanly without overlap. |
| Right Drawer (`Activity` / `Audio` / `Export`) | `280 px` width (collapsible to `0 px`) | Keeping `Audio Setup & Calibration` in the Right Drawer (reconciling ADR 0007 §2.3.1) leaves the live pre-record meter visible during calibration. All tabs use the titled sections and rows of `PanelSection`: label left, `176 px` control right, small note under it. Audio: input and output pickers, channel, level, sample rate, latency with its `±` nudge and `Calibrate`, and `Auto-mute overlapped clips` (default ON). |
| Track Header Toggle (`M`, `S`, record arm, input monitor) | `20 × 20 px` (`1 px` gap) | Quiet until on. `Master` hides Delete, `S`, `R`, `I`, `Ch`, Output Bus; `Bus` hides `R`, `I`, `Ch`; `viewer` disables all mutating controls & drags. |
| Track Header Rows | name + toggles; volume, value, pan, automation mode | Pan has no text: its value floats over the knob on hover, focus and drag, and `Set value…` in its menu types one. The mode is joined with the arrow of the lanes, and moves up to the first row at `44 px`. |
| Mini Track Meter (Header) | `3 px` × 2 channels (`1 px` gap) | Right-aligned inside track header; driven by shared 60 Hz `rAF` loop. |

**Transport LCD & Count-In Formatting:**
- Displays `B.b.ttt` without zeros in front (`PPQ = 960`, ticks `000..959`, bars/beats adaptive to `SongMeta.time_sig_num / time_sig_den`).
- During Count-In (`captureState === 1`, `transportSample < 0`), displays negative bar countdown (`-1.1.000`) plus a clean centered Canvas beat overlay (`1 — 2 — 3 — 4`).

---

### 2.3 Design Tokens: Surface Elevation, WCAG-Verified Semantics, Opacities & Typography

**Single Source of Truth:** `web/src/ui/tokens.ts` is the sole canonical definition. `tokens.css` custom properties MUST match `tokens.ts` bit-for-bit (enforced by a mandatory Chunk 7b Vitest parity test, or injected at boot via `applyTokensToRoot()`).

#### A. Surfaces, Edges & Text (BEN-94)

Name a color by what it does. Panels are told apart by tone first and by lines second.

| Token | Hex | Role | Old name |
| :--- | :--- | :--- | :--- |
| `--surface-canvas` | `#0C0D0F` | Timeline void, wells, text on a colored or light fill | `--bg-0`, `--ink-on-accent` |
| `--surface-lane` | `#101114` | Timeline lanes, mixer wells | `--bg-1` |
| `--surface-panel` | `#141518` | Top bar, track headers, dock, drawer | `--bg-2` |
| `--surface-control` | `#1D1F23` | A control at rest, a device card | `--bg-3` |
| `--surface-hover` | `#26282D` | Hover, the chosen segment, the row that the keys are on | `--bg-4` |
| `--surface-popover` | `#1F2126` | Popovers, lists and menus | |
| `--edge-line` | `#24262B` | Lines between parts of a panel | `--border-hairline`, `--border-subtle` |
| `--edge-strong` | `#33363D` | Around what floats, the empty part of a slider, a pressed control | `--border-strong` |
| `--ink-1` / `--ink-2` / `--ink-3` | `#EEEFF1` / `#A3A7B0` / `#858A94` | Values and names / labels / shortcuts and ruler. All reach `4.5:1` on every surface up to the popover | `--text-primary`, `--ink-bright` / `--text-secondary` / `--text-muted` |
| `--ink-disabled` | `#5B5F68` | Disabled text only | |

The old names are aliases and go away with the screens that still use them.

#### B. One Job per Color

| Token | Hex | Exclusive meaning | Old name |
| :--- | :--- | :--- | :--- |
| `--role-select` | `#6D9BFF` | Selection, focus, the check on the current choice | `--sem-mute` |
| `--role-record` | `#F2555A` | Record, `R` armed, live recording, meter clip, errors | `--sem-record` |
| `--role-solo` | `#F0B429` | `S`, loop brace, meter caution, warnings | `--sem-solo` |
| `--role-signal` | `#3ECF8E` | Signal in range, `Synced`, a passed calibration | `--sem-healthy` |
| `--role-agent` | `#B18CFF` | AI agent peers and their activity | `--sem-agent` |

`--sem-monitor` (`#F97316`: input monitor, `LL`) keeps its color and has no role yet. The playhead is `--ink-1`.
Text on a colored fill is `--surface-canvas`.

#### C. Strict Opacity Scale (Exactly 7 Legal Alpha Tokens — Zero Ad-Hoc `rgba()`!)
Numeric base tokens (`--alpha-06`..`--alpha-92`) with semantic aliases; every CSS & Canvas alpha MUST reference one of these 7 values (using `rgb24WithAlpha(rgb, alpha)` in `tokens.ts` for runtime `Track.color_rgb`):

| Base Token | Semantic Alias | Value | Use |
| :--- | :--- | ---: | :--- |
| `--alpha-06` | `--alpha-hairline` | `0.06` | Sub-beat gridlines, alternate lane zebra tint |
| `--alpha-10` | `--alpha-border` | `0.10` | Panel 1 px dividers, beat gridlines, inactive meter ticks |
| `--alpha-18` | `--alpha-border-strong` | `0.18` | Bar gridlines, control borders, unhydrated clip hatch |
| `--alpha-22` | `--alpha-tint` | `0.22` | Clip body fill, marquee selection fill, live recording fill |
| `--alpha-38` | `--alpha-muted` | `0.38` | Fade-out shade overlay, disabled/muted/solo-dimmed alpha |
| `--alpha-64` | `--alpha-secondary` | `0.64` | Secondary icons, unit suffixes, remote peer playheads & dashed recording border |
| `--alpha-92` | `--alpha-primary` | `0.92` | Primary text (`rgba(244, 244, 246, 0.92)`), clip waveform strokes |

#### D. Curated 12-Color Studio Track Palette (Default Cycle; Master Seeded to `0x7B8794`)
```text
01 Crimson   #D94F5C    05 Emerald   #2EA86F    09 Indigo    #6366F1
02 Tangerine #E07A3C    06 Teal      #22A6A8    10 Violet    #8B5CF6
03 Amber     #D9A438    07 Cerulean  #3B82F6    11 Orchid    #C054B8
04 Lime      #7CB342    08 Cobalt    #4F6EF7    12 Slate     #7B8794  (Master seed default)
```

#### E. Spacing, Radii, Typography & Accessibility
- **Spacing (`4 px` base):** `--sp-0-5: 2px`, `--sp-1: 4px`, `--sp-1-5: 6px`, `--sp-2: 8px`, `--sp-3: 12px`, `--sp-4: 16px`, `--sp-5: 20px`. Use `--sp-hairline` for one-pixel adjustments. The token tests reject literal lengths for padding, corner radii and shared control heights, including hover and focus rules.
- **Control heights:** `20 px` in a track or device, `24 px` in a panel, `28 px` in the top bar, with radii of `5`, `6` and `7 px`. Nothing in between. Popovers and cards: `10 px`. (`--rad-xs`, `--rad-sm` and `--rad-md` are from before.)
- **Typography:** Inter for everything, also for numbers, which add `font-variant-numeric: tabular-nums`. The site serves the font itself; it never asks a font service. `--font-mono` is an alias of `--font-sans`; `--font-code` is for tokens and invites.
  - `--type-position: 17 px`, `--type-title: 13 px`, `--type-label: 12 px`, `--type-caption: 11 px`. (`--text-xs` and `--text-lcd` are from before.)
- **Accessibility:** All interactive elements show a `2 px` ring of `--role-select` on `:focus-visible`; custom faders/knobs expose `role="slider"`, `aria-valuemin`, `aria-valuemax`, `aria-valuenow`, `aria-valuetext`.

#### F. Shared Controls (`web/src/ui/controls/`)

1. No native `<select>` or `<input type="range">`. Use `Select`, `Slider`, `FaderControl` for a shared parameter, and `PanKnob` for every pan.
2. One set of states: rest, hover, pressed, focus, on, disabled. **On is a light fill** (or the color with that meaning), never a blue outline: blue outlines are focus. The toggles that show or hide a panel get a quiet fill instead, since they do not change the song.
3. Things that are used together share one shape: `ButtonGroup`, `SplitButton` (a button and its settings), `SegmentedControl` (one of a few).
4. The gestures of all sliders are in `useDragValue`: drag, `Shift` for fine, arrows, Page Up/Down, Home/End, double-click to reset. A drag reads the layout once, on the press, and renders nothing through React.
5. A list closes on a choice, `Escape`, a press elsewhere or a scroll, and its keys never reach the app's shortcuts.

#### G. Device Cards

1. A card is flat: `--surface-control`, no border and no boxes inside. Its header has power, name, preset and a `…` menu, which holds what is used less (save a preset, bypass, remove) and is the same as the right-click menu. No category tags.
2. One knob size, `36 px`. An instrument is split in titled parts, told apart by space; under a switch or graph its knobs share equal columns, so that a value that gets wider moves nothing.
3. The knobs of an effect are in rows from the top, with labels in full words. A group gets a title only where its labels need one (Sidechain).
4. Curves and nodes are `--role-select`, whatever the color of the track. The track color marks automated controls.
5. The tile after the last card adds a device.
6. The preset control names the loaded preset, with "edited" once a value differs from it. The song stores no preset names: each browser remembers what was loaded, and recognizes the rest by its values (`loadedPresets.ts`). Automation is no edit.

---

### 2.4 Exact Meter, Waveform & Taper Math (First Principles)

#### 1. Peak Meter Scale & Ballistics (`linearPeakToMeterNorm`)
- Convert fixed-point peak `p = peakFixed / 1_000_000`:
  - If `!Number.isFinite(p) || p <= 0`, `instDb = -Infinity` and meter height = `0.0`.
  - Otherwise `instDb = clamp(20 * Math.log10(p), -60.0, 6.0)`.
- **Closed-form piecewise mapping `dbToMeterNorm(db)`** (expanded resolution in `-18..0 dBFS`):
  - `db <= -60` → `0.00`
  - `[-60, -36]` → `[0.00, 0.15]`
  - `[-36, -18]` → `[0.15, 0.35]`
  - `[-18,   0]` → `[0.35, 0.85]`
  - `[  0,  +6]` → `[0.85, 1.00]`
- **dB-space ballistics** (`dt = Math.min(rawDtSec, 0.1)` so backgrounded tabs never glitch):
  - Bar level: `displayDb = Math.max(instDb, prevDisplayDb - 24.0 * dt)`.
  - Peak-hold hairline: holds `1.5 s`, then decays at `24.0 dB/s`.
  - **Clip latch:** Triggered strictly on integer **`peakFixed >= 1_000_000`** (`>= 0.0 dBFS`), lighting the detached `4 px` top clip LED cap (click to clear). Scale marks drawn at `-18`, `-6`, `0` dB for colorblind readability.

#### 2. Clip Waveform, Fade & Special Canvas States
- **Clip body:** `trackColor` @ `--alpha-22`, `1 px` short of its end so that clips in a row stay apart. A border only when selected.
- **Clip header (`16 px`):** the name in `mix(trackColor, --ink-1, 0.4)` on the same tint, at `4.5:1` or more for every track color.
- **Waveform:** Drawn from `peaks_hash` bins (`256` samples/bin) using `mix(trackColor, #F4F4F6, 0.25)` (with minimum luminance floor `>= 0.25` so `0x000000` tracks remain visible) @ `--alpha-92`.
- **Fade curves:** `6×6 px` draggable top-left/top-right handles over clamped effective `fade_in_samples` / `fade_out_samples` (ADR 0001 §2.5.B.3); draw quarter-sine `sin(t * PI/2)` / `cos(t * PI/2)` (`t in [0, 1]`) with a shaded polygon **above** the curve in `--bg-0` @ `--alpha-38`.
- **Muted / Solo-dimmed:** `Clip.mute == true` renders at `ctx.globalAlpha = 0.38` (`--alpha-38`); solo-muted tracks dim lanes & mixer strips at `--alpha-38` while keeping `M`/`S` toggles at full opacity so users can click them cleanly.
- **Unhydrated audio clips (`onAssetHydrationChange`):** Diagonal `45°` hatch overlay in `--ink-bright` @ `--alpha-18` over the clip body so downloading assets are visually distinct from silent clips.
- **Remote peer live recording (`Presence.recording_range`):** Dashed `1 px` `--sem-record` @ `--alpha-64` border + `--sem-record` @ `--alpha-22` fill.
- **Plugin diagnostic states (`DspPoolExhausted` / `UnavailablePlugin`):** Device Chain card renders `1 px` `--sem-solo` border + compact `!` badge (tooltip shows diagnostic reason).

#### 3. Exact Forward & Inverse Slider/Knob Taper Laws (`u in [0, 1]`)
Every control exports both `uToValue(u)` and exact inverse `valueToU(v)` in `web/src/ui/tapers.ts`:
- **Studio Faders (`Track.gain_db`, `Route.gain_db` `-96..+12 dB`; `0 dB` at 75% travel):**
  - `[0.00, 0.20] ↔ [-96, -36]`, `[0.20, 0.75] ↔ [-36, 0]`, `[0.75, 1.00] ↔ [0, +12]`. (`Clip.gain_db` `-96..+24 dB` maps `[0.75, 1.00] ↔ [0, +24]`.)
- **Logarithmic (`Hz`, `Ms` with `min > 0`, `Ratio`, and `Linear` with `min > 0 && max / min >= 10` — covers `eq4.mid_q` `0.3..10.0`):**
  - `v = min * (max / min)^u`, inverse `u = Math.log(v / min) / Math.log(max / min)`.
- **Quadratic (`Ms` with `min == 0`, e.g., `reverb.pre_delay_ms`):**
  - `v = max * u^2`, inverse `u = Math.sqrt(v / max)`.
- **Linear (remaining `Db`, `Percent`, `Linear`):**
  - `v = min + (max - min) * u`, inverse `u = (v - min) / (max - min)`.
- **`Bool`:** Evaluates `v >= 0.5` (`0.0` / `1.0`, matching ADR 0004 §2.2), rendered as a `20×20 px` toggle LED.
- **Drag & Reset:** `Shift+Drag` accumulates incremental pointer deltas `u += deltaPx / (rangePx * (shift ? 10 : 1))` (zero jump when toggling `Shift` mid-drag). Double-click resets to `ParamDescriptor.default`, `0.0 dB` (Track/Clip/Route gain), or `0.0` (`C` pan).

---

### 2.5 Keyboard-First DAW Shortcuts (Logic / Ableton Muscle Memory)

**Global guard rules:**
- Ignore all shortcuts when focus is in `input | textarea | select | [contenteditable="true"]`. Sliders and checkboxes take no text, so only their own keys (arrows, `Space`) are left to them.
- Ignore `Space` and `Enter` when focus is on `button | a | [role="button"]` (prevents double-firing transport + focused button).
- Bare-key shortcuts MUST require `!e.metaKey && !e.ctrlKey && !e.altKey` (never intercepting `Cmd+R`, `Cmd+S`, `Cmd+L`, `Cmd+1`).
- All mutating shortcuts are suppressed when `role === "viewer"`; `R` is suppressed when `sampleRateHz !== 48_000`.

| Shortcut | Action |
| :--- | :--- |
| `Space` | Play / Stop (stops recording cleanly if recording) |
| `R` | Record / Stop Recording (`editor` + `48 kHz` only) |
| `Shift+R` | Toggle Record Arm on selected `Audio` or instrument track (`editor` only) |
| `Enter` / `0` | Return Playhead to Bar 1 Beat 1 (or Loop Start) |
| `L` | Toggle Loop |
| `K` | Toggle Metronome |
| `M` / `S` | Toggle Mute / Solo on selected track (`editor` only; `S` ignored on `Master`) |
| `Shift+M` | Add arrangement marker at playhead (`editor` only) |
| `Cmd/Ctrl+Z` / `Cmd/Ctrl+Shift+Z` / `Ctrl+Y` | Local Selective Undo / Redo (`editor` only) |
| `Cmd/Ctrl+E` | Split selected clip at playhead (`editor` only) |
| `T` | Next take of the selected clip (`editor` only) |
| `Delete` / `Backspace` | Tombstone the selected notes, else the selected clip(s) (`editor` only) |
| `Shift+K` | Toggle the computer keyboard as an instrument; while on, `A W S E D F T G Y H U J K O L P` play, `Z X` change octave and `C V` velocity |
| `Cmd/Ctrl+M` | Toggle MIDI Map Mode (`editor` only; `Backspace`/`Delete` clears selected mapping, `Escape` exits) |
| `Q` | Quantize the selected notes, else the selected clips (`editor` only) |
| `B` | Draw mode for notes and automation — tap to toggle, hold to draw (`editor` only) |
| Arrows | Selected notes: up/down a semitone (`Shift`: an octave), left/right one grid step (`editor` only) |
| `Cmd/Ctrl+A` | Select all notes, when the `Notes` tab is open |
| `Cmd/Ctrl+Wheel` or `=` / `+` / `-` | Horizontal timeline zoom anchored at playhead/cursor |
| `1` / `2` / `3` | Toggle Bottom Dock: `Mixer` / `FX Device Chain` / `Notes` or, for audio, `Clip` (taller, `340 px`) |
| `Cmd/Ctrl+Opt+B` | Toggle the preset browser, also from its search field. In it: `↑` `↓` step and swap the sound in focus, `Enter` loads, `←` `→` fold, `F2` renames a user preset |
| `Shift+Drag` / `Double-Click` | `10×` incremental fine drag / Reset fader or knob to default |
| `Cmd/Ctrl+Drag` | Bypass snap grid on any timeline or piano roll drag (can be toggled mid-drag; combine with `Opt/Alt` to copy off-grid) |

### 2.6 Direct Editing (added after first user testing)

- **Names** (song, track, clip) are edited in place: click a song or track name, double-click a clip's header. `Enter` or leaving the field keeps the text, `Escape` drops it.
- **Context menus** replace the browser's everywhere except on text fields. They repeat what is on screen and show its shortcut; nothing is available *only* there, apart from track color, clip duplicate and "loop here".
- **Loop bar:** a click toggles the loop, a drag on it moves or resizes it, a drag beside it draws a new range and turns the loop on. When the tempo changes, the loop stays on its bars.
- **Tempo and time signature** are popovers on the LCD readouts. The tempo picker edits the tempo at the start of the song; audio clips keep their position in time.
- **Takes** are derived, not stored: clips on one track that share at least half of the shorter one. The clip header shows `2/3▾`; picking a take unmutes it and mutes the others in one `ChangeBatch`. Splitting a clip splits its takes too, so each part can use a different take. Muted takes are drawn underneath and move with the audible one.

---

## 3. Enforcement & Verification (Chunk 7b)

- **`web/src/ui/tokens.ts`** is the single canonical token source; Vitest parity test enforces `tokens.css` matches `tokens.ts` bit-for-bit.
- **Static token lint test** verifies zero hardcoded hex colors, `rgb()`, `rgba()`, `hsl()`, `hsla()`, or named CSS colors (other than `transparent`/`currentColor`) anywhere in `web/src/ui/**` outside `tokens.ts`/`tokens.css`.
- **Unit tests** verify: `linearPeakToMeterNorm` piecewise breakpoints + `0.0` silence + `peakFixed >= 1_000_000` clip latch + `dt <= 0.1` decay clamping; exact `valueToU(uToValue(u)) ≈ u` round-trips across all 4 taper classes (including `reverb.pre_delay_ms` `min == 0` and `eq4.mid_q`); incremental `Shift` drag without mid-drag jump; and full keyboard shortcut modifier/focus/role/`48 kHz` guards.
