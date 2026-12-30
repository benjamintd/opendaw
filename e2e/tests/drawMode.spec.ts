/** Draw mode (`B`) for painting notes and stepped/freehand automation (BEN-90). */

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { WEB_URL, mintJwt } from "../env.ts";
import { addTrack, agentWorkspace, chooseOption, join, measureWav, readHealth, serverSong, uniqueSong } from "./helpers.ts";

const NOTE_TABLE = 8;
const AUTOMATION_TABLE = 6;
const AutomationField = { Tick: 1, Value: 2, Curve: 3, Deleted: 4 };
/** At default zoom (48 px/beat), 1 bar = 192 px. */
const BAR_PX = 192;
const BEAT_PX = 48;
const KEYS_W_PX = 56;

interface ServerNote {
  start_tick: number;
  length_ticks: number;
  pitch: number;
  velocity: number;
  deleted: boolean;
}

async function serverNotes(song: string): Promise<ServerNote[]> {
  const byId = new Map<string, ServerNote>();
  for (const { key, value } of (await serverSong(song)).cells) {
    if (key.table !== NOTE_TABLE || value.type !== "note") continue;
    byId.set(key.entity_id, value.value as ServerNote);
  }
  return [...byId.values()].filter((n) => !n.deleted).sort((a, b) => a.start_tick - b.start_tick);
}

async function serverAutomationPoints(song: string): Promise<Array<{ tick: number; value: number; curve: unknown }>> {
  const byId = new Map<string, Record<number, unknown>>();
  for (const { key, value } of (await serverSong(song)).cells) {
    if (key.table !== AUTOMATION_TABLE) continue;
    byId.set(key.entity_id, { ...byId.get(key.entity_id), [key.field_id]: value.value });
  }
  return [...byId.values()]
    .filter((f) => f[AutomationField.Deleted] === false)
    .map((f) => ({
      tick: Number(f[AutomationField.Tick]),
      value: Number(f[AutomationField.Value]),
      curve: f[AutomationField.Curve],
    }))
    .sort((a, b) => a.tick - b.tick);
}

/** Pulls the song into a new `daw` workspace. */
async function pull(song: string, info: TestInfo) {
  const agent = await agentWorkspace(song, info);
  agent.daw("pull", song, "--server", WEB_URL);
  const read = (folder: string) => {
    const dir = path.join(agent.cwd, folder);
    return readdirSync(dir).map((name) => readFileSync(path.join(dir, name), "utf8")).join("\n");
  };
  return { agent, read };
}

/** The points of all automation files, as `tick`, `value` and `curve`. */
const pulledPoints = (text: string) =>
  [...text.matchAll(/tick = (\d+)\nvalue = (\S+)\ncurve = "(\w+)"/g)]
    .map((m) => ({ tick: Number(m[1]), value: Math.fround(Number(m[2])), curve: m[3] }))
    .sort((a, b) => a.tick - b.tick);

const asPulled = (points: Array<{ tick: number; value: number }>, curve: string) =>
  points.map(({ tick, value }) => ({ tick, value: Math.fround(value), curve }));

async function openGainLane(page: Page, kind: "audio" | "midi" = "audio") {
  await addTrack(page, kind === "audio" ? "audio track" : "synth");
  const header = page.locator(`[data-testid^=track-header-][data-track-kind=${kind}]`);
  await expect(header).toHaveCount(1);
  const fader = header.getByRole("slider", { name: /gain/i });
  await fader.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add automation lane" }).click();
  const lane = page.locator("[data-testid^='auto-lane-track_gain:']");
  await expect(lane).toHaveCount(1);
  return lane;
}

test("paints a bar of 1/16 hats with a crescendo and erases it, each one undo step", async ({ browser }, info) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");

  await addTrack(page, "drums");
  await page.keyboard.press("3"); // Open Notes dock tab
  const roll = page.getByTestId("piano-roll");
  await expect(roll).toBeVisible();

  // Toggle Draw Mode with B
  await page.keyboard.press("b");
  const drawBtn = page.getByTestId("transport-draw-mode-btn");
  await expect(drawBtn).toHaveAttribute("aria-pressed", "true");

  const box = (await roll.boundingBox())!;
  const startX = box.x + KEYS_W_PX + 4;
  const startY = box.y + Math.round(box.height * 0.45);
  const endX = box.x + KEYS_W_PX + BAR_PX - 6;

  // Hovering the piano roll shows the pencil
  await page.mouse.move(startX, startY);
  await expect.poll(() => roll.evaluate((el) => el.style.cursor)).toContain("image/svg+xml");

  // Paint sideways across 1 bar while pulling upward for a crescendo (pitch stays locked)
  await page.mouse.down();
  for (let i = 1; i <= 8; i += 1) {
    await page.mouse.move(startX + ((endX - startX) * i) / 8, startY - i * 3);
  }
  await page.mouse.up();

  await expect.poll(async () => (await serverNotes(song)).length).toBe(16);
  const painted = await serverNotes(song);
  // Every note in the stroke shares the locked pitch and velocity rises across the stroke
  expect(new Set(painted.map((n) => n.pitch)).size).toBe(1);
  expect(painted.at(-1)!.velocity).toBeGreaterThan(painted[0].velocity);

  expect(painted.map((n) => n.velocity)).toEqual(painted.map((n) => n.velocity).sort((a, b) => a - b));

  // One stroke back over them erases all, and each stroke is one undo
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(endX, startY, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await serverNotes(song)).length).toBe(0);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await serverNotes(song)).length).toBe(16);

  // A line in the velocity lane
  const laneY = (velocity: number) => box.y + box.height - 48 * (velocity / 127);
  await page.mouse.move(box.x + KEYS_W_PX + 1, laneY(110));
  await page.mouse.down();
  await page.mouse.move(endX, laneY(20), { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await serverNotes(song)).at(-1)!.velocity).toBeLessThan(50);
  const swept = (await serverNotes(song)).map((n) => n.velocity);
  expect(swept).toEqual([...swept].sort((a, b) => b - a));
  expect(swept[0]).toBeGreaterThan(90);

  // `daw pull` has the same notes
  const { read } = await pull(song, info);
  const pulled = [...read("tracks").matchAll(/velocity = (\d+)/g)].map((m) => Number(m[1]));
  expect(pulled).toEqual(swept);

  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await serverNotes(song)).map((n) => n.velocity)).toEqual(painted.map((n) => n.velocity));
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await serverNotes(song)).length).toBe(0);
  expect((await readHealth(page)).nanFaults).toBe(0);
});

test("draws stepped automation (snap ON) and freehand RDP-thinned automation (snap OFF), each as one undo step", async ({
  browser,
}, info) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  const lane = await openGainLane(page);

  await chooseOption(page.getByRole("combobox", { name: "Snap grid" }), "1/4");
  await page.getByTestId("transport-draw-mode-btn").click();
  await expect(page.getByTestId("transport-draw-mode-btn")).toHaveAttribute("aria-pressed", "true");

  const canvasBox = (await page.getByTestId("timeline-canvas").boundingBox())!;
  const laneBox = (await lane.boundingBox())!;
  const yHigh = laneBox.y + 12;
  const yLow = laneBox.y + laneBox.height - 12;

  // 1. Stepped automation across beats 0..3 with snap = 1/4
  await page.mouse.move(canvasBox.x + 8, yLow);
  await expect.poll(() => page.getByTestId("timeline-canvas").evaluate((el) => el.style.cursor)).toContain("image/svg+xml");
  await page.mouse.down();
  await page.mouse.move(canvasBox.x + BEAT_PX + 8, (yHigh + yLow) / 2);
  await page.mouse.move(canvasBox.x + 2 * BEAT_PX + 8, yHigh);
  await page.mouse.move(canvasBox.x + 3 * BEAT_PX + 8, yLow);
  await page.mouse.up();

  await expect.poll(async () => (await serverAutomationPoints(song)).length).toBeGreaterThanOrEqual(4);
  const stepped = await serverAutomationPoints(song);
  // 1/4 grid steps at ticks 0, 960, 1920, 2880 exist
  const steppedTicks = stepped.map((p) => p.tick);
  expect(steppedTicks).toEqual(expect.arrayContaining([0, 960, 1920, 2880]));

  // Undo stepped stroke in one step
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(async () => (await serverAutomationPoints(song)).length).toBe(0);

  // 2. Switch Snap to Off and draw a freehand straight diagonal ramp (20 moves -> thinned cleanly)
  await chooseOption(page.getByRole("combobox", { name: "Snap grid" }), "Off");
  await page.mouse.move(canvasBox.x + 12, yLow);
  await page.mouse.down();
  for (let i = 1; i <= 20; i += 1) {
    const f = i / 20;
    await page.mouse.move(canvasBox.x + 12 + f * BAR_PX, yLow + (yHigh - yLow) * f);
  }
  await page.mouse.up();

  await expect.poll(async () => (await serverAutomationPoints(song)).length).toBeGreaterThanOrEqual(2);
  const freehand = await serverAutomationPoints(song);
  expect(freehand.length).toBeLessThan(15);
  // The first and last points hold the old value at the edges of the stroke.
  expect(freehand.at(-2)!.value).toBeGreaterThan(freehand[1].value + 20);

  // It survives `daw pull`
  const { read } = await pull(song, info);
  expect(pulledPoints(read("automation"))).toEqual(asPulled(freehand, "linear"));

  // Undo freehand stroke in one step
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(async () => (await serverAutomationPoints(song)).length).toBe(0);
  expect((await readHealth(page)).nanFaults).toBe(0);
});

test("plays a stepped pattern as drawn", async ({ browser }, info) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");
  const lane = await openGainLane(page, "midi");
  await chooseOption(page.getByRole("combobox", { name: "Snap grid" }), "1/4");
  await page.keyboard.press("b");

  const canvasBox = (await page.getByTestId("timeline-canvas").boundingBox())!;
  const laneBox = (await lane.boundingBox())!;
  const [yHigh, yLow] = [laneBox.y + 12, laneBox.y + laneBox.height - 12];
  await page.mouse.move(canvasBox.x + 8, yHigh);
  await page.mouse.down();
  for (const [beat, y] of [[1, yLow], [2, yHigh], [3, yLow]]) await page.mouse.move(canvasBox.x + beat * BEAT_PX + 8, y);
  await page.mouse.up();
  await expect.poll(async () => (await serverAutomationPoints(song)).length).toBeGreaterThanOrEqual(4);

  await page.keyboard.press("3");
  const roll = (await page.getByTestId("piano-roll").boundingBox())!;
  const y = roll.y + Math.round(roll.height * 0.4);
  await page.mouse.move(roll.x + KEYS_W_PX + 4, y);
  await page.mouse.down();
  await page.mouse.move(roll.x + KEYS_W_PX + BAR_PX - 6, y, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await serverNotes(song)).length).toBe(4);

  const { agent, read } = await pull(song, info);
  const drawn = pulledPoints(read("automation")).filter((p) => p.tick < 3_840);
  expect(drawn).toEqual(asPulled((await serverAutomationPoints(song)).filter((p) => p.tick < 3_840), "step"));
  expect(drawn.map((p) => p.tick)).toEqual([0, 960, 1_920, 2_880]);
  agent.daw("render", "--bars", "1..2", "--out", info.outputPath("steps.wav"), "--format", "wavf32");
  const beats = measureWav(info.outputPath("steps.wav"), 4).map((b) => b.rmsDb);
  for (const [loud, soft] of [[0, 1], [2, 1], [2, 3]]) expect(beats[loud]).toBeGreaterThan(beats[soft] + 6);
});

test("does not let a viewer draw", async ({ browser }) => {
  const song = uniqueSong();
  const alice = await join(browser, song, "Alice");
  await addTrack(alice, "drums");

  const viewer = await (await browser.newContext()).newPage();
  await viewer.goto(`${WEB_URL}/#song=${song}&token=${mintJwt(song, "Vic", "viewer")}`);
  await expect(viewer.getByTestId("diagnostics-pill")).toContainText("Synced");
  await viewer.locator("[data-testid^=track-header-][data-track-kind=midi]").click();
  await viewer.keyboard.press("3");
  const roll = (await viewer.getByTestId("piano-roll").boundingBox())!;
  await expect(viewer.getByTestId("transport-draw-mode-btn")).toBeDisabled();
  await viewer.keyboard.press("b");
  await expect(viewer.getByTestId("transport-draw-mode-btn")).toHaveAttribute("aria-pressed", "false");
  await viewer.mouse.move(roll.x + KEYS_W_PX + 4, roll.y + 60);
  await viewer.mouse.down();
  await viewer.mouse.move(roll.x + KEYS_W_PX + BAR_PX, roll.y + 60, { steps: 4 });
  await viewer.mouse.up();
  await viewer.waitForTimeout(500);
  expect(await serverNotes(song)).toEqual([]);
});
