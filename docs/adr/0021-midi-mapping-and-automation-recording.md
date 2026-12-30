# PRD 0021: MIDI Controller Mapping (MIDI Learn) & Hardware Automation Recording

- **Status:** Implemented
- **Date:** 2026-12-30
- **Builds on:** ADR 0001 (`AutomationPoint`, `AutomationTarget`), ADR 0003 (`CommandParamSAB`), ADR 0008 (dark-studio tokens & Left Pane / Right Drawer layout), ADR 0009 (Web MIDI input in `web/src/state/noteInput.ts` & `midi.ts`), PRD 0012 (Automation Lanes, `Read`/`Touch`/`Latch` live write & perceptual-space RDP thinning)

---

## 1. Summary

Today, `web/src/state/midi.ts` parses only MIDI Notes (`0x80`/`0x90`), Sustain Pedal (`CC 64`), and All Sound/Notes Off (`CC 120`/`123`)—dropping every other MIDI CC knob, fader, and controller button. Musicians with a MIDI keyboard, pad controller, or control surface cannot map hardware buttons or knobs to DAW parameters (track faders, mute/solo, EQ/filter cutoff, synth knobs, FX bypass, transport) or record live automation passes from their controller.

Inspired by Ableton Live's **`Cmd+M` MIDI Map Mode**, this PRD introduces:
1. **Universal MIDI Mapping / MIDI Learn** from MIDI **buttons, pads, knobs, and faders** to **any DAW parameter or transport/track toggle**.
2. **Live Automation Recording** from both mapped MIDI controllers and mouse/UI controls, integrating seamlessly with PRD 0012's `Read` / `Touch` / `Latch` engine.

### Where we are today

| Today | Why it has to change |
| :--- | :--- |
| `parseMidiMessage` drops all MIDI CCs except `64`, `120`, and `123` | Hardware knobs, faders, mod wheels, and CC buttons do nothing in the browser |
| No MIDI Learn or mapping table | Musicians cannot bind a controller button to Mute/Bypass/HPF/Arp Latch or a knob to EQ/Filter cutoff |
| Live automation recording (`PRD 0012 Phase 2`) is not built yet | Moving a knob or mapped MIDI button during playback cannot record automation curves onto the timeline |

---

## 2. Decisions & Interaction Design

### 2.1 Expanded Web MIDI Event Parsing (`web/src/state/midi.ts`)

Extend `MidiEvent` (zero changes to Rust/CRDT/server):
```ts
export type MidiEvent =
  | { kind: "on"; channel: number; pitch: number; velocity: number }
  | { kind: "off"; channel: number; pitch: number }
  | { kind: "cc"; channel: number; controller: number; value: number } // 0..119 (incl. 64 sustain)
  | { kind: "pitch_bend"; channel: number; value: number }             // -8192..+8191
  | { kind: "all_off"; channel: number };
```
- **Routing precedence:** Incoming MIDI messages pass through the **`MidiMapper`** *before* `NoteInput`.
  - If a MIDI Note (pad/button) or CC matches an active mapping (on matching `inputId` or `"any"`, and matching `channel`), `MidiMapper` consumes it so a mapped drum pad / controller button does **not** also trigger an instrument note!
  - Unmapped notes and `CC 64` (sustain pedal) continue flowing to `NoteInput` unchanged.

### 2.2 Mappable Targets (`MidiMapTarget`)

Every automatable parameter AND core performance control is mappable:
1. **Automatable parameters (1:1 with `AutomationTarget` / `PreviewTarget`):**
   - `track_gain` (`Track.gain_db`)
   - `track_pan` (`Track.pan`)
   - `route_gain` (Send `Route.gain_db`)
   - `plugin_param` (any parameter of any `PluginInstance` — audio FX, instruments, and PRD 0019 MIDI FX: knobs, segmented enums, and boolean toggles)
2. **Track & Plugin performance switches:**
   - `track_mute`, `track_solo`, `track_arm`, `plugin_bypass`
3. **Transport controls:**
   - `transport_play_stop`, `transport_record`, `transport_loop`, `automation_arm`

### 2.3 Mapping Modes (Buttons, Knobs & Faders)

Each mapping binds a `MidiSource` (`{ inputId: string | "any", channel: number, kind: "cc" | "note" | "pitch_bend", number: number }`) to a `MidiMapTarget` with configurable range and mode:

| Hardware Control | Target Type | Default Mode | Behavior |
| :--- | :--- | :--- | :--- |
| **Button / Pad** (`Note` or CC `0`/`127`) | **Bool / Switch** (`Mute`, `Solo`, `Bypass`, `EQ HPF`, `Cab Sim`, `Arp Latch`, `Play`) | `Toggle` *(or `Momentary`)* | `Toggle`: press (`vel > 0` / `val >= 64`) flips `0 <-> 1`. `Momentary`: held = `1`, release = `0`. |
| **Button / Pad** (`Note` or CC) | **Enum / Stepped** (`Synth Engine`, `Filter Mode`, `Arp Rate`) | `Cycle` *(or `Jump`)* | `Cycle`: each press advances to the next choice (wrapping cleanly). `Jump`: sets a configured target index. |
| **Button / Pad** (`Note` or CC) | **Continuous** (`Cutoff`, `Gain`, `Send`, `Mix`) | `Toggle` *(or `Momentary`)* | Switches cleanly between configurable `[minValue, maxValue]` (e.g. pad jumps EQ HPF between `20 Hz` and `800 Hz`, or throws a Reverb send to `0 dB` while held!). |
| **Knob / Fader** (`CC 0..119`, `Pitch Bend`) | **Continuous** (`Gain`, `Pan`, `Cutoff`, etc.) | `Absolute` | Maps `0..127` linearly in **perceptual normalized space** (`taper.uToValue(u)`) across configurable `[minU, maxU]` (with optional `invert: true`). |
| **Knob / Fader** (`CC`) | **Bool / Enum** | `Absolute` | Quantizes `0..127` evenly across enum choices or `>= 64` for booleans. |

- **Takeover / Pickup Mode (global preference for continuous CCs):**
  - `Immediate` *(default)*: knob jumps immediately to incoming CC position.
  - `Pickup`: ignores incoming CC until the physical knob crosses the parameter's current value (prevents jarring volume/filter jumps during live performance).
  - `Value Scaling`: smoothly scales remaining travel toward the endpoints until caught up.

### 2.4 MIDI Map Mode UX (`Cmd/Ctrl+M` & Right-Click `"MIDI Learn"`)

- **MIDI Map Mode (`Cmd/Ctrl+M` or compact `MIDI` button in Transport Bar):**
  - Tints all mappable knobs, faders, toggles, and transport buttons with a subtle ADR 0008 highlight badge (showing the bound `CC 74` / `N36` tag on already-mapped controls).
  - Clicking any control arms it for learning (`Listening...`); moving any MIDI knob or pressing any MIDI button immediately creates the mapping and disarms. Pressing `Backspace`/`Delete` while a mapped control is selected removes its mapping.
- **Direct Right-Click `"MIDI Learn"`:**
  - Right-clicking any `KnobControl`, `FaderControl`, `SegmentedParam`, `ToggleParam`, or track toggle offers **`MIDI Learn`** (and **`Clear MIDI Mapping`** when bound), alongside PRD 0012's **`Show Automation` / `Add Automation Lane`**.
- **MIDI Mappings Inspector:**
  - Compact table shown in the Left Pane / Right Drawer while `MIDI` Map Mode is active, listing every mapping (`MIDI Input · Ch · CC/Note` → `Track · Target`), with inline editable `Mode` (`Absolute | Toggle | Momentary | Cycle`), `Min`, `Max`, `Invert`, and `×` remove.
- **Persistence (`MidiMapStore`):**
  - Stored locally in browser `localStorage` keyed per song ID (with JSON export/import for controller templates). Hardware controller bindings stay local-first rather than bloating shared CRDT state, because each collaborator has different physical gear.

### 2.5 Recording Automations (Mouse & Mapped MIDI Controllers)

Recording automations unifies hardware MIDI performance and mouse fader/knob rides on top of PRD 0012 Phase 2's live automation engine:

- **Two natural ways to record automation:**
  1. **Track Automation Mode (`Read` / `Touch` / `Latch`) during Playback** (PRD 0012 §3.4): moving any knob/fader (mouse or mapped MIDI CC/button) during playback writes live automation.
  2. **Global Automation Arm button** (compact icon next to Record in Transport Bar, enabled by default when recording): while Transport **Record** is active, moving any automatable parameter—via mouse OR mapped MIDI knob/button—records automation alongside (or without) audio/MIDI takes!
- **Real-time audio & visual path:**
  - Incoming mapped MIDI CC / button events immediately drive `CommandParamSAB` (zero-latency audio update on the worklet) + local 60 Hz UI readback + remote `LivePreview` throttled broadcast.
  - Events are timestamped with `heardTickAt(e.timeStamp)` (matching ADR 0009's `outputLatency` compensation so recorded filter sweeps land strictly on beat with what the musician heard!).
- **Hardware-specific Touch / Latch & Button Recording rules:**
  - **CC `Touch` auto-release:** Hardware CCs do not emit a `pointerup` event. In `Touch` mode, a continuous CC lane automatically punches out (`100 ms` return ramp back to underlying curve) after **`400 ms` of CC inactivity** on that target (or immediately on Stop / Seek / `loopEnd`).
  - **Button recording:** A mapped MIDI button in `Toggle` or `Momentary` mode writes crisp **`AutomationCurve::Step`** points (never smeared linear ramps), punching in cleanly on press and (in `Momentary` + `Touch`) returning cleanly on button release!
  - **Simultaneous multi-parameter capture:** Twisting 2+ mapped MIDI knobs at the same time (e.g. `Auto-Filter Cutoff` + `Resonance`, or `EQ4 HPF` + `Track Gain`) buffers each lane independently and commits all touched lanes cleanly on release/Stop using perceptual-space RDP thinning within the `MAX_WRITES_PER_BATCH = 1_024` CRDT budget (or sequential chunked batches if total points across simultaneous lanes exceed 204).
- **Non-automatable mapped targets (`Mute`, `Solo`, `Bypass`, `Transport`):** Perform live during playback/recording without writing `AutomationPoint`s (or commit their discrete CRDT cell state directly for `Mute`/`Bypass` when pressed).

---

## 3. Edge Cases

| Situation | What happens |
| :--- | :--- |
| Mapped MIDI button shares a pitch with a drum pad or piano key | `MidiMapper` intercepts and consumes mapped notes before `NoteInput`, so pressing the button controls the parameter without triggering sound |
| Target plugin or track is deleted while a MIDI mapping points to it | Mapping shows as dimmed/orphaned in the inspector and safely no-ops; if the delete is undone (`Cmd+Z`), the mapping resumes working automatically |
| MIDI controller unplugged mid-touch during automation recording | `onstatechange` immediately finalizes active MIDI touch lanes cleanly and commits recorded points |
| High-rate MIDI controller floods 500 CC messages/second during an 8-bar sweep | Perceptual-space RDP thinning reduces the pass to `<= 80` clean points (capped at `<= 204` per batch) while preserving sweep feel |
| Viewer (`Listener`) role opens a song with MIDI connected | MIDI Learn and parameter/automation writes are disabled read-only |
| Two parameters mapped to the same MIDI CC (macro knob!) | Supported! One physical CC knob can drive multiple targets with independent `[min, max]` and `invert` ranges (instant macro/riser control — e.g. 1 knob sweeps EQ HPF up AND Track Gain up simultaneously!) |

---

## 4. Phases

| # | Phase | Result | Done when |
| :-- | :--- | :--- | :--- |
| 1 | Expand `midi.ts` (`cc`, `pitch_bend`), `MidiMapper` & `MidiMapStore`, `Cmd+M` MIDI Map Mode, right-click `"MIDI Learn"` on all knobs/faders/switches/toggles, button modes (`Toggle`/`Momentary`/`Cycle`/`Jump`), CC `TaperCurve` + `Pickup` takeover, macro multi-mapping, and Mapping Inspector | Map any MIDI button, pad, knob, or fader to any DAW parameter or transport toggle | Simulated Web MIDI CC & Note events control mapped knobs, toggles, and multi-target macros cleanly without leaking notes to instruments; persists across reload; passes Vitest + Playwright E2E |
| 2 | Hardware + UI Live Automation Recording (`Touch` 400 ms CC auto-release, `Latch`, crisp `Step` button writes, Global Automation Arm, simultaneous multi-knob recording + perceptual RDP thinning) | Record expressive live automation sweeps and button switches from MIDI controllers or mouse directly onto automation lanes | Simultaneous 2-knob MIDI CC sweep + button toggle records clean RDP-thinned curves & step toggles aligned to `heardTickAt`, undoes cleanly in `Cmd+Z`, and plays back bit-for-bit identically |

**Out of scope:** MIDI Out LED feedback to motorized faders/Launchpads (future follow-up), 14-bit NRPN / Mackie Control / HUI proprietary protocols, per-clip raw MIDI CC lanes (CC1 Mod Wheel / CC11 Expression inside MIDI clips).
