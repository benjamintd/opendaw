/** Chord and Scale (PRD 0019, phase 2) in front of a synth: added in the browser, and heard under a key. */

import { expect, test } from "@playwright/test";
import { addTrack, chooseOption, join, meterIsLit, readHealth, trackHeader, uniqueSong } from "./helpers.ts";

test("plays a key through a scale and a chord", async ({ browser }, info) => {
  const page = await join(browser, uniqueSong(), "Alice");
  await addTrack(page, "synth");
  await expect(trackHeader(page, "Synth 1")).toHaveCount(1);
  await page.keyboard.press("2");
  const cards = page.getByTestId("fx-device-chain").locator("article");
  await chooseOption(page.getByLabel("Add Plugin"), "Scale");
  await expect(cards).toHaveCount(2);
  await chooseOption(page.getByLabel("Add Plugin"), "Chord");
  await expect(cards).toHaveCount(3);
  // Both in front of the synth, in the order they came.
  const [scale, chord] = [cards.nth(0), cards.nth(1)];
  await expect(scale).toContainText("Scale");
  await expect(chord).toContainText("Chord");

  const lit = () => meterIsLit(page, "Synth 1");
  const mode = scale.getByRole("radiogroup", { name: "Mode" });
  await page.getByRole("button", { name: "Computer keys" }).click();

  // C sharp is not in C major, so Filter drops it: only the chain can do that.
  await mode.getByRole("radio", { name: "Filter" }).click();
  await expect(mode.getByRole("radio", { name: "Filter" })).toHaveAttribute("aria-checked", "true");
  await page.keyboard.down("w");
  await page.waitForTimeout(1_000);
  expect(await lit()).toBe(false);
  await page.keyboard.up("w");

  // Snapped to C, it sounds, for as long as the key is down.
  await mode.getByRole("radio", { name: "Snap Down" }).click();
  await expect(mode.getByRole("radio", { name: "Snap Down" })).toHaveAttribute("aria-checked", "true");
  await page.keyboard.down("w");
  await expect.poll(lit, { timeout: 15_000 }).toBe(true);
  await page.screenshot({ path: info.outputPath("scale-and-chord.png") });
  await page.keyboard.up("w");
  await expect.poll(lit, { timeout: 15_000 }).toBe(false);

  // The other two, for their editors.
  await page.getByRole("button", { name: "Computer keys" }).click();
  for (const name of ["Velocity", "Note Length"]) await chooseOption(page.getByLabel("Add Plugin"), name);
  await expect(cards).toHaveCount(5);
  await cards.nth(3).scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("note-length.png") });
  const random = cards.nth(2).getByRole("slider", { name: "Random" });
  await random.press("End");
  await expect(random).toHaveAttribute("aria-valuenow", "64");
  await cards.nth(2).scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("velocity.png") });
  expect((await readHealth(page)).nanFaults).toBe(0);
});
