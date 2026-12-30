/** Standalone Spectrum utility plugin E2E test (PRD 0022 Phase 2 / BEN-80). */

import { expect } from "@playwright/test";
import {
  addTrack,
  agentWorkspace,
  chooseOption,
  join,
  meterIsLit,
  readHealth,
  serverSong,
  uniqueSong,
  writeToneWav,
  test,
} from "./helpers.ts";

const SPECTRUM_COMPACT_WIDTH = 384;
const hzToNormX = (hz: number) => Math.log10(hz / 20) / 3;

test("inserts standalone Spectrum plugin, detects live 440 Hz A4 peak, and verifies M/S, 1/3-Oct, Freeze, and Expand", async ({
  browser,
}, info) => {
  test.setTimeout(90_000);
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);

  await addTrack(page, "audio track");
  const header = page.locator("[data-testid^=track-header-]").first();
  const trackName = (await header.locator(".daw-track-header__name").textContent())!;
  await expect.poll(async () => (await serverSong(song)).cells.some((c) => c.value.value === trackName)).toBe(true);

  // Import a pure 440 Hz mono sine WAV onto the audio track.
  const agent = await agentWorkspace(song, info);
  const wav = info.outputPath("spectrum-440hz.wav");
  writeToneWav(wav, 8);
  agent.daw("pull", song, "--server", new URL(page.url()).origin);
  agent.daw("import", wav, "--track", trackName, "--at-bar", "1");
  agent.daw("push", "-m", "Add 440 Hz reference sine for Spectrum");

  // Open Effects dock and insert the standalone Spectrum utility plugin on the audio track.
  await page.keyboard.press("2");
  await chooseOption(page.getByLabel("Add Plugin"), "Spectrum");

  const canvas = page.locator("[data-testid^=spectrum-canvas-]").first();
  await expect(canvas).toBeVisible();
  const card = page.locator("[data-testid^=device-card-]").filter({ has: canvas });

  // Start playback and verify live FFT peaks accurately at 440 Hz (A4).
  await page.getByRole("button", { name: "Play" }).click();
  await expect.poll(() => meterIsLit(page, trackName), { intervals: [50] }).toBe(true);

  await expect
    .poll(async () => {
      const hz = Number(await canvas.getAttribute("data-peak-hz"));
      const note = await canvas.getAttribute("data-peak-note");
      return { inRange: Number.isFinite(hz) && Math.abs(hz - 440) <= 6, note };
    })
    .toEqual({ inRange: true, note: "A4" });

  // The 440 Hz column is filled well up from the floor. The grid alone would only cross it in five thin lines.
  const x440 = hzToNormX(440) * SPECTRUM_COMPACT_WIDTH;
  const filled = await canvas.evaluate((el, targetX) => {
    const c = el as HTMLCanvasElement;
    const ctx = c.getContext("2d")!;
    const scale = c.width / 384;
    const col = Math.max(0, Math.min(c.width - 1, Math.round(targetX * scale)));
    const { data } = ctx.getImageData(col, 0, 1, c.height);
    let opaque = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] > 0) opaque += 1;
    return opaque / c.height;
  }, x440);
  expect(filled).toBeGreaterThan(0.5);

  // Hover near 440 Hz and verify crosshair cursor readout (Hz · Note · dBFS).
  const compactBox = (await canvas.boundingBox())!;
  await page.mouse.move(compactBox.x + x440, compactBox.y + compactBox.height * 0.4);
  const readout = card.locator("[data-testid^=spectrum-cursor-readout-]");
  await expect(readout).toContainText("A4");
  await expect(readout).toContainText("dBFS");

  // Switch to M/S mode: mono center 440 Hz peaks in Mid (A4) with zero Side peak.
  await card.getByRole("button", { name: "M/S", exact: true }).click();
  await expect(canvas).toHaveAttribute("data-channel-mode", "ms");
  await expect(card.locator("[data-testid^=spectrum-legend-]")).toContainText("M");
  await expect(card.locator("[data-testid^=spectrum-legend-]")).toContainText("S");
  await expect.poll(() => canvas.getAttribute("data-peak-note")).toBe("A4");
  expect(await canvas.getAttribute("data-secondary-peak-hz")).toBeNull();

  // Switch to 1/3-Oct mode and verify 440 Hz tone peaks in the 400 Hz ISO 1/3-octave band.
  await card.getByRole("button", { name: "1/3-Oct", exact: true }).click();
  await expect(canvas).toHaveAttribute("data-display-mode", "third_oct");
  await expect.poll(() => canvas.getAttribute("data-peak-band-hz")).toBe("400");

  // Freeze A/B snapshot while playing, then stop transport and verify frozen peak stays locked.
  await card.getByRole("button", { name: "Freeze", exact: true }).click();
  await expect(canvas).toHaveAttribute("data-frozen", "true");
  await expect
    .poll(async () => {
      const hz = Number(await canvas.getAttribute("data-frozen-peak-hz"));
      return Number.isFinite(hz) && Math.abs(hz - 440) <= 6;
    })
    .toBe(true);

  // Toggle Expand for wider mastering view and verify canvas width grows.
  await card.getByRole("button", { name: "Expand", exact: true }).click();
  await expect(canvas).toHaveAttribute("data-expanded", "true");
  const expandedBox = (await canvas.boundingBox())!;
  expect(expandedBox.width).toBeGreaterThan(compactBox.width + 200);

  // Stop playback: frozen snapshot remains locked while live peak decays cleanly.
  await page.getByRole("button", { name: "Stop" }).click();
  await expect
    .poll(async () => {
      const hz = Number(await canvas.getAttribute("data-frozen-peak-hz"));
      return Number.isFinite(hz) && Math.abs(hz - 440) <= 6;
    })
    .toBe(true);

  expect((await readHealth(page)).nanFaults).toBe(0);
});
