/** Live EQ4 FFT spectrum analyzer E2E test (PRD 0022 Phase 1 / BEN-79). */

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

const EQ4_WIDTH = 304;
const hzToX = (hz: number) => (Math.log10(hz / 20) / 3) * EQ4_WIDTH;

test("displays a live 440 Hz sine peaking accurately at 440 Hz (A4) inside EQ4", async ({ browser }, info) => {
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
  const wav = info.outputPath("tone-440hz.wav");
  writeToneWav(wav, 6);
  agent.daw("pull", song, "--server", new URL(page.url()).origin);
  agent.daw("import", wav, "--track", trackName, "--at-bar", "1");
  agent.daw("push", "-m", "Add 440 Hz reference sine");

  // Open Effects dock and insert a 4-Band EQ.
  await page.keyboard.press("2");
  await chooseOption(page.getByLabel("Add Plugin"), "4-Band EQ");
  const canvas = page.locator("[data-testid^=eq4-spectrum-]").first();
  await expect(canvas).toBeVisible();

  // Start playback and verify the live FFT peaks at 440 Hz (A4) and draws visible pixels at the 440 Hz column.
  await page.getByRole("button", { name: "Play" }).click();
  await expect.poll(() => meterIsLit(page, trackName), { intervals: [50] }).toBe(true);

  await expect
    .poll(async () => {
      const hz = Number(await canvas.getAttribute("data-peak-hz"));
      const note = await canvas.getAttribute("data-peak-note");
      return { inRange: Number.isFinite(hz) && Math.abs(hz - 440) <= 6, note };
    })
    .toEqual({ inRange: true, note: "A4" });

  // Verify Canvas 2D drew non-transparent spectrum pixels around the 440 Hz X column.
  const x440 = hzToX(440);
  const hasSpectrumPixels = await canvas.evaluate((el, targetX) => {
    const c = el as HTMLCanvasElement;
    const ctx = c.getContext("2d")!;
    const scale = c.width / 304;
    const col = Math.max(0, Math.min(c.width - 1, Math.round(targetX * scale)));
    const { data } = ctx.getImageData(col, 0, 1, c.height);
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] > 0) return true;
    }
    return false;
  }, x440);
  expect(hasSpectrumPixels).toBe(true);

  // Switch between Pre+Post and Pre modes while playing and verify peak stays at A4.
  const eqCard = page.locator("[data-testid^=device-card-]").filter({ has: canvas });
  await eqCard.getByRole("button", { name: "Pre+Post", exact: true }).click();
  await expect.poll(() => canvas.getAttribute("data-peak-note")).toBe("A4");

  await eqCard.getByRole("button", { name: "Pre", exact: true }).click();
  await expect.poll(() => canvas.getAttribute("data-peak-note")).toBe("A4");

  // Hover near 440 Hz on the EQ4 graph and verify cursor frequency + musical note + dBFS readout.
  const box = (await canvas.boundingBox())!;
  await page.mouse.move(box.x + x440, box.y + box.height * 0.4);
  const readout = page.locator("[data-testid^=eq4-cursor-readout-]").first();
  await expect(readout).toContainText("A4");
  await expect(readout).toContainText("dBFS");

  // Turning Off clears the live spectrum cleanly.
  await eqCard.getByRole("button", { name: "Off", exact: true }).click();
  await expect.poll(() => canvas.getAttribute("data-peak-hz")).toBeNull();

  await page.getByRole("button", { name: "Stop" }).click();
  expect((await readHealth(page)).nanFaults).toBe(0);
});
