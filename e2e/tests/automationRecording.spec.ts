/** Automation that is written while the song plays, and copied (PRD 0012 §3.5). */

import { expect, test, type Locator, type Page } from "@playwright/test";
import { addTrack, chooseOption, join, readHealth, serverSong, uniqueSong } from "./helpers.ts";

const AUTOMATION_TABLE = 6;
const AutomationField = { Tick: 1, Value: 2, Deleted: 4 };
const BEAT_TICKS = 960;
const BAR_TICKS = 4 * BEAT_TICKS;
/** At the zoom that a song opens with. */
const BAR_PX = 192;
const RULER_Y_PX = 16;

interface Point {
  tick: number;
  value: number;
}

/** What the server has, in the order of the song. */
async function serverPoints(song: string): Promise<Point[]> {
  const byId = new Map<string, Record<number, unknown>>();
  for (const { key, value } of (await serverSong(song)).cells) {
    if (key.table !== AUTOMATION_TABLE) continue;
    byId.set(key.entity_id, { ...byId.get(key.entity_id), [key.field_id]: value.value });
  }
  return [...byId.values()]
    .filter((fields) => fields[AutomationField.Deleted] === false)
    .map((fields) => ({ tick: Number(fields[AutomationField.Tick]), value: Number(fields[AutomationField.Value]) }))
    .sort((a, b) => a.tick - b.tick);
}

/** A song with one audio track, whose gain lane is open. */
async function openGainLane(page: Page) {
  await addTrack(page, "audio track");
  const header = page.locator("[data-testid^=track-header-][data-track-kind=audio]");
  await expect(header).toHaveCount(1);
  const fader = header.getByRole("slider", { name: /gain/i });
  await fader.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add automation lane" }).click();
  const lane = page.locator("[data-testid^='auto-lane-track_gain:']");
  await expect(lane).toHaveCount(1);
  return { fader, lane, mode: header.getByRole("combobox", { name: /automation mode/ }) };
}

/** Takes the fader and pulls it down. The caller lets go. */
async function pullDown(page: Page, fader: Locator): Promise<void> {
  const box = (await fader.boundingBox())!;
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let step = 1; step <= 10; step += 1) {
    await page.mouse.move(x - step * 3, y);
    await page.waitForTimeout(50);
  }
}

const gainOf = async (fader: Locator) => Number(await fader.getAttribute("aria-valuenow"));

test("Touch writes a fader ride while the hand is on it, as one undo step", async ({ browser }, info) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  const { fader, lane, mode } = await openGainLane(page);
  const writing = lane.getByRole("img", { name: "Writing automation" });
  const staticGain = await gainOf(fader);
  await chooseOption(mode, "Touch");

  await page.getByRole("button", { name: "Play", exact: true }).click();
  await page.waitForTimeout(1_000);
  await pullDown(page, fader);
  await expect(writing).toBeVisible();
  await page.waitForTimeout(500);
  await page.screenshot({ path: info.outputPath("touch.png") });
  const ridden = await gainOf(fader);
  expect(ridden).toBeLessThan(staticGain);
  expect(await serverPoints(song)).toEqual([]);
  await page.mouse.up();
  await expect(writing).toHaveCount(0);

  await expect.poll(async () => (await serverPoints(song)).length).toBeGreaterThan(2);
  const points = await serverPoints(song);
  expect(Math.min(...points.map((p) => p.value))).toBeCloseTo(ridden, 1);
  // Outside of the ride, the fader is where it was.
  for (const edge of [points[0], points.at(-1)!]) expect(edge.value).toBeCloseTo(staticGain, 1);

  // It plays back.
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await page.keyboard.press("0"); // to the start
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => gainOf(fader), { intervals: [50] }).toBeLessThan(ridden + 0.5);
  await page.getByRole("button", { name: "Stop", exact: true }).click();

  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => serverPoints(song)).toEqual([]);
  await expect.poll(() => gainOf(fader)).toBeCloseTo(staticGain, 1);
  expect((await readHealth(page)).nanFaults).toBe(0);
});

test("Latch goes on writing after the fader is let go, until Stop", async ({ browser }) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  const { fader, lane, mode } = await openGainLane(page);
  const writing = lane.getByRole("img", { name: "Writing automation" });
  await chooseOption(mode, "Latch");

  await page.getByRole("button", { name: "Play", exact: true }).click();
  await page.waitForTimeout(500);
  await pullDown(page, fader);
  const ridden = await gainOf(fader);
  await page.mouse.up();
  await page.waitForTimeout(1_500); // Three beats at 120 BPM.
  await expect(writing).toBeVisible();
  expect(await serverPoints(song)).toEqual([]);
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(writing).toHaveCount(0);

  await expect.poll(async () => (await serverPoints(song)).length).toBeGreaterThan(2);
  const held = (await serverPoints(song)).filter((p) => Math.abs(p.value - ridden) < 0.1);
  expect(held.at(-1)!.tick - held[0].tick).toBeGreaterThan(2 * BEAT_TICKS);
});

/** Moves the pointer down a lane until it is over what shows `cursor`: the line, or a point on it. */
async function findInLane(page: Page, lane: Locator, x: number, cursor: string): Promise<{ x: number; y: number }> {
  const row = (await lane.boundingBox())!;
  const canvas = page.getByTestId("timeline-canvas");
  const left = (await canvas.boundingBox())!.x;
  for (let y = row.y + 2; y < row.y + row.height - 2; y += 2) {
    await page.mouse.move(left + x, y);
    if ((await canvas.evaluate((el) => el.style.cursor)) === cursor) return { x: left + x, y };
  }
  throw new Error(`nothing in the lane shows ${cursor}`);
}

test("copies a range of automation to the playhead, and types a value", async ({ browser }) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  const { lane } = await openGainLane(page);
  const clickIn = async (bar: number, cursor: string, options: Parameters<Page["mouse"]["click"]>[2] = {}) => {
    await page.waitForTimeout(400); // Two quick clicks would delete the point.
    const { x, y } = await findInLane(page, lane, bar * BAR_PX, cursor);
    await page.mouse.click(x, y, options);
  };
  const ticks = async () => (await serverPoints(song)).map((p) => p.tick);

  // The first point also adds one at the start of the song.
  await clickIn(1, "copy");
  await expect.poll(ticks).toEqual([0, BAR_TICKS]);
  const { x, y } = await findInLane(page, lane, 2 * BAR_PX, "copy");
  await page.mouse.click(x, y);
  await expect.poll(ticks).toEqual([0, BAR_TICKS, 2 * BAR_TICKS]);

  await clickIn(2, "grab", { button: "right" });
  await page.getByRole("menuitem", { name: "Set value…" }).click();
  await page.getByRole("textbox", { name: "Gain value" }).fill("-20");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await serverPoints(song)).at(-1)!.value).toBe(-20);

  await clickIn(1, "grab");
  await page.keyboard.down("Shift");
  await clickIn(2, "grab");
  await page.keyboard.up("Shift");
  await page.keyboard.press("ControlOrMeta+c");
  const canvas = (await page.getByTestId("timeline-canvas").boundingBox())!;
  await page.mouse.click(canvas.x + 4 * BAR_PX, canvas.y + RULER_Y_PX);
  await page.keyboard.press("ControlOrMeta+v");
  const valueAt = async (tick: number) => (await serverPoints(song)).find((p) => p.tick === tick)?.value;
  await expect.poll(() => valueAt(5 * BAR_TICKS)).toBe(-20);
  expect(await valueAt(4 * BAR_TICKS)).toBe(await valueAt(BAR_TICKS));

  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(ticks).toEqual([0, BAR_TICKS, 2 * BAR_TICKS]);
});
