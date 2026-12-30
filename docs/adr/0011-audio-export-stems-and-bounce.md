# PRD 0011: Audio Export, Stems & Bounce-in-Place

- **Status:** In progress. Built: phase 1 (master mix and selected track, WAV 16/24/32) and phase 2a (all stems `.zip`, `daw render --stems`, muted selected-track fix). Next: 2b (peak/LUFS normalization & bounce-in-place). Then 3.
- **Date:** 2026-12-29, stems specified 2026-12-30
- **Builds on:** ADR 0003 (`OfflineRenderer`, `TrackTap`, `daw-worklet`, OPFS cache), ADR 0005 (`daw render`, `daw-analysis` LUFS/True Peak), ADR 0008 (UI rules & Right Drawer), PRD 0010 (Editor/Owner export permission & 10 GB quota)

---

## 1. Summary

Today, an AI agent can render a song to WAV via `daw render`, and the engine already has a bit-exact `OfflineRenderer` with single-pass `TrackTap`. A human in the browser has **no way to get audio out of the DAW**.

Export closes the loop: download a stereo mix (WAV 16/24/32-bit, or FLAC/AAC in Phase 3), export individual stems as a ZIP archive, or bounce a track in place to commit a synth or heavy FX chain to audio.

### Where we are today

| Today | Why it has to change |
| :--- | :--- |
| Only `daw-cli` can render a song to WAV | Browser users cannot share a mix, send stems to a mixing engineer, or archive a master |
| `daw-worklet` renders real-time only; browser has no offline render worker | Exporting must never stall the main thread or glitch live playback |
| `daw-dsp::OfflineRenderer::render_range` materializes the entire output in RAM (`Vec<f32>`) and cannot be cancelled mid-render | A 1-hour stereo render (`1.38 GB`) or 40-track stems would OOM `wasm32` linear memory |
| No browser loudness normalization or 16-bit TPDF dithering | Raw `f32` bounces can clip on playback or lack streaming loudness targets |
| MIDI tracks and heavy FX chains always compute live | No way to commit a synth/drum part to audio for slicing, fades, or freeing CPU |

---

## 2. Principles

1. **Bit-exact engine parity.** Browser export runs the exact same Rust `daw-dsp` offline engine (via a lazy-loaded Web Worker WASM module) and the exact same pure-Rust WAV/TPDF encoder as `daw render`. Same song, same SHA-256 across all 6 golden fixtures (including `instruments`).
2. **O(1) bounded memory & cancellable streaming.** Rendering streams quantum-by-quantum (`OfflineSession::step`), meters loudness/true-peak incrementally, and spools PCM/WAV/ZIP output to OPFS `/export-tmp/<job_id>/` so even a 1-hour mix or 40-track stem export never exhausts `wasm32` or browser JS RAM and cancels cleanly within 1 batch (`<= 256` quanta).
3. **Fail closed on missing audio.** Never silently substitute zeros for an unhydrated R2 chunk or missing `AudioAsset` descriptor during export; hydrate every overlapping chunk over the exact PDC-extended window, verify BLAKE3 + byte length, and abort clearly on any error.
4. **Honest loudness & headroom.** Show post-render Integrated Loudness (`LUFS`), True Peak (`dBTP`), and any `nan_guard_faults` right in the completion state so clipping or DSP faults are never hidden.

---

## 3. Capabilities & Exact Contracts

### 3.1 Export Mix & Stems

| Option | Values | Notes |
| :--- | :--- | :--- |
| **Range** | `Entire song` (`0` to max active clip/note end + optional tail), `Loop` (enabled only when loop range is set), `Custom bars` (`A..B`) | Automatic `+2.0 s` (`96_000` samples) reverb/delay tail toggle (default ON for `Entire song`, OFF for `Loop`). Range clamped to `MAX_SONG_SAMPLES` (`172_800_000`). |
| **Source** | `Master mix`, `Selected track`, `All tracks (stems .zip)` | See §3.2 for exact mute/solo and tap semantics |
| **Format** | `WAV 24-bit` (default), `WAV 16-bit (TPDF dither)`, `WAV 32-bit float`; Phase 3: `FLAC 24-bit` (MIT pure Rust), `AAC / Opus` (WebCodecs) | All at `48_000 Hz` (`44.1 kHz` resample option in Phase 3) |
| **Loudness** | `Off` (raw), `Normalize Peak (-1.0 dBTP)`, `Normalize Loudness (-14.0 LUFS / -1.0 dBTP)` | Two-pass gain scaling using streaming `daw-analysis` (never alters CRDT song state; see §3.3) |

### 3.2 Mute / Solo, `TrackTap` Safety & Stem Alignment

- **Mute / Solo policy:**
  - `Master mix` & `All tracks (stems .zip)`: export the currently audible mix — if any track is soloed, only soloed non-Master tracks (and active buses feeding them) are active; muted tracks are omitted from `stems .zip` (zero silent waste files). §3.5 says which files the archive holds.
  - `Selected track` & `Bounce-in-Place`: compile a temporary snapshot forcing the target track audible (clearing `mute` on the target track and Master, and clearing `solo` across all tracks) so bouncing or solo-exporting a muted track works predictably. Built in 2a.
- **`TrackTap` NaN/Inf sanitization:** Every sample delivered to `TrackTap` passes through the same non-finite flush + `±2.0` (`+6.02 dBFS`) hard safety clamp as the Master output, incrementing `nan_guard_faults` on any fault.
- **Stem files, archive and null test:** see §3.5.

### 3.3 Exact Normalization & Deterministic 16-bit TPDF Dither

- **`Off`:** `gain_lin = 1.0`. No loudness pass needed; meters still run inline during the single render pass.
- **`Normalize Peak (-1.0 dBTP)`:** Pass 1 renders to OPFS `f32` spool while accumulating `TruePeakMeter` + `LufsMeter`. If `true_peak_dbtp` is `-inf` (digital silence), `gain_db = 0.0`; else `gain_db = -1.0 - true_peak_dbtp`. Pass 2 scales `f32` samples by `10^(gain_db / 20)` and encodes target format.
- **`Normalize Loudness (-14.0 LUFS / -1.0 dBTP)`:** Pass 1 measures `lufs` and `tp`. If `lufs` is finite (program `>= 400 ms` above `-70 LUFS` gate), `gain_db = min(-14.0 - lufs, -1.0 - tp)`; otherwise fall back to peak normalization capped at `+24.0 dB` (or `0.0 dB` on silence).
- **Stems normalization:** Compute a **single Master-derived `gain_db`** on Pass 1 and apply it uniformly across all stems in Pass 2 so relative mix balance is preserved.
- **Deterministic 16-bit TPDF Dither (`wav16`):**
  - PRNG: `SplitMix64` seeded with fixed constant `0x4441_5731_5450_4446` (`"DAW1TPDF"`).
  - Per stereo frame, draw 4 uniform `[0, 1)` `f32` values in exact order `(L_u1, L_u2, R_u1, R_u2)` via `(next_u64() >> 40) as f32 * (1.0 / 16_777_216.0)`.
  - Dither offset `d = u1 - u2` (`[-1, 1)` triangular PDF, `1 LSB` peak-to-peak).
  - Sample quantization: `round(clamp(x, -1.0, 1.0) * 32767.0 + d).clamp(-32768.0, 32767.0) as i16`.
  - Add `--format wav16` to `daw render` using the exact same shared encoder crate/module.

### 3.4 Bounce-in-Place (Track → New Audio Track)

- **Availability:** Enabled for `Audio` and `Midi` tracks (disabled for `viewer`, `Bus`, `Master`, or a `Midi` track with no active instrument plugin). Triggered from the Right Drawer `Export` tab (`Bounce track`) or track context menu (`Bounce in place`, added as an explicit ADR 0008 §2.6 single-item menu addition).
- **Pre-flight checks:** Verify active track count `< MAX_TRACKS` (`64`), active clip count `< MAX_CLIPS`, and song is non-empty on the target track.
- **Signal tap point:** Tap **post-inserts, pre-fader** via a 1-line `on_pre_fader` hook in `daw-dsp::engine` (immediately before track gain/pan). That way the bounced audio bakes in the instrument + insert FX while preserving clean mixing headroom!
- **Atomic CRDT commit:**
  1. Render target track offline in Export Worker (over its active clip range + optional tail, forcing the target track audible in the temporary snapshot).
  2. Feed rendered stereo `f32` PCM into existing `web/src/audio/io/assetWriter.ts` (`AssetWriter` + `uploadAsset`) to produce `96_000`-sample `PcmF32Le` chunks + `peaks_hash` and upload to R2.
  3. Commit **one atomic `ChangeBatch`** that:
     - Creates a **new `TrackKind::Audio` track** immediately below the source (`Rank::between/after`, rebalancing if needed), named `"<Source> (Bounce)"`, copying `gain_db`, `pan`, `color_rgb`, and `output_track_id` (with `0` plugins and `0` sends).
     - Registers the `AudioAsset` descriptor and creates the bounced `Clip` aligned to the rendered start sample (`gain_db = 0.0`, `mute = false`).
     - Sets `mute = true` and `solo = false` on the source track (never deletes source).
- **Quota & limit errors:** Handle PRD 0010 10 GB project storage quota (`413`) and DO `MAX_TOTAL_ASSETS = 4_096` (`400/409`) errors cleanly without partial CRDT commits.

### 3.5 Export All Stems (phase 2a)

**Why:** hand a song to a mixing engineer, or move it to another DAW. Drop every file at bar 1 and it sounds like the song.

**What you get:** one file, `<song>-<bpm>bpm-stems.zip` (no bpm if the tempo changes):

```text
light-rock-demo-108bpm-stems/
├── mix.wav                  master mix, with the Master effects
├── 01-drums.wav             everything that feeds Master directly:
├── 02-bass.wav              tracks, and buses with their effects
├── 05-vocal-bus.wav
└── inside-buses/            tracks already heard in a bus stem
    ├── 03-lead-vocal.wav
    └── 04-harmony.wav
```

**The rule that keeps it honest:** the files at the top level, added together, are the input of the Master. A track that goes into a bus is already in the bus's file, so its own file goes in `inside-buses/`. Loading everything at once must not double it by surprise. A reverb bus fed by sends is its own top-level stem; the tracks that send to it stay dry.

| Question | Answer |
| :--- | :--- |
| Where is a stem tapped? | After inserts, fader, pan and automation (`TrackTap`), before the Master's effects |
| Which tracks? | The audible ones, by the rules for mute and solo in §3.2. A muted track that only keys a sidechain gets no file, but still ducks the others |
| Which are skipped? | Muted tracks, buses that nothing audible feeds, and tracks with no clip in the range. An empty track whose Tape makes hiss is kept |
| How long are they? | All exactly as long as `mix.wav`, from the same start, stereo, 48 kHz. Plugin latency is already trimmed per track |
| Names | `<02d>-<slug>.wav`: number is the track's place on screen, slug is `sanitizeExportSlug` (`track` if nothing is left) |
| Format | The one chosen in the panel. Never normalized or limited in 2a |
| Too loud? | A stem can pass 0 dBFS when the mix does not. 16 and 24-bit files clip there, so the result says `2 stems clip` and 32-bit float is the way out. Levels are never changed silently |

**A send straight to Master** is allowed by the model and is not in the track's tap. The export still runs and says `Sends to Master not in stems`.

**How it is made**

- **One pass.** `OfflineSession::step` already calls the tap for every track and yields the Master in the same call. The exporter gets a list of tracks in place of `selected_track`, with one encoder (and dither state) each. No render per track.
- **Written once.** Every file's size is known before rendering (44 bytes + frames × bytes per frame), so every offset in the archive is too. The Worker writes each stem at its own place in one OPFS file, then fills in the CRC-32s. Nothing is spooled twice, and no stem is held in memory.
- **ZIP, stored, not compressed.** ZIP64 records are used only when the archive or an offset passes 4 GiB, as some unpackers handle plain ZIP better.
- **Needs OPFS sync access.** The in-memory fallback of phase 1 would not fit. Without it: `Stems need a newer browser`.
- **Space is checked first** with `navigator.storage.estimate()`. The panel shows the size before the start.
- **Missing audio still stops the export** (principle 3): chunks, pad samples and pack recordings of every exported track, and of any muted track that keys a sidechain.
- **CLI:** `daw render --stems <dir>` writes the same files into a folder, with one SHA-256 per file under `--json`. It excludes `--track` and `--out`.
- No change to the song format, the sync protocol or the server.

**Panel:** `Source` gets a third choice, `All stems (.zip)`. The line below it reads `6 files · 412 MB`. When done: the LUFS and dBTP of the mix, then `Save`. The range, tail, format and cancel controls stay as they are.

**Single files (BEN-96):** `Export audio…` on an audio clip saves it as 24-bit WAV with its gain and fades, without the track's effects. MIDI files: ADR 0009 §2.10.

**Not in 2a:** stems without fader or effects (dry), one stem per send, mono files, loudness normalization (2b).

---

## 4. Screen (Right Drawer `Export` Tab)

Export lives in the existing **`280 px` Right Drawer** (`Export` tab, never a `Popover` — popovers auto-dismiss on outside click or `Escape`, which would kill or hide an active render!).

- Triggered by a pure vector **Export icon** button in the Transport Bar (no text label) or `Cmd/Ctrl+Shift+E`; hidden for `viewer` per PRD 0010 §4.

```text
┌ Export ────────────────────────────── × ┐
│ Range    [ Entire song ▾ ] 001.1–033.1 │
│ Source   [ Master mix ▾  ]             │
│ Format   [ WAV 24-bit ▾  ] 48 kHz      │
│ Level    [ Off ▾         ] [✓] +2s tail│
│                                        │
│ [ Export ]        [ Bounce track ]     │
│                                        │
│ ████████████░░░░░░  64%  ·  Cancel     │
│                                        │
│ -13.8 LUFS · -1.1 dBTP       [ Save ]  │
└────────────────────────────────────────┘
```

- Follows ADR 0008 copy discipline: zero helper paragraphs, `tabular-nums` monospace readouts, compact inline status (`<= 8` words on errors).
- When `true_peak_dbtp` or `lufs` is unmeasurable (silence / `< 400 ms`), displays `-- LUFS · -- dBTP`.
- If `nan_guard_faults > 0`, appends `· N faults` highlighted in `--sem-record` (`#EF4444`); if `true_peak_dbtp >= 0.0`, highlights the dBTP value in `--sem-record`.
- Clicking **`Save`** triggers `showSaveFilePicker` (streaming directly from the OPFS spool file inside a fresh user gesture!) on Chromium, or creates an object URL from the OPFS `FileSystemFileHandle.getFile()` (zero JS heap copy!) on Safari/Firefox.

---

## 5. Architecture & System Fit

- **Zero CRDT or server schema changes** for Export (Bounce-in-Place reuses `PUT /assets/:hash`, `PUT /peaks/:hash`, and `ApplyBatch`).
- **Incremental `OfflineSession` in `daw-dsp`:** Refactor `daw-dsp::offline` to expose `OfflineSession::new(graph, range, opts)` and `step(max_quanta, &mut master_sink, &mut tap_sink) -> StepResult { done, frames_written, nan_guard_faults }`. Keep existing `render_range` as a thin wrapper so `daw-cli` and all existing tests remain unchanged.
- **Streaming metering in `daw-analysis`:** Add stateful `LufsMeter::push(&[f32]) / finish()` (`~288 KB`/hr of 100 ms momentary energies) and `TruePeakMeter::push(&[f32]) / finish()` (`192 B` FIR state). Gate `rustfft` behind `default = ["fft"]` so Export WASM compiles `daw-analysis` with `--no-default-features` (keeping binary size tiny).
- **Shared pure-Rust WAV / TPDF encoder:** Shared module used by both `daw-cli` and Export WASM (`wav16_tpdf`, `wav24`, `wavf32` RIFF/WAVE writers with streaming header finalization).
- **Lazy-loaded Export WASM (`crates/daw-wasm/export`, `~220 KB`):** Separate from `daw-client` (already `753 KB`) and omits the 32 MB real-time `ResidentPool`. Loaded on demand when the user opens Export or triggers Bounce-in-Place. Main Thread compiles the immutable `.dgrf` snapshot and posts it to the dedicated Export Worker.
- **Exact chunk hydration & OPFS lock discipline:**
  - Hydrate every chunk overlapping `[start, window_end)` where `window_end = align_up_128(end + pdc).max(start + align_up_128(end - start + pdc))` (matching `crates/daw-cli/src/audio.rs` verbatim), plus any ADR 0009 Phase 5 drum-pad assets once landed.
  - Verify BLAKE3 hash AND exact byte length (`frames * channels * 4`); fail closed if any active overlapping clip lacks an `AudioAsset` descriptor.
  - **OPFS concurrency:** Export Worker reads existing OPFS `/chunks/` strictly **read-only** via `getFile().arrayBuffer()` and **NEVER writes** to `/chunks/` or `/cache_lru.json` directly (preventing `SyncAccessHandle` lock races with `IoCore`). Missing chunks are requested via `IoCore` RPC (or fetched to `/export-tmp/<job_id>/` using a fresh token from `getToken()`, avoiding expiry on 5 min JWT / 15 min `asset_token`).
  - **OPFS scratch cleanup:** Delete `/export-tmp/<job_id>/` on download completion, cancel, or error, and sweep stale `/export-tmp/*` directories on Worker boot.

---

## 6. Edge Cases

| Situation | What happens |
| :--- | :--- |
| Song has zero clips/notes (empty) | Export button disabled (`Nothing to export`) |
| Missing `AudioAsset` descriptor, failed R2 fetch, or BLAKE3 / length mismatch | Render aborts before encoding (`Missing audio chunk — retry`); never exports silent holes |
| Collaborator edits the song while export is running | Renders the immutable `.dgrf` snapshot captured when Export started |
| User cancels mid-render | Worker aborts cleanly on the next quantum batch (`<= 256` quanta), closes & deletes `/export-tmp/<job_id>/` |
| Stems export with 40 tracks (> 4 GiB) | One archive in OPFS with ZIP64 records and bounded RAM; the panel shows the size before the start |
| Not enough browser storage for the stems | Does not start: `Needs 4.1 GB free` |
| Every track is muted, or none plays in the range | `Export` is disabled (`Nothing to export`) |
| Two tracks have the same name | The number keeps the files apart |
| Very long song (1 hour stereo WAV 24-bit ≈ 1.04 GB) | Spools to OPFS `/export-tmp/` in bounded chunks; `Save` streams via `showSaveFilePicker` or OPFS `File` handle with zero JS heap duplication |
| Bounce-in-Place hits 10 GB quota or `MAX_TOTAL_ASSETS = 4_096` | Aborts cleanly before CRDT commit (`Project storage limit reached` / `Asset limit reached`) |

---

## 7. Phases

| # | Phase | Result | Done when |
| :-- | :--- | :--- | :--- |
| 1 | `OfflineSession::step` + streaming `LufsMeter`/`TruePeakMeter` + shared WAV/TPDF encoder + lazy `crates/daw-wasm/export` + Export Worker + OPFS scratch + Right Drawer `Export` tab (`Master` & `Selected track`, `WAV 16/24/32`, `daw render --format wav16`) | Browser users download bit-exact WAV mixes with honest LUFS/dBTP readouts | Exported WAV SHA-256 matches `daw render` bit-for-bit on all **6** golden fixtures (including `instruments`); 1-hour render stays `< 64 MB` Worker RAM |
| 2a *(Built)* | Export all stems (§3.5): one-pass archive in the browser, `daw render --stems`, and `Selected track` that works on a muted track | A mixing engineer gets the whole song in one download | See the checks below |
| 2b *(Next)* | Peak/LUFS normalization (`Off` / `-1 dBTP` / `-14 LUFS`, one gain for the mix and all stems), and Bounce-in-Place (`on_pre_fader` tap + atomic track creation) | Producers match loudness and freeze MIDI/FX parts | Bounce-in-Place undoes in 1 `Cmd+Z` |
| 3 | Pure-Rust MIT FLAC 24-bit encoder (shared with `daw-cli`) + WebCodecs AAC/Opus (note: avoid LGPL LAME in MIT repo) + 44.1 kHz resample option | Ready-to-share lightweight mixes | Encoded FLAC/AAC play cleanly in Chrome, Safari, and macOS QuickLook |

**2a is done when:**

1. With 32-bit float, unity Master fader, no Master effects and no clipping, the top-level stems add up to `mix.wav` within `-120 dBFS`. The test song has a bus with effects, a reverb send, a muted pre-fader sidechain key and a limiter's latency.
2. Every WAV in the browser's archive has the same SHA-256 as the one from `daw render --stems`, with sampled instruments and pad samples, and `mix.wav` matches a plain master export.
3. The archive opens in macOS Archive Utility, Windows Explorer and `unzip -t`, also one above 4 GiB.
4. 64 tracks over an hour stay below 256 MB of Worker memory, recordings of sample packs not counted.
5. Cancel leaves nothing in `/export-tmp`, and a missing chunk leaves no archive.

**Out of scope:** DDP/CD mastering images, surround/Atmos stems, server-side cloud rendering (keeps hosting near \$0).
