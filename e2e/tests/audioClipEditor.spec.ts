import { expect } from "@playwright/test";
import { addTrack, agentWorkspace, join, nudge, readHealth, serverSong, uniqueSong, writeSloppyHitsWav, test } from "./helpers.ts";

const CLIP_TABLE = 3;
const CLIP_GAIN_FIELD = 8;
const CLIP_FADE_IN_FIELD = 9;
const CLIP_DELETED_FIELD = 11;
const CLIP_OFFSET_FIELD = 6;
const CLIP_LENGTH_FIELD = 7;

test("audio clip editor: opens via 3 and double-click, renders waveform, edits gain/fade/quantize, and undoes cleanly", async ({
  browser,
}, info) => {
  const song = uniqueSong();
  const page = await join(browser, song, "Alice");

  // Add an audio track and import a real rhythmic WAV clip via the CLI agent.
  await addTrack(page, "audio track");
  const trackName = (await page.locator("[data-testid^=track-header-] .daw-track-header__name").first().textContent())!;
  await expect.poll(async () => (await serverSong(song)).cells.some((c) => c.value.value === trackName)).toBe(true);

  const agent = await agentWorkspace(song, info);
  const wav = info.outputPath("hits.wav");
  writeSloppyHitsWav(wav, 16);
  agent.daw("pull", song, "--server", new URL(page.url()).origin);
  agent.daw("import", wav, "--track", trackName, "--at-bar", "1");
  agent.daw("push", "-m", "Import audio clip");

  const liveClips = async () => {
    const clips = new Map<string, Record<number, unknown>>();
    for (const { key, value } of (await serverSong(song)).cells) {
      if (key.table !== CLIP_TABLE) continue;
      const fields = clips.get(key.entity_id) ?? {};
      fields[key.field_id] = value.value;
      clips.set(key.entity_id, fields);
    }
    return [...clips.values()].filter((f) => f[CLIP_DELETED_FIELD] !== true);
  };
  await expect.poll(async () => (await liveClips()).length).toBe(1);

  // Audio track is selected -> 3rd tab is "Clip"; pressing `3` opens empty state until a clip is selected.
  const dock = page.getByTestId("bottom-dock");
  await expect(dock.getByRole("button", { name: "Clip" })).toBeVisible();
  await page.keyboard.press("3");
  await expect(page.getByTestId("audio-clip-editor-empty")).toBeVisible();

  // Close dock, then double-click the audio clip body on the timeline to open the Clip Editor.
  await page.keyboard.press("3");
  await expect(dock).toHaveCount(0);

  const timeline = page.getByTestId("timeline-canvas");
  await expect(async () => {
    // y=76 lands inside Track 1's clip body below the header (26..42) and gain line (~57).
    await timeline.dblclick({ position: { x: 60, y: 76 } });
    await expect(page.getByTestId("audio-clip-editor")).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });

  // Waveform canvas renders non-empty pixels.
  const waveform = page.getByTestId("audio-clip-waveform");
  await expect(waveform).toBeVisible();
  const hasPaintedPixels = await waveform.evaluate((el) => {
    const canvas = el as HTMLCanvasElement;
    if (canvas.width === 0 || canvas.height === 0) return false;
    const data = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > 40 || data[i + 1] > 40 || data[i + 2] > 40) return true;
    }
    return false;
  });
  expect(hasPaintedPixels).toBe(true);

  // Edit Clip Gain via click-to-type readout and verify server sync + undo.
  await page.getByTestId("clip-gain-readout").click();
  const gainInput = page.getByTestId("clip-gain-readout-input");
  await gainInput.fill("-6 dB");
  await gainInput.press("Enter");
  await expect(page.getByTestId("clip-gain-readout")).toHaveText("-6.0 dB");
  await expect.poll(async () => (await liveClips())[0]?.[CLIP_GAIN_FIELD]).toBeCloseTo(-6, 2);

  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.getByTestId("clip-gain-readout")).toHaveText("0.0 dB");
  await expect.poll(async () => (await liveClips())[0]?.[CLIP_GAIN_FIELD]).toBeCloseTo(0, 2);

  // Edit Fade In via click-to-type readout and verify server sync + undo.
  await page.getByTestId("clip-fade-in-readout").click();
  const fadeInput = page.getByTestId("clip-fade-in-readout-input");
  await fadeInput.fill("200 ms");
  await fadeInput.press("Enter");
  await expect.poll(async () => (await liveClips())[0]?.[CLIP_FADE_IN_FIELD]).toBe(9_600);

  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await liveClips())[0]?.[CLIP_FADE_IN_FIELD]).toBe(0);

  // Drag the edges, a fade handle and the waveform with the mouse; each is one undo step.
  // The clip fills the middle 84% of the canvas.
  const box = (await waveform.boundingBox())!;
  const at = (u: number) => box.x + box.width * (0.08 + 0.84 * u);
  const midY = box.y + box.height * 0.6;
  const drag = async (from: number, to: number, y: number) => {
    await page.mouse.move(at(from), y);
    await page.mouse.down();
    await page.mouse.move(at((from + to) / 2), y);
    await page.mouse.move(at(to), y);
    await page.mouse.up();
  };
  const field = async (id: number) => Number((await liveClips())[0]?.[id]);
  const length = await field(CLIP_LENGTH_FIELD);
  await drag(1, 0.5, midY);
  await expect.poll(() => field(CLIP_LENGTH_FIELD)).toBeLessThan(length * 0.6);
  const trimmed = await field(CLIP_LENGTH_FIELD);
  expect(trimmed).toBeGreaterThan(length * 0.4);

  await drag(0.3, 0.2, midY);
  await expect.poll(() => field(CLIP_OFFSET_FIELD)).toBeGreaterThan(length * 0.08);
  expect(await field(CLIP_LENGTH_FIELD)).toBe(trimmed);
  await drag(0.005, 0.25, box.y + 24 + 5);
  await expect.poll(() => field(CLIP_FADE_IN_FIELD)).toBeGreaterThan(length * 0.2);
  await page.screenshot({ path: info.outputPath("clip-editor.png") });

  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => field(CLIP_FADE_IN_FIELD)).toBe(0);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => field(CLIP_OFFSET_FIELD)).toBe(0);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => field(CLIP_LENGTH_FIELD)).toBe(length);

  // Open embedded Quantize section with Q, adjust swing, apply, verify slices stay selected, and undo.
  await page.keyboard.press("q");
  const quantize = page.getByTestId("audio-quantize");
  const status = page.getByTestId("audio-quantize-status");
  await expect(quantize).toBeVisible();
  await expect(status).toHaveText("16 slices", { timeout: 15_000 });
  await nudge(quantize.getByLabel("Swing"), 4);
  await expect(quantize.getByLabel("Swing")).toHaveAttribute("aria-valuetext", "54%");
  await page.screenshot({ path: info.outputPath("clip-quantize.png") });
  await quantize.getByRole("button", { name: "Apply" }).click();
  await expect(quantize).toHaveCount(0);
  await expect.poll(async () => (await liveClips()).length).toBe(16);
  await expect(page.getByTestId("clip-editor-selection-count")).toHaveText("16 clips");

  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await liveClips()).length).toBe(1);
  expect((await readHealth(page)).nanFaults).toBe(0);
});
