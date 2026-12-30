# PRD 0014: Recording Craft — Tuner, Loop-Punch Comping & In-Browser Audio Quantize

- **Status:** Implemented (all three phases)
- **Date:** 2026-12-29
- **Builds on:** ADR 0001 (quantization & overlaps), ADR 0003 (live overdubbing, `AudioWorklet`, Capture SAB), ADR 0005 (`daw-analysis` onset detection & slice-quantize), ADR 0009 (MIDI overdub/takes)

---

## 1. Summary

Live overdubbing already works for single linear passes with sample-accurate RTL compensation, take switching already exists (`takeGroups`, `2/3▾` badge, `T` cycle, `Cmd+E` split-all-takes in `web/src/state/takes.ts`), and `daw-analysis` already implements onset detection and slice-quantization for the CLI. Three things separate "you can record a track" from "musicians genuinely love tracking guitar, bass, and vocals here":

1. **A built-in Chromatic Tuner** on armed audio tracks (down to low bass B0 `30.87 Hz`).
2. **Loop-Cycle Take Recording & Quick-Swipe Comping** (record 4 passes over a chorus loop, swipe the best bars from each take without leaving the DAW).
3. **In-Browser Audio Transient Quantize** (bringing `daw-analysis`'s onset detection & slice-quantize into the browser).

*All three phases require **zero CRDT schema or wire-protocol changes** (`PROTOCOL_VERSION = 2` throughout). Elastic Audio / Warp Markers (time-stretching) is intentionally extracted to a separate ADR ([`0025`](./0025-audio-warping.md)) so it can be designed with its own RAM, latency, and schema budget.*

### Where we are today

| Today | Why it has to change |
| :--- | :--- |
| No tuner in the DAW (`CaptureRing` is idle when not recording) | Every guitarist/bassist/vocalist has to leave the browser or use a hardware pedal just to check tuning |
| Loop is bypassed during recording (`ADR 0003 §2.3.C`, `ADR 0009 §2.5`) | Musicians tracking a difficult 4-bar chorus or solo want continuous looped passes without stopping/rewinding after every take |
| Takes already switch whole-clip (`2/3▾` badge, `T`, `Cmd+E`), but no stacked take lanes or quick-swipe comping | Real vocal/guitar comping mixes Bar 1–2 from Take 2 with Bar 3–4 from Take 4 visually |
| Audio onset detection & slice-quantize exist only in `daw-cli` | Browser users can quantize MIDI notes (`Q`), but cannot tighten a slightly rushed live guitar/drum take |

---

## 2. Capabilities & Exact Specs

### 2.1 Built-In Chromatic Tuner (Zero Schema Changes, Zero Worklet Allocations)

- **Dedicated lock-free `TunerSAB` (`64 KB`):**
  - Because `CaptureRing` only runs while recording and posting `MessagePort` frames at 20 Hz violates ADR 0003 §2.1, add a dedicated **`TunerSAB`**: `16_384` `f32` ring (`65_536 B`) + 2-word `Int32Array` header `[write_pos, enabled]`.
  - When `enabled == 1` (tuner open on an armed audio track), `WorkletCore.readInput()` copies the raw pre-FX input that the track has selected (`Ch1`, `Ch2`, or the left of `St`; not always `inputs[0][0]`, or a guitar on input 2 would read as silence; 128 samples, `< 1 µs`, zero allocs, works even with `input_monitoring == false`) into `TunerSAB` and updates `Atomics.store(header, 0, write_pos)`. Calling the tuner ensures `audio.resume()` has started the audio context.
- **YIN Pitch Estimator in IO Worker (`15 ms` poll):**
  - Analysis window **`N = 4_096` samples** (`W = 2_048`, min detectable frequency **`23.4 Hz` at `48 kHz`** — cleanly covers 5-string bass **B0 = 30.87 Hz** and 4-string bass **E1 = 41.20 Hz**, which a 2,048-sample window misses!).
  - Uses actual `AudioContext.sampleRate` (passed from Main Thread, never hardcoded `48_000`).
  - **Validity gate:** Pitch is valid iff **RMS `>= -55 dBFS`** AND YIN cumulative mean normalized difference **`d'(tau) < 0.15`** (strictly less than `0.15`; otherwise display `--`).
  - **Sub-sample accuracy (`±1 cent`):** Parabolic interpolation around the local minimum `tau` gives `tau_interp`, `f = sampleRate / tau_interp`, `m = 69 + 12 * log2(f / f_A4)` (`f_A4` default `440 Hz`, adjustable `432..448 Hz`), `note = round(m)`, `cents = (m - note) * 100`.
- **UI (zero prose, ADR 0008 tokens):**
  - Compact `20×20 px` tuning-fork toggle button in the Transport Bar (visible when an audio track is armed); full readout lives in the Right **`Audio ⚙`** drawer:
  ```text
  [  E2  ]  ───────│◄──  -4¢   ·   82.4 Hz   ·  A4 = 440
  ```
  - Needle & note badge color by `|cents|`: `<= 3¢` `--sem-healthy` (`#22C55E`), `<= 15¢` `--sem-solo` (`#EAB308`), `> 15¢` `--sem-record` (`#EF4444`).

### 2.2 Loop-Cycle Recording (Audio & MIDI) & Quick-Swipe Take Lanes

- **Audio Loop-Cycle Recording (Exact Monotonic Clock Math):**
  - When Loop is ON (`loop_end > loop_start`) and Record starts, **freeze loop bounds** for the duration of the recording pass.
  - Store `EndClock`, `LoopStart`, `LoopEnd`, and `LoopActive` in the `CaptureRing` header.
  - Compute `captureTarget = end_clock + rtl_samples` strictly from the **monotonic unwrapped `this.clock`** (never wrapped `this.transport`!), auto-stopping cleanly if `this.clock + rtl_samples >= MAX_ASSET_SAMPLES`.
  - If recording starts inside the loop at `S` (`loop_start < S < loop_end`), either record partial Pass 0 over `[S, loop_end)` (`offset = (S - C) + rtl_samples`, `len = loop_end - S`) followed by full passes `[loop_start, loop_end)` at `offset_k = (loop_end - C) + rtl_samples + (k - 1) * loop_len`, OR snap `punchIn = loop_start` when starting before `loop_start`.
  - Wrap live waveform `emitPeaks()` positions through `clockToTimeline()` so live peaks overwrite visually across the loop region cleanly.
  - Extend `RecordingFinalizedEvent` with `passes: TakePlacement[]` (sharing the single uploaded `AudioAsset`).
  - **Single pinned trailing-pass discard rule:** Pass `k >= 1` is discarded iff `pass_k_samples < min(beat_samples, floor(loop_len_samples / 4))`. All retained prior passes commit `mute = true`; the latest retained pass commits `mute = false`.
- **MIDI Loop-Cycle Recording:**
  - Publish monotonic **`Tel.UnwrappedClockOffset = this.clock - frame`** in Telemetry SAB so `heardSampleAt()` never jumps backwards across a loop wrap!
  - Clamp any held notes cleanly at `loop_end` of pass `k` (re-articulating on pass `k + 1` if still held or starting cleanly on next note-on).
  - Respect both modes: `overdub === true` layers notes into **1 clip** over `[loop_start, loop_end)`; `overdub === false` commits separate take clips (prior takes `mute = true`, latest `mute = false`).
- **As built (differs from the text above where they disagree):**
  - *Where it starts:* before the loop, the punch-in moves to `loop_start`, after the usual count-in. Inside the loop, pass 0 is partial. At or after `loop_end`, the take is linear as before, because playback from there never wraps either; the loop is then off for the count-in too.
  - *Frozen loop:* a loop change during recording is kept and applies at Stop.
  - *Ring header:* no `EndClock` or `LoopActive` word. `EndTransport` is `C + clock`, which is the same as before for a linear take, and `loop_end = 0` means no loop.
  - *Telemetry:* no new word. `ClockOffset` is now the song position minus `frame` as if the loop never wrapped, so it stays constant across wraps and needs no second read of the transport map.
  - *Passes:* the IO worker reports them all, at most the last 128, and does not know the tempo. The main thread drops the short last pass and writes the clips. `passes` is absent when the loop never wrapped, so stored takes from before need no migration.
  - *Length limit:* a loop take ends, and the transport stops, when its asset reaches `MAX_ASSET_SAMPLES` (one hour).
  - *Too many passes:* the latest ones that fit in one batch with the mutes, and in `MAX_CLIPS`, become clips: 85 for audio, 128 for notes. A notice says `Kept the last 85 takes`. The older audio is still in the asset, and trimming the first kept take to the left reveals it. Older notes are gone.
  - *Existing clips:* muted under every pass if auto-mute is on. Earlier passes are always muted.
  - *Notes across a wrap:* cut at `loop_end` and played again at `loop_start`. A part under 1/16 that is the shorter one is left out: it is a downbeat played a bit early, or a last note let go a bit late. With overdub, a note held for a whole loop becomes one note as long as the loop.
  - *Overdub* keeps the notes of a short last pass, as they make no take of their own. Passes without notes make no clip.
  - *Undo:* one step. Notes above 1,024 writes still need more than one batch, as in ADR 0009 §2.5; the clips and mutes are in the first.
  - *Not included:* earlier passes are not heard while later ones are recorded, in either mode.
- **Expandable Take Lanes & Quick-Swipe Comping (Zero Schema Changes!):**
  - Clicking a clip's existing `2/3▾` take badge (`takes.ts`) expands stacked sub-lanes directly underneath the track showing each overlapping take's waveform/notes.
  - **Minimum swipe width:** Clamp swipe selections to `>= max(2 * crossfade_samples + 1, 1_920)` (`40 ms`) so `8 ms` (`384`-sample) crossfades never cross `takeGroups`'s 50% overlap grouping threshold.
  - **Exact split, crossfade & coalescing:**
    - Mint split clip UUIDv7s in ascending lane order for deterministic tie-breaking.
    - Match `daw-analysis`'s `onsets.rs` crossfade geometry (`8 ms` equal-power fade-in/fade-out on audio boundaries; `0` overlap on MIDI take boundaries).
    - **Coalesce adjacent contiguous fragments of the same take** (`same asset_hash` and `prev.asset_offset + prev.length == next.asset_offset` and `prev.start + prev.length == next.start`) in the same atomic `ChangeBatch` so repeated swipes never accumulate `+3 dB` coherent self-crossfades or fragment clips.

### 2.3 In-Browser Audio Transient Quantize (`Q` on Audio Clips)

- **Streaming onset detection in IO Worker (no OOM):**
  - Compile `daw_analysis::detect_onsets` for the IO Worker (or lazy analysis worker) and stream OPFS chunks sequentially — **never `readWhole()`** an entire long asset into JS/WASM RAM. Fail closed if any overlapping chunk is unhydrated in OPFS (hydrate first or abort with `Missing audio chunk — retry`).
- **Slice planning in Main Thread `WasmCrdtEngine`:**
  - Expose `plan_quantized_slices` on `WasmCrdtEngine` using the exact `daw-analysis` algorithm (`threshold`, `crossfade_ms` `0..=50`, `strength` `0..=100%`, `swing` `50..=75%`, current Snap grid).
  - **Fail closed at `> 85` slices** (matching `onsets.rs` and `MAX_WRITES_PER_BATCH = 1_024` atomicity — never split into multiple batches so `Cmd+Z` always undoes in 1 step). Show compact `<= 8`-word notice: `Over 85 slices — raise threshold or split clip`.
- Pressing **`Q`** on a selected audio clip (or right-click → **Quantize audio…**) previews transient markers on the clip and commits all crossfaded quantized slices in one atomic `ChangeBatch`.

**As built, where it differs from the above:**
- Analysis has its own worker, started by the first analysis and ended with the preview. The IO worker is not involved, so playback cannot wait for it. It uses the `daw_client` WASM that the page has already loaded (61 KB more, 24 KB gzipped) instead of a fourth WASM file.
- `detect_onsets` normalizes by the loudest flux of the whole signal, so no onset is known before the end. `OnsetAnalyzer` keeps one number per 256 samples and the attack positions, not the audio. Another threshold needs no second read.
- Onsets no longer use `rustfft`: its SIMD code and the system's sine tables can give other last bits in WASM than in the CLI. A small scalar FFT with `libm` gives the same bits everywhere. The CLI uses it too and finds what it found before.
- The CLI's rule for sound before the first transient (a slice of its own) moved to `daw_analysis::slice_offsets`, so both follow it.
- `daw quantize` has no `--threshold`; it uses 15%, the default in the browser. Snap at 1 bar has no CLI grid. With Snap off the grid is 1/16, as for notes. The settings and the preview are in the Clip tab of the lower panel, which `Q` opens.
- One clip at a time: with several audio clips selected, `Q` shows `Select one audio clip`.

---

## 3. Edge Cases

| Situation | What happens |
| :--- | :--- |
| Tuner receives silence, DC offset, or noisy room rumble | RMS `< -55 dBFS` or YIN `d'(tau) >= 0.15` displays `--` instead of jumping randomly |
| User stops 100 ms into Loop Pass 4 | Discards trailing pass `k >= 1` because `< min(beat_samples, floor(loop_len / 4))`; keeps Pass 3 active |
| Loop recording runs for many passes | Single continuous `AudioAsset` uploads 2 s chunks progressively; auto-stops before `MAX_ASSET_SAMPLES`; commits all retained passes (capped by `MAX_CLIPS` / `MAX_WRITES_PER_BATCH`) |
| User swipes back and forth over the same take region 10 times | Coalescing merges contiguous same-take fragments in the same `ChangeBatch` — zero clip explosion, zero `+3 dB` self-crossfades |
| Audio quantize detects `> 85` transients on a long stem | Fails closed with `Over 85 slices — raise threshold or split clip`; never partially mutates the clip |

---

## 4. Phases

| # | Phase | Result | Done when |
| :-- | :--- | :--- | :--- |
| 1 | `TunerSAB` (`64 KB` lock-free ring) + 4,096-sample YIN estimator in IO Worker + Transport toggle & `Audio ⚙` readout | Musicians tune guitars, 5-string bass (B0), and vocals right inside the DAW | Detects synthetic B0/E1/E2/A2/A4 sines within `±1 cent` at both `44.1` and `48 kHz` with `< 1 µs` and `0` allocs in `AudioWorklet` |
| 2 | Loop-Cycle Take Recording (Audio & MIDI, monotonic unwrapped clock) + Expandable Take Lanes & Quick-Swipe Comping (with fragment coalescing) | Record 4 chorus passes seamlessly and swipe the best comp | 4 looped takes share 1 `AudioAsset` with 0 dropped samples across loop wraps; quick-swipe comp undoes in 1 `Cmd+Z` with zero self-crossfades |
| 3 | In-Browser Audio Slice-Quantize (streaming IO Worker onset detection + `WasmCrdtEngine` `plan_quantized_slices`) | Press `Q` on an audio clip to tighten timing visually | Matches `daw quantize --mode slice` output bit-for-bit; fails closed cleanly at `> 85` slices |

**Phase 1 checks:** sines from B0 to E6 within 1 cent at 44.1 and 48 kHz, at any phase and detuning; a string with a louder second harmonic; silence, DC, noise and rumble read `--`; 0.16 µs per quantum and no allocations; a browser test in Chrome that tunes a synthetic B0. An estimate takes up to about 4 ms of the IO worker (noise, or the lowest notes). **Not checked:** a real instrument or interface, Safari and Firefox.

**Phase 2 checks, loop recording:** a microphone that hears the engine's own output 500 samples late gets every pass onto the exact sample it was played to, for starts inside, at and before the loop and for a stop just after a wrap; no allocations over 200,000 quanta of loop recording; a browser test that records three to four passes, with one asset and one undo. **Not checked:** a real instrument or interface.

**Phase 2, take lanes and comping: how it works.** Logic in `web/src/state/takes.ts` and `comp.ts`, rows in `web/src/ui/rowLayout.ts`.

- *Storage.* A take is a set of clips that together always cover what the take covered. A swipe cuts, mutes and joins them, and never removes material. So lanes, numbers and stacks stay the same after any swipe.
- *What is one take.* Fragments cut in the browser (swipe or `Cmd+E`) share the timestamp and counter of their UUIDv7. Clips without that are matched by asset and origin (`start - asset_offset`), or by name and origin for notes. Passes of a loop share the asset but not the origin. Within a stack, neighbouring clips of one asset with near origins, such as quantized slices, are one take too. Clips that overlap by more than a crossfade never are.
- *What is a stack.* The 50% rule compares whole takes, not fragments, so a short fragment cannot fall out of its group.
- *Rows.* The canvas and the headers read one row table with sub-rows of any kind; automation lanes (PRD 0012 §3.4) can add theirs.

**Changes from §2.2:**

- The badge shows and hides the lanes and no longer opens the take menu. That menu is on right-click, and `⇧T` toggles the lanes of the selected track.
- A take that ends in the middle of a swipe hands over 8 ms before its end, because it has nothing left to fade out with. Where the *outgoing* take has no material left, there is a hard cut.
- A remainder shorter than 40 ms goes to the swiped take, if it has material there.
- Joining needs the same name, gain and origin, and no fade over 8 ms at the cut. Otherwise the fragments stay apart and meet without an overlap. Only cuts next to the swipe are joined, so a `Cmd+E` elsewhere stays.
- Notes move with their fragment. A note belongs to the fragment in which it starts, and ends at the cut. A swipe that needs over 1,024 writes (a take with many notes) is refused with a notice.
- `T`, and the take menu, act on the range of the selected fragment once a take is comped.
- Dragging a comped clip moves its comp with all of its takes, up to where every take is cut.

**Limits:** a fade over 8 ms that is itself cut by a swipe comes back shorter. Two people who swipe the same bars at once can leave two takes audible there until the next swipe. A new recording over a comp mutes it, as it does any clip; undo brings it back. If the parts that make two passes of one recording overlap are deleted, what is left counts as one take.

**Checks:** 18 random runs of 120 audio swipes and 5 of 100 note swipes, over loop passes, separate assets and takes of different lengths, that check one audible take everywhere, no gaps, no join left undone, no self-crossfade, unchanged lanes and one batch each; a browser test that records, swipes and undoes. **Not checked:** by ear, Safari and Firefox, touch.

**Phase 3 checks:** the streaming analysis against the old `detect_onsets` on made-up signals, with many settings and chunk sizes; WASM against native code for onsets at 7 thresholds and for plans (`fixtures/golden/audio_quantize_v1.json`); a browser test in Chrome that compares the clips on the server with those of `daw quantize`, and undoes once. **Not checked:** real recordings, a clip of many minutes, Safari and Firefox.

**Deferred to dedicated ADR ([`0025`](./0025-audio-warping.md)):** Elastic Audio / Warp Markers (time-stretching), because it introduces CRDT schema changes, CPU overhead, and RAM-budget trade-offs that warrant an independent spec.
**Out of scope:** Auto-Tune / real-time vocal pitch correction (separate creative FX PRD), polyphonic Melodyne-style pitch editing.
