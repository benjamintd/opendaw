/** Live Automation Recording from mapped MIDI controllers E2E tests (PRD 0021 Phase 2 / BEN-74). */

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { addTrack, agentWorkspace, chooseOption, join, readHealth, serverSong, trackHeader, uniqueSong } from "./helpers.ts";

const AUTOMATION_TABLE = 6;
const AutomationField = { Target: 0, Tick: 1, Value: 2, Curve: 3, Deleted: 4 };
const CURVE_STEP = 1;

interface ServerAutoPoint {
  targetKey: string;
  tick: number;
  value: number;
  curve: number;
}

/** Injects a simulated Web MIDI controller with `window.__sendMidi(status, d1, d2)`. */
function installMockWebMidi(): void {
  const input = {
    id: "mock-ctrl-1",
    name: "Mock MIDI Controller",
    manufacturer: "Garageblood",
    type: "input",
    state: "connected",
    connection: "open",
    onmidimessage: null as ((e: { data: Uint8Array; timeStamp: number }) => void) | null,
    onstatechange: null,
    open: () => Promise.resolve(input),
    close: () => Promise.resolve(input),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
  };
  const inputs = new Map([[input.id, input]]);
  const outputs = new Map();
  const access = {
    inputs,
    outputs,
    sysexEnabled: false,
    onstatechange: null as (() => void) | null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => true,
  };
  Object.defineProperty(navigator, "requestMIDIAccess", {
    configurable: true,
    value: () => {
      (window as unknown as { __midiReady?: boolean }).__midiReady = true;
      return Promise.resolve(access);
    },
  });
  const origQuery = navigator.permissions?.query?.bind(navigator.permissions);
  if (navigator.permissions) {
    Object.defineProperty(navigator.permissions, "query", {
      configurable: true,
      value: (desc: PermissionDescriptor) =>
        (desc as { name: string }).name === "midi"
          ? Promise.resolve({ state: "granted" } as PermissionStatus)
          : origQuery!(desc),
    });
  }
  (window as unknown as { __sendMidi: (s: number, d1: number, d2: number) => void }).__sendMidi = (
    status: number,
    d1: number,
    d2: number,
  ) => {
    input.onmidimessage?.({ data: Uint8Array.from([status, d1, d2]), timeStamp: performance.now() });
  };
}

async function sendMidi(page: Page, status: number, d1: number, d2: number): Promise<void> {
  await page.evaluate(
    ([s, a, b]) => (window as unknown as { __sendMidi: (s: number, a: number, b: number) => void }).__sendMidi(s, a, b),
    [status, d1, d2] as const,
  );
}

/** Reads all non-deleted AutomationPoints from the sync server grouped by target key. */
async function serverAutomationPoints(song: string): Promise<ServerAutoPoint[]> {
  const byId = new Map<string, Record<number, unknown>>();
  for (const { key, value } of (await serverSong(song)).cells) {
    if (key.table !== AUTOMATION_TABLE) continue;
    byId.set(key.entity_id, { ...byId.get(key.entity_id), [key.field_id]: value.value });
  }
  return [...byId.values()]
    .filter((fields) => fields[AutomationField.Deleted] === false)
    .map((fields) => ({
      targetKey: JSON.stringify(fields[AutomationField.Target]),
      tick: Number(fields[AutomationField.Tick]),
      value: Number(fields[AutomationField.Value]),
      curve: Number(fields[AutomationField.Curve]),
    }))
    .sort((a, b) => a.tick - b.tick);
}

test("records simultaneous 2-knob MIDI CC sweep + button toggle in Latch mode, undoes in 1 Cmd+Z, redoes, and plays back", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  const song = uniqueSong();
  const page = await join(browser, song, "Alice", installMockWebMidi);

  // Add a Synth track with Auto-Filter (Cutoff, Resonance, Mode) for multi-parameter capture
  await addTrack(page, "synth");
  const synthHeader = trackHeader(page, "Synth 1");
  await expect(synthHeader).toBeVisible();
  await synthHeader.click();

  await page.keyboard.press("2");
  await chooseOption(page.getByRole("combobox", { name: "Add Plugin" }), "Auto-Filter");
  const filterCard = page.getByRole("article").filter({ hasText: "Auto-Filter" }).last();
  const cutoffSlider = filterCard.getByRole("slider", { name: "Cutoff" });
  const resonanceSlider = filterCard.getByRole("slider", { name: "Resonance" });
  const modeGroup = filterCard.getByRole("radiogroup", { name: "Mode" });

  // Open Gain lane so track automation sub-rows are expanded, and set mode to Latch
  const gainSlider = synthHeader.getByRole("slider", { name: /Synth 1 Gain/i });
  await gainSlider.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add automation lane" }).click();
  await chooseOption(synthHeader.getByRole("combobox", { name: /automation mode/ }), "Latch");

  // Map CC 74 -> Cutoff, CC 71 -> Resonance, Note 36 -> Filter Mode (Cycle)
  await page.keyboard.press("ControlOrMeta+m");
  await expect(page.getByTestId("midi-map-inspector")).toBeVisible();

  await cutoffSlider.click();
  await sendMidi(page, 0xb0, 74, 64);
  await resonanceSlider.click();
  await sendMidi(page, 0xb0, 71, 64);
  await modeGroup.click();
  await sendMidi(page, 0x90, 36, 127);
  await sendMidi(page, 0x80, 36, 0);

  await page.keyboard.press("ControlOrMeta+m");
  await expect(page.getByTestId("midi-map-inspector")).toHaveCount(0);

  // Something to hear through the filter.
  const agent = await agentWorkspace(song, info);
  agent.daw("pull", song, "--server", new URL(page.url()).origin);
  const file = readdirSync(path.join(agent.cwd, "tracks")).find((name) => name.startsWith("synth"))!;
  agent.write(
    `tracks/${file}`,
    `${readFileSync(path.join(agent.cwd, "tracks", file), "utf8")}\n[[clips]]\nname = "Drone"\nstart_ticks = 0\nlength_ticks = 7680\nnotes = [\n  { start_tick = 0, length_ticks = 7600, pitch = 48, velocity = 100 },\n]\n`,
  );
  agent.daw("push", "-m", "Add a drone");
  const render = (name: string) => {
    agent.daw("render", "--bars", "1..3", "--out", info.outputPath(name));
    return readFileSync(info.outputPath(name));
  };
  const dry = render("dry.wav");

  // Start playback and perform simultaneous 2-knob CC sweep + button toggle
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await page.waitForTimeout(300);

  for (let step = 0; step <= 10; step += 1) {
    const cc74 = Math.round(15 + step * 10); // sweep Cutoff up
    const cc71 = Math.round(115 - step * 9); // sweep Resonance down
    await sendMidi(page, 0xb0, 74, cc74);
    await sendMidi(page, 0xb0, 71, cc71);
    if (step === 5) {
      await sendMidi(page, 0x90, 36, 127);
      await sendMidi(page, 0x80, 36, 0);
    }
    await page.waitForTimeout(55);
  }

  // Nothing committed to server until Stop in Latch mode
  expect(await serverAutomationPoints(song)).toEqual([]);

  // Stop commits all 3 lanes in 1 atomic ChangeBatch
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect.poll(async () => new Set((await serverAutomationPoints(song)).map((p) => p.targetKey)).size).toBe(3);

  const recorded = await serverAutomationPoints(song);
  const byTarget = new Map<string, ServerAutoPoint[]>();
  for (const pt of recorded) {
    const list = byTarget.get(pt.targetKey) ?? [];
    list.push(pt);
    byTarget.set(pt.targetKey, list);
  }
  expect(byTarget.size).toBe(3);

  // At least one lane is the enum button toggle whose points all use AutomationCurve::Step (1)
  const stepLanes = [...byTarget.values()].filter((pts) => pts.every((p) => p.curve === CURVE_STEP));
  expect(stepLanes.length).toBeGreaterThanOrEqual(1);
  // Two continuous CC sweep lanes have multiple thinned points spanning a range of values
  const sweepLanes = [...byTarget.values()].filter((pts) => pts.length >= 3 && pts.some((p) => p.curve !== CURVE_STEP));
  expect(sweepLanes).toHaveLength(2);

  // 1 Cmd+Z undoes ALL 3 lanes atomically!
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => serverAutomationPoints(song)).toEqual([]);
  agent.daw("pull");
  expect(render("undone.wav").equals(dry)).toBe(true);

  // Redo restores all 3 lanes cleanly!
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(async () => new Set((await serverAutomationPoints(song)).map((p) => p.targetKey)).size).toBe(3);

  expect(await serverAutomationPoints(song)).toEqual(recorded);

  // The recording sounds the same, bit for bit, from the browser and from `daw`.
  agent.daw("pull");
  const wet = render("wet.wav");
  expect(wet.equals(dry)).toBe(false);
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
  expect(readFileSync(info.outputPath("browser.wav")).equals(wet)).toBe(true);
  await page.keyboard.press("Escape");

  // Seek to start and play back — Cutoff slider tracks the recorded automation curve!
  await page.keyboard.press("0");
  await page.getByRole("button", { name: "Play", exact: true }).click();
  const initialCutoff = Number(await cutoffSlider.getAttribute("aria-valuenow"));
  await expect
    .poll(async () => Number(await cutoffSlider.getAttribute("aria-valuenow")), { intervals: [50] })
    .not.toBe(initialCutoff);
  await page.getByRole("button", { name: "Stop", exact: true }).click();

  expect((await readHealth(page)).nanFaults).toBe(0);
});

test("Touch mode auto-releases MIDI CC after 400 ms inactivity and punches out Momentary button immediately with step curve", async ({
  browser,
}) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice", installMockWebMidi);

  await addTrack(page, "audio track");
  const header = page.locator("[data-testid^=track-header-][data-track-kind=audio]");
  await expect(header).toHaveCount(1);
  const gainSlider = header.getByRole("slider", { name: /gain/i });
  const panSlider = header.getByRole("slider", { name: /pan/i });

  await gainSlider.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add automation lane" }).click();
  await chooseOption(header.getByRole("combobox", { name: /automation mode/ }), "Touch");

  // Map CC 74 -> Gain (Absolute) and Note 38 -> Pan (Momentary)
  await page.keyboard.press("ControlOrMeta+m");
  await gainSlider.click();
  await sendMidi(page, 0xb0, 74, 64);

  await panSlider.click();
  await sendMidi(page, 0x90, 38, 127);
  await sendMidi(page, 0x80, 38, 0);
  const panRow = page.locator("[data-testid^='midi-mapping-row-']").filter({ hasText: "Pan" });
  await chooseOption(panRow.locator("[data-testid^='midi-mapping-mode-']"), "Momentary");

  await page.keyboard.press("ControlOrMeta+m");

  // Start playback in Touch mode
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await page.waitForTimeout(300);

  // Press & release Momentary button (Pan) -> commits immediately as step points while still playing
  await sendMidi(page, 0x90, 38, 127);
  await page.waitForTimeout(250);
  await sendMidi(page, 0x80, 38, 0);
  await expect.poll(async () => (await serverAutomationPoints(song)).length).toBeGreaterThanOrEqual(2);
  const momPoints = await serverAutomationPoints(song);
  expect(momPoints.some((p) => p.curve === CURVE_STEP)).toBe(true);

  // Sweep CC 74 (Gain) and stop moving -> auto-releases after 400 ms inactivity while still playing!
  for (let step = 0; step <= 6; step += 1) {
    await sendMidi(page, 0xb0, 74, 25 + step * 12);
    await page.waitForTimeout(45);
  }
  await page.waitForTimeout(600);
  await expect.poll(async () => new Set((await serverAutomationPoints(song)).map((p) => p.targetKey)).size).toBe(2);

  await page.getByRole("button", { name: "Stop", exact: true }).click();
  expect((await readHealth(page)).nanFaults).toBe(0);
});
