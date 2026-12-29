# PRD 0013: Core Timeline & Mixing Ergonomics (Trim, Clip Gain, Reorder, Copy/Paste & Markers)

- **Status:** Proposed (v2 — Audited); Phase 3 (Global Tempo Lane) implemented
- **Date:** 2026-12-29
- **Builds on:** ADR 0001 (`ClipKind::Audio`, `Rank`, `TempoEvent`), ADR 0005 (`daw-cli` TOML), ADR 0007 & ADR 0008 (Canvas timeline, keyboard shortcuts, zero-copy discipline), ADR 0009 (MIDI instruments & Piano Roll)

---

## 1. Summary

The DAW has strong bones—multi-track audio, MIDI piano roll, takes, fades, sends, and a Global Tempo Lane—but five everyday desktop-DAW editing actions are currently missing in the browser. Four of them **already exist in the Rust data model and DSP engine** and are simply unexposed in the UI; the fifth (Song Markers) unlocks arrangement navigation for both humans and AI agents.

### Where we are today

| Today | Why it has to change |
| :--- | :--- |
| You can resize MIDI clips, but **cannot trim left/right edges of audio clips** | Fixing breath noise, count-in clicks, or comping edges requires splitting + deleting instead of dragging a clip edge |
| `Clip.gain_db` (`-96..+24 dB`) works in `daw-dsp` & `daw-cli`, **zero UI control** (and no worklet-local live preview override) | Clip-gaining a quiet phrase before a compressor is a core mixing step |
| **Cannot reorder tracks or FX plugin slots** (`web/src/state/id.ts` only has naive `rankAfter` with no `before`/`between` or overflow rebalancer) | Putting an EQ before vs. after a compressor today requires deleting and recreating plugins |
| **No `Cmd+C` / `Cmd+X` / `Cmd+V` copy/paste** for clips or notes (only `Duplicate`) | Arranging a chorus at bar 33 or pasting a chord progression onto another track is clumsy |
| **No Song Markers / Sections** (`Intro`, `Verse`, `Chorus`) | Humans scroll blindly in 4-minute songs; agents guess `--bars 17..25` instead of `--section Chorus` |
| ~~**Tempo Picker edits `tick = 0` only**~~ *(Implemented in `tempoLane.ts`, `tempoChanges.ts`, `TempoControls.tsx`)* | Already shipped: `32 px` Global Tempo Lane + playhead tempo popover |

---

## 2. Decisions & Exact Math

### 2.1 Non-Destructive Audio Clip Edge Trim, Slip-Edit & Clip Gain (Zero Schema Changes!)

- **Audio Left-Edge Trim:**
  - Fail closed (disable edge resize handle) if `song.audioAssets[clip.assetHash]` is not present.
  - Let `origStart = resolveStartSamples(clip)`, `origOffset = clip.assetOffsetSamples`, `origLen = clip.lengthSamples`.
  - Valid sample delta `d` satisfies `max(-origStart, -origOffset) <= d <= origLen - 1`.
  - **Crucial `TimelinePos::Ticks` precision:** If `clip.start` is `TimelinePos::Ticks(t)`, snap the target tick `newTick` first, then recompute `actual_d = clamp(tickToSample(newTick) - origStart, max(-origStart, -origOffset), origLen - 1)` so the clip's right edge (`origStart + origLen`) **never drifts by even 1 sample**!
  - Commit `start`, `asset_offset_samples = origOffset + actual_d`, `length_samples = origLen - actual_d`, and shrink **dragged edge's fade first**: `new_fade_in = min(fade_in, max(0, newLen - fade_out))`, then `new_fade_out = min(fade_out, max(0, newLen - new_fade_in))` in one atomic `ChangeBatch`.
  - Trims only the dragged clip (never mutates muted take clips underneath).
- **Audio Right-Edge Trim:**
  - `newLen = clamp(proposedLen, 1, min(asset.totalSamples - origOffset, MAX_ASSET_SAMPLES, MAX_SONG_SAMPLES - origStart))`.
  - Shrink **dragged edge's fade first**: `new_fade_out = min(fade_out, max(0, newLen - fade_in))`, then `new_fade_in = min(fade_in, max(0, newLen - new_fade_out))`.
- **Slip-Edit (`Alt+Shift+Drag` inside an audio clip body):**
  - Uses **`Alt+Shift+Drag`** so it does NOT collide with `Alt+Drag` copy-drag (already established in `PianoRoll.tsx:253`).
  - Slides `asset_offset_samples` sample-precisely inside fixed clip boundaries:
    `newOffset = clamp(origOffset - deltaSamples, 0, max(0, asset.totalSamples - clip.lengthSamples))`.
- **Clip Gain (`-96..+24 dB`) with Live Local Preview:**
  - Horizontal gain handle on audio clip hover (plus right-click menu entry and double-click to reset to `0.0 dB`), reusing existing `createFaderTaper("clip")` (`web/src/ui/tapers.ts:35`).
  - **Waveform amplitude scaling:** `drawPeaks` scales rendered peak heights by `dbToLinear(effectiveGainDb)` (clamped to clip height) both at rest and during drag.
  - **Live audio feedback (zero WS protocol change!):** `LivePreview` / `PreviewTarget` has no `clip_gain` variant across the wire. Instead, add a **worklet-local** `ParamOverrideTarget::ClipGain(EntityId)` in `daw-dsp` and `ParamKind.ClipGain = 4` in `daw-worklet` / `CommandParamSAB` so the local user hears smooth real-time clip-gain changes while dragging, committing 1 `ChangeBatch` on `pointerup` with zero WebSocket protocol bump.

### 2.2 Exact Base-62 `Rank` Rebalancer & Drag-to-Reorder Tracks / FX Plugins

- **Port exact `Rank` math to `web/src/state/id.ts`:** Replace naive `rankAfter` with full base-62 (`0-9A-Za-z`) `rankBefore`, `rankAfter`, and `rankBetween` matching `crates/daw-model/src/rank.rs` bit-for-bit, plus the minimal-write sibling rebalancer from `crates/daw-cli/src/parse.rs` that triggers both when `rankBetween` would exceed `MAX_RANK_BYTES = 64` AND when concurrent edits produce `a == b` duplicate ranks.
- **Track Headers & Mixer Strips:** Dragging a track header vertically (or mixer strip horizontally) reorders `Track.rank` in one atomic `ChangeBatch`. `Master` stays pinned and non-draggable.
- **FX Device Chain & MIDI Instrument Zone:**
  - On `Midi` tracks, partition the FX rack visually into **`[Instrument zone] | [Effects zone]`** (per ADR 0009 §2.2, instruments must precede effects).
  - Dragging a plugin card shows a crisp `2 px` `--sem-mute` drop indicator, forbidding drops that place an effect before any instrument (or an instrument after an effect).
  - **Bug fix in `dawStore.ts:addPlugin`:** When adding an instrument to a `Midi` track that already has effects, insert its `slot_rank` **before** the first effect (`rankBefore(firstEffectRank)`), not via `rankAfter(lastPluginRank)`.

### 2.3 Clipboard Copy / Cut / Paste (`Cmd/Ctrl+C`, `Cmd/Ctrl+X`, `Cmd/Ctrl+V`)

- Internal structured clipboard in `dawStore` (never overwrites OS plain-text clipboard).
- **Text-selection guard:** `Cmd/Ctrl+C` and `Cmd/Ctrl+X` bail out and let the browser copy/cut native text whenever focus is in an `<input>`/`<textarea>`/`contentEditable` OR `window.getSelection()?.toString()` is non-empty.
- **Clips:**
  - `Cmd/Ctrl+C` snapshots selected clips (plus all non-deleted `Note`s for MIDI clips) with relative track index & time offsets.
  - `Cmd/Ctrl+V` pastes anchored at the playhead onto the selected track (or matching relative track offsets, mapping `Audio`→`Audio` and `Midi`→`Midi` tracks cleanly; clamping pasted MIDI note pitches to `pitchRangeOf(song, targetTrackId)` and enforcing `MAX_NOTES_PER_CLIP = 4_096`).
- **Notes (Piano Roll):** `Cmd/Ctrl+C/X/V` pastes selected notes anchored at playhead inside the focused instrument track (creating a clip if pasted outside existing clips, per ADR 0009 §2.6).
- **Sequential `commitChunked` fix (`dawStore.ts:1503`):** Fix existing `commitChunked` to execute batches sequentially (`for..of await`, aborting on first error) instead of `Promise.all` so `> 1_024`-write pastes preserve causal HLC ordering. Note: split pastes (> 1 batch) undo per committed batch.

### 2.4 Song Markers / Arrangement Sections (`TableId = 9`, Phase 2)

A flat CRDT table `Marker = 9` in `daw-model` & `daw-crdt` (same pattern as `TempoEvent`, `MAX_MARKERS = 128`, bumped with `PROTOCOL_VERSION = 3`):

```rust
pub enum MarkerField { Tick = 0, Name = 1, ColorRgb = 2, Deleted = 3 }

pub struct Marker {
    pub tick: Tick,          // 0..=MAX_SONG_TICKS
    pub name: String,        // 1..=MAX_NAME_BYTES (64 B), no NUL bytes
    pub color_rgb: u32,      // 0..=0x00FF_FFFF
    pub deleted: bool,
}
```

- **UI layout coexistence with Time Ruler (`24 px`) & Tempo Lane (`32 px`):**
  - Auto-collapsing **`20 px` Markers lane** (`LAYOUT.markerLaneHeight = 20`, mirrored in `tokens.ts` & `tokens.css`) stacked cleanly between `Time Ruler (24 px)` and `Tempo Lane (32 px)`: `0 px` tall when the song has zero markers (zero wasted vertical chrome), expanding automatically when markers exist or toggled (`Shift+M` adds a marker at playhead). When collapsed with markers present, draws subtle `4 px` bottom ticks on the ruler.
  - Clicking a marker jumps playhead; double-clicking loops `[marker[i].tick, nextStrictlyGreaterMarkerTick ?? song_end_tick)` (never a zero-length loop when two markers share a tick!).
- **Agent superpower (`daw-cli`):**
  - Projected cleanly as `[[markers]]` inside `song.toml`.
  - Adds **`--section "<name>"`** to `daw render`, `daw analyze`, and `daw compare` (resolving `--section` from `local` in `daw compare`), computing section end as the **first active marker with strictly greater `tick > marker.tick`** (else `song_end`). Rejects ambiguous duplicate marker names with a clear error listing ticks.

### 2.5 Global Tempo Lane (Implemented — Phase 3 Done)

- Shipped in `web/src/ui/tempoLane.ts`, `web/src/state/tempoChanges.ts`, `web/src/ui/TempoControls.tsx`, and `web/src/ui/TimelineCanvas.tsx`:
  - `32 px` stepped **Tempo** lane below the ruler (auto-open when `tempoEvents.length > 1`, toggled via ruler context menu / tempo popover / `×`).
  - Click on grid to add, drag vertically (2 px/BPM) to adjust, double-click or context menu to remove (`tick = 0` always stays).
  - Transport Bar displays live BPM at playhead and popover edits the governing `TempoEvent`.

---

## 3. Edge Cases

| Situation | What happens |
| :--- | :--- |
| Audio clip trimmed shorter than `fade_in + fade_out` | Shrinks dragged side's fade first, then opposite fade if needed, in the same `ChangeBatch` so `validate_clip` always passes |
| Audio clip `AudioAsset` missing from `song.audioAssets` | Edge trim & slip-edit fail closed (handles disabled until asset metadata loads) |
| Dragging an instrument plugin after an effect in FX chain | Drop clamps strictly inside `[Instrument zone]` / `[Effects zone]` partition |
| Concurrent track/plugin reorders create identical `rank` (`a == b`) | Base-62 rebalancer detects `a == b` and reassigns minimal sibling ranks in the same `ChangeBatch` |
| Pasting MIDI clip onto drum track or hitting `MAX_NOTES_PER_CLIP` | Clamps pitches to `pitchRangeOf(song, trackId)` and rejects paste cleanly if target clip would exceed `4_096` notes |
| Two markers at the exact same `tick` | Deterministic display order by ascending `EntityId`; double-click loop & `--section` end at first active marker with strictly greater `tick` |

---

## 4. Phases

| # | Phase | Result | Done when |
| :-- | :--- | :--- | :--- |
| 1 | Audio edge trim (exact `Ticks`/`Samples` math), slip-edit (`Alt+Shift+Drag`), clip gain handle + visual waveform scaling + worklet-local `ClipGain` preview, exact base-62 `Rank` rebalancer + track/plugin drag-reorder (with MIDI instrument zone & `addPlugin` fix), `Cmd/Ctrl+C/X/V` for clips & notes + sequential `commitChunked` fix | Zero schema/WS-protocol changes; immediately feels like Logic/Ableton | All 5 edits undo cleanly in 1 `Cmd+Z` (for single-batch edits), pass `tokens.test.ts`, and survive concurrent edits |
| 2 | `Marker` table (`TableId = 9`, `PROTOCOL_VERSION = 3`) + auto-collapsing `20 px` Markers lane + double-click section loop + `daw --section` CLI flag | Instant arrangement navigation for humans and agents | `daw pull` round-trips `[[markers]]` with 0 diff writes; `daw analyze --section` matches `--bars` bit-for-bit |
| 3 *(Done)* | Global Tempo Lane (`tempoLane.ts`, `tempoChanges.ts`, `TempoControls.tsx`) | Tempo changes editable visually in the browser | Already shipped and tested |

**Out of scope:** Folder/track-stack nesting (keep flat tracks + Buses per ADR 0001), continuous tempo ramps (step tempo only in v1).
