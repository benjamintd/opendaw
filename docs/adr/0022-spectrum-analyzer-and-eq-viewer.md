# PRD 0022: Real-Time Spectrum Analyzer — EQ4 Overlay & Standalone `Spectrum` Utility

- **Status:** Implemented
- **Date:** 2026-12-30
- **Builds on:** ADR 0003 (zero-alloc audio thread, SAB ring buffers), ADR 0004 (`PluginCategory::Utility`), ADR 0008 (dark-studio Canvas graphs & tokens), PRD 0014 (`tunerRing.ts` lock-free analysis ring pattern), PRD 0016 (`EQ4` & `Utility` studio editors), PRD 0018 (drag-and-drop FX chain placement)

---

## 1. Summary

Mixing EQ moves and tonal balance by ear alone is much faster with visual frequency feedback—seeing resonant mud at 250 Hz, harshness at 3.5 kHz, or sub-bass buildup on the Master bus in real time.

This PRD adds:
1. A **real-time FFT spectrum overlay inside `EQ4`** (FabFilter Pro-Q style, pre/post toggle) drawn directly behind the existing EQ curve on the exact same `20 Hz – 20 kHz` log axis.
2. A **standalone `Spectrum` utility plugin (`daw://builtin/spectrum`)** (Ableton Live Spectrum style) that can be dropped anywhere in any track, bus, or Master FX chain to inspect the exact signal at that point in the chain—including **L+R / L/R / M/S** views, peak hold, freeze, and cursor frequency + musical note readout.

---

## 2. Architecture (Zero-Alloc Audio Thread)

Following the proven `tunerRing.ts` pattern from PRD 0014 §2.1, **no FFT ever runs on the `AudioWorklet` thread**:

1. **Lock-free Analysis Tap SAB (`web/src/audio/shared/spectrumRing.ts`):**
   - Fixed-size SPSC `SharedArrayBuffer` ring (e.g. `2` stereo tap channels × `4_096` frames = `64 KB` total) supporting simultaneous **pre** and **post** capture for the currently viewed `EQ4` or `Spectrum` plugin.
   - Main thread sends a lightweight `SetAnalysisTap { pluginId | null, capturePre: bool }` command over the existing `CommandRing` whenever an `EQ4` or `Spectrum` card is visible in `BottomDock` (and clears it when closed/hidden, so zero work happens when no analyzer is on screen).
2. **`daw-dsp` & `daw-worklet` Tap (`crates/daw-dsp/src/engine.rs`, `crates/daw-wasm/worklet/`):**
   - When the active tap matches the plugin currently executing in a track's chain, `daw-dsp` copies its 128-sample stereo pre/post buffers into a pre-allocated staging region in WASM memory (~2 µs/quantum, zero heap allocs).
   - `WorkletCore` writes those frames into the lock-free `spectrum` SAB ring.
   - `daw render` / offline export never enables the tap, so golden audio hashes stay **100% unchanged**.
3. **Off-Audio-Thread FFT Engine (`web/src/ui/plugins/spectrumFft.ts`):**
   - Pure-TS (or worker) radix-2 FFT (`2048` / `4096` samples, Hann window, `11.7 Hz` bin resolution at `48 kHz` / `4096`), log-frequency bin mapping (`20 Hz – 20 kHz`), configurable visual tilt (`0 / 3 / 4.5 dB/oct` pink-noise slope), exponential ballistics smoothing, and optional peak-hold curve.
   - Driven inside a `rAF` Canvas 2D loop at 60 Hz with **zero React state updates**.

---

## 3. Capabilities

### 3.1 `EQ4` Embedded Spectrum Viewer (Phase 1)

- Renders live FFT spectrum behind `eq4Graph.tsx` on the exact `20 Hz – 20 kHz` logarithmic axis using ADR 0008 tokens (`--alpha-22` translucent spectrum fill, `--alpha-62` spectrum contour, subtle peak-hold trace).
- Compact header pill inside `EQ4`: **`Post` | `Pre` | `Pre+Post` | `Off`** (default `Post`, `Pre` dimmed underneath in `Pre+Post` so you immediately see what the EQ removed or boosted).
- Hovering anywhere on the EQ4 graph shows the cursor's exact frequency, nearest musical note + cents (e.g. `248 Hz · B3`), and dBFS level.

### 3.2 Standalone `Spectrum` Utility Plugin (`daw://builtin/spectrum`, Phase 2)

- Registered in `crates/daw-model/src/plugins.rs` under `PluginCategory::Utility`, `latency_samples = 0`, pass-through audio (`DspNode` no-op; zero DSP pool RAM overhead, bit-exact passthrough).
- Insertable and draggable (PRD 0018) at any position in any Audio, MIDI, Bus, or Master FX chain so you can inspect pre-comp, post-drive, or final Master balance.
- **Bespoke ADR 0008 Editor (`SpectrumEditor.tsx`):**
  - High-resolution log-frequency Canvas 2D analyzer (`20 Hz – 20 kHz`, `-90..0 dBFS` grid) with live spectrum, decaying peak-hold curve, and crosshair cursor readout (`Hz · Note · dBFS`).
  - Controls: `Mode` (`Fill | Line | 1/3-Oct Bars`), `Channels` (`L+R | L/R | Mid/Side`), `Size` (`2048 | 4096`), `Slope` (`0 | 3 | 4.5 dB/oct`), `Hold` toggle, `Freeze` toggle (freezes current snapshot for A/B comparison!).
  - Compact **Expand** toggle for a wider detailed view inside `BottomDock` when mastering.

---

## 4. Edge Cases

| Situation | What happens |
| :--- | :--- |
| Multiple `EQ4` / `Spectrum` cards open in the same chain | Tap tracks the focused/hovered card (or last-clicked card) cleanly; switching focus retargets the single SAB tap with zero glitches |
| `EQ4` or `Spectrum` is bypassed | `Pre` and `Post` show the same bypassed dry spectrum; `Spectrum` plugin always passes audio through untouched |
| Transport is stopped (silence) | Spectrum decays smoothly to the `-90 dBFS` floor and stops redrawing once silent (zero idle GPU burn); still responds immediately to live MIDI / mic input monitoring |
| `daw render` / headless CLI | Tap is never active; `daw://builtin/spectrum` is an exact zero-latency passthrough with zero impact on golden PCM hashes |

---

## 5. Phases

| # | Phase | Result | Done when |
| :-- | :--- | :--- | :--- |
| 1 | Lock-free `spectrumRing.ts` SAB + `daw-dsp` / `daw-worklet` pre/post plugin tap + off-thread radix-2 FFT + **`EQ4` live spectrum overlay** (`Post`/`Pre`/`Pre+Post`/`Off`, peak hold, cursor Hz/note readout) | FabFilter Pro-Q–style real-time spectrum right behind EQ4 curves | Zero heap allocs in `zero_alloc`; golden hashes untouched; live 440 Hz sine peaks accurately at `440 Hz (A4)` in browser E2E |
| 2 | Standalone **`daw://builtin/spectrum`** pass-through `Utility` plugin + bespoke `SpectrumEditor.tsx` (`Fill`/`Line`/`1/3-Oct`, `L+R`/`L/R`/`M/S`, `2048`/`4096`, `Slope`, `Hold`, `Freeze`, expand view) | Drop a dedicated analyzer anywhere in any track, bus, or Master chain | Bit-exact passthrough in `daw-dsp` tests; `M/S` separates mono center from side stereo accurately; passes `tokens.test.ts` + Playwright E2E |

**Out of scope:** Multi-track collision overlay (showing two tracks' spectra simultaneously on one EQ — natural Phase 3 follow-up), spectrogram / waterfall view.
