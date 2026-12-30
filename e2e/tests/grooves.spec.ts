/** The acceptance test of the groove UI (PRD 0020, phase 2): assign, tweak while it plays, commit and undo. */

import { expect } from "@playwright/test";
import { addTrack, join, meterIsLit, readHealth, serverSong, trackHeader, uniqueSong, test } from "./helpers.ts";

const SWING = "MPC 16 Swing 66";
const KEYS_W_PX = 56;

test("assigns, tweaks, commits and undoes a groove", async ({ browser }, info) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  await addTrack(page, "synth");
  await expect(trackHeader(page, "Synth 1")).toHaveCount(1);
  await page.keyboard.press("3");
  const roll = page.getByTestId("piano-roll");
  await expect(roll).toBeVisible();

  // The first sixteen steps of a bar at 48 px a beat.
  const box = (await roll.boundingBox())!;
  for (let step = 0; step < 16; step += 1) {
    await roll.dblclick({ position: { x: KEYS_W_PX + step * 12 + 5, y: Math.round(box.height / 3) } });
  }
  /** Starts of the notes as the server has them. */
  const starts = async () =>
    (await serverSong(song)).cells
      .filter((c) => c.value.type === "note")
      .map((c) => c.value.value as { start_tick: number; deleted: boolean })
      .filter((n) => !n.deleted)
      .map((n) => n.start_tick)
      .sort((a, b) => a - b);
  const straight = Array.from({ length: 16 }, (_, i) => i * 240);
  await expect.poll(starts).toEqual(straight);

  // Assign: by a drag onto the header.
  await expect(page.getByTestId("groove-amount")).toHaveCount(0);
  if (!(await page.getByTestId("preset-browser").isVisible())) await page.getByRole("button", { name: "Presets", exact: true }).click();
  const tree = page.getByRole("tree", { name: "Presets" });
  await tree.getByRole("treeitem", { name: /^Grooves/ }).click();
  await tree.getByRole("treeitem", { name: /^MPC/ }).click();
  await tree.getByRole("treeitem", { name: SWING }).dragTo(trackHeader(page, "Synth 1"));
  await expect(page.getByTestId("track-groove")).toContainText(SWING);
  await expect(page.getByTestId("groove-amount")).toContainText("100%");

  // Tweak while it plays.
  await page.getByRole("button", { name: "Loop" }).click();
  await page.getByRole("button", { name: "Play" }).click();
  await expect.poll(() => meterIsLit(page, "Synth 1"), { timeout: 15_000 }).toBe(true);
  const pool = page.getByTestId("groove-pool");
  if (!(await pool.getByRole("slider", { name: "Timing" }).isVisible())) {
    await pool.getByRole("button", { name: SWING, exact: true }).click();
  }
  const timing = pool.getByRole("slider", { name: "Timing" });
  const track = (await timing.boundingBox())!;
  await page.mouse.move(track.x + track.width * 0.9, track.y + track.height / 2);
  await page.mouse.down();
  await page.mouse.move(track.x + track.width * 0.5, track.y + track.height / 2, { steps: 15 });
  await page.mouse.up();
  await expect(timing).not.toHaveAttribute("aria-valuenow", "100");
  const amount = page.getByTestId("groove-amount");
  await amount.press("End");
  await expect(amount).toContainText("130%");
  expect(await meterIsLit(page, "Synth 1")).toBe(true);
  await page.screenshot({ path: info.outputPath("groove.png") });
  await page.getByRole("button", { name: "Stop" }).click();
  // No note is stuck.
  await expect.poll(() => meterIsLit(page, "Synth 1"), { timeout: 15_000 }).toBe(false);
  // The notes are where they were written.
  expect(await starts()).toEqual(straight);

  await page.getByRole("button", { name: "Commit groove" }).click();
  await expect(page.getByTestId("track-groove")).toContainText("None");
  await expect.poll(starts).not.toEqual(straight);
  const committed = await starts();
  committed.forEach((tick, i) => (i % 2 === 0 ? expect(tick).toBe(i * 240) : expect(tick).toBeGreaterThan(i * 240)));
  await page.screenshot({ path: info.outputPath("committed.png") });

  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.getByTestId("track-groove")).toContainText(SWING);
  await expect.poll(starts).toEqual(straight);
  expect((await readHealth(page)).nanFaults).toBe(0);
});
