import { expect, test } from "@playwright/test";
import { join, serverSong, uniqueSong } from "./helpers.ts";

const RULER_Y = 16;
const MARKER_LANE_Y = 24 + 10;
const TABLE_MARKER = 9;

test("markers: Shift+M adds marker, click jumps playhead, double-click loops section, Cmd/Ctrl+Z undoes", async ({
  browser,
}) => {
  const songId = uniqueSong();
  const page = await join(browser, songId, "Alice");
  const canvas = page.getByTestId("timeline-canvas");
  const box = (await canvas.boundingBox())!;
  const lcd = page.getByTestId("lcd-time");
  const loopBtn = page.getByRole("button", { name: "Loop" });

  // Initially zero markers -> auto-collapsed.
  await expect(page.getByTestId("markers-lane-header")).toHaveCount(0);

  // Seek to Bar 3 on the ruler (default zoom = 48 px/beat, 4/4 -> 192 px/bar -> Bar 3 at x = 384 px).
  const bar3X = 384;
  await page.mouse.click(box.x + bar3X, box.y + RULER_Y);
  await expect(lcd).toHaveText("3.1.000");

  // Shift+M adds Marker 1 at Bar 3 and auto-expands the 20 px Markers lane.
  await page.keyboard.press("Shift+M");
  await expect(page.getByTestId("markers-lane-header")).toBeVisible();
  await expect
    .poll(async () => {
      const { cells } = await serverSong(songId);
      return cells.filter((c) => c.key.table === TABLE_MARKER && c.key.field_id === 3 && c.value.value === false).length;
    })
    .toBe(1);

  // Seek to Bar 5 (x = 768 px, or Bar 4 at x = 576 px to stay safely inside viewport) and add Marker 2.
  const bar4X = 576;
  await page.mouse.click(box.x + bar4X, box.y + RULER_Y);
  await expect(lcd).toHaveText("4.1.000");
  await page.keyboard.press("Shift+M");
  await expect
    .poll(async () => {
      const { cells } = await serverSong(songId);
      return cells.filter((c) => c.key.table === TABLE_MARKER && c.key.field_id === 3 && c.value.value === false).length;
    })
    .toBe(2);

  // Move playhead back to Bar 1, then click Marker 1 to jump back to Bar 3.
  await page.keyboard.press("0");
  await expect(lcd).toHaveText("1.1.000");
  await page.mouse.click(box.x + bar3X + 10, box.y + MARKER_LANE_Y);
  await expect(lcd).toHaveText("3.1.000");

  // Double-click Marker 1 to enable section loop [Bar 3, Bar 4).
  await expect(loopBtn).toHaveAttribute("aria-pressed", "false");
  await page.mouse.dblclick(box.x + bar3X + 10, box.y + MARKER_LANE_Y);
  await expect(loopBtn).toHaveAttribute("aria-pressed", "true");

  // Undo twice removes both markers and auto-collapses the Markers lane back to 0 px.
  await page.keyboard.press("ControlOrMeta+z");
  await expect
    .poll(async () => {
      const { cells } = await serverSong(songId);
      return cells.filter((c) => c.key.table === TABLE_MARKER && c.key.field_id === 3 && c.value.value === false).length;
    })
    .toBe(1);

  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.getByTestId("markers-lane-header")).toHaveCount(0);
  await expect
    .poll(async () => {
      const { cells } = await serverSong(songId);
      return cells.filter((c) => c.key.table === TABLE_MARKER && c.key.field_id === 3 && c.value.value === false).length;
    })
    .toBe(0);
});
