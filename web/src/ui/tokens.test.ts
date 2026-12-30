import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALPHAS,
  COLORS,
  CSS_TOKEN_MAP,
  LEGAL_ALPHAS,
  MASTER_TRACK_COLOR_RGB,
  TRACK_PALETTE,
  applyTokensToRoot,
  mixRgb24,
  parseHexToRgb,
  relativeLuminance,
  rgb24WithAlpha,
} from "./tokens";
import { CLIP_NAME_INK_MIX } from "./timelineRenderer";

const UI_DIR = path.resolve(process.cwd(), "src/ui");

function collectUiFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectUiFiles(full));
    } else if (/\.(ts|tsx|css)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

describe("Design System Tokens SSOT (ADR 0008 §2.3 & §3)", () => {
  it("enforces strict 7-value legal alpha scale and 12-color track palette with Slate Master", () => {
    expect(LEGAL_ALPHAS).toEqual([0.06, 0.1, 0.18, 0.22, 0.38, 0.64, 0.92]);
    expect(TRACK_PALETTE).toHaveLength(12);
    expect(TRACK_PALETTE[11].rgb24).toBe(MASTER_TRACK_COLOR_RGB);
    expect(MASTER_TRACK_COLOR_RGB).toBe(0x7b8794);
    expect(rgb24WithAlpha(0x7b8794, ALPHAS.tint)).toBe("rgba(123, 135, 148, 0.22)");
  });

  it("matches tokens.css custom properties bit-for-bit against tokens.ts CSS_TOKEN_MAP", () => {
    const cssText = fs.readFileSync(path.join(UI_DIR, "tokens.css"), "utf8");
    const rootBlockMatch = cssText.match(/:root\s*\{([\s\S]*?)\}/);
    expect(rootBlockMatch).not.toBeNull();

    const parsedCssTokens: Record<string, string> = {};
    const declRe = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
    let m: RegExpExecArray | null;
    while ((m = declRe.exec(rootBlockMatch![1])) !== null) {
      parsedCssTokens[m[1]] = m[2].trim();
    }

    expect(Object.keys(parsedCssTokens).sort()).toEqual(Object.keys(CSS_TOKEN_MAP).sort());
    for (const [key, expectedVal] of Object.entries(CSS_TOKEN_MAP)) {
      expect(parsedCssTokens[key], `Token mismatch for ${key}`).toBe(expectedVal);
    }
  });

  it("keeps selects and range inputs on the shared controls", () => {
    const violations = collectUiFiles(UI_DIR)
      .filter((file) => file.endsWith(".tsx") && !file.endsWith(".test.tsx"))
      .filter((file) => /<select\b|<input\b[^>]*\btype=["']range["']/.test(fs.readFileSync(file, "utf8")));
    expect(violations).toEqual([]);
  });

  it("uses tokens for control heights, padding and corner radii, including state overrides", () => {
    const violations: string[] = [];
    for (const file of collectUiFiles(UI_DIR).filter((file) => file.endsWith(".css"))) {
      const css = fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        // Graphs, meters and other artwork have their own dimensions.
        const control = /\.ctl\b|\.daw-[\w-]*(?:btn|button|input|toggle|setting|menu__item|drum-pad)\b|\b(?:button|input)\b/.test(selector);
        for (const declaration of body.split(";")) {
          const [name, value] = declaration.trim().split(/\s*:\s*/);
          const size = control && /^(?:min-height|height|--ctl-height)$/.test(name);
          const inset = /^(?:padding(?:-[\w-]+)?|border(?:-[\w-]+)?-radius|--ctl-radius)$/.test(name);
          if ((size || inset) && /\d(?:px|rem|em)\b/.test(value)) {
            violations.push(`${path.relative(UI_DIR, file)}: ${selector.trim()} { ${declaration.trim()} }`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("rejects hardcoded hex, rgb/rgba, hsl/hsla, and named CSS colors across web/src/ui/**", () => {
    const files = collectUiFiles(UI_DIR).filter((filePath) => {
      const base = path.basename(filePath);
      return base !== "tokens.ts" && base !== "tokens.css" && !/\.test\.(ts|tsx)$/.test(base);
    });
    expect(files.length).toBeGreaterThan(0);

    const hexColorRe = /#[0-9a-fA-F]{3,8}\b/g;
    const funcColorRe = /\b(?:rgba?|hsla?)\s*\(/gi;
    const namedColors = [
      "white",
      "black",
      "red",
      "blue",
      "green",
      "yellow",
      "orange",
      "purple",
      "pink",
      "gray",
      "grey",
      "silver",
      "maroon",
      "navy",
      "teal",
      "olive",
      "lime",
      "aqua",
      "cyan",
      "magenta",
      "fuchsia",
      "coral",
      "crimson",
      "gold",
      "indigo",
      "violet",
      "salmon",
      "tomato",
    ];
    const cssNamedColorRe = new RegExp(
      `(?:color|background|background-color|border|border-color|border-top|border-bottom|border-left|border-right|outline|fill|stroke)\\s*:\\s*[^;]*\\b(?:${namedColors.join("|")})\\b`,
      "gi",
    );

    const violations: string[] = [];

    for (const filePath of files) {
      const rel = path.relative(UI_DIR, filePath);
      const raw = fs.readFileSync(filePath, "utf8");
      // Strip block comments and single-line comments
      const stripped = raw
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");

      for (const match of stripped.matchAll(hexColorRe)) {
        violations.push(`${rel}: hardcoded hex "${match[0]}"`);
      }
      for (const match of stripped.matchAll(funcColorRe)) {
        violations.push(`${rel}: hardcoded color fn "${match[0]}"`);
      }
      for (const match of stripped.matchAll(cssNamedColorRe)) {
        violations.push(`${rel}: hardcoded named color "${match[0]}"`);
      }
    }

    expect(violations).toEqual([]);
  });

  it("rejects opacities that are not one of the 7 alpha tokens", () => {
    const violations = collectUiFiles(UI_DIR)
      .filter((file) => !/tokens\.(ts|css)$|\.test\.tsx?$/.test(file))
      .flatMap((file) =>
        [...fs.readFileSync(file, "utf8").matchAll(/(?:opacity\s*:|globalAlpha\s*=)\s*([^;,}\n]+)/g)]
          .filter(([, value]) => !/^(var\(--alpha-|ALPHAS\.)/.test(value.trim()))
          .map(([match]) => `${path.basename(file)}: ${match}`),
      );
    expect(violations).toEqual([]);
  });

  it("enforces minimum luminance floor >= 0.25 in mixRgb24 even for 0x000000", () => {
    const mixed = mixRgb24(0x000000, COLORS.surface.inkBright, 0.25);
    const match = mixed.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
    expect(match).not.toBeNull();
    const lum = relativeLuminance(Number(match![1]), Number(match![2]), Number(match![3]));
    expect(lum).toBeGreaterThanOrEqual(0.25);

    const [r, g, b] = parseHexToRgb(COLORS.surface.inkBright);
    expect(relativeLuminance(r, g, b)).toBeGreaterThan(0.8);
  });

  it("keeps the name of a clip readable on the tint of any track", () => {
    const luminance = (rgb: readonly number[]) => relativeLuminance(rgb[0], rgb[1], rgb[2]);
    const lane = parseHexToRgb(COLORS.surface.bg1);
    for (const rgb24 of [...TRACK_PALETTE.map((c) => c.rgb24), 0x000000, 0xffffff]) {
      const track = [(rgb24 >> 16) & 0xff, (rgb24 >> 8) & 0xff, rgb24 & 0xff];
      const tint = track.map((c, i) => c * ALPHAS.tint + lane[i] * (1 - ALPHAS.tint));
      const ink = mixRgb24(rgb24, COLORS.surface.inkBright, CLIP_NAME_INK_MIX).match(/\d+/g)!.map(Number);
      const contrast = (luminance(ink) + 0.05) / (luminance(tint) + 0.05);
      expect(contrast, `track ${rgb24.toString(16)}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("applies all tokens to root element via applyTokensToRoot()", () => {
    const el = document.createElement("div");
    applyTokensToRoot(el);
    expect(el.style.getPropertyValue("--bg-0")).toBe("var(--surface-canvas)");
    expect(el.style.getPropertyValue("--surface-canvas")).toBe("#0C0D0F");
    expect(el.style.getPropertyValue("--role-record")).toBe("#F2555A");
    expect(el.style.getPropertyValue("--alpha-38")).toBe("0.38");
  });
});
