/** The acceptance test of MIDI effects (PRD 0019, phase 1): an arpeggiator under live keys and under a clip. */

import { expect } from "@playwright/test";
import {
  addTrack,
  agentWorkspace,
  chooseOption,
  join,
  meterIsLit,
  readHealth,
  serverSong,
  trackHeader,
  uniqueSong,
  test,
} from "./helpers.ts";

test("plays live keys and a clip through the arpeggiator", async ({ browser }, info) => {
  test.setTimeout(180_000); // It runs `daw` a few times.
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  await addTrack(page, "synth");
  await expect(trackHeader(page, "Synth 1")).toHaveCount(1);
  await page.keyboard.press("2");
  const chain = page.getByTestId("fx-device-chain");
  await chooseOption(page.getByLabel("Add Plugin"), "Arpeggiator");
  // It goes in front of the synth.
  await expect(chain.locator("article")).toHaveCount(2);
  const card = chain.locator("article").first();
  await expect(card).toContainText("Arpeggiator");
  await expect(page.getByTestId("fx-midi-separator")).toBeVisible();

  // Slow and short steps, so that the meter falls between two of them: one a second.
  await card.getByRole("radiogroup", { name: "Rate" }).getByRole("radio", { name: "1/2" }).click();
  await card.getByRole("slider", { name: "Gate", exact: true }).press("Home");
  await page.screenshot({ path: info.outputPath("arp.png") });
  const lit = () => meterIsLit(page, "Synth 1");

  /** How many green pixels the track's meter shows. It falls slowly, by 24 dB a second. */
  const level = () =>
    trackHeader(page, "Synth 1")
      .locator("canvas")
      .evaluateAll((canvases) =>
        (canvases as HTMLCanvasElement[]).reduce((sum, canvas) => {
          const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
          for (let i = 0; i < data.length; i += 4) if (data[i + 1] > 120 && data[i + 1] > data[i] * 1.5) sum += 1;
          return sum;
        }, 0),
      );
  /** How often the meter jumps up. A note that is only held does that once. */
  const pulses = async (ms: number): Promise<number> => {
    const levels: number[] = [];
    for (const end = Date.now() + ms; Date.now() < end; await page.waitForTimeout(30)) levels.push(await level());
    const jump = Math.max(...levels) * 0.15;
    let [count, lowest] = [0, 0];
    for (const now of levels) {
      if (now > lowest + jump) [count, lowest] = [count + 1, now];
      lowest = Math.min(lowest, now);
    }
    return count;
  };

  // One key, held: without the arpeggiator it would sound once.
  await page.getByRole("button", { name: "Computer keys" }).click();
  await page.keyboard.down("a");
  expect(await pulses(7_000)).toBeGreaterThanOrEqual(3);
  await page.keyboard.up("a");
  await expect.poll(lit, { timeout: 15_000 }).toBe(false);

  // Latched, it goes on without the key until the latch is off.
  const latch = card.getByRole("button", { name: "Latch" });
  await latch.click();
  await page.keyboard.press("a", { delay: 100 });
  expect(await pulses(5_000)).toBeGreaterThanOrEqual(2);
  await latch.click();
  await expect.poll(lit, { timeout: 15_000 }).toBe(false);
  await page.getByRole("button", { name: "Computer keys" }).click();

  // The same chain in the track's file, with a chord of four bars.
  const agent = await agentWorkspace(song, info);
  agent.daw("pull", song, "--server", new URL(page.url()).origin);
  agent.editTrack("synth", /$/, "\n[[clips]]\nname = \"Chord\"\nstart_ticks = 0\nlength_ticks = 15360\nnotes = [\n" +
    [48, 52, 55].map((pitch) => `  { start_tick = 0, length_ticks = 15360, pitch = ${pitch}, velocity = 100 },\n`).join("") +
    "]\n");
  agent.daw("push", "-m", "Hold a chord");
  await expect.poll(async () => (await serverSong(song)).cells.filter((c) => c.value.type === "note").length).toBe(3);

  // Four bars at 120 BPM are 8 s: eight steps of the arpeggiator, and silence after Stop.
  await page.getByRole("button", { name: "Play" }).click();
  expect(await pulses(7_000)).toBeGreaterThanOrEqual(3);
  await page.getByRole("button", { name: "Stop" }).click();
  await expect.poll(lit, { timeout: 15_000 }).toBe(false);
  await page.screenshot({ path: info.outputPath("clip.png") });
  expect((await readHealth(page)).nanFaults).toBe(0);
});
