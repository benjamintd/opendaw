/** The acceptance test of automation lanes (PRD 0012 §3.4): a riser of white noise, drawn by hand. */

import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, type Page } from "@playwright/test";
import { agentWorkspace, chooseOption, join, measureWav, readHealth, trackHeader, uniqueSong, test } from "./helpers.ts";

const BAR_TICKS = 3_840;
const BARS = 4;
/** At the zoom that a song opens with. */
const BAR_PX = 192;

/** Moves the pointer down a lane until it is over what shows `cursor`: the line, or a point on it. */
async function findInLane(page: Page, lane: Lane, x: number, cursor: string): Promise<number> {
  for (let y = lane.top + 2; y < lane.top + lane.height - 2; y += 2) {
    await page.mouse.move(lane.left + x, y);
    if ((await page.getByTestId("timeline-canvas").evaluate((el) => el.style.cursor)) === cursor) return y;
  }
  throw new Error(`nothing in the lane shows ${cursor}`);
}

interface Lane {
  left: number;
  top: number;
  height: number;
}

async function laneOf(page: Page, name: string): Promise<Lane> {
  const row = (await page.getByRole("group", { name, exact: true }).boundingBox())!;
  const canvas = (await page.getByTestId("timeline-canvas").boundingBox())!;
  return { left: canvas.x, top: row.y, height: row.height };
}

/** From near the bottom at bar 1 to near the top after bar 4, along an exponential curve. */
async function drawSweep(page: Page, name: string): Promise<void> {
  const lane = await laneOf(page, name);
  const endX = BARS * BAR_PX;
  await page.mouse.click(lane.left + endX, await findInLane(page, lane, endX, "copy"));
  // The first point is at the very edge, which also resizes the headers.
  for (const [x, y] of [[5, lane.top + lane.height - 24], [endX, lane.top + 8]] as const) {
    await page.waitForTimeout(400); // Two quick clicks would delete the point.
    const from = await findInLane(page, lane, x, "grab");
    await page.mouse.move(lane.left + x, from);
    await page.mouse.down();
    await page.mouse.move(lane.left + x, (from + y) / 2);
    await page.mouse.move(lane.left + x, y);
    await page.mouse.up();
  }
  const middle = endX / 2;
  await page.mouse.click(lane.left + middle, await findInLane(page, lane, middle, "ns-resize"), { button: "right" });
  await page.getByRole("menuitemcheckbox", { name: "Exponential" }).click();
}

test("builds a white-noise riser from two automation lanes", async ({ browser }, info) => {
  test.setTimeout(180_000); // It runs `daw` many times, and renders.
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  await page.keyboard.press("ControlOrMeta+Alt+KeyB");
  const presets = page.getByTestId("preset-browser");
  await presets.getByRole("searchbox").fill("white noise");
  await presets.getByRole("treeitem", { name: "White Noise" }).click();
  await expect(trackHeader(page, "Synth 1")).toHaveCount(1);
  await page.keyboard.press("ControlOrMeta+Alt+KeyB");
  await page.keyboard.press("2");
  const chain = page.getByTestId("fx-device-chain");
  await chooseOption(page.getByLabel("Add Plugin"), "Auto-Filter");
  await expect(chain.locator("article")).toHaveCount(2);

  // One note, held for four bars.
  const agent = await agentWorkspace(song, info);
  agent.daw("pull", song, "--server", new URL(page.url()).origin);
  const tracks = path.join(agent.cwd, "tracks");
  const file = path.join(tracks, readdirSync(tracks).find((name) => name.startsWith("synth"))!);
  const length = BARS * BAR_TICKS;
  writeFileSync(
    file,
    `${readFileSync(file, "utf8")}\n[[clips]]\nname = "Riser"\nstart_ticks = 0\nlength_ticks = ${length}\nnotes = [\n` +
      `  { start_tick = 0, length_ticks = ${length}, pitch = 60, velocity = 100 },\n]\n`,
  );
  agent.daw("push", "-m", "Hold a note");

  // Right from the controls.
  const addLane = page.getByRole("menuitem", { name: "Add automation lane" });
  await chain.getByRole("slider", { name: "Cutoff" }).last().click({ button: "right" });
  await addLane.click();
  await trackHeader(page, "Synth 1").getByRole("slider", { name: /gain/i }).click({ button: "right" });
  await addLane.click();
  const lanes = page.locator("[data-testid^='auto-lane-plugin_param:'], [data-testid^='auto-lane-track_gain:']");
  await expect(lanes).toHaveCount(2);
  await drawSweep(page, "Synth 1 Auto-Filter: Cutoff automation");
  await drawSweep(page, "Synth 1 Gain automation");
  await page.screenshot({ path: info.outputPath("riser.png") });

  // Folding the lanes away keeps them, and the points.
  const chevron = page.getByRole("button", { name: "Synth 1 automation lanes" });
  await chevron.click();
  await expect(lanes).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("folded.png") });
  await chevron.click();
  await expect(lanes).toHaveCount(2);
  await page.keyboard.press("a");
  await expect(lanes).toHaveCount(0);

  await expect
    .poll(() => {
      agent.daw("pull");
      const dir = path.join(agent.cwd, "automation");
      const text = readdirSync(dir).map((name) => readFileSync(path.join(dir, name), "utf8")).join("");
      return [text.match(/\[\[points\]\]/g)?.length, text.match(/exponential/g)?.length];
    })
    .toEqual([4, 2]);
  expect(agent.daw("diff").write_count).toBe(0);

  // From the start of the note, which a later bar on its own would not have.
  const wav = info.outputPath("riser.wav");
  agent.daw("render", "--bars", `1..${BARS + 1}`, "--out", wav, "--format", "wavf32");
  const bars = measureWav(wav, BARS);
  await info.attach("bars", { body: JSON.stringify(bars) });
  for (const [i, bar] of bars.slice(1).entries()) {
    expect(bar.rmsDb, `RMS of bar ${i + 2} in ${JSON.stringify(bars)}`).toBeGreaterThan(bars[i].rmsDb);
    expect(bar.centroidHz, `centroid of bar ${i + 2} in ${JSON.stringify(bars)}`).toBeGreaterThan(bars[i].centroidHz);
  }
  expect((await readHealth(page)).nanFaults).toBe(0);
});
