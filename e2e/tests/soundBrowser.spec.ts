/** Browsing sounds by role, and loading a whole channel strip at once (PRD 0024 §3). */

import { expect, type Page } from "@playwright/test";
import { WEB_URL, mintJwt } from "../env.ts";
import { addTrack, agentWorkspace, join, readHealth, trackHeader, uniqueSong, test } from "./helpers.ts";

interface Heard {
  peak: number;
  seconds: number;
}

/** Notes every sound that is played beside the engine's own output, which has no buffers. */
function listen(): void {
  const heard: Heard[] = [];
  (window as unknown as { heard: Heard[] }).heard = heard;
  const { start } = AudioBufferSourceNode.prototype;
  AudioBufferSourceNode.prototype.start = function (this: AudioBufferSourceNode, ...args: number[]) {
    const buffer = this.buffer!;
    heard.push({ peak: buffer.getChannelData(0).reduce((a, v) => Math.max(a, Math.abs(v)), 0), seconds: buffer.duration });
    start.apply(this, args as [number]);
  };
}
const heard = (page: Page) => page.evaluate(() => (window as unknown as { heard: Heard[] }).heard);

const cards = (page: Page) => page.locator("[data-testid^=device-card-]");
const row = (page: Page, name: string) => page.getByTestId("preset-browser").getByRole("treeitem", { name });

test("browses by category, loads a patch in one click, and undoes it in one step", async ({ browser }, info) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice", listen);
  await addTrack(page, "synth");
  await page.keyboard.press("2");
  await expect(cards(page)).toHaveCount(1);
  await page.getByRole("button", { name: "Presets", exact: true }).click();
  await page.screenshot({ path: info.outputPath("categories.png") });

  await row(page, "Pads").click();
  await row(page, "Midnight Juno").click();
  await expect(row(page, "Midnight Juno")).toHaveAttribute("aria-current", "true");
  const loaded = await cards(page).count();
  expect(loaded).toBeGreaterThan(1);
  await expect(trackHeader(page, "Synth 1")).toHaveCount(1);
  await expect.poll(async () => (await heard(page)).length).toBe(1);
  const [preview] = await heard(page);
  expect(preview.peak).toBeGreaterThan(0.02);
  expect(preview.peak).toBeLessThan(1);
  expect(preview.seconds).toBeLessThan(5);
  await page.screenshot({ path: info.outputPath("patch.png") });

  await page.keyboard.press("ControlOrMeta+KeyZ");
  await expect(cards(page)).toHaveCount(1);
  await expect(row(page, "Midnight Juno")).not.toHaveAttribute("aria-current", "true");
  await page.keyboard.press("ControlOrMeta+Shift+KeyZ");
  await expect(cards(page)).toHaveCount(loaded);

  // A patch of one's own, by drag to the empty space under the tracks.
  await page.getByRole("button", { name: "Save Patch…" }).click();
  await page.getByLabel("Patch name").fill("My Strip");
  await page.screenshot({ path: info.outputPath("save.png") });
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Patch name")).toHaveCount(0);
  await page.getByLabel("Search presets").fill("my strip");
  const space = (await page.getByTestId("track-headers-scroll").boundingBox())!;
  await row(page, "My Strip").dragTo(page.getByTestId("track-headers-scroll"), {
    targetPosition: { x: 60, y: space.height - 20 },
  });
  await expect(trackHeader(page, "My Strip 1")).toHaveCount(1);
  await expect(cards(page)).toHaveCount(loaded);

  await page.getByLabel("Search presets").fill("");
  await page.getByRole("button", { name: "By Plugin" }).click();
  await expect(row(page, "Sampler")).toBeVisible();
  await page.screenshot({ path: info.outputPath("by-plugin.png") });

  // Muted, nothing is played.
  await page.getByRole("button", { name: "Preview sounds" }).click();
  const before = (await heard(page)).length;
  await page.getByLabel("Search presets").fill("sub sine");
  await row(page, "Sub Sine").click();
  await page.waitForTimeout(1_500);
  expect(await heard(page)).toHaveLength(before);

  const agent = await agentWorkspace(song, info);
  agent.daw("pull", song, "--server", new URL(page.url()).origin);
  const applied = agent.daw("patch", "apply", "Festival Lead", "--track", "Synth 1", "--push");
  await trackHeader(page, "Synth 1").click();
  await expect(cards(page)).toHaveCount((applied.plugin_ids as string[]).length);
  await page.getByRole("button", { name: "Category" }).click();
  await page.getByLabel("Search presets").fill("festival");
  await expect(row(page, "Festival Lead")).toHaveAttribute("aria-current", "true");
  expect((await readHealth(page)).nanFaults).toBe(0);
});

test("lets a viewer hear sounds without changing the song", async ({ browser }) => {
  const song = uniqueSong();
  const editor = await join(browser, song, "Alice");
  await addTrack(editor, "synth");
  await expect(trackHeader(editor, "Synth 1")).toHaveCount(1);
  const page = await (await browser.newContext()).newPage();
  await page.addInitScript(listen);
  await page.goto(`${WEB_URL}/#song=${song}&token=${mintJwt(song, "Vera", "viewer")}`);
  await expect(trackHeader(page, "Synth 1")).toHaveCount(1);
  await page.getByRole("button", { name: "Presets", exact: true }).click();
  await row(page, "Bass").click();
  await row(page, "Acid Warehouse").click();
  await expect.poll(async () => (await heard(page)).length).toBe(1);
  await trackHeader(page, "Synth 1").click();
  await page.keyboard.press("2");
  await expect(cards(page)).toHaveCount(1);
  await expect(trackHeader(editor, "Synth 1")).toHaveCount(1);
});
