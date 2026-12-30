/** MIDI Controller Mapping (MIDI Learn) E2E tests (PRD 0021 Phase 1). */

import { expect, test, type Page } from "@playwright/test";
import { addTrack, chooseOption, join, meterIsLit, readHealth, trackHeader, uniqueSong } from "./helpers.ts";

/** Injects a simulated Web MIDI controller with a `window.__sendMidi(status, d1, d2)` hook. */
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
    onstatechange: null,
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

test("maps MIDI Note buttons, enum cycle, continuous CCs, and multi-target macros without note leakage and persists across reload", async ({
  browser,
}) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice", installMockWebMidi);

  // Add a Synth track and an Auto-Filter plugin so we have continuous knobs, enum switches, and an instrument to test note leakage.
  await addTrack(page, "synth");
  const synthHeader = trackHeader(page, "Synth 1");
  await expect(synthHeader).toBeVisible();
  await synthHeader.click();

  // Open FX tab and add Auto-Filter plugin
  await page.keyboard.press("2");
  const addDevice = page.getByRole("combobox", { name: "Add Plugin" });
  await chooseOption(addDevice, "Auto-Filter");

  // 1. Enter MIDI Map Mode via Cmd/Ctrl+M
  await page.keyboard.press("ControlOrMeta+m");
  const inspector = page.getByTestId("midi-map-inspector");
  await expect(inspector).toBeVisible();

  // 2. Map Note 36 (N36) -> Synth 1 Mute (Toggle)
  const muteBtn = synthHeader.getByRole("button", { name: "Mute Synth 1" });
  await muteBtn.click();
  await expect(page.getByTestId("midi-learn-banner")).toContainText("Synth 1 · Mute");
  await sendMidi(page, 0x90, 36, 127);
  await sendMidi(page, 0x80, 36, 0);
  await expect(page.getByTestId("midi-learn-banner")).toHaveCount(0);
  await expect(inspector).toContainText("N36");

  // 3. Map Note 38 (N38) -> Auto-Filter Mode (Enum Cycle)
  const filterCard = page.getByRole("article").filter({ hasText: "Auto-Filter" }).last();
  const modeGroup = filterCard.getByRole("radiogroup", { name: "Mode" });
  await modeGroup.click();
  await sendMidi(page, 0x90, 38, 127);
  await sendMidi(page, 0x80, 38, 0);
  await expect(inspector).toContainText("N38");

  // 4. Macro multi-mapping: map CC 74 to BOTH Auto-Filter Cutoff AND Synth 1 Gain (with Gain inverted & custom range!)
  const cutoffSlider = filterCard.getByRole("slider", { name: "Cutoff" });
  await cutoffSlider.click();
  await sendMidi(page, 0xb0, 74, 64);

  const gainSlider = synthHeader.getByRole("slider", { name: /Synth 1 Gain/i });
  await gainSlider.click();
  await sendMidi(page, 0xb0, 74, 64);

  // Configure the 2nd CC 74 mapping (Synth 1 Gain) to Min 25%, Max 75%, Invert ON
  const gainRow = page.locator("[data-testid^='midi-mapping-row-']").filter({ hasText: "Synth 1 · Gain" });
  await expect(gainRow).toBeVisible();
  await gainRow.locator("[data-testid^='midi-mapping-min-']").fill("25");
  await gainRow.locator("[data-testid^='midi-mapping-max-']").fill("75");
  await gainRow.locator("[data-testid^='midi-mapping-invert-']").click();

  // Exit MIDI Map Mode
  await page.keyboard.press("ControlOrMeta+m");
  await expect(inspector).toHaveCount(0);

  // 5. Verify Note 36 toggles Mute WITHOUT leaking a note to the Synth instrument!
  expect(await muteBtn.getAttribute("aria-pressed")).toBe("false");
  await sendMidi(page, 0x90, 36, 127);
  await sendMidi(page, 0x80, 36, 0);
  await expect(muteBtn).toHaveAttribute("aria-pressed", "true");
  // Unmute back to verify no sound was triggered by Note 36
  await sendMidi(page, 0x90, 36, 127);
  await sendMidi(page, 0x80, 36, 0);
  await expect(muteBtn).toHaveAttribute("aria-pressed", "false");
  expect(await meterIsLit(page, "Synth 1")).toBe(false);

  // 6. Verify Note 38 cycles the Filter enum choices cleanly
  const firstRadio = modeGroup.getByRole("radio").nth(0);
  const secondRadio = modeGroup.getByRole("radio").nth(1);
  await expect(firstRadio).toHaveAttribute("aria-checked", "true");
  await sendMidi(page, 0x90, 38, 127);
  await sendMidi(page, 0x80, 38, 0);
  await expect(secondRadio).toHaveAttribute("aria-checked", "true");

  // 7. Verify Macro CC 74 drives BOTH Filter Cutoff (up) AND Synth 1 Gain (inverted: down) simultaneously!
  await sendMidi(page, 0xb0, 74, 127);
  const cutoffHigh = Number(await cutoffSlider.getAttribute("aria-valuenow"));
  const gainAtCcMax = Number(await gainSlider.getAttribute("aria-valuenow"));

  await sendMidi(page, 0xb0, 74, 0);
  const cutoffLow = Number(await cutoffSlider.getAttribute("aria-valuenow"));
  const gainAtCcMin = Number(await gainSlider.getAttribute("aria-valuenow"));

  expect(cutoffHigh).toBeGreaterThan(cutoffLow);
  // Gain is inverted across [25%, 75%] -> CC 0 is 0 dB (u=0.75), CC 127 is lower dB (u=0.25)
  expect(gainAtCcMin).toBeGreaterThan(gainAtCcMax);
  expect(gainAtCcMin).toBeCloseTo(0, 0);

  // Wait for 400ms controller auto-commit
  await page.waitForTimeout(550);

  // 8. Verify right-click "MIDI Learn" & "Clear MIDI Mapping" menu
  await gainSlider.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "MIDI Learn" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Clear MIDI Mapping" })).toBeVisible();
  await page.keyboard.press("Escape");

  // 9. Reload the page and verify mappings persist in localStorage and still work!
  await page.reload();
  await expect(page.getByTestId("diagnostics-pill")).toContainText("Synced");
  await expect
    .poll(() => page.evaluate(() => Boolean((window as unknown as { __midiReady?: boolean }).__midiReady)))
    .toBe(true);

  const reloadedHeader = trackHeader(page, "Synth 1");
  const reloadedMute = reloadedHeader.getByRole("button", { name: "Mute Synth 1" });
  await expect(reloadedMute).toHaveAttribute("aria-pressed", "false");
  await sendMidi(page, 0x90, 36, 127);
  await sendMidi(page, 0x80, 36, 0);
  await expect(reloadedMute).toHaveAttribute("aria-pressed", "true");

  expect((await readHealth(page)).nanFaults).toBe(0);
});
