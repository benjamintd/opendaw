import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { REPO, WEB_URL, mintJwt } from "../env.ts";
import { addTrack, agentWorkspace, join, meterIsLit, readHealth, serverSong, trackHeader, uniqueSong, writeToneWav } from "./helpers.ts";

const TUNE = path.join(REPO, "fixtures/midi/format1_480ppq.mid");
const CLIP_TABLE = 3;
const NOTE_TABLE = 8;
const CLIP_START = 2;

/** Drops files on the timeline, as from the desktop. */
async function drop(page: Page, files: string[], at: { x: number; y: number }): Promise<void> {
  const contents = files.map((file) => ({ name: path.basename(file), base64: readFileSync(file).toString("base64") }));
  const dataTransfer = await page.evaluateHandle((contents) => {
    const data = new DataTransfer();
    for (const { name, base64 } of contents) {
      data.items.add(new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], name));
    }
    return data;
  }, contents);
  const event = { dataTransfer, clientX: at.x, clientY: at.y };
  await page.getByTestId("timeline-container").dispatchEvent("dragover", event);
  await page.getByTestId("timeline-container").dispatchEvent("drop", event);
}

/** A place on the timeline, in the row of a track if there is one. */
async function place(page: Page, x: number, trackName?: string): Promise<{ x: number; y: number }> {
  const canvas = (await page.getByTestId("timeline-canvas").boundingBox())!;
  if (!trackName) return { x: canvas.x + x, y: canvas.y + canvas.height - 20 };
  const row = (await trackHeader(page, trackName).boundingBox())!;
  return { x: canvas.x + x, y: row.y + row.height / 2 };
}

const menuItem = (page: Page, name: string) => page.getByTestId("context-menu").getByText(name, { exact: true });

/** Picks from the menu of what is at `at`, and gives the bytes of the file that is saved. */
async function saveFromMenu(page: Page, at: { x: number; y: number }, item: string): Promise<{ name: string; bytes: Buffer }> {
  await page.evaluate(() => Reflect.deleteProperty(window, "showSaveFilePicker"));
  await page.mouse.click(at.x, at.y, { button: "right" });
  const [download] = await Promise.all([page.waitForEvent("download"), menuItem(page, item).click()]);
  return { name: download.suggestedFilename(), bytes: readFileSync(await download.path()) };
}

test("drops a MIDI file, plays it, and exports the same file as daw", async ({ browser }, info) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  const bob = await join(browser, song, "Bob");
  await drop(page, [TUNE], await place(page, 3));
  await expect(page.getByTestId("notice")).toHaveText(/^Imported 2 MIDI clips · tempo set · controllers skipped/);
  for (const p of [page, bob]) {
    await expect(trackHeader(p, "Bass")).toHaveCount(1);
    await expect(trackHeader(p, "format1_480ppq 2")).toHaveCount(1);
  }
  await page.screenshot({ path: info.outputPath("imported.png") });

  await page.getByRole("button", { name: "Play", exact: true }).click();
  for (const name of ["Bass", "format1_480ppq 2"]) {
    await expect.poll(() => meterIsLit(page, name), { intervals: [30] }).toBe(true);
  }
  await page.getByRole("button", { name: "Stop" }).click();
  expect((await readHealth(page)).nanFaults).toBe(0);

  // The clip goes out, and on another track in again.
  const clip = await saveFromMenu(page, await place(page, 20, "Bass"), "Export MIDI…");
  expect(clip.name).toBe("bass.mid");
  const copy = info.outputPath("copy.mid");
  writeFileSync(copy, clip.bytes);
  await addTrack(page, "synth");
  await drop(page, [copy], await place(page, 200, "Synth 2"));
  await expect(page.getByTestId("notice")).toHaveText("Imported 1 MIDI clip");
  const { cells } = await serverSong(song);
  const notes = new Map<string, string[]>();
  for (const { value } of cells.filter((c) => c.key.table === NOTE_TABLE)) {
    const note = value.value as { clip_id: string; start_tick: number; length_ticks: number; pitch: number; velocity: number };
    const text = [note.start_tick, note.length_ticks, note.pitch, note.velocity].join(" ");
    notes.set(note.clip_id, [...(notes.get(note.clip_id) ?? []), text].sort());
  }
  const bass = ["0 960 40 80", "960 960 43 81"];
  expect([...notes.values()].filter((n) => n.length === 2)).toEqual([bass, bass]);
  const starts = cells.filter((c) => c.key.table === CLIP_TABLE && c.key.field_id === CLIP_START);
  for (const { value } of starts) {
    const start = value.value as { type: string; value: number };
    expect(start.type).toBe("ticks");
    expect(start.value % 240, "on the grid").toBe(0);
  }

  await page.getByRole("button", { name: /^Export/ }).first().click();
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("export-midi-btn").click()]);
  const agent = await agentWorkspace(song, info);
  agent.daw("pull", song, "--server", new URL(page.url()).origin);
  agent.daw("export-midi", "--out", info.outputPath("daw.mid"));
  expect(readFileSync(await download.path()).equals(readFileSync(info.outputPath("daw.mid")))).toBe(true);

  // One step each.
  await page.keyboard.press("Escape");
  const undo = page.getByRole("button", { name: /^Undo/ }).first();
  await undo.click();
  await undo.click();
  await expect(trackHeader(page, "Synth 2")).toHaveCount(0);
  await expect(trackHeader(page, "Bass")).toHaveCount(1);
  await undo.click();
  await expect(trackHeader(page, "Bass")).toHaveCount(0);
  await expect(trackHeader(bob, "Bass")).toHaveCount(0);
});

test("exports an audio clip as it is, and lets a viewer export but not import", async ({ browser }, info) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  const tone = info.outputPath("tone.wav");
  writeToneWav(tone, 2);
  await drop(page, [tone, TUNE], await place(page, 3));
  await expect(trackHeader(page, "Bass")).toHaveCount(1);
  await expect(trackHeader(page, "Track 1")).toHaveCount(1);
  const wav = await saveFromMenu(page, await place(page, 20, "Track 1"), "Export audio…");
  expect(wav.name).toBe("tone.wav");
  const samples = (bytes: Buffer): number[] => {
    // Canonical headers: the format says how wide the samples are.
    const bits = bytes.readUInt16LE(34);
    const channels = bytes.readUInt16LE(22);
    const data = bytes.subarray(bytes.indexOf("data") + 8);
    const width = bits / 8;
    return Array.from({ length: Math.floor(data.length / (width * channels)) }, (_, i) =>
      data.readIntLE(i * width * channels, width) / 2 ** (bits - 1),
    );
  };
  const [source, exported] = [samples(readFileSync(tone)), samples(wav.bytes)];
  expect(exported).toHaveLength(source.length);
  const worst = source.reduce((most, value, i) => Math.max(most, Math.abs(value - exported[i])), 0);
  expect(worst).toBeLessThan(1e-4);

  const viewer = await (await browser.newContext()).newPage();
  await viewer.goto(`${WEB_URL}/#song=${song}&token=${mintJwt(song, "Vera", "viewer")}`);
  await expect(trackHeader(viewer, "Bass")).toHaveCount(1);
  const notes = await saveFromMenu(viewer, await place(viewer, 20, "Bass"), "Export MIDI…");
  expect(notes.bytes.subarray(0, 4).toString()).toBe("MThd");
  const audio = await saveFromMenu(viewer, await place(viewer, 20, "Track 1"), "Export audio…");
  expect(audio.bytes.equals(wav.bytes)).toBe(true);
  const all = await saveFromMenu(viewer, await place(viewer, 300), "Export song as MIDI…");
  expect(all.name).toMatch(/\.mid$/);
  const empty = await place(viewer, 300);
  await viewer.mouse.click(empty.x, empty.y, { button: "right" });
  await expect(viewer.getByRole("menuitem", { name: "Import audio or MIDI…" })).toBeDisabled();
  await viewer.keyboard.press("Escape");
  const before = (await serverSong(song)).cells.length;
  await drop(viewer, [TUNE], empty);
  await viewer.waitForTimeout(500);
  expect((await serverSong(song)).cells).toHaveLength(before);
});
