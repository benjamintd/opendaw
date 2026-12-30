import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TEST_SESSION, createHarness, type HarnessOptions } from "../../state/testHarness";
import { DawApp } from "../DawApp";
import { eq4HzToX } from "./eq4Graph";

const EQ = "01940000-0000-7000-8000-000000000101";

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

async function mountEq4(opts: HarnessOptions = {}) {
  const h = createHarness(opts);
  render(<DawApp controller={h.controller} session={TEST_SESSION} />);
  await waitFor(() => expect(h.controller.getSnapshot().booted).toBe(true));
  fireEvent.keyDown(window, { key: "2" });
  return h;
}

function sine440(frames: number, amp = 0.5): Float32Array {
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) out[i] = amp * Math.sin((2 * Math.PI * 440 * i) / 48_000);
  return out;
}

describe("EQ4 embedded spectrum viewer (BEN-79)", () => {
  it("defaults to Post, switches Post | Pre | Pre+Post | Off, and sends SetAnalysisTap commands", async () => {
    const { audio } = await mountEq4();
    const card = within(screen.getByTestId(`device-card-${EQ}`));
    const postBtn = card.getByRole("button", { name: "Post" });
    const preBtn = card.getByRole("button", { name: "Pre" });
    const prePostBtn = card.getByRole("button", { name: "Pre+Post" });
    const offBtn = card.getByRole("button", { name: "Off" });

    expect(postBtn).toHaveAttribute("aria-pressed", "true");
    expect(audio.analysisTap).toEqual({ pluginId: EQ, capturePre: false });

    fireEvent.click(preBtn);
    expect(preBtn).toHaveAttribute("aria-pressed", "true");
    expect(audio.analysisTap).toEqual({ pluginId: EQ, capturePre: true });

    fireEvent.click(prePostBtn);
    expect(prePostBtn).toHaveAttribute("aria-pressed", "true");
    expect(audio.analysisTap).toEqual({ pluginId: EQ, capturePre: true });

    fireEvent.click(offBtn);
    expect(offBtn).toHaveAttribute("aria-pressed", "true");
    expect(audio.analysisTap).toEqual({ pluginId: null, capturePre: false });

    // Re-enabling returns to active tap.
    fireEvent.click(postBtn);
    expect(audio.analysisTap).toEqual({ pluginId: EQ, capturePre: false });
  });

  it("renders a live 440 Hz peak as A4 with zero React state updates and displays cursor readout on hover", async () => {
    const raf = installManualRaf();
    const { audio, controller } = await mountEq4();
    const canvas = screen.getByTestId(`eq4-spectrum-${EQ}`);
    const readout = screen.getByTestId(`eq4-cursor-readout-${EQ}`);
    const graphScreen = canvas.parentElement!;

    const storeRenders = vi.fn();
    const unsub = controller.subscribe(storeRenders);

    // Push 4096 samples of a 440 Hz sine into the mock analysis tap ring.
    const tone = sine440(4096, 0.5);
    audio.pushSpectrumSamples(tone, tone, tone, tone);
    raf.step(2);

    expect(storeRenders).not.toHaveBeenCalled();
    unsub();

    const peakHz = Number(canvas.getAttribute("data-peak-hz"));
    expect(Math.abs(peakHz - 440)).toBeLessThan(1.5);
    expect(canvas.getAttribute("data-peak-note")).toBe("A4");

    // Hovering at 440 Hz shows frequency, musical note, and dBFS level.
    fireEvent.pointerMove(graphScreen, { clientX: eq4HzToX(440), clientY: 60 });
    expect(readout.textContent).toContain("440 Hz");
    expect(readout.textContent).toContain("A4");
    expect(readout.textContent).toContain("dBFS");

    fireEvent.pointerLeave(graphScreen);
    expect(readout.textContent).toBe("");
  });

  it("follows hovered/focused card when multiple EQ4 cards are open and clears tap when closed", async () => {
    const { audio, controller } = await mountEq4();
    const trackId = controller.getSnapshot().selectedTrackId!;
    await act(() => controller.addPlugin(trackId, "daw://builtin/eq4"));

    const eqIds = Object.values(controller.getSnapshot().song.plugins)
      .filter((p) => !p.deleted && p.track_id === trackId && p.plugin_uri === "daw://builtin/eq4")
      .map((p) => p.id);
    expect(eqIds).toHaveLength(2);
    const [firstEq, secondEq] = eqIds;

    // Adding the second EQ4 focuses it, retargeting the single SAB tap.
    expect(audio.analysisTap.pluginId).toBe(secondEq);

    // Hovering the first EQ4 card retargets the tap cleanly to the first EQ4.
    const firstEditor = screen.getByTestId(`eq4-editor-${firstEq}`);
    fireEvent.pointerEnter(firstEditor);
    expect(audio.analysisTap.pluginId).toBe(firstEq);

    // Leaving hover falls back to focused card (secondEq).
    fireEvent.pointerLeave(firstEditor);
    expect(audio.analysisTap.pluginId).toBe(secondEq);

    // Closing the bottom dock unmounts all EQ4 cards and clears the tap.
    fireEvent.keyDown(window, { key: "2" });
    expect(audio.analysisTap).toEqual({ pluginId: null, capturePre: false });
  });

  it("decays smoothly to floor in silence and stops redrawing idle frames", async () => {
    const raf = installManualRaf();
    const clearRect = vi.fn();
    const fakeCtx = {
      setTransform: vi.fn(),
      clearRect,
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      rect: vi.fn(),
      clip: vi.fn(),
      fillText: vi.fn(),
      measureText: vi.fn(() => ({ width: 0 })),
      setLineDash: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      font: "",
      textAlign: "left",
      textBaseline: "top",
      globalAlpha: 1,
    } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(fakeCtx);

    const { audio } = await mountEq4();
    const tone = sine440(4096, 0.5);
    audio.pushSpectrumSamples(tone);
    raf.step(2);
    expect(clearRect.mock.calls.length).toBeGreaterThan(0);

    // Feed silence long enough to decay completely to -90 dBFS floor.
    const silence = new Float32Array(4096);
    audio.pushSpectrumSamples(silence);
    raf.step(120, 50);

    const callsAtFloor = clearRect.mock.calls.length;
    raf.step(30, 16.67);
    expect(clearRect.mock.calls.length).toBe(callsAtFloor);
  });

  it("allows viewers to toggle their local spectrum display mode without mutating song state", async () => {
    const { audio, sync } = await mountEq4({ sync: { role: "viewer" } });
    const card = within(screen.getByTestId(`device-card-${EQ}`));
    fireEvent.click(card.getByRole("button", { name: "Pre+Post" }));
    expect(card.getByRole("button", { name: "Pre+Post" })).toHaveAttribute("aria-pressed", "true");
    expect(audio.analysisTap).toEqual({ pluginId: EQ, capturePre: true });
    expect(sync.appliedBatches).toHaveLength(0);
  });
});
