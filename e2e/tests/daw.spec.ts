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

test("records two takes, picks one, and shares tempo, signature and names", async ({ browser }, info) => {
  const song = uniqueSong();
  const alice = await join(browser, song, "Alice");
  const bob = await join(browser, song, "Bob");
  await alice.locator('[data-tip="Add Audio Track"]').click();
  const header = alice.locator("[data-testid^=track-header-]").first();

  await header.locator(".daw-track-header__name").click();
  await alice.keyboard.type("Vocals");
  await alice.keyboard.press("Enter");
  await expect(trackHeader(bob, "Vocals")).toHaveCount(1);

  await alice.getByTestId("tempo-picker").click();
  await alice.screenshot({ path: info.outputPath("tempo.png") });
  await alice.getByLabel("Tempo BPM").fill("150");
  await alice.keyboard.press("Enter");
  await alice.keyboard.press("Escape");
  await expect(bob.getByTestId("tempo-picker")).toHaveText("150.00");
  await alice.getByTestId("time-signature-picker").click();
  await alice.getByRole("button", { name: "3/4", exact: true }).click();
  await alice.screenshot({ path: info.outputPath("signature.png") });
  await alice.keyboard.press("Escape");
  await expect(bob.getByTestId("time-signature-picker")).toHaveText("3/4");

  await header.getByRole("button", { name: /arm/i }).click();
  for (const takes of [1, 2]) {
    await alice.getByRole("button", { name: "Return to Start" }).click();
    await alice.getByTestId("transport-record-btn").click();
    await alice.waitForTimeout(4_000); // The count-in is 1.2 s.
    await alice.getByRole("button", { name: "Stop" }).click();
    await expect
      .poll(async () => (await serverSong(song)).cells.filter((c) => /^Take \d$/.test(String(c.value.value))).length, {
        timeout: 20_000,
      })
      .toBe(takes);
  }

  // One batch swaps which take is muted.
  const mutes = async () =>
    (await serverSong(song)).cells
      .filter((c) => c.key.table === CLIP_TABLE && c.key.field_id === 3)
      .sort((a, b) => (a.key.entity_id < b.key.entity_id ? -1 : 1))
      .map((c) => c.value.value);
  await expect.poll(mutes).toEqual([true, false]);
  const canvas = alice.getByTestId("timeline-canvas");
  const at = { x: 60, y: 24 + 36 };
  await canvas.click({ button: "right", position: at });
  const menu = alice.getByTestId("context-menu");
  await alice.screenshot({ path: info.outputPath("clip-menu.png") });
  await menu.getByText("Take 1").click();
  await expect.poll(mutes).toEqual([false, true]);
  await alice.screenshot({ path: info.outputPath("take-1.png") });

  await header.click({ button: "right" });
  await alice.screenshot({ path: info.outputPath("track-menu.png") });
  await alice.keyboard.press("Escape");
  await canvas.click({ position: { x: 40, y: 4 } });
  await expect(alice.getByRole("button", { name: "Loop" })).toHaveAttribute("aria-pressed", "true");
  await alice.screenshot({ path: info.outputPath("loop.png") });
  expect((await readHealth(alice)).nanFaults).toBe(0);
});

test("a beat and a bass line written by an agent show up and play", async ({ browser }, info) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  const agent = await agentWorkspace(song, info);
  agent.daw("pull", song, "--server", new URL(page.url()).origin);

  const sixteenth = 240;
  const notes = (hits: [step: number, pitch: number][], length: number) =>
    hits.map(([step, pitch]) =>
      `  { start_tick = ${step * sixteenth}, length_ticks = ${length}, pitch = ${pitch}, velocity = 100 },`,
    ).join("\n");
  const track = (name: string, plugin: string, body: string) =>
    `name = "${name}"\nkind = "midi"\n\n[[plugins]]\nplugin_uri = "daw://builtin/${plugin}"\n\n` +
    `[[clips]]\nname = "${name}"\nstart_ticks = 0\nlength_ticks = 3840\nnotes = [\n${body}\n]\n`;
  const beat = [0, 4, 8, 12].flatMap((s): [number, number][] => [[s, 36], [s + 2, 42]]).concat([[4, 38], [12, 38]]);
  agent.write("tracks/beat.toml", track("Beat", "drums", notes(beat, 120)));
  agent.write("tracks/bass.toml", track("Bass", "synth", notes([[0, 36], [6, 39], [10, 41]], 720)));
  agent.daw("push", "-m", "Add a groove");

  await expect(trackHeader(page, "Beat")).toHaveCount(1);
  await page.getByRole("button", { name: "Play" }).click();
  for (const name of ["Beat", "Bass"]) {
    await expect.poll(() => meterIsLit(page, name), { intervals: [50] }).toBe(true);
  }
  await page.screenshot({ path: info.outputPath("midi.png") });
  expect((await readHealth(page)).nanFaults).toBe(0);

  // One undo step for the agent's push takes all of it away again.
  await page.getByRole("button", { name: "Activity" }).click();
  await page.getByRole("button", { name: "Revert Add a groove" }).click();
  await expect(trackHeader(page, "Beat")).toHaveCount(0);
});
