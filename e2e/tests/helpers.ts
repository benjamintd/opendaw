import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test as base, type Browser, type Locator, type Page, type TestInfo } from "@playwright/test";
import { DAW_BIN, WEB_URL, mintJwt } from "../env.ts";

/** Closes every page after its test. One left open goes on drawing and playing, and slows down all later tests. */
export const test = base.extend<{ closePages: void }>({
  closePages: [
    async ({ browser }, use) => {
      await use();
      await Promise.all(browser.contexts().map((context) => context.close()));
    },
    { auto: true },
  ],
});

export const uniqueSong = () => `e2e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * A user in their own browser profile. Fails the test on any page error or console error.
 * `setup` runs in the page before the app does.
 */
export async function join(browser: Browser, songId: string, name: string, setup?: () => void): Promise<Page> {
  const context = await browser.newContext();
  if (setup) await context.addInitScript(setup);
  return visit(await context.newPage(), songId, name);
}

/** Opens the song in a page, again if it was open: with a new link, as a deployed site signs in by itself. */
export async function visit(page: Page, songId: string, name: string): Promise<Page> {
  page.on("pageerror", (err) => expect.soft(err.message, `${name}: page error`).toBe(""));
  page.on("console", (msg) => {
    if (msg.type() === "error") expect.soft(msg.text(), `${name}: console error`).toBe("");
  });
  if (page.url() !== "about:blank") await page.goto("about:blank");
  await page.goto(`${WEB_URL}/#song=${songId}&token=${mintJwt(songId, name)}`);
  await expect(page.getByTestId("diagnostics-pill")).toContainText("Synced");
  return page;
}

export const trackHeader = (page: Page, name: string) =>
  page.locator("[data-testid^=track-header-]").filter({ has: page.getByText(name, { exact: true }) });

/** From the "Add track" menu: "audio track", "synth", "piano", "drums" or "bus". */
export async function addTrack(page: Page, kind: string): Promise<void> {
  await page.getByTestId("add-track").click();
  await page.getByTestId("context-menu").getByText(`Add ${kind}`).click();
}

/** Picks from one of the app's own dropdowns, on which `selectOption` does not work. Its text is the choice. */
export async function chooseOption(select: Locator, label: string): Promise<void> {
  await select.click();
  await select.page().getByRole("listbox").getByRole("option", { name: label, exact: true }).click();
}

/** Moves one of the app's own sliders by whole steps, on which `fill` does not work. */
export async function nudge(slider: Locator, steps: number): Promise<void> {
  for (let i = 0; i < Math.abs(steps); i += 1) await slider.press(steps > 0 ? "ArrowUp" : "ArrowDown");
}

export async function readHealth(page: Page): Promise<{ nanFaults: number; dropouts: number }> {
  await page.getByTestId("diagnostics-pill").click();
  const cells = await page.getByTestId("health-details").locator(":scope > span").allTextContents();
  await page.keyboard.press("Escape");
  return {
    dropouts: Number(cells[cells.indexOf("Dropouts") + 1]),
    nanFaults: Number(cells[cells.indexOf("NaN faults") + 1]),
  };
}

/** True once any meter in `scope` shows a lit (green) pixel. */
export async function meterIsLit(page: Page, trackName: string): Promise<boolean> {
  return trackHeader(page, trackName)
    .locator("canvas")
    .evaluateAll((canvases) =>
      (canvases as HTMLCanvasElement[]).some((canvas) => {
        const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 1] > 120 && data[i + 1] > data[i] * 1.5 && data[i + 3] > 0) return true;
        }
        return false;
      }),
    );
}

interface Cell {
  key: { table: number; entity_id: string; field_id: number };
  value: { type: string; value: unknown };
}

/** The server's cells and assets for a song. */
export async function serverSong(songId: string): Promise<{ cells: Cell[]; assets: Array<{ total_samples: number }> }> {
  const song = { cells: [] as Cell[], assets: [] as Array<{ total_samples: number }> };
  for (let since = 0, more = true; more; ) {
    const response = await fetch(`${WEB_URL}/api/v1/songs/${songId}/sync?since_seq=${since}`, {
      headers: { Authorization: `Bearer ${mintJwt(songId, "Checker")}` },
    });
    expect(response.status).toBe(200);
    const { delta } = (await response.json()) as {
      delta: { cells: Cell[]; assets: Array<{ total_samples: number }>; to_seq: number; has_more: boolean };
    };
    song.cells.push(...delta.cells);
    song.assets.push(...delta.assets);
    since = delta.to_seq;
    more = delta.has_more;
  }
  return song;
}

/** A `daw` workspace with its own cache, using a token minted like the UI does. */
export async function agentWorkspace(songId: string, info: TestInfo) {
  const response = await fetch(`${WEB_URL}/api/v1/songs/${songId}/agent-tokens`, {
    method: "POST",
    headers: { Authorization: `Bearer ${mintJwt(songId, "Owner")}`, "Content-Type": "application/json" },
    body: JSON.stringify({ label: "E2E agent", role: "editor" }),
  });
  expect(response.status).toBe(200);
  const { secret_token: token } = (await response.json()) as { secret_token: string };
  const cwd = info.outputPath("workspace");
  mkdirSync(cwd, { recursive: true });
  return {
    cwd,
    daw(...args: string[]) {
      const { status, stdout, stderr, error } = spawnSync(DAW_BIN, [...args, "--json"], {
        cwd,
        env: { ...process.env, DAW_AGENT_TOKEN: token, DAW_CACHE_DIR: info.outputPath("cache") },
        encoding: "utf8",
      });
      expect(error, `cannot run ${DAW_BIN}`).toBeUndefined();
      expect(status, `daw ${args.join(" ")}: ${stdout}${stderr}`).toBe(0);
      return (JSON.parse(stdout) as { data: Record<string, unknown> }).data;
    },
    write: (file: string, text: string) => writeFileSync(path.join(cwd, file), text),
    editTrack(slug: string, from: RegExp, to: string) {
      const dir = path.join(cwd, "tracks");
      const file = path.join(dir, readdirSync(dir).find((name) => name.startsWith(slug))!);
      const before = readFileSync(file, "utf8");
      const after = before.replace(from, to);
      expect(after, `${file} has nothing matching ${from}`).not.toBe(before);
      writeFileSync(file, after);
    },
  };
}

/** 16-bit WAV at 48 kHz. `sampleAt` is -1 to 1. */
function writeWav(file: string, channels: number, frames: number, sampleAt: (frame: number, channel: number) => number): void {
  const rate = 48_000;
  const dataBytes = frames * channels * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * channels * 2, 28);
  wav.writeUInt16LE(channels * 2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frames * channels; i += 1) {
    wav.writeInt16LE(Math.round(32_000 * sampleAt(Math.floor(i / channels), i % channels)), 44 + i * 2);
  }
  writeFileSync(file, wav);
}

/** Mono 440 Hz. */
export function writeToneWav(file: string, seconds: number): void {
  writeWav(file, 1, 48_000 * seconds, (i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / 48_000));
}

/** A stereo hit on every beat at 120 BPM, each off by its own few milliseconds. */
export function writeSloppyHitsWav(file: string, beats: number): void {
  const beat = 24_000;
  writeWav(file, 2, beats * beat, (i, channel) => {
    let sample = 0;
    for (let n = Math.max(0, Math.floor(i / beat) - 1); n <= i / beat; n += 1) {
      const t = (i - n * beat - ((n * 1_237) % 2_500)) / 48_000;
      const hz = [90, 1_800, 320][n % 3];
      if (t >= 0) sample += (0.9 - 0.3 * ((n + channel) % 2)) * Math.exp(-t * 18) * Math.sin(2 * Math.PI * hz * t);
    }
    return 0.7 * sample;
  });
}

const FFT_SIZE = 2_048;

/** Magnitudes of the lower half of the spectrum of `FFT_SIZE` samples, under a Hann window. */
function spectrum(samples: Float64Array): Float64Array {
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  const bits = Math.log2(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i += 1) {
    let reversed = 0;
    for (let b = 0; b < bits; b += 1) reversed |= ((i >> b) & 1) << (bits - 1 - b);
    re[reversed] = samples[i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_SIZE));
  }
  for (let size = 2; size <= FFT_SIZE; size *= 2) {
    for (let start = 0; start < FFT_SIZE; start += size) {
      for (let k = 0; k < size / 2; k += 1) {
        const [cos, sin] = [Math.cos((2 * Math.PI * k) / size), -Math.sin((2 * Math.PI * k) / size)];
        const [a, b] = [start + k, start + k + size / 2];
        const [r, i] = [re[b] * cos - im[b] * sin, re[b] * sin + im[b] * cos];
        [re[b], im[b]] = [re[a] - r, im[a] - i];
        [re[a], im[a]] = [re[a] + r, im[a] + i];
      }
    }
  }
  return Float64Array.from({ length: FFT_SIZE / 2 }, (_, k) => Math.hypot(re[k], im[k]));
}

/** Level and spectral centroid of the left channel in each of `parts` equal parts of a 48 kHz stereo file of 32-bit floats. */
export function measureWav(file: string, parts: number): { rmsDb: number; centroidHz: number }[] {
  const wav = readFileSync(file);
  const at = wav.indexOf("data") + 8;
  const left = Float64Array.from({ length: (wav.length - at) >> 3 }, (_, i) => wav.readFloatLE(at + i * 8));
  const length = Math.floor(left.length / parts);
  return Array.from({ length: parts }, (_, part) => {
    const samples = left.subarray(part * length, (part + 1) * length);
    let [sum, weighted] = [0, 0];
    for (let from = 0; from + FFT_SIZE <= samples.length; from += FFT_SIZE) {
      spectrum(samples.subarray(from, from + FFT_SIZE)).forEach((magnitude, k) => {
        sum += magnitude;
        weighted += (magnitude * k * 48_000) / FFT_SIZE;
      });
    }
    const power = samples.reduce((acc, x) => acc + x * x, 0) / length;
    return { rmsDb: 10 * Math.log10(power), centroidHz: weighted / sum };
  });
}
