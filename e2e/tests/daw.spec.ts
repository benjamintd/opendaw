import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { agentWorkspace, chooseOption, join, meterIsLit, nudge, readHealth, serverSong, trackHeader, uniqueSong, visit, writeSloppyHitsWav, writeToneWav } from "./helpers.ts";

const CLIP_TABLE = 3;
const ClipField = { Mute: 3, AssetHash: 5, AssetOffsetSamples: 6, LengthSamples: 7, Deleted: 11 };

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

  await page.getByRole("button", { name: "Right panel" }).click();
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

test("records a take on every pass of the loop, and undoes them together", async ({ browser }, info) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  await page.locator('[data-tip="Add Audio Track"]').click();
  await page.locator("[data-testid^=track-header-]").first().getByRole("button", { name: /arm/i }).click();

  // Shorten the loop from four bars to one, which is 2 s, and turn it on.
  const ruler = (await page.getByTestId("timeline-canvas").boundingBox())!;
  await page.mouse.move(ruler.x + 4 * 192, ruler.y + 3);
  await page.mouse.down();
  await page.mouse.move(ruler.x + 192, ruler.y + 3, { steps: 8 });
  await page.mouse.up();
  await page.getByRole("button", { name: "Loop" }).click();
  await expect(page.getByRole("button", { name: "Loop" })).toHaveAttribute("aria-pressed", "true");

  await page.getByTestId("transport-record-btn").click();
  await page.waitForTimeout(2_000 + 7_000); // A one-bar count-in, then three and a half passes.
  await page.screenshot({ path: info.outputPath("loop-recording.png") });
  await page.getByRole("button", { name: "Stop" }).click();

  // The latest value of a field of each clip, in the order the clips were made.
  const clips = async (fieldId: number) =>
    (await serverSong(song)).cells
      .filter((c) => c.key.table === CLIP_TABLE && c.key.field_id === fieldId)
      .sort((a, b) => (a.key.entity_id < b.key.entity_id ? -1 : 1))
      .map((c) => c.value.value);
  await expect.poll(async () => (await clips(ClipField.Mute)).length, { timeout: 20_000 }).toBeGreaterThanOrEqual(3);
  const mutes = await clips(ClipField.Mute);
  expect(mutes).toEqual(mutes.map((_, i) => i < mutes.length - 1));
  const { assets } = await serverSong(song);
  expect(assets).toHaveLength(1);
  expect(new Set(await clips(ClipField.AssetHash)).size).toBe(1);
  const lengths = (await clips(ClipField.LengthSamples)) as number[];
  const offsets = (await clips(ClipField.AssetOffsetSamples)) as number[];
  console.log("passes", JSON.stringify({ lengths, offsets, total: assets[0].total_samples }));
  expect(lengths.slice(0, -1).every((n) => n === 96_000)).toBe(true);
  offsets.slice(1).forEach((at, i) => expect(at - offsets[i]).toBe(96_000));
  await page.keyboard.press("Shift+T"); // One lane for each pass.
  await expect(page.locator("[data-testid^=take-header-]")).toHaveCount(mutes.length);
  await page.waitForTimeout(200);
  await page.screenshot({ path: info.outputPath("loop-takes.png") });

  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(async () => (await clips(ClipField.Deleted)).every((deleted) => deleted === true)).toBe(true);
  expect(await clips(ClipField.Deleted)).toHaveLength(mutes.length);
  expect((await readHealth(page)).nanFaults).toBe(0);
});

test("comps two takes with a swipe, and undoes it in one step", async ({ browser }, info) => {
  const song = uniqueSong();
  const alice = await join(browser, song, "Alice");
  const bob = await join(browser, song, "Bob");
  await alice.locator('[data-tip="Add Audio Track"]').click();
  await alice.locator('[data-tip="Add Audio Track"]').click();
  const header = alice.locator("[data-testid^=track-header-]").first();
  const below = alice.locator("[data-testid^=track-header-]").nth(1);
  await header.getByRole("button", { name: /arm/i }).click();

  /** The live clips on the server, by start. */
  const clips = async () => {
    const byId = new Map<string, Record<number, unknown>>();
    for (const { key, value } of (await serverSong(song)).cells) {
      if (key.table === CLIP_TABLE) byId.set(key.entity_id, { ...byId.get(key.entity_id), [key.field_id]: value.value });
    }
    return [...byId.values()]
      .filter((c) => c[11] === false)
      .map((c) => ({ name: c[1], start: (c[2] as { value: number }).value, mute: c[3], length: c[7], fadeIn: c[9], fadeOut: c[10] }))
      .sort((a, b) => a.start - b.start);
  };
  const heard = async () => (await clips()).filter((c) => !c.mute).map((c) => c.name);
  for (const takes of [1, 2]) {
    await alice.getByRole("button", { name: "Return to Start" }).click();
    await alice.getByTestId("transport-record-btn").click();
    await alice.waitForTimeout(6_500); // The count-in is 2 s.
    await alice.getByRole("button", { name: "Stop" }).click();
    await expect.poll(async () => (await clips()).length, { timeout: 20_000 }).toBe(takes);
  }
  expect(await heard()).toEqual(["Take 2"]);

  const canvas = alice.getByTestId("timeline-canvas");
  const canvasBox = (await canvas.boundingBox())!;
  const takeHeaders = alice.locator("[data-testid^=take-header-]");
  const belowY = (await below.boundingBox())!.y;
  // The badge is at the right end of the clip on top.
  const beatPx = 48;
  const top = (await clips()).find((c) => !c.mute)!;
  await canvas.click({ position: { x: ((top.start + Number(top.length)) / 24_000) * beatPx - 16, y: 24 + 10 } });
  await expect(takeHeaders).toHaveText([/1\s*Take 1/, /2\s*Take 2/]);
  await expect(bob.locator("[data-testid^=take-header-]")).toHaveCount(0); // Only this user's view.
  await alice.waitForTimeout(200);
  await alice.screenshot({ path: info.outputPath("take-lanes.png") });
  expect((await below.boundingBox())!.y).toBe(belowY + 80);

  const laneY = (await takeHeaders.first().boundingBox())!.y + 20;
  await alice.mouse.move(canvasBox.x + 2 * beatPx, laneY);
  await alice.mouse.down();
  await alice.mouse.move(canvasBox.x + 5 * beatPx, laneY, { steps: 8 });
  await alice.waitForTimeout(100);
  await alice.screenshot({ path: info.outputPath("swiping.png") });
  await alice.mouse.up();
  await expect.poll(heard).toEqual(["Take 2", "Take 1", "Take 2"]);
  await alice.waitForTimeout(200);
  await alice.screenshot({ path: info.outputPath("comped.png") });
  const [before, middle, after] = (await clips()).filter((c) => !c.mute);
  expect([before.fadeOut, middle.fadeIn, middle.fadeOut, after.fadeIn]).toEqual([384, 384, 384, 384]);
  expect(before.start + Number(before.length)).toBe(middle.start + 384);
  expect(middle.start + Number(middle.length)).toBe(after.start + 384);

  await alice.getByRole("button", { name: "Return to Start" }).click();
  await alice.getByRole("button", { name: "Play" }).click();
  const name = (await header.locator(".daw-track-header__name").textContent())!;
  await expect.poll(() => meterIsLit(alice, name), { intervals: [50] }).toBe(true);
  await alice.getByRole("button", { name: "Stop" }).click();

  await alice.getByRole("button", { name: "Undo" }).click();
  await expect.poll(async () => (await clips()).map((c) => [c.name, c.mute]).sort()).toEqual([
    ["Take 1", true],
    ["Take 2", false],
  ]);
  await expect(takeHeaders).toHaveCount(2);
  expect((await readHealth(alice)).nanFaults).toBe(0);
});

test("a song of 7,774 writes goes in with one daw push and out with one Revert", async ({ browser }, info) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  const agent = await agentWorkspace(song, info);
  agent.daw("pull", song, "--server", new URL(page.url()).origin);

  // A track is 10 writes, its synth 5, a clip 8 and a note 1.
  const [clipCount, noteCount] = [8, 7_774 - 10 - 5 - 8 * 8];
  const clips = Array.from({ length: clipCount }, (_, c) => {
    const inClip = Math.floor((noteCount + c) / clipCount);
    const notes = Array.from({ length: inClip }, (_, n) =>
      `  { start_tick = ${n * 60}, length_ticks = 60, pitch = ${36 + ((n * 7) % 48)}, velocity = 100 },`,
    );
    return `[[clips]]\nname = "Part ${c}"\nstart_ticks = ${c * 61_440}\nlength_ticks = 61440\nnotes = [\n${notes.join("\n")}\n]\n`;
  });
  agent.write(
    "tracks/whole.toml",
    `name = "Whole"\nkind = "midi"\n\n[[plugins]]\nplugin_uri = "daw://builtin/synth"\n\n${clips.join("\n")}`,
  );
  const pushed = agent.daw("push", "-m", "Whole song") as { write_count: number; batch_count: number };
  expect([pushed.write_count, pushed.batch_count]).toEqual([7_774, 8]);
  await expect(trackHeader(page, "Whole")).toHaveCount(1);

  await page.getByRole("button", { name: "Right panel" }).click();
  const revert = page.getByRole("button", { name: "Revert Whole song" });
  await expect(revert).toHaveCount(1);
  await revert.click();
  await expect(trackHeader(page, "Whole")).toHaveCount(0);
  // The revert is a newer write of each cell, so the server has one value per note: deleted.
  const notes = (await serverSong(song)).cells.filter((c) => (c.value as { type: string }).type === "note");
  expect(notes).toHaveLength(noteCount);
  expect(notes.filter((c) => !(c.value.value as { deleted: boolean }).deleted)).toEqual([]);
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
  await page.getByRole("button", { name: "Right panel" }).click();
  await page.getByRole("button", { name: "Revert Add a groove" }).click();
  await expect(trackHeader(page, "Beat")).toHaveCount(0);
});

test("plays, records and edits instruments with the laptop's keys", async ({ browser }, info) => {
  const song = uniqueSong();
  const alice = await join(browser, song, "Alice");
  const bob = await join(browser, song, "Bob");
  const addInstrument = async (name: string) => {
    await alice.getByRole("button", { name: "+ Inst" }).click();
    await alice.getByTestId("context-menu").getByText(`Add ${name}`).click();
  };
  const notes = async () =>
    (await serverSong(song)).cells
      .filter((c) => c.value.type === "note")
      .map((c) => c.value.value as { start_tick: number; length_ticks: number; pitch: number; velocity: number; deleted: boolean })
      .filter((n) => !n.deleted);

  // Live: heard while the transport is stopped, and only while the key is down.
  await addInstrument("synth");
  await expect(trackHeader(bob, "Synth 1")).toHaveCount(1);
  await alice.getByRole("button", { name: "Computer keys" }).click();
  await alice.keyboard.down("a");
  await expect.poll(() => meterIsLit(alice, "Synth 1"), { intervals: [50] }).toBe(true);
  await alice.keyboard.up("a");
  await expect.poll(() => meterIsLit(alice, "Synth 1"), { timeout: 15_000 }).toBe(false);

  // Record drums: a one-bar count-in of 2 s at 120 BPM, then a hit every half second.
  await addInstrument("drums");
  const header = trackHeader(alice, "Drums 1");
  await header.getByRole("button", { name: /arm/i }).click();
  await alice.getByTestId("transport-record-btn").click();
  await alice.waitForTimeout(2_300);
  for (const key of ["a", "d", "a", "d"]) {
    await alice.keyboard.press(key, { delay: 60 });
    await alice.waitForTimeout(440);
  }
  await alice.screenshot({ path: info.outputPath("recording.png") });
  await alice.getByRole("button", { name: "Stop" }).click();
  await expect.poll(async () => (await notes()).length).toBe(4);
  const taken = (await notes()).sort((a, b) => a.start_tick - b.start_tick);
  console.log("recorded", JSON.stringify(taken));
  expect(taken.map((n) => n.pitch)).toEqual([36, 40, 36, 40]);
  // Half a second is 960 ticks. The test machine's own timing is loose, the order of size is not.
  expect(taken[3].start_tick - taken[0].start_tick).toBeGreaterThan(3 * 960 - 200);
  expect(taken[3].start_tick - taken[0].start_tick).toBeLessThan(3 * 960 + 700);

  // Quantize the take, then draw one more note.
  await alice.keyboard.press("3");
  await alice.keyboard.press("q");
  await expect.poll(async () => (await notes()).every((n) => n.start_tick % 240 === 0)).toBe(true);
  const roll = alice.getByTestId("piano-roll");
  const size = (await roll.boundingBox())!;
  await alice.screenshot({ path: info.outputPath("roll-drums.png") });
  await roll.dblclick({ position: { x: 72 + 12, y: 6 } }); // The top row is pad 16, the ride.
  await expect.poll(async () => (await notes()).map((n) => n.pitch).includes(51)).toBe(true);
  expect(size.height).toBeGreaterThan(250);

  // Bob hears it.
  await alice.screenshot({ path: info.outputPath("roll-edited.png") });
  await bob.getByRole("button", { name: "Play" }).click();
  await expect.poll(() => meterIsLit(bob, "Drums 1"), { intervals: [50] }).toBe(true);

  await trackHeader(alice, "Synth 1").click();
  const synth = (await roll.boundingBox())!;
  for (const [x, y] of [[90, 60], [150, 90], [210, 120], [270, 90]]) {
    await roll.dblclick({ position: { x, y } });
  }
  await expect.poll(async () => (await notes()).length).toBe(9);
  await alice.screenshot({ path: info.outputPath("roll-synth.png") });
  expect(synth.width).toBeGreaterThan(600);
  for (const p of [alice, bob]) expect((await readHealth(p)).nanFaults).toBe(0);
});

test("plays a MIDI keyboard that the browser knows about", async ({ browser }, info) => {
  const page = await join(browser, uniqueSong(), "Alice", () => {
    const input = { id: "k1", name: "Test Keys", state: "connected", onmidimessage: null as unknown };
    const access = { inputs: new Map([["k1", input]]), onstatechange: null };
    Object.assign(window, { testKeys: input });
    navigator.requestMIDIAccess = async () => access as unknown as MIDIAccess;
  });
  await page.getByRole("button", { name: "+ Inst" }).click();
  await page.getByTestId("context-menu").getByText("Add synth").click();
  await trackHeader(page, "Synth 1").getByRole("button", { name: /arm/i }).click();
  await page.getByTestId("note-input").click();
  const connect = page.getByRole("button", { name: "Connect MIDI" });
  if (await connect.isVisible()) await connect.click();
  await expect(page.getByLabel("MIDI input")).toContainText("Test Keys");
  await page.screenshot({ path: info.outputPath("midi-input.png") });
  const send = (...data: number[]) =>
    page.evaluate((bytes) => {
      const { testKeys } = window as unknown as { testKeys: { onmidimessage: (e: unknown) => void } };
      testKeys.onmidimessage({ data: Uint8Array.from(bytes), timeStamp: performance.now() });
    }, data);
  await send(0x90, 64, 110);
  await expect.poll(() => meterIsLit(page, "Synth 1"), { intervals: [50] }).toBe(true);
  await send(0x80, 64, 0);
  await expect.poll(() => meterIsLit(page, "Synth 1"), { timeout: 15_000 }).toBe(false);
});

test("shows an agent's tempo changes in a lane, and edits them there", async ({ browser }, info) => {
  const song = uniqueSong();
  const alice = await join(browser, song, "Alice");
  const bob = await join(browser, song, "Bob");
  await expect(alice.getByTestId("tempo-lane-header")).toHaveCount(0);

  const agent = await agentWorkspace(song, info);
  agent.daw("pull", song, "--server", new URL(alice.url()).origin);
  const file = path.join(agent.cwd, "song.toml");
  const changes = Array.from({ length: 119 }, (_, i) => {
    const bpm = 66 + 8 * Math.sin((i + 1) / 2.5) - 4 * Math.cos((i + 1) / 9);
    return `\n[[tempo_events]]\ntick = ${(i + 1) * 1_440}\nbpm_milli = ${Math.round(bpm * 1_000)}\n`;
  });
  writeFileSync(file, readFileSync(file, "utf8").replace("bpm_milli = 120000", "bpm_milli = 60000") + changes.join(""));
  agent.daw("push", "-m", "Rubato");
  await expect(alice.getByTestId("tempo-lane-header")).toBeVisible();
  await expect(alice.getByTestId("tempo-picker")).toHaveText("60.00");
  await alice.screenshot({ path: info.outputPath("tempo-lane.png") });

  // The first change, at the left edge: 20 px up is 10 BPM more.
  const box = (await alice.getByTestId("timeline-canvas").boundingBox())!;
  await alice.mouse.move(box.x + 2, box.y + 40);
  await alice.mouse.down();
  await alice.mouse.move(box.x + 2, box.y + 30);
  await alice.mouse.move(box.x + 2, box.y + 20);
  await alice.screenshot({ path: info.outputPath("tempo-drag.png") });
  await alice.mouse.up();
  await expect(bob.getByTestId("tempo-picker")).toHaveText("70.00");

  // The picker follows the playhead.
  await alice.getByRole("button", { name: "Play", exact: true }).click();
  await expect(alice.getByTestId("tempo-picker")).not.toHaveText("70.00");
  await alice.getByRole("button", { name: "Stop" }).click();
  await alice.getByRole("button", { name: "Return to Start" }).click();
  await expect(alice.getByTestId("tempo-picker")).toHaveText("70.00");

  // The second change is 1.5 beats in, at 48 px a beat.
  await alice.mouse.click(box.x + 72, box.y + 40, { button: "right" });
  await alice.screenshot({ path: info.outputPath("tempo-menu.png") });
  await alice.getByRole("menuitem", { name: "Delete tempo change" }).click();
  const deleted = async () =>
    (await serverSong(song)).cells.filter((c) => c.key.table === 1 && c.key.field_id === 2 && c.value.value === true).length;
  await expect.poll(deleted).toBe(1);
  for (let i = 0; i < 7; i += 1) await alice.keyboard.press("-");
  await alice.screenshot({ path: info.outputPath("tempo-far.png") });
});

test("tunes a five-string bass", async ({ browser }, info) => {
  const page = await join(browser, uniqueSong(), "Alice", () => {
    // The microphone hears a B0 string, 8 cents flat.
    navigator.mediaDevices.getUserMedia = async () => {
      const ctx = new AudioContext({ sampleRate: 48_000 });
      const string = new OscillatorNode(ctx, { type: "sawtooth", frequency: 30.868 * 2 ** (-8 / 1_200) });
      const out = new MediaStreamAudioDestinationNode(ctx, { channelCount: 1 });
      string.connect(new GainNode(ctx, { gain: 0.3 })).connect(out);
      string.start();
      await ctx.resume();
      return out.stream;
    };
  });
  await page.locator('[data-tip="Add Audio Track"]').click();
  const button = page.getByRole("button", { name: "Tuner", exact: true });
  await expect(button).toHaveCount(0);
  await page.locator("[data-testid^=track-header-]").first().getByRole("button", { name: /arm/i }).click();
  await button.click();
  await expect(page.getByTestId("tuner-note")).toHaveText("B0");
  await expect(page.getByTestId("tuner-cents")).toHaveText(/^-[789]¢$/);
  await expect(page.getByTestId("tuner")).toHaveAttribute("data-tone", "near");
  await page.screenshot({ path: info.outputPath("tuner.png") });
  await page.getByTestId("tuner").screenshot({ path: info.outputPath("tuner-panel.png") });
  expect(await readHealth(page)).toEqual({ dropouts: 0, nanFaults: 0 });

  await button.click();
  await expect(page.getByTestId("tuner")).toHaveCount(0);
});

test("plays the sampled piano in the browser and renders it with daw", async ({ browser }, info) => {
  test.skip(
    !process.env.DAW_PACK_DIR && !process.env.DAW_PACKS_DIR,
    "DAW_PACK_DIR: the built FLAC files of the grand piano (tools/packs)",
  );
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  await page.getByRole("button", { name: "+ Inst" }).click();
  await page.getByTestId("context-menu").getByText("Add piano").click();
  await expect(trackHeader(page, "Piano 1")).toHaveCount(1);
  await page.keyboard.press("2");
  await expect(page.getByText("Grand Piano").first()).toBeVisible();
  await page.screenshot({ path: info.outputPath("piano-loading.png") });
  // Every recording is in memory once the card stops counting.
  await expect(page.getByText(/^Loading \d+%$/)).toHaveCount(0, { timeout: 40_000 });

  await page.getByRole("button", { name: "Computer keys" }).click();
  await page.keyboard.down("a");
  await expect.poll(() => meterIsLit(page, "Piano 1"), { intervals: [50] }).toBe(true);
  await page.screenshot({ path: info.outputPath("piano.png") });
  await page.keyboard.up("a");
  await expect.poll(() => meterIsLit(page, "Piano 1"), { timeout: 15_000 }).toBe(false);

  // A tempo ramp, from the lane's menu.
  await page.getByTestId("tempo-picker").click();
  await page.getByRole("button", { name: "Tempo lane" }).click();
  await page.keyboard.press("Escape");
  const canvas = page.getByTestId("timeline-canvas");
  const box = (await canvas.boundingBox())!;
  const lane = 40; // Middle of the tempo lane, under the ruler.
  await page.mouse.move(box.x + 768, box.y + lane);
  await page.mouse.down();
  await page.mouse.move(box.x + 768, box.y + lane + 80, { steps: 5 });
  await page.mouse.up();
  await canvas.click({ button: "right", position: { x: 200, y: lane } });
  await page.screenshot({ path: info.outputPath("tempo-menu.png") });
  await page.getByTestId("context-menu").getByText("Exponential").click();
  await page.screenshot({ path: info.outputPath("tempo-ramp.png") });

  const agent = await agentWorkspace(song, info);
  agent.daw("pull", song, "--server", new URL(page.url()).origin);
  expect(readFileSync(path.join(agent.cwd, "song.toml"), "utf8")).toContain('curve = "exponential"');
  const file = readdirSync(path.join(agent.cwd, "tracks")).find((name) => name.startsWith("piano"))!;
  const track = readFileSync(path.join(agent.cwd, "tracks", file), "utf8");
  agent.write(
    `tracks/${file}`,
    `${track}\n[[clips]]\nname = "Chord"\nstart_ticks = 0\nlength_ticks = 3840\nnotes = [\n${[48, 55, 64, 72]
      .map((pitch) => `  { start_tick = 0, length_ticks = 1900, pitch = ${pitch}, velocity = 90 },`)
      .join("\n")}\n]\n`,
  );
  agent.daw("push", "-m", "Add a chord");
  // Downloads the four recordings from the server.
  agent.daw("render", "--bars", "1..3", "--out", info.outputPath("piano.wav"));
  expect((await readHealth(page)).nanFaults).toBe(0);

  // The browser's export is the same file, with recordings from its cache or from the server.
  await page.getByRole("button", { name: /^Export/ }).first().click();
  await chooseOption(page.getByLabel("Export range"), "Custom bars");
  await page.getByLabel("End bar").fill("3");
  await page.getByLabel("+2s tail").uncheck();
  await page.evaluate(() => Reflect.deleteProperty(window, "showSaveFilePicker"));
  for (const source of ["cache", "server"]) {
    if (source === "server") {
      await page.evaluate(async () => (await navigator.storage.getDirectory()).removeEntry("packs", { recursive: true }));
    }
    await page.getByTestId("start-export-btn").click();
    await expect(page.getByTestId("export-progress")).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByTestId("export-error")).toHaveCount(0);
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("save-export-btn").click()]);
    await download.saveAs(info.outputPath(`${source}.wav`));
    const exported = readFileSync(info.outputPath(`${source}.wav`));
    expect(exported.subarray(44).some((byte) => byte !== 0)).toBe(true);
    expect(exported.equals(readFileSync(info.outputPath("piano.wav"))), source).toBe(true);
  }
});

test("plays four sample packs at once, and exports the same file as daw", async ({ browser }, info) => {
  test.skip(!process.env.DAW_PACKS_DIR, "DAW_PACKS_DIR: one folder of built FLAC files per pack (tools/packs)");
  test.setTimeout(120_000);
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  await page.keyboard.press("2");
  const packs = ["Grand Piano", "Electric Piano", "Fingered Bass", "Acoustic Guitar"];
  for (const [i, name] of packs.entries()) {
    await page.getByRole("button", { name: "+ Inst" }).click();
    await page.getByTestId("context-menu").getByText("Add piano").click();
    await expect(trackHeader(page, `Piano ${i + 1}`)).toHaveCount(1);
    const picker = page.getByRole("combobox", { name: "Pack" });
    await expect(picker).toHaveText("Grand Piano");
    if (i > 0) await chooseOption(picker, name);
    await expect(page.locator(".daw-device-card__title")).toHaveText(name);
  }
  // One undo step, and back.
  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.locator(".daw-device-card__title")).toHaveText("Grand Piano");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(page.locator(".daw-device-card__title")).toHaveText("Acoustic Guitar");
  await expect(page.getByText(/^Loading \d+%$/)).toHaveCount(0, { timeout: 60_000 });
  await page.getByRole("button", { name: "Computer keys" }).click();
  await page.keyboard.down("a");
  await expect.poll(() => meterIsLit(page, "Piano 4"), { intervals: [50] }).toBe(true);
  await page.screenshot({ path: info.outputPath("guitar.png") });
  await page.setViewportSize({ width: 800, height: 900 });
  await page.screenshot({ path: info.outputPath("guitar-narrow.png") });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.keyboard.up("a");

  // A chord or a line for each. The CLI shows and takes the pack by name.
  const agent = await agentWorkspace(song, info);
  agent.daw("pull", song, "--server", new URL(page.url()).origin);
  const pitches = [[60, 64, 67], [52, 59, 64, 68], [28, 35, 40], [40, 47, 52, 56]];
  const files = readdirSync(path.join(agent.cwd, "tracks")).filter((name) => name.startsWith("piano"));
  expect(files).toHaveLength(4);
  for (const file of files) {
    const track = readFileSync(path.join(agent.cwd, "tracks", file), "utf8");
    const index = Math.max(0, packs.findIndex((name) => track.includes(`pack = "${name}"`)));
    const notes = pitches[index].map(
      (pitch, i) => `  { start_tick = ${i * 480}, length_ticks = 1400, pitch = ${pitch}, velocity = ${40 + 25 * i} },`,
    );
    agent.write(
      `tracks/${file}`,
      `${track}\n[[clips]]\nname = "Part"\nstart_ticks = 0\nlength_ticks = 3840\nnotes = [\n${notes.join("\n")}\n]\n`,
    );
    pitches[index] = [];
  }
  expect(pitches.flat()).toEqual([]);
  agent.daw("push", "-m", "Four parts");
  agent.daw("render", "--bars", "1..3", "--out", info.outputPath("packs.wav"));

  await page.getByRole("button", { name: "Play", exact: true }).click();
  for (const i of packs.keys()) {
    await expect.poll(() => meterIsLit(page, `Piano ${i + 1}`), { intervals: [50] }).toBe(true);
  }
  await page.getByRole("button", { name: "Stop" }).click();
  expect((await readHealth(page)).nanFaults).toBe(0);

  await page.getByRole("button", { name: /^Export/ }).first().click();
  await chooseOption(page.getByLabel("Export range"), "Custom bars");
  await page.getByLabel("End bar").fill("3");
  await page.getByLabel("+2s tail").uncheck();
  await page.evaluate(() => Reflect.deleteProperty(window, "showSaveFilePicker"));
  await page.getByTestId("start-export-btn").click();
  await expect(page.getByTestId("export-progress")).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByTestId("export-error")).toHaveCount(0);
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("save-export-btn").click()]);
  await download.saveAs(info.outputPath("browser.wav"));
  const sha256 = (name: string) => createHash("sha256").update(readFileSync(info.outputPath(name))).digest("hex");
  expect(sha256("browser.wav")).toBe(sha256("packs.wav"));
});

test("drops a sample on a drum pad, which others hear and daw renders like the browser", async ({ browser }, info) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  await page.getByRole("button", { name: "+ Inst" }).click();
  await page.getByTestId("context-menu").getByText("Add drums").click();
  await expect(trackHeader(page, "Drums 1")).toHaveCount(1);
  await page.keyboard.press("2");
  const pad = (p: typeof page, name: string) => p.getByRole("button", { name: new RegExp(`^Pad \\d+ ${name}$`) });
  await expect(pad(page, "Snare")).toBeVisible();
  await page.screenshot({ path: info.outputPath("electronic.png") });

  const wav = info.outputPath("hits.wav");
  writeSloppyHitsWav(wav, 2); // 1 s, and different on the left and the right.
  const files = await page.evaluateHandle((bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0))], "hits.wav", { type: "audio/wav" }));
    return data;
  }, readFileSync(wav).toString("base64"));
  await pad(page, "Snare").dispatchEvent("dragover", { dataTransfer: files });
  await pad(page, "Snare").dispatchEvent("drop", { dataTransfer: files });
  await expect(page.getByRole("button", { name: "Sample 1.00 s" })).toBeVisible();
  const kit = process.env.DAW_KIT_DIR;
  if (kit) {
    await page.getByRole("radio", { name: "Acoustic" }).click();
    await expect(page.getByText(/^Loading \d+%$/)).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByRole("radio", { name: "Acoustic" })).toBeChecked();
  }
  await page.screenshot({ path: info.outputPath("pads.png") });
  await page.setViewportSize({ width: 900, height: 700 });
  await page.screenshot({ path: info.outputPath("pads-narrow.png") });
  await page.setViewportSize({ width: 1440, height: 900 });

  // Someone else plays the pad by hand.
  const bob = await join(browser, song, "Bob");
  await trackHeader(bob, "Drums 1").click();
  await bob.keyboard.press("2");
  await pad(bob, "Snare").hover();
  await expect(bob.locator("[aria-label='Own sample']")).toHaveCount(1);
  await bob.waitForTimeout(1_000); // The sample reaches the audio thread.
  await bob.mouse.down();
  await expect.poll(() => meterIsLit(bob, "Drums 1"), { intervals: [30] }).toBe(true);
  await bob.mouse.up();

  const agent = await agentWorkspace(song, info);
  agent.daw("pull", song, "--server", new URL(page.url()).origin);
  const file = readdirSync(path.join(agent.cwd, "tracks")).find((name) => name.startsWith("drums"))!;
  const track = readFileSync(path.join(agent.cwd, "tracks", file), "utf8");
  expect(track).toMatch(/\[plugins\.pad_samples\]\nsnare = "[0-9a-f]{64}"/);
  const note = (tick: number, pitch: number) => `  { start_tick = ${tick}, length_ticks = 240, pitch = ${pitch}, velocity = 100 },\n`;
  agent.write(
    `tracks/${file}`,
    `${track}\n[[clips]]\nname = "Beat"\nstart_ticks = 0\nlength_ticks = 3840\nnotes = [\n${note(0, 36)}${note(960, 38)}${note(2_880, 38)}]\n`,
  );
  agent.daw("push", "-m", "Add a beat");
  agent.daw("render", "--bars", "1..2", "--out", info.outputPath("beat.wav"));

  await page.getByRole("button", { name: /^Export/ }).first().click();
  await chooseOption(page.getByLabel("Export range"), "Custom bars");
  await page.getByLabel("End bar").fill("2");
  await page.getByLabel("+2s tail").uncheck();
  await page.evaluate(() => Reflect.deleteProperty(window, "showSaveFilePicker"));
  await page.getByTestId("start-export-btn").click();
  await expect(page.getByTestId("export-progress")).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByTestId("export-error")).toHaveCount(0);
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("save-export-btn").click()]);
  await download.saveAs(info.outputPath("export.wav"));
  expect(readFileSync(info.outputPath("export.wav")).equals(readFileSync(info.outputPath("beat.wav")))).toBe(true);

  await page.getByRole("button", { name: "Clear Snare sample" }).click();
  await expect(bob.locator("[aria-label='Own sample']")).toHaveCount(0);
  for (const p of [page, bob]) expect((await readHealth(p)).nanFaults).toBe(0);
});

test("adds the studio effects, picks a mode, and plays through them", async ({ browser }, info) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  await page.getByRole("button", { name: "+ Inst" }).click();
  await page.getByTestId("context-menu").getByText("Add synth").click();
  await expect(trackHeader(page, "Synth 1")).toHaveCount(1);

  // Two gain points, and a shape for the stretch between them.
  await page.keyboard.press("a");
  const lane = page.locator("[data-testid^='auto-lane-track_gain:']").first();
  await expect(lane.getByRole("combobox").first()).toBeVisible();
  const row = (await lane.boundingBox())!;
  const canvas = (await page.getByTestId("timeline-canvas").boundingBox())!;
  const y = row.y + row.height / 2;
  // A click on the line adds a point, and a drag moves it.
  await page.mouse.click(canvas.x + 200, y - 12);
  await page.waitForTimeout(400); // Not a double click.
  await page.mouse.click(canvas.x + 600, y - 12);
  await page.mouse.move(canvas.x + 200, y - 12);
  await page.mouse.down();
  await page.mouse.move(canvas.x + 200, y + 20, { steps: 5 });
  await page.mouse.up();
  const openShapes = async () => {
    for (let dy = -24; dy <= 24; dy += 4) {
      await page.mouse.click(canvas.x + 400, y + dy, { button: "right" });
      if (await page.getByTestId("context-menu").getByText("Smooth").isVisible()) return;
      await page.keyboard.press("Escape");
    }
    throw new Error("no menu on the automation line");
  };
  await openShapes();
  await page.screenshot({ path: info.outputPath("shapes.png") });
  await page.getByTestId("context-menu").getByText("Smooth").click();
  await page.screenshot({ path: info.outputPath("smooth.png") });
  await page.keyboard.press("a");

  await page.keyboard.press("2");
  const chain = page.getByTestId("fx-device-chain");
  const names = ["Noise Gate", "Amp & Drive", "Chorus / Tremolo", "Utility", "True-Peak Limiter"];
  for (const [i, name] of names.entries()) {
    await chooseOption(page.getByLabel("Add Plugin"), name);
    await expect(chain.locator("article")).toHaveCount(i + 2);
  }
  const drive = chain.locator("article").filter({ hasText: "Amp & Drive" });
  await drive.getByRole("radio", { name: "Fuzz" }).click();
  await expect(drive.getByRole("radio", { name: "Fuzz" })).toBeChecked();
  await page.getByRole("button", { name: "Computer keys" }).click();
  await page.keyboard.down("a");
  await expect.poll(() => meterIsLit(page, "Synth 1"), { intervals: [50] }).toBe(true);
  await drive.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("fx-1.png") });
  await chain.locator("article").last().scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("fx-2.png") });
  await page.keyboard.up("a");
  expect((await readHealth(page)).nanFaults).toBe(0);
});

test("works the sampler's keys and the studio editors by hand", async ({ browser }, info) => {
  test.setTimeout(120_000); // Takes about 50 s on a CI machine, and more on a slow one.
  const song = uniqueSong();
  // The recordings are not on this server; what counts here is that the keys send and show notes.
  const page = await join(browser, song, "Alice", () => {
    const { fetch } = window;
    window.fetch = (input, init) =>
      String(input instanceof Request ? input.url : input).includes("/packs/") ? new Promise(() => {}) : fetch(input, init);
  });
  await page.getByRole("button", { name: "+ Inst" }).click();
  await page.getByTestId("context-menu").getByText("Add piano").click();
  await page.keyboard.press("2");
  const chain = page.getByTestId("fx-device-chain");
  const sampler = chain.locator("article").first();
  await expect(sampler.getByText("Salamander Grand Piano, Alexander Holm, CC BY 3.0")).toBeVisible();
  await expect(sampler.getByRole("progressbar", { name: "Loading samples" })).toBeVisible();

  const key = (name: string) => sampler.getByRole("button", { name, exact: true });
  const c4 = (await key("C4").boundingBox())!;
  await page.mouse.move(c4.x + c4.width / 2, c4.y + c4.height - 4);
  await page.mouse.down();
  await expect(key("C4")).toHaveAttribute("data-lit", "live");
  await page.screenshot({ path: info.outputPath("sampler.png") });
  // Sliding goes on to the next key, and never drags the card.
  await page.mouse.move(c4.x + c4.width * 2.5, c4.y + c4.height - 4, { steps: 6 });
  await expect(key("E4")).toHaveAttribute("data-lit", "live");
  await expect(key("C4")).not.toHaveAttribute("data-lit");
  await page.mouse.up();
  await expect(key("E4")).not.toHaveAttribute("data-lit");
  await page.getByRole("button", { name: "Computer keys" }).click();
  await page.keyboard.down("a");
  await expect(key("C4")).toHaveAttribute("data-lit", "live");
  await page.keyboard.up("a");
  await expect(key("C4")).not.toHaveAttribute("data-lit");

  const names = ["Noise Gate", "Amp & Drive", "Chorus / Tremolo", "Utility", "True-Peak Limiter"];
  for (const [i, name] of names.entries()) {
    await chooseOption(page.getByLabel("Add Plugin"), name);
    await expect(chain.locator("article")).toHaveCount(i + 2);
  }
  const card = (name: string) => chain.locator("article").filter({ hasText: name });
  await card("Chorus / Tremolo").getByRole("radio", { name: "Flanger" }).click();
  await expect(card("Chorus / Tremolo").getByRole("radio", { name: "Flanger" })).toBeChecked();
  // A click leaves the focus alone, so that Space still starts the transport.
  await card("Chorus / Tremolo").getByRole("radio", { name: "Flanger" }).press("ArrowRight");
  await expect(card("Chorus / Tremolo").getByRole("radio", { name: "Tremolo" })).toBeChecked();
  await card("Amp & Drive").getByRole("button", { name: "Cabinet" }).click();
  await expect(card("Amp & Drive").getByRole("button", { name: "Cabinet" })).toHaveAttribute("aria-pressed", "true");
  await card("Utility").getByRole("button", { name: "Invert Left" }).click();

  // Dragging a knob and a node of a graph changes the parameter, and not the order of the cards.
  const threshold = card("Noise Gate").getByRole("slider", { name: "Threshold" });
  await threshold.scrollIntoViewIfNeeded();
  const drag = async (box: { x: number; y: number; width: number; height: number }, dx: number, dy: number) => {
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 8 });
    await page.mouse.up();
  };
  await drag((await threshold.boundingBox())!, 0, -40);
  await expect(threshold).toHaveAttribute("aria-valuetext", "-18.3 dB");
  await drag((await card("Noise Gate").locator('[data-node="threshold"]').boundingBox())!, -40, 0);
  await expect(threshold).toHaveAttribute("aria-valuetext", "-32.9 dB");
  await expect(chain.locator("article").nth(1)).toContainText("Noise Gate");

  // Nothing is cut off inside a card, however narrow the window.
  for (const size of [{ width: 1440, height: 900 }, { width: 800, height: 700 }]) {
    await page.setViewportSize(size);
    for (const [i, article] of (await chain.locator("article").all()).entries()) {
      await article.scrollIntoViewIfNeeded();
      await article.screenshot({ path: info.outputPath(`card-${size.width}-${i}.png`) });
      const cut = await article.evaluate((el) => {
        const outer = el.getBoundingClientRect();
        return Array.from(el.querySelectorAll("*"))
          .filter((child) => {
            const box = child.getBoundingClientRect();
            return !child.closest("svg svg, svg > *") && (box.right > outer.right + 0.5 || box.bottom > outer.bottom + 0.5);
          })
          .map((child) => child.className);
      });
      expect(cut).toEqual([]);
    }
    await chain.evaluate((el) => el.scrollTo(0, 0));
    await page.screenshot({ path: info.outputPath(`chain-${size.width}.png`) });
  }
  expect((await readHealth(page)).nanFaults).toBe(0);
});

test("ducks a synth under a muted kick, syncs an echo, and adds the filter and the tape", async ({ browser }, info) => {
  test.setTimeout(120_000); // Takes about 50 s on a CI machine, and more on a slow one.
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  for (const name of ["Add drums", "Add synth"]) {
    await page.getByRole("button", { name: "+ Inst" }).click();
    await page.getByTestId("context-menu").getByText(name).click();
  }
  await trackHeader(page, "Synth 1").click();
  await page.keyboard.press("2");
  const chain = page.getByTestId("fx-device-chain");
  const names = ["Compressor", "Stereo Delay", "Chorus / Tremolo", "Auto-Filter", "Tape / Lo-Fi", "Noise Gate"];
  for (const [i, name] of names.entries()) {
    await chooseOption(page.getByLabel("Add Plugin"), name);
    await expect(chain.locator("article")).toHaveCount(i + 2);
  }
  const card = (name: string) => chain.locator("article").filter({ hasText: name });

  const comp = card("Compressor");
  const source = comp.getByRole("combobox", { name: "Sidechain Source" });
  await chooseOption(source, "Drums 1");
  await comp.getByRole("button", { name: "Sidechain Pre-fader" }).click();
  await expect(comp.getByRole("button", { name: "Sidechain Pre-fader" })).toHaveAttribute("aria-pressed", "true");
  await card("Stereo Delay").getByRole("radio", { name: "1/8D" }).click();
  await expect(card("Stereo Delay").getByRole("slider", { name: "Left Time" })).toHaveAttribute("aria-valuetext", "375 ms");
  await card("Chorus / Tremolo").getByRole("radio", { name: "1/8", exact: true }).click();
  await card("Auto-Filter").getByRole("radio", { name: "BP" }).click();
  await expect(card("Auto-Filter").getByRole("radio", { name: "BP" })).toBeChecked();
  await chooseOption(card("Tape / Lo-Fi").getByRole("combobox", { name: "Preset" }), "Broken Deck");

  for (const size of [{ width: 1440, height: 900 }, { width: 800, height: 700 }]) {
    await page.setViewportSize(size);
    for (const [i, article] of (await chain.locator("article").all()).entries()) {
      await article.scrollIntoViewIfNeeded();
      await article.screenshot({ path: info.outputPath(`card-${size.width}-${i}.png`) });
      const cut = await article.evaluate((el) => {
        const outer = el.getBoundingClientRect();
        return Array.from(el.querySelectorAll("*"))
          .filter((child) => {
            const box = child.getBoundingClientRect();
            return !child.closest("svg svg, svg > *") && (box.right > outer.right + 0.5 || box.bottom > outer.bottom + 0.5);
          })
          .map((child) => child.className);
      });
      expect(cut).toEqual([]);
    }
    await chain.evaluate((el) => el.scrollTo(0, 0));
    await page.screenshot({ path: info.outputPath(`chain-${size.width}.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // `daw` shows the sidechain by name, writes a part for both, and renders the same file as the browser.
  const agent = await agentWorkspace(song, info);
  agent.daw("pull", song, "--server", new URL(page.url()).origin);
  const files = readdirSync(path.join(agent.cwd, "tracks")).map((name) => `tracks/${name}`);
  const [drumsFile, synthFile] = ["drums-1", "synth-1"].map((name) => files.find((file) => file.includes(name))!);
  const synth = readFileSync(path.join(agent.cwd, synthFile), "utf8");
  expect(synth).toMatch(/sidechain = .*Drums 1/);
  expect(synth).toContain('sidechain_tap = "pre"');
  const drums = readFileSync(path.join(agent.cwd, drumsFile), "utf8");
  const clip = (notes: string) =>
    `\n[[clips]]\nname = "Part"\nstart_ticks = 0\nlength_ticks = 3840\nnotes = [\n${notes}\n]\n`;
  agent.write(synthFile, synth + clip("  { start_tick = 0, length_ticks = 3800, pitch = 48, velocity = 110 },"));
  agent.write(
    drumsFile,
    drums.replace("mute = false", "mute = true") +
      clip([0, 960, 1920, 2880].map((t) => `  { start_tick = ${t}, length_ticks = 200, pitch = 36, velocity = 120 },`).join("\n")),
  );
  agent.daw("push", "-m", "A part for both");
  agent.daw("render", "--bars", "1..3", "--out", info.outputPath("duck.wav"));
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => meterIsLit(page, "Synth 1"), { intervals: [50] }).toBe(true);
  await page.getByRole("button", { name: "Stop" }).click();
  expect((await readHealth(page)).nanFaults).toBe(0);

  await page.getByRole("button", { name: /^Export/ }).first().click();
  await chooseOption(page.getByLabel("Export range"), "Custom bars");
  await page.getByLabel("End bar").fill("3");
  await page.getByLabel("+2s tail").uncheck();
  await page.evaluate(() => Reflect.deleteProperty(window, "showSaveFilePicker"));
  await page.getByTestId("start-export-btn").click();
  await expect(page.getByTestId("export-progress")).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByTestId("export-error")).toHaveCount(0);
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("save-export-btn").click()]);
  await download.saveAs(info.outputPath("browser.wav"));
  const sha256 = (name: string) => createHash("sha256").update(readFileSync(info.outputPath(name))).digest("hex");
  expect(sha256("browser.wav")).toBe(sha256("duck.wav"));
  await page.keyboard.press("Escape");

  // Without its source the compressor listens to itself again, and says so.
  await trackHeader(page, "Drums 1").click({ button: "right" });
  await page.getByTestId("context-menu").getByText("Delete track").click();
  await expect(trackHeader(page, "Drums 1")).toHaveCount(0);
  await trackHeader(page, "Synth 1").click();
  await expect(source).toHaveText("Deleted track");
  await expect(comp.locator("[data-testid^=plugin-diag-]")).toBeVisible();
  await comp.screenshot({ path: info.outputPath("gone.png") });
});

test("makes a track from a preset, steps through others, and keeps a preset of one's own", async ({ browser }, info) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  await page.keyboard.press("ControlOrMeta+Alt+KeyB");
  const pane = page.getByTestId("preset-browser");
  const row = (name: string) => pane.getByRole("treeitem", { name });
  await row("Bass").click();
  await row("Sub Sine").click();
  await expect(trackHeader(page, "Synth 1")).toHaveCount(1);
  await page.keyboard.press("2");
  const card = page.locator("[data-testid^=device-card-]");
  await expect(card).toHaveCount(1);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(row("Reese Growl")).toHaveAttribute("aria-current", "true");
  await page.screenshot({ path: info.outputPath("presets.png") });
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(row("FM Donk Bass")).toHaveAttribute("aria-current", "true");
  const preset = card.first().getByRole("combobox", { name: "Preset" });
  await expect(preset).toHaveText("FM Donk Bass");
  await card.getByRole("slider", { name: "Cutoff", exact: true }).press("ArrowUp");
  await expect(preset).toContainText("edited");

  await card.getByRole("button", { name: / menu$/ }).click();
  await page.getByRole("menuitem", { name: "Save preset…" }).click();
  await page.getByLabel("Preset name").fill("My Donk");
  await page.screenshot({ path: info.outputPath("save.png") });
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Preset name")).toHaveCount(0);
  await expect(preset).toHaveText("My Donk");
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole("button", { name: "Right panel" }).click();
  await pane.getByRole("searchbox").fill("drive");
  await row("Edge of Breakup").click();
  await expect(card).toHaveCount(2);
  await pane.getByRole("searchbox").fill("");
  await row("User Presets").click();
  await row("Synth").last().click();
  await page.screenshot({ path: info.outputPath("presets-1280.png") });

  // The next visit has the song and the pane as they were left, and `daw` the same presets.
  await visit(page, song, "Alice");
  await trackHeader(page, "Synth 1").click();
  await pane.getByRole("searchbox").fill("my donk");
  await expect(row("My Donk")).toHaveAttribute("aria-current", "true");
  const agent = await agentWorkspace(song, info);
  agent.daw("pull", song, "--server", new URL(page.url()).origin);
  agent.daw("preset", "apply", "Koto String", "--track", "Synth 1", "--push");
  await pane.getByRole("searchbox").fill("koto");
  await expect(row("Koto String")).toHaveAttribute("aria-current", "true");
  await trackHeader(page, "Synth 1").click();
  await page.keyboard.press("2");
  await expect(preset).toHaveText("Koto String");

  expect((await readHealth(page)).nanFaults).toBe(0);
});

test("quantizes an audio clip like the CLI does, and undoes it at once", async ({ browser }, info) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  await page.locator('[data-tip="Add Audio Track"]').click();
  const name = (await page.locator("[data-testid^=track-header-] .daw-track-header__name").first().textContent())!;
  await expect.poll(async () => (await serverSong(song)).cells.some((c) => c.value.value === name)).toBe(true);
  const agent = await agentWorkspace(song, info);
  const wav = info.outputPath("hits.wav");
  writeSloppyHitsWav(wav, 16);
  agent.daw("pull", song, "--server", new URL(page.url()).origin);
  const clip = String(agent.daw("import", wav, "--track", name, "--at-bar", "1").clip_id);
  agent.daw("push", "-m", "Add hits");

  /** Fields of the clips that are left, by start. The new ids are random. */
  const liveClips = async () => {
    const clips = new Map<string, unknown[]>();
    for (const { key, value } of (await serverSong(song)).cells) {
      if (key.table !== CLIP_TABLE) continue;
      const fields = clips.get(key.entity_id) ?? [];
      fields[key.field_id] = value.value;
      clips.set(key.entity_id, fields);
    }
    return [...clips.values()]
      .filter((fields) => fields[11] !== true)
      .sort((a, b) => (a[2] as { value: number }).value - (b[2] as { value: number }).value);
  };
  await expect.poll(async () => (await liveClips()).length).toBe(1);
  const before = await liveClips();

  const canvas = page.getByTestId("timeline-canvas");
  const panel = page.getByTestId("audio-quantize");
  const status = page.getByTestId("audio-quantize-status");
  // The clip may still be on its way to this page.
  await expect(async () => {
    await canvas.click({ position: { x: 60, y: 34 } });
    await page.keyboard.press("q");
    await expect(panel).toBeVisible({ timeout: 500 });
  }).toPass({ timeout: 15_000 });
  await expect(status).toHaveText("16 slices", { timeout: 15_000 });
  await page.screenshot({ path: info.outputPath("preview.png") });
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);

  await canvas.click({ button: "right", position: { x: 60, y: 34 } });
  await page.getByTestId("context-menu").getByText("Quantize audio…").click();
  await nudge(panel.getByLabel("Swing"), 6);
  await nudge(panel.getByLabel("Crossfade"), -3);
  await expect(panel.getByLabel("Swing")).toHaveAttribute("aria-valuetext", "56%");
  await expect(panel.getByLabel("Crossfade")).toHaveAttribute("aria-valuetext", "7 ms");
  await expect(status).toHaveText("16 slices");
  await panel.getByRole("button", { name: "Apply" }).click();
  await expect(panel).toHaveCount(0);
  await expect.poll(async () => (await liveClips()).length).toBe(16);
  const fromBrowser = await liveClips();
  await page.screenshot({ path: info.outputPath("quantized.png") });

  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(liveClips).toEqual(before);

  agent.daw("pull");
  const args = ["--mode", "slice", "--grid", "1/16", "--swing", "56", "--crossfade-ms", "7", "--push", "-m", "Quantize"];
  agent.daw("quantize", "--clip", clip, ...args);
  expect(await liveClips()).toEqual(fromBrowser);
  expect((await readHealth(page)).nanFaults).toBe(0);
});
