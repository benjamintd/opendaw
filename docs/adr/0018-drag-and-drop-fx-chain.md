# PRD 0018: Drag-and-Drop Effects & Cross-Track Device Routing

- **Status:** Implemented (Phases 1 & 2)
- **Date:** 2026-12-30
- **Builds on:** ADR 0001 (`PluginInstance`, `Rank`, `MAX_PLUGINS_PER_TRACK = 8`), ADR 0002 (atomic `ChangeBatch`), ADR 0007 & ADR 0008 (Canvas/React UI, `LeftPane`, `BottomDock`, `TrackHeaders`, drop indicator styling), PRD 0013 (§2.2 base-62 `Rank` rebalancer & intra-chain reorder), PRD 0016 (§2.2 `LeftPane` preset browser), PRD 0019 (MIDI FX zone ordering)

---

## 1. Summary

Today, plugins can only be reordered **within** a single track's FX chain (`DeviceChain` in `BottomDock.tsx`), and adding an effect from the Left Pane browser (`LeftPane.tsx`) or the `+ Plugin` dropdown always appends to the end of the selected track's chain. Moving an EQ or compressor to another track, duplicating a dialed-in chain slot onto a vocal double, or dropping an effect directly between a compressor and a reverb requires manual delete-and-recreate or multi-step workarounds.

Because `PluginField::TrackId` is already mutable in `daw-crdt` and `workers/sync-server`—and `PluginParam`, `PadSample`, and `AutomationTarget::PluginParam` are all keyed by `plugin_id` rather than `track_id`—full drag-and-drop effect placement, cross-track moves, and `Alt+Drag` duplication require **zero CRDT schema or wire protocol changes**.

### Where we are today

| Today | Why it has to change |
| :--- | :--- |
| `LeftPane` presets and effects are click/keyboard-only (`draggable` is not set) | Musicians expect Ableton/Logic muscle memory: grab an effect or preset from the browser and drop it straight onto a track or between two plugins in the chain |
| `DeviceChain` drag state is local React state (`draggingId` inside `BottomDock.tsx`) | You cannot drag a `DeviceCard` onto a `TrackHeaderRow` or `MixerStrip` to move it to another track |
| `TrackHeaders` and `MixerStrip` only accept track-reorder drags (`text/plain`) | Dragging a plugin or preset over a track header/mixer strip does nothing (or collides with track-reorder drop zones) |
| `dawStore.addPlugin` always appends effects (`rankAfter`) and ignores target index | Dropping a plugin from the browser cannot land at a specific slot in the FX chain |
| No `Alt+Drag` plugin copy | Copying a configured EQ, amp, or reverb to another track forces saving a preset or recreating every knob manually |

---

## 2. Decisions & Interaction Design

### 2.1 Typed Drag Payloads & Shared Drag Context

Browsers hide `dataTransfer.getData(...)` during `dragover` for security, so drop-zone validation (zone clamping, `MAX_PLUGINS_PER_TRACK` full checks, audio-vs-MIDI track compatibility) cannot rely on `dataTransfer` alone.

- Introduce a lightweight client-side **`DragSession`** (`web/src/state/dragSession.ts`) alongside explicit HTML5 MIME types:
  - `application/x-daw-track` — `{ kind: "track", trackId }` (existing track reorder)
  - `application/x-daw-plugin` — `{ kind: "plugin", pluginId, sourceTrackId, pluginUri, category }` (existing `DeviceCard` dragged from its header)
  - `application/x-daw-browser-item` — `{ kind: "browser_item", pluginUri, category, presetParams?: Record<string, number>, presetName?: string }` (plugin or preset row dragged from `LeftPane`)
- `DragSession` stores the active drag descriptor in memory on `dragstart` and clears it on `dragend` / `drop` (with `dataTransfer.setData` still populated for browser drag-image/DnD activation).
- **Pointer/knob safety (PRD 0016 §2.1b invariant):** `DeviceCard` remains draggable **only from its header**; `PluginEditor` continues blocking drag initiation inside knobs, graphs, and toggles.

### 2.2 Drop Targets & Zone Clamping

Every drop target validates compatibility live on `dragover` and renders crisp ADR 0008 feedback (`2 px` `--sem-mute` insertion bar between FX cards, subtle highlight ring on target track headers/mixer strips, `not-allowed` cursor + dimmed target when invalid):

| Drag Source | Drop Target | Result (1 Atomic `ChangeBatch`, 1 Undo Step) |
| :--- | :--- | :--- |
| **`LeftPane` effect or preset** | **Slot gap in `DeviceChain`** (before/after any card, or empty chain) | Inserts a new `PluginInstance` at exact target `slot_rank` (using `planInsertRank` / base-62 `Rank` rebalancer) + applies preset `PluginParam`s if a preset was dragged. Focuses the new plugin. |
| **`LeftPane` effect or preset** | **Track header (`TrackHeaders`) or Mixer strip (`MixerStrip`)** | Appends effect at end of that track's zone (or inserts instrument at instrument slot on `Midi` track, or MIDI FX before instrument per PRD 0019), selects that track, and opens `FX` tab if collapsed. |
| **`LeftPane` instrument / preset** | **Empty timeline space below tracks** | Creates a new `Midi` track with that instrument + preset (matching existing `loadPreset` spawn behavior, now via direct drop). |
| **Existing `DeviceCard` header** | **Slot gap in same `DeviceChain`** | Reorders `slot_rank` within the same zone (existing PRD 0013 behavior). Holding `Alt`/`Option` duplicates the plugin at the target slot. |
| **Existing `DeviceCard` header** | **Another track's header or Mixer strip** | **Moves** the `PluginInstance` in-place (`PluginField::TrackId` + `PluginField::SlotRank`, appending to the appropriate zone on the target track). Holding `Alt`/`Option` **duplicates** the plugin (new `EntityId`, copying all non-default `PluginParam`s and `PadSample`s) onto the target track. |

### 2.3 Zone Rules, Validation & Edge Cases

- **Zone partition on `TrackKind::Midi`:** `[MIDI FX zone] | [Instrument zone] | [Audio FX zone]` (with `[MIDI FX]` arriving in PRD 0019; until then `[Instrument] | [Audio FX]`).
  - Dropping an audio effect before an instrument clamps cleanly to the start of the `[Audio FX]` zone (never fails mysteriously).
  - Dropping an instrument onto an `Audio`, `Bus`, or `Master` track is rejected visually (`dropEffect = "none"`).
  - Dropping a MIDI FX onto a non-`Midi` track is rejected visually.
  - Dropping a second instrument onto a `Midi` track that already has an instrument offers clean replacement or inserts into the instrument slot only if user intends swap—specifically: dropping from `LeftPane` onto a `Midi` track header with an existing instrument of the **same URI** applies the preset to that instrument (matching click behavior), while dropping a **different instrument** onto the instrument card/header replaces or swaps cleanly (TBD in Phase 1: default to inserting/replacing with 1 undo step, never leaving a silently `UnusedInstrument` diagnostic unless explicitly dropped beside it).
- **`MAX_PLUGINS_PER_TRACK = 8` guard:** If the target track already has 8 active plugins (and the drag is a move from a *different* track, a copy, or a browser insert), the target rejects the drop (`dropEffect = "none"`) and shows a compact inline cue (`8/8 slots full`).
- **Sidechain safety on cross-track move:**
  - If a moved `Comp` or `Gate` has `sidechain_track_id == targetTrackId` (would self-sidechain on the destination track) or would form a routing cycle on `targetTrackId`, clear `PluginField::SidechainTrackId` to `None` inside the same `ChangeBatch` so the move never creates a broken route.
- **Automation & `PadSample` preservation:**
  - On **move**, `PluginParam`, `PadSample`, and `AutomationTarget::PluginParam { plugin_id, .. }` remain attached automatically because they reference `plugin_id`.
  - On **`Alt+Drag` copy**, copy all non-default `PluginParam` entries and `PadSample` entries to the new `plugin_id` in the same `ChangeBatch` (checking `MAX_BATCH_WRITES = 1_024` and DSP pool limits such as `MAX_DELAY_INSTANCES = 16`). Automation lanes are NOT duplicated on `Alt+Drag` plugin copy (matching Logic/Ableton).
- **Viewer / read-only role:** All plugin drag sources and drop targets are disabled when `snapshot.role !== "editor"`.

### 2.4 Store API (`web/src/state/dawStore.ts`)

Add three pure-batch methods backed by `web/src/state/id.ts` (`rankBefore`, `rankAfterChecked`, `rankBetween`, `planReorderRanks`):
1. `insertPluginAt(trackId, pluginUri, targetIndex, presetParams?)` — inserts at exact zone-clamped index with optional preset params in 1 atomic `ChangeBatch`.
2. `movePluginToTrack(pluginId, targetTrackId, targetIndex?)` — mutates `TrackId` + `SlotRank` (+ sibling rank rebalance if needed + self-sidechain cleanup) in 1 atomic `ChangeBatch`.
3. `copyPlugin(pluginId, targetTrackId, targetIndex?)` — mints new `EntityId`, writes `Plugin` + all non-default `PluginParam` + `PadSample` cells in 1 atomic `ChangeBatch`.

---

## 3. Edge Cases

| Situation | What happens |
| :--- | :--- |
| Target track already has `8` active plugins | Drop rejected on `dragover` (`dropEffect = "none"`); no partial writes |
| Moving `Comp` whose sidechain source is the destination track | `sidechain_track_id` resets to `None` atomically in the same move `ChangeBatch` |
| Dragging an effect into the Instrument zone of a MIDI track | Insertion indicator clamps to the first valid slot of the `[Audio FX]` zone |
| Dragging a plugin knob or EQ curve handle | `PluginEditor` stops dragstart propagation; only the card header initiates DnD |
| `Alt+Drag` copying a `Delay` when all `16` delay pool slots are full | Allowed by CRDT (per ADR 0004) or guarded with existing diagnostic badge (`DspPoolExhausted`) matching `addPlugin` |
| Concurrent edits produce duplicate `slot_rank` on destination track | Base-62 `planReorderRanks` rebalances minimal sibling ranks in the same `ChangeBatch` |
| Dragging a track header vs. dragging a plugin card over `TrackHeaders` | Typed `DragSession` separates `track` vs. `plugin`/`browser_item` drags; track reorder shows top/bottom insertion line, plugin drop highlights the whole track row |

---

## 4. Phases

| # | Phase | Result | Done when |
| :-- | :--- | :--- | :--- |
| 1 | `DragSession` typed DnD + draggable `LeftPane` plugins/presets + `insertPluginAt` + drop zones in `DeviceChain`, `TrackHeaders`, and `MixerStrip` | Drag any effect, instrument, or preset from the Left Pane straight to an exact FX chain slot or onto any track | Browser-to-slot and browser-to-track drops land at exact rank, apply preset params in 1 `Cmd+Z`, respect zone clamping & `8`-slot cap, and pass Vitest + Playwright E2E |
| 2 | Cross-track `DeviceCard` move (`movePluginToTrack`) + `Alt+Drag` plugin duplicate (`copyPlugin`) + sidechain self-loop cleanup + hover polish | Drag existing effects between tracks or `Alt+Drag` to duplicate within/across tracks | Moved plugins preserve params, pad samples, and automation; `Alt+Drag` copies params/pad samples cleanly; 1 `Cmd+Z` reverts both move and copy |

**Out of scope:** Dragging an entire multi-plugin FX chain/rack as a single grouped preset (Audio Effect Racks — future PRD), drag-and-drop between two separate browser tabs/songs.
