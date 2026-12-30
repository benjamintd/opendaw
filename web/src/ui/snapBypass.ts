/**
 * Shared snap-bypass helper (BEN-91): holding `Cmd` (`Ctrl` on Windows/Linux) during any
 * timeline or piano-roll drag ignores the active snap grid and resolves to whole ticks.
 */

export interface SnapBypassEvent {
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
}

export interface SnapTarget {
  snapTick(tick: number): number;
}

/** True when the primary modifier (`Cmd` on macOS, `Ctrl` on Windows/Linux) bypasses snap. */
export function isSnapBypassed(mods: SnapBypassEvent): boolean {
  return mods.metaKey || mods.ctrlKey;
}

/** True on Apple platforms where `Ctrl+click` is a secondary (context-menu) click. */
export function isApplePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ??
    navigator.platform ??
    navigator.userAgent ??
    "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/**
 * True when a primary-button pointerdown is actually a macOS `Ctrl+click` context-menu
 * gesture and should not begin a left-button drag. On Windows/Linux, `Ctrl+Drag` starts
 * a snap-bypassed drag normally.
 */
export function isMacContextClick(e: {
  readonly button: number;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
}): boolean {
  return e.button === 0 && e.ctrlKey && !e.metaKey && isApplePlatform();
}

/**
 * Resolves a continuous tick position to either a snapped grid tick or, when `bypass` is true
 * (or a modifier event has `Cmd`/`Ctrl` held), a free whole tick (`Math.round`).
 */
export function resolveDragTick(
  snapper: SnapTarget | ((tick: number) => number),
  rawTick: number,
  bypass: boolean | SnapBypassEvent,
): number {
  const free = typeof bypass === "boolean" ? bypass : isSnapBypassed(bypass);
  const resolved = free
    ? Math.round(rawTick)
    : typeof snapper === "function"
      ? snapper(rawTick)
      : snapper.snapTick(rawTick);
  return Object.is(resolved, -0) ? 0 : resolved;
}
