import { expect, test } from "@playwright/test";
import { agentWorkspace, join, meterIsLit, readHealth, serverSong, trackHeader, uniqueSong, writeToneWav } from "./helpers.ts";

const CLIP_TABLE = 3;

test("records a take from the microphone, uploads it, and plays it back", async ({ browser }, info) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);

  await page.locator('[data-tip="Add Audio Track"]').click();
  const header = page.locator("[data-testid^=track-header-]").first();
  await header.getByRole("button", { name: /arm/i }).click();
  const lcd = page.getByTestId("lcd-time");
  const start = await lcd.textContent();

  await page.getByTestId("transport-record-btn").click();
  await expect(lcd).not.toHaveText(start!); // transport_sample advances
  await page.waitForTimeout(5_000); // A one-bar count-in is 2 s; then about 3 s of take.
  await page.getByRole("button", { name: "Stop" }).click();

  // The clip is only committed once every chunk and the peaks are in R2.
  await expect
    .poll(async () => (await serverSong(song)).assets.map((a) => a.total_samples > 48_000), { timeout: 20_000 })
    .toEqual([true]);
  expect((await serverSong(song)).cells.some((c) => c.key.table === CLIP_TABLE)).toBe(true);

  // Another user hears it, from R2.
  const bob = await join(browser, song, "Bob");
  const trackName = (await header.locator(".daw-track-header__name").textContent())!;
  expect(await meterIsLit(bob, trackName)).toBe(false);
  await bob.getByRole("button", { name: "Play" }).click();
  await expect.poll(() => meterIsLit(bob, trackName), { intervals: [50] }).toBe(true);
  await bob.screenshot({ path: info.outputPath("take.png") });
  for (const p of [page, bob]) expect((await readHealth(p)).nanFaults).toBe(0);
});

test("two tabs see each other's edits live, and undo only their own", async ({ browser }) => {
  const song = uniqueSong();
  const alice = await join(browser, song, "Alice");
  const bob = await join(browser, song, "Bob");
  await alice.locator('[data-tip="Add Audio Track"]').click();
  const [mine, theirs] = [alice, bob].map((p) => p.locator("[data-testid^=track-header-]").first());
  await expect(bob.locator("[data-testid^=track-header-]")).toHaveCount(2); // with Master

  const gain = (header: typeof mine) => header.getByRole("slider", { name: /gain/i });
  const before = Number(await gain(theirs).getAttribute("aria-valuenow"));
  const box = (await gain(mine).boundingBox())!;
  await alice.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await alice.mouse.down();
  await alice.mouse.move(box.x + box.width / 2 - 30, box.y + box.height / 2, { steps: 10 });
  await alice.mouse.up();
  await expect.poll(async () => Number(await gain(theirs).getAttribute("aria-valuenow"))).toBeLessThan(before);

  const mute = (header: typeof mine) => header.getByRole("button", { name: /mute/i });
  await mute(theirs).click();
  await expect(mute(mine)).toHaveAttribute("aria-pressed", "true");

  await alice.getByRole("button", { name: "Undo" }).click();
  await expect.poll(async () => Number(await gain(theirs).getAttribute("aria-valuenow"))).toBe(before);
  await expect(mute(mine)).toHaveAttribute("aria-pressed", "true");
});

test("a daw push shows up live, with audio, and can be reverted from the browser", async ({ browser }, info) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  await page.locator('[data-tip="Add Audio Track"]').click();
  const header = page.locator("[data-testid^=track-header-]").first();
  const name = (await header.locator(".daw-track-header__name").textContent())!;
  await expect.poll(async () => (await serverSong(song)).cells.some((c) => c.value.value === name)).toBe(true);

  const agent = await agentWorkspace(song, info);
  const wav = info.outputPath("tone.wav");
  writeToneWav(wav, 6);
  agent.daw("pull", song, "--server", new URL(page.url()).origin);
  agent.daw("import", wav, "--track", name, "--at-bar", "1");
  agent.daw("push", "-m", "Add tone");
  expect(await meterIsLit(page, name)).toBe(false);
  await page.getByRole("button", { name: "Play" }).click();
  await expect.poll(() => meterIsLit(page, name), { intervals: [50] }).toBe(true);
  expect((await readHealth(page)).nanFaults).toBe(0);

  agent.editTrack(name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), /^gain_db = .*$/m, "gain_db = -17.5");
  agent.daw("push", "-m", "Turn it down");
  const gain = header.getByRole("slider", { name: /gain/i });
  await expect(gain).toHaveAttribute("aria-valuenow", "-17.5");

  await page.getByRole("button", { name: "Activity" }).click();
  await page.getByRole("button", { name: "Revert Turn it down" }).click();
  await expect(gain).toHaveAttribute("aria-valuenow", "0");
  await expect(trackHeader(page, name)).toHaveCount(1);
});
