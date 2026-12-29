import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, type Browser, type Page, type TestInfo } from "@playwright/test";
import { DAW_BIN, WEB_URL, mintJwt } from "../env.ts";

export const uniqueSong = () => `e2e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * A user in their own browser profile. Fails the test on any page error or console error.
 * `setup` runs in the page before the app does.
 */
export async function join(browser: Browser, songId: string, name: string, setup?: () => void): Promise<Page> {
  const context = await browser.newContext();
  if (setup) await context.addInitScript(setup);
  const page = await context.newPage();
  page.on("pageerror", (err) => expect.soft(err.message, `${name}: page error`).toBe(""));
  page.on("console", (msg) => {
    if (msg.type() === "error") expect.soft(msg.text(), `${name}: console error`).toBe("");
  });
  await page.goto(`${WEB_URL}/#song=${songId}&token=${mintJwt(songId, name)}`);
  await expect(page.getByTestId("diagnostics-pill")).toContainText("Synced");
  return page;
}

export const trackHeader = (page: Page, name: string) =>
  page.locator("[data-testid^=track-header-]").filter({ has: page.getByText(name, { exact: true }) });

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

/** 16-bit mono 440 Hz WAV. */
export function writeToneWav(file: string, seconds: number): void {
  const rate = 48_000;
  const frames = rate * seconds;
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + frames * 2, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i += 1) {
    wav.writeInt16LE(Math.round(16_000 * Math.sin((2 * Math.PI * 440 * i) / rate)), 44 + i * 2);
  }
  writeFileSync(file, wav);
}
