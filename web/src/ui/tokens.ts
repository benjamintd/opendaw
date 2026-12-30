/**
 * Design System Single Source of Truth (ADR 0008 §2.3).
 *
 * Every surface, semantic color, alpha value, track palette hue, spacing,
 * radius, typography, and frozen layout dimension lives here.
 * `tokens.css` MUST match `CSS_TOKEN_MAP` bit-for-bit (verified in Vitest).
 */

export const LEGAL_ALPHAS = [0.06, 0.1, 0.18, 0.22, 0.38, 0.64, 0.92] as const;
export type LegalAlpha = (typeof LEGAL_ALPHAS)[number];

export const ALPHAS = {
  alpha06: 0.06 as LegalAlpha,
  alpha10: 0.1 as LegalAlpha,
  alpha18: 0.18 as LegalAlpha,
  alpha22: 0.22 as LegalAlpha,
  alpha38: 0.38 as LegalAlpha,
  alpha64: 0.64 as LegalAlpha,
  alpha92: 0.92 as LegalAlpha,
  // Semantic aliases
  hairline: 0.06 as LegalAlpha,
  border: 0.1 as LegalAlpha,
  borderStrong: 0.18 as LegalAlpha,
  tint: 0.22 as LegalAlpha,
  muted: 0.38 as LegalAlpha,
  secondary: 0.64 as LegalAlpha,
  primary: 0.92 as LegalAlpha,
} as const;

export const COLORS = {
  surface: {
    bg0: "#111214",
    bg1: "#17181B",
    bg2: "#1E2024",
    bg3: "#26292E",
    bg4: "#30343B",
    inkOnAccent: "#111214",
    inkBright: "#F4F4F6",
  },
  sem: {
    record: "#EF4444",
    solo: "#F59E0B",
    mute: "#3B82F6",
    monitor: "#F97316",
    healthy: "#22C55E",
    agent: "#A855F7",
    playhead: "#F4F4F6",
  },
} as const;

export interface TrackColorEntry {
  readonly name: string;
  readonly hex: string;
  readonly rgb24: number;
}

/** Curated 12-color studio track palette (ADR 0008 §2.3.D). Master = Slate (0x7B8794). */
export const TRACK_PALETTE: readonly TrackColorEntry[] = [
  { name: "Crimson", hex: "#D94F5C", rgb24: 0xd94f5c },
  { name: "Tangerine", hex: "#E07A3C", rgb24: 0xe07a3c },
  { name: "Amber", hex: "#D9A438", rgb24: 0xd9a438 },
  { name: "Lime", hex: "#7CB342", rgb24: 0x7cb342 },
  { name: "Emerald", hex: "#2EA86F", rgb24: 0x2ea86f },
  { name: "Teal", hex: "#22A6A8", rgb24: 0x22a6a8 },
  { name: "Cerulean", hex: "#3B82F6", rgb24: 0x3b82f6 },
  { name: "Cobalt", hex: "#4F6EF7", rgb24: 0x4f6ef7 },
  { name: "Indigo", hex: "#6366F1", rgb24: 0x6366f1 },
  { name: "Violet", hex: "#8B5CF6", rgb24: 0x8b5cf6 },
  { name: "Orchid", hex: "#C054B8", rgb24: 0xc054b8 },
  { name: "Slate", hex: "#7B8794", rgb24: 0x7b8794 },
] as const;

export const MASTER_TRACK_COLOR_RGB = 0x7b8794;

export const SPACING = {
  sp0_5: 2,
  sp1: 4,
  sp2: 8,
  sp3: 12,
  sp4: 16,
  sp5: 20,
} as const;

export const RADII = {
  xs: 2,
  sm: 3,
  md: 5,
} as const;

export const TYPOGRAPHY = {
  fontSans: '-apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif',
  fontMono: 'ui-monospace, "SFMono-Regular", "JetBrains Mono", Menlo, monospace',
  textXs: { sizePx: 10, lineHeightPx: 14 },
  textSm: { sizePx: 11, lineHeightPx: 16 },
  textBase: { sizePx: 12, lineHeightPx: 16 },
  textLcd: { sizePx: 14, lineHeightPx: 18 },
} as const;

export const LAYOUT = {
  transportBarHeight: 40,
  rulerHeight: 24,
  tempoLaneHeight: 32,
  headerWidthDefault: 240,
  headerWidthMin: 200,
  headerWidthMax: 320,
  laneHeightCompact: 44,
  laneHeightDefault: 72,
  laneHeightExpanded: 120,
  takeLaneHeight: 40,
  automationLaneHeight: 56,
  clipHeaderHeight: 16,
  bottomDockHeight: 260,
  bottomDockNotesHeight: 340,
  bottomDockTabHeight: 28,
  mixerStripWidth: 84,
  deviceCardWidth: 208,
  deviceCardHeight: 216,
  rightDrawerWidth: 280,
  presetBrowserWidth: 220,
  trackToggleSize: 20,
  miniMeterChannelWidth: 4,
} as const;

// ─── Color Math Utilities ────────────────────────────────────────────────────

export function parseHexToRgb(hex: string): [number, number, number] {
  const clean = hex.startsWith("#") ? hex.slice(1) : hex;
  const num = parseInt(clean, 16);
  return [(num >> 16) & 0xff, (num >> 8) & 0xff, num & 0xff];
}

export function rgb24ToTuple(rgb: number): [number, number, number] {
  const clamped = rgb & 0xffffff;
  return [(clamped >> 16) & 0xff, (clamped >> 8) & 0xff, clamped & 0xff];
}

export function rgb24ToHex(rgb: number): string {
  return `#${(rgb & 0xffffff).toString(16).padStart(6, "0").toUpperCase()}`;
}

export function rgb24WithAlpha(rgb: number, alpha: LegalAlpha): string {
  const [r, g, b] = rgb24ToTuple(rgb);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function hexWithAlpha(hex: string, alpha: LegalAlpha): string {
  const [r, g, b] = parseHexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function srgbChannelToLinear(c8: number): number {
  const c = c8 / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** WCAG 2.1 relative luminance in `[0, 1]`. */
export function relativeLuminance(r: number, g: number, b: number): number {
  return (
    0.2126 * srgbChannelToLinear(r) +
    0.7152 * srgbChannelToLinear(g) +
    0.0722 * srgbChannelToLinear(b)
  );
}

/**
 * Mixes a 24-bit RGB track color toward a target hex color by `t in [0, 1]`,
 * enforcing a minimum relative luminance floor (`>= 0.25` by default) so even
 * `0x000000` tracks produce legible waveform strokes (ADR 0008 §2.4.2).
 */
export function mixRgb24(
  rgb: number,
  hex: string,
  t: number,
  minLuminance = 0.25,
): string {
  const [r1, g1, b1] = rgb24ToTuple(rgb);
  const [r2, g2, b2] = parseHexToRgb(hex);
  const clampedT = Math.min(1, Math.max(0, t));
  let r = r1 + (r2 - r1) * clampedT;
  let g = g1 + (g2 - g1) * clampedT;
  let b = b1 + (b2 - b1) * clampedT;

  if (minLuminance > 0 && relativeLuminance(r, g, b) < minLuminance) {
    const [tr, tg, tb] = parseHexToRgb(COLORS.surface.inkBright);
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 16; i += 1) {
      const mid = (lo + hi) * 0.5;
      const mr = r + (tr - r) * mid;
      const mg = g + (tg - g) * mid;
      const mb = b + (tb - b) * mid;
      if (relativeLuminance(mr, mg, mb) < minLuminance) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    r = r + (tr - r) * hi;
    g = g + (tg - g) * hi;
    b = b + (tb - b) * hi;
  }

  const ri = Math.round(Math.min(255, Math.max(0, r)));
  const gi = Math.round(Math.min(255, Math.max(0, g)));
  const bi = Math.round(Math.min(255, Math.max(0, b)));
  return `rgb(${ri}, ${gi}, ${bi})`;
}

export function mixRgb24WithAlpha(
  rgb: number,
  hex: string,
  t: number,
  alpha: LegalAlpha,
  minLuminance = 0.25,
): string {
  const rgbStr = mixRgb24(rgb, hex, t, minLuminance);
  const match = rgbStr.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
  if (!match) return rgb24WithAlpha(rgb, alpha);
  return `rgba(${match[1]}, ${match[2]}, ${match[3]}, ${alpha})`;
}

// ─── Canonical CSS Custom Property Map (Bit-for-Bit Mirror of tokens.css) ────

export const CSS_TOKEN_MAP: Readonly<Record<string, string>> = {
  // Surface ladder
  "--bg-0": COLORS.surface.bg0,
  "--bg-1": COLORS.surface.bg1,
  "--bg-2": COLORS.surface.bg2,
  "--bg-3": COLORS.surface.bg3,
  "--bg-4": COLORS.surface.bg4,
  "--ink-on-accent": COLORS.surface.inkOnAccent,
  "--ink-bright": COLORS.surface.inkBright,

  // Semantic accents
  "--sem-record": COLORS.sem.record,
  "--sem-solo": COLORS.sem.solo,
  "--sem-mute": COLORS.sem.mute,
  "--sem-monitor": COLORS.sem.monitor,
  "--sem-healthy": COLORS.sem.healthy,
  "--sem-agent": COLORS.sem.agent,
  "--sem-playhead": COLORS.sem.playhead,

  // Strict 7-value opacity scale + semantic aliases
  "--alpha-06": "0.06",
  "--alpha-10": "0.10",
  "--alpha-18": "0.18",
  "--alpha-22": "0.22",
  "--alpha-38": "0.38",
  "--alpha-64": "0.64",
  "--alpha-92": "0.92",
  "--alpha-hairline": "0.06",
  "--alpha-border": "0.10",
  "--alpha-border-strong": "0.18",
  "--alpha-tint": "0.22",
  "--alpha-muted": "0.38",
  "--alpha-secondary": "0.64",
  "--alpha-primary": "0.92",

  // Derived ink, border, and tint helpers (strictly using the 7 legal alphas)
  "--text-primary": "rgba(244, 244, 246, 0.92)",
  "--text-secondary": "rgba(244, 244, 246, 0.64)",
  "--text-muted": "rgba(244, 244, 246, 0.38)",
  "--border-hairline": "rgba(244, 244, 246, 0.06)",
  "--border-subtle": "rgba(244, 244, 246, 0.10)",
  "--border-strong": "rgba(244, 244, 246, 0.18)",
  "--tint-surface": "rgba(244, 244, 246, 0.06)",
  "--tint-record": "rgba(239, 68, 68, 0.22)",
  "--tint-solo": "rgba(245, 158, 11, 0.22)",
  "--tint-mute": "rgba(59, 130, 246, 0.22)",
  "--tint-monitor": "rgba(249, 115, 22, 0.22)",
  "--tint-healthy": "rgba(34, 197, 94, 0.22)",
  "--tint-agent": "rgba(168, 85, 247, 0.22)",

  // Spacing (4 px grid)
  "--sp-0-5": `${SPACING.sp0_5}px`,
  "--sp-1": `${SPACING.sp1}px`,
  "--sp-2": `${SPACING.sp2}px`,
  "--sp-3": `${SPACING.sp3}px`,
  "--sp-4": `${SPACING.sp4}px`,
  "--sp-5": `${SPACING.sp5}px`,

  // Border radii
  "--rad-xs": `${RADII.xs}px`,
  "--rad-sm": `${RADII.sm}px`,
  "--rad-md": `${RADII.md}px`,

  // Typography
  "--font-sans": TYPOGRAPHY.fontSans,
  "--font-mono": TYPOGRAPHY.fontMono,
  "--text-xs": `${TYPOGRAPHY.textXs.sizePx}px`,
  "--lh-xs": `${TYPOGRAPHY.textXs.lineHeightPx}px`,
  "--text-sm": `${TYPOGRAPHY.textSm.sizePx}px`,
  "--lh-sm": `${TYPOGRAPHY.textSm.lineHeightPx}px`,
  "--text-base": `${TYPOGRAPHY.textBase.sizePx}px`,
  "--lh-base": `${TYPOGRAPHY.textBase.lineHeightPx}px`,
  "--text-lcd": `${TYPOGRAPHY.textLcd.sizePx}px`,
  "--lh-lcd": `${TYPOGRAPHY.textLcd.lineHeightPx}px`,

  // Frozen layout dimensions
  "--layout-transport-h": `${LAYOUT.transportBarHeight}px`,
  "--layout-ruler-h": `${LAYOUT.rulerHeight}px`,
  "--layout-tempo-lane-h": `${LAYOUT.tempoLaneHeight}px`,
  "--layout-header-w": `${LAYOUT.headerWidthDefault}px`,
  "--layout-header-min-w": `${LAYOUT.headerWidthMin}px`,
  "--layout-header-max-w": `${LAYOUT.headerWidthMax}px`,
  "--layout-lane-compact-h": `${LAYOUT.laneHeightCompact}px`,
  "--layout-lane-default-h": `${LAYOUT.laneHeightDefault}px`,
  "--layout-lane-expanded-h": `${LAYOUT.laneHeightExpanded}px`,
  "--layout-clip-header-h": `${LAYOUT.clipHeaderHeight}px`,
  "--layout-dock-h": `${LAYOUT.bottomDockHeight}px`,
  "--layout-dock-notes-h": `${LAYOUT.bottomDockNotesHeight}px`,
  "--layout-dock-tab-h": `${LAYOUT.bottomDockTabHeight}px`,
  "--layout-mixer-strip-w": `${LAYOUT.mixerStripWidth}px`,
  "--layout-device-card-w": `${LAYOUT.deviceCardWidth}px`,
  "--layout-device-card-h": `${LAYOUT.deviceCardHeight}px`,
  "--layout-right-drawer-w": `${LAYOUT.rightDrawerWidth}px`,
  "--layout-preset-browser-w": `${LAYOUT.presetBrowserWidth}px`,
  "--layout-toggle-size": `${LAYOUT.trackToggleSize}px`,
  "--layout-mini-meter-ch-w": `${LAYOUT.miniMeterChannelWidth}px`,
};

export function applyTokensToRoot(root?: HTMLElement): void {
  const target = root ?? (typeof document !== "undefined" ? document.documentElement : null);
  if (!target) return;
  for (const [key, value] of Object.entries(CSS_TOKEN_MAP)) {
    target.style.setProperty(key, value);
  }
}
