import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canDropOnTrack } from "../../state/dragSession";
import { TEST_SESSION, bootHarness, createHarness, type HarnessOptions } from "../../state/testHarness";
import { DawApp } from "../DawApp";
import { SPECTRUM_COMPACT_WIDTH, SPECTRUM_EXPANDED_WIDTH } from "./SpectrumEditor";
import { hzToNormX } from "./spectrumFft";

const SPECTRUM_URI = "daw://builtin/spectrum";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function installManualRaf() {
  let nextId = 1;
  const callbacks = new Map<number, FrameRequestCallback>();
  let nowMs = 0;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    const id = nextId++;
    callbacks.set(id, cb);
    return id;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    callbacks.delete(id);
  });
  return {
    step(frames = 1, dtMs = 16.67) {
      for (let f = 0; f < frames; f++) {
        nowMs += dtMs;
        const batch = [...callbacks.entries()];
        callbacks.clear();
        for (const [, cb] of batch) cb(nowMs);
      }
    },
  };
}

function makeFakeCanvasContext() {
  const clearRect = vi.fn();
  const fillRect = vi.fn();
  const stroke = vi.fn();
  const setLineDash = vi.fn();
  const ctx = {
    setTransform: vi.fn(),
    clearRect,
    fillRect,
    strokeRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    fillText: vi.fn(),
    measureText: vi.fn(() => ({ width: 0 })),
    setLineDash,
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    closePath: vi.fn(),
    fill: vi.fn(),
    stroke,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textAlign: "left",
    textBaseline: "top",
    globalAlpha: 1,
  } as unknown as CanvasRenderingContext2D;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx);
  return { ctx, clearRect, fillRect, stroke, setLineDash };
}

function sine(frames: number, freqHz: number, amp = 0.5): Float32Array {
  const out = new Float32Array(frames);
  const w = (2 * Math.PI * freqHz) / 48_000;
  for (let i = 0; i < frames; i++) out[i] = amp * Math.sin(w * i);
  return out;
}

/** Steps frames the way a running transport does, with new audio before each of them. */
function play(
  audio: { pushSpectrumSamples(l: Float32Array, r: Float32Array): void },
  raf: ReturnType<typeof installManualRaf>,
  left: Float32Array,
  right: Float32Array,
  frames: number,
) {
  for (let i = 0; i < frames; i++) {
    audio.pushSpectrumSamples(left, right);
    raf.step(1);
  }
}

async function mountSpectrum(opts: HarnessOptions & { onMaster?: boolean } = {}) {
  const { onMaster = false, ...harnessOpts } = opts;
  const maker = await bootHarness();
  const song = maker.crdt.getSongState();
  const targetTrack = onMaster
    ? song.tracks[song.meta.master_track_id]
    : Object.values(song.tracks).find((t) => t.kind === "audio" && !t.deleted)!;
  await maker.controller.addPlugin(targetTrack.id, SPECTRUM_URI);

  const h = createHarness({ song: structuredClone(maker.crdt.getSongState()), ...harnessOpts });
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  fireEvent.keyDown(window, { key: "2" });
  act(() => h.controller.selectTrack(targetTrack.id));

  const plugin = Object.values(h.crdt.getSongState().plugins).find(
    (p) => !p.deleted && p.track_id === targetTrack.id && p.plugin_uri === SPECTRUM_URI,
  )!;
  const card = within(screen.getByTestId(`device-card-${plugin.id}`));
  const canvas = screen.getByTestId(`spectrum-canvas-${plugin.id}`) as HTMLCanvasElement;
  const readout = screen.getByTestId(`spectrum-cursor-readout-${plugin.id}`);
  return { ...h, trackId: targetTrack.id, pluginId: plugin.id, card, canvas, readout };
}

describe("Standalone Spectrum utility plugin (BEN-80)", () => {
  it("renders on Audio or Master tracks, peaks accurately at 440 Hz / A4 with zero React re-renders, and shows crosshair readout", async () => {
    const raf = installManualRaf();
    const { audio, controller, pluginId, canvas, readout } = await mountSpectrum({ onMaster: true });

    expect(audio.analysisTap).toEqual({ pluginId, capturePre: false });
    expect(canvas).toHaveAttribute("data-display-mode", "fill");
    expect(canvas).toHaveAttribute("data-channel-mode", "lr_sum");
    expect(canvas).toHaveAttribute("data-fft-size", "4096");
    expect(canvas).toHaveAttribute("data-slope", "3");
    expect(canvas).toHaveAttribute("data-hold", "false");
    expect(canvas).toHaveAttribute("data-frozen", "false");
    expect(canvas).toHaveAttribute("data-expanded", "false");

    const storeRenders = vi.fn();
    const unsub = controller.subscribe(storeRenders);

    const tone = sine(4096, 440, 0.5);
    play(audio, raf, tone, tone, 3);

    expect(storeRenders).not.toHaveBeenCalled();
    unsub();

    expect(Math.abs(Number(canvas.getAttribute("data-peak-hz")) - 440)).toBeLessThan(1.5);
    expect(canvas.getAttribute("data-peak-note")).toBe("A4");

    const x440 = hzToNormX(440) * SPECTRUM_COMPACT_WIDTH;
    fireEvent.pointerMove(canvas.parentElement!, { clientX: x440, clientY: 60 });
    expect(readout.textContent).toContain("440 Hz");
    expect(readout.textContent).toContain("A4");
    expect(readout.textContent).toContain("dBFS");

    fireEvent.pointerLeave(canvas.parentElement!);
    expect(readout.textContent).toBe("");
  });

  it("supports Fill | Line | 1/3-Oct, Size 2048 | 4096, Slope 0 | 3 | 4.5, and Expand toggle", async () => {
    const raf = installManualRaf();
    const { audio, pluginId, card, canvas } = await mountSpectrum();
    const screenEl = canvas.parentElement!;

    const tone1k = sine(4096, 1_000, 0.5);
    play(audio, raf, tone1k, tone1k, 4);

    // Switch Display Mode: Line -> 1/3-Oct -> Fill
    fireEvent.click(card.getByTestId(`spectrum-mode-${pluginId}-line`));
    expect(canvas).toHaveAttribute("data-display-mode", "line");
    raf.step(2);

    fireEvent.click(card.getByTestId(`spectrum-mode-${pluginId}-third-oct`));
    expect(canvas).toHaveAttribute("data-display-mode", "third_oct");
    play(audio, raf, tone1k, tone1k, 4);
    expect(canvas.getAttribute("data-peak-band-hz")).toBe("1000");

    // Switch FFT size to 2048 and verify 440 Hz still resolves accurately
    fireEvent.click(card.getByTestId(`spectrum-size-${pluginId}-2048`));
    expect(canvas).toHaveAttribute("data-fft-size", "2048");
    const tone440 = sine(4096, 440, 0.5);
    play(audio, raf, tone440, tone440, 4);
    expect(Math.abs(Number(canvas.getAttribute("data-peak-hz")) - 440)).toBeLessThan(2.0);
    expect(canvas.getAttribute("data-peak-band-hz")).toBe("400");

    // Switch Slope: 0 -> 4.5 -> 3
    fireEvent.click(card.getByTestId(`spectrum-slope-${pluginId}-0`));
    expect(canvas).toHaveAttribute("data-slope", "0");
    fireEvent.click(card.getByTestId(`spectrum-slope-${pluginId}-4-5`));
    expect(canvas).toHaveAttribute("data-slope", "4.5");
    raf.step(2);

    // Expand toggle widens the screen cleanly from 384px to 640px
    expect(screenEl).toHaveStyle({ width: `${SPECTRUM_COMPACT_WIDTH}px` });
    fireEvent.click(card.getByTestId(`spectrum-expand-${pluginId}`));
    expect(canvas).toHaveAttribute("data-expanded", "true");
    expect(screenEl).toHaveStyle({ width: `${SPECTRUM_EXPANDED_WIDTH}px` });
    raf.step(2);
    expect(canvas.width).toBeGreaterThanOrEqual(SPECTRUM_EXPANDED_WIDTH);

    fireEvent.click(card.getByTestId(`spectrum-expand-${pluginId}`));
    expect(canvas).toHaveAttribute("data-expanded", "false");
    expect(screenEl).toHaveStyle({ width: `${SPECTRUM_COMPACT_WIDTH}px` });
  });

  it("accurately separates L/R and Mid/Side channels and shows channel legend + dual readout", async () => {
    const raf = installManualRaf();
    const { audio, pluginId, card, canvas, readout } = await mountSpectrum();

    const tone440 = sine(4096, 440, 0.5);
    const tone1k = sine(4096, 1_000, 0.5);
    const tone1kInv = new Float32Array(4096);
    for (let i = 0; i < 4096; i++) tone1kInv[i] = -tone1k[i];

    // 1. L/R split: Left = 440 Hz (A4), Right = 1000 Hz (B5)
    fireEvent.click(card.getByTestId(`spectrum-ch-${pluginId}-lr-split`));
    expect(canvas).toHaveAttribute("data-channel-mode", "lr_split");
    expect(card.getByTestId(`spectrum-legend-${pluginId}`)).toHaveTextContent("LR");

    play(audio, raf, tone440, tone1k, 4);
    expect(canvas.getAttribute("data-peak-note")).toBe("A4");
    expect(canvas.getAttribute("data-secondary-peak-note")).toBe("B5");

    fireEvent.pointerMove(canvas.parentElement!, { clientX: hzToNormX(440) * SPECTRUM_COMPACT_WIDTH, clientY: 50 });
    expect(readout.textContent).toContain("L ");
    expect(readout.textContent).toContain("R ");

    // 2. M/S mode: mono center (L == R @ 440 Hz) -> Mid peaks at A4, Side is silent (no secondary peak)
    fireEvent.click(card.getByTestId(`spectrum-ch-${pluginId}-ms`));
    expect(canvas).toHaveAttribute("data-channel-mode", "ms");
    expect(card.getByTestId(`spectrum-legend-${pluginId}`)).toHaveTextContent("MS");

    play(audio, raf, tone440, tone440, 4);
    expect(canvas.getAttribute("data-peak-note")).toBe("A4");
    expect(canvas.getAttribute("data-secondary-peak-hz")).toBeNull();

    // 3. M/S mode: inverted stereo (L == -R @ 1000 Hz) -> Mid is silent, Side peaks at 1000 Hz (B5)
    play(audio, raf, tone1k, tone1kInv, 4);
    expect(canvas.getAttribute("data-peak-hz")).toBeNull();
    expect(Math.abs(Number(canvas.getAttribute("data-secondary-peak-hz")) - 1_000)).toBeLessThan(2.0);
    expect(canvas.getAttribute("data-secondary-peak-note")).toBe("B5");

    // 4. M/S mode: mixed stereo (L = 440 + 1000, R = 440 - 1000) -> Mid = A4, Side = B5
    const mixL = new Float32Array(4096);
    const mixR = new Float32Array(4096);
    for (let i = 0; i < 4096; i++) {
      mixL[i] = 0.5 * (tone440[i] + tone1k[i]);
      mixR[i] = 0.5 * (tone440[i] - tone1k[i]);
    }
    play(audio, raf, mixL, mixR, 4);
    expect(canvas.getAttribute("data-peak-note")).toBe("A4");
    expect(canvas.getAttribute("data-secondary-peak-note")).toBe("B5");

    fireEvent.pointerMove(canvas.parentElement!, { clientX: hzToNormX(440) * SPECTRUM_COMPACT_WIDTH, clientY: 50 });
    expect(readout.textContent).toContain("M ");
    expect(readout.textContent).toContain("S ");
  });

  it("supports Hold and immutable Freeze A/B snapshots while settling to zero idle redraws in silence", async () => {
    const raf = installManualRaf();
    const { clearRect, setLineDash } = makeFakeCanvasContext();
    const { audio, pluginId, card, canvas } = await mountSpectrum();

    const tone440 = sine(4096, 440, 0.5);
    play(audio, raf, tone440, tone440, 8);
    expect(clearRect.mock.calls.length).toBeGreaterThan(0);

    // Freeze captures 440 Hz A/B reference snapshot and stays immutable when live tone changes to 1 kHz.
    fireEvent.click(card.getByTestId(`spectrum-freeze-${pluginId}`));
    expect(canvas).toHaveAttribute("data-frozen", "true");
    expect(card.getByTestId(`spectrum-legend-${pluginId}`)).toHaveTextContent("A/B");
    raf.step(2);
    expect(Math.abs(Number(canvas.getAttribute("data-frozen-peak-hz")) - 440)).toBeLessThan(2.0);
    expect(setLineDash).toHaveBeenCalledWith([4, 3]);

    const tone1k = sine(4096, 1_000, 0.5);
    play(audio, raf, tone1k, tone1k, 6);
    expect(Math.abs(Number(canvas.getAttribute("data-peak-hz")) - 1_000)).toBeLessThan(2.0);
    expect(Math.abs(Number(canvas.getAttribute("data-frozen-peak-hz")) - 440)).toBeLessThan(2.0);

    // Unfreeze clears A/B snapshot.
    fireEvent.click(card.getByTestId(`spectrum-freeze-${pluginId}`));
    expect(canvas).toHaveAttribute("data-frozen", "false");
    raf.step(2);
    expect(canvas.getAttribute("data-frozen-peak-hz")).toBeNull();

    // Turn Hold ON, feed silence -> settles to zero idle redraws.
    fireEvent.click(card.getByTestId(`spectrum-hold-${pluginId}`));
    expect(canvas).toHaveAttribute("data-hold", "true");
    const silence = new Float32Array(4096);
    audio.pushSpectrumSamples(silence, silence, silence, silence);
    raf.step(140, 50);

    const callsAtSettled = clearRect.mock.calls.length;
    raf.step(30, 16.67);
    expect(clearRect.mock.calls.length).toBe(callsAtSettled);
  });

  it("keeps held peaks through Expand, Size, Slope and a detour of the tap to EQ4, and drops them on a channel change", async () => {
    const raf = installManualRaf();
    const { ctx, clearRect } = makeFakeCanvasContext();
    // Only this canvas draws, not EQ4 or the timeline.
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
      return (this.dataset.testid?.startsWith("spectrum-canvas-") ? ctx : null) as never;
    });
    const { audio, controller, trackId, pluginId, card, canvas } = await mountSpectrum();
    const screenEl = canvas.parentElement!;
    const lineTo = vi.mocked(ctx.lineTo);
    /** Highest point drawn by the next frame. The top grid line, at -15 dB, is at y = 29. */
    const topY = () => {
      lineTo.mockClear();
      const before = clearRect.mock.calls.length;
      fireEvent.pointerLeave(screenEl);
      raf.step(1);
      expect(clearRect.mock.calls.length).toBeGreaterThan(before);
      return Math.min(...lineTo.mock.calls.map(([, y]) => y));
    };
    const silence = new Float32Array(4096);
    const tone = sine(4096, 1_000, 0.9);

    fireEvent.click(card.getByTestId(`spectrum-hold-${pluginId}`));
    play(audio, raf, tone, tone, 10);
    for (let i = 0; i < 100; i++) {
      audio.pushSpectrumSamples(silence, silence);
      raf.step(1, 50);
    }
    expect(topY()).toBeLessThan(5);

    fireEvent.click(card.getByTestId(`spectrum-expand-${pluginId}`));
    raf.step(1);
    fireEvent.click(card.getByTestId(`spectrum-size-${pluginId}-2048`));
    raf.step(1);
    fireEvent.click(card.getByTestId(`spectrum-slope-${pluginId}-0`));
    raf.step(1);
    expect(topY()).toBeLessThan(5);

    // The other plugin is loud at 10 kHz: none of it may reach this one.
    const eqId = Object.values(controller.getSnapshot().song.plugins).find(
      (p) => !p.deleted && p.track_id === trackId && p.plugin_uri === "daw://builtin/eq4",
    )!.id;
    fireEvent.pointerEnter(screen.getByTestId(`eq4-editor-${eqId}`));
    const other = sine(4096, 10_000, 0.9);
    play(audio, raf, other, other, 5);
    fireEvent.pointerLeave(screen.getByTestId(`eq4-editor-${eqId}`));
    fireEvent.pointerEnter(screen.getByTestId(`spectrum-editor-${pluginId}`));
    play(audio, raf, silence, silence, 5);
    expect(topY()).toBeLessThan(5);
    const x10k = hzToNormX(10_000) * SPECTRUM_EXPANDED_WIDTH;
    expect(lineTo.mock.calls.filter(([x, y]) => Math.abs(x - x10k) < 3 && y < 25)).toEqual([]);

    fireEvent.click(card.getByTestId(`spectrum-ch-${pluginId}-ms`));
    raf.step(1);
    expect(topY()).toBeGreaterThan(20);
  });

  it("drops on Audio, MIDI, Bus and Master chains", async () => {
    const h = await bootHarness();
    await h.controller.addTrack("synth");
    const song = () => h.crdt.getSongState();
    const payload = { kind: "browser_item", pluginUri: SPECTRUM_URI, category: "utility" } as const;
    const tracks = Object.values(song().tracks).filter((t) => !t.deleted);
    expect(new Set(tracks.map((t) => t.kind))).toEqual(new Set(["audio", "midi", "bus", "master"]));
    for (const track of tracks) {
      expect(canDropOnTrack(song(), payload, track.id, false, "editor"), track.name).toMatchObject({ ok: true });
    }
  });

  it("coordinates tap focus cleanly alongside EQ4 and clears tap when dock closes", async () => {
    const { audio, controller, trackId, pluginId } = await mountSpectrum();
    const eqId = Object.values(controller.getSnapshot().song.plugins).find(
      (p) => !p.deleted && p.track_id === trackId && p.plugin_uri === "daw://builtin/eq4",
    )!.id;

    // Hovering EQ4 switches tap to EQ4; hovering Spectrum switches tap back to Spectrum (capturePre: false).
    fireEvent.pointerEnter(screen.getByTestId(`eq4-editor-${eqId}`));
    expect(audio.analysisTap).toEqual({ pluginId: eqId, capturePre: false });

    fireEvent.pointerLeave(screen.getByTestId(`eq4-editor-${eqId}`));
    fireEvent.pointerEnter(screen.getByTestId(`spectrum-editor-${pluginId}`));
    expect(audio.analysisTap).toEqual({ pluginId, capturePre: false });

    // Closing BottomDock unmounts both cards and clears the tap.
    fireEvent.keyDown(window, { key: "2" });
    expect(audio.analysisTap).toEqual({ pluginId: null, capturePre: false });
  });

  it("allows viewers to toggle every local display control without mutating song state", async () => {
    const { sync, pluginId, card, canvas } = await mountSpectrum({ sync: { role: "viewer" } });

    fireEvent.click(card.getByTestId(`spectrum-mode-${pluginId}-third-oct`));
    fireEvent.click(card.getByTestId(`spectrum-ch-${pluginId}-ms`));
    fireEvent.click(card.getByTestId(`spectrum-size-${pluginId}-2048`));
    fireEvent.click(card.getByTestId(`spectrum-slope-${pluginId}-4-5`));
    fireEvent.click(card.getByTestId(`spectrum-hold-${pluginId}`));
    fireEvent.click(card.getByTestId(`spectrum-freeze-${pluginId}`));
    fireEvent.click(card.getByTestId(`spectrum-expand-${pluginId}`));

    expect(canvas).toHaveAttribute("data-display-mode", "third_oct");
    expect(canvas).toHaveAttribute("data-channel-mode", "ms");
    expect(canvas).toHaveAttribute("data-fft-size", "2048");
    expect(canvas).toHaveAttribute("data-slope", "4.5");
    expect(canvas).toHaveAttribute("data-hold", "true");
    expect(canvas).toHaveAttribute("data-frozen", "true");
    expect(canvas).toHaveAttribute("data-expanded", "true");
    expect(sync.appliedBatches).toHaveLength(0);
  });
});
