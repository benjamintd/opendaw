import { afterEach, describe, expect, it } from "vitest";
import { isApplePlatform, isMacContextClick, isSnapBypassed, resolveDragTick } from "./snapBypass";

const originalPlatform = Object.getOwnPropertyDescriptor(navigator, "platform");
const originalUserAgentData = Object.getOwnPropertyDescriptor(navigator, "userAgentData");

function mockPlatform(platform: string) {
  Object.defineProperty(navigator, "userAgentData", { value: undefined, configurable: true });
  Object.defineProperty(navigator, "platform", { value: platform, configurable: true });
}

afterEach(() => {
  if (originalPlatform) Object.defineProperty(navigator, "platform", originalPlatform);
  if (originalUserAgentData) Object.defineProperty(navigator, "userAgentData", originalUserAgentData);
  else delete (navigator as Navigator & { userAgentData?: unknown }).userAgentData;
});

describe("snapBypass", () => {
  it("detects Cmd or Ctrl as snap bypass", () => {
    expect(isSnapBypassed({ metaKey: false, ctrlKey: false })).toBe(false);
    expect(isSnapBypassed({ metaKey: true, ctrlKey: false })).toBe(true);
    expect(isSnapBypassed({ metaKey: false, ctrlKey: true })).toBe(true);
    expect(isSnapBypassed({ metaKey: true, ctrlKey: true })).toBe(true);
  });

  it("resolves ticks to grid when not bypassed and rounds to whole ticks when bypassed", () => {
    const grid = 240;
    const snapFn = (t: number) => Math.round(t / grid) * grid;
    const snapTarget = { snapTick: snapFn };

    expect(resolveDragTick(snapFn, 341.6, false)).toBe(240);
    expect(resolveDragTick(snapTarget, 341.6, { metaKey: false, ctrlKey: false })).toBe(240);

    expect(resolveDragTick(snapFn, 341.6, true)).toBe(342);
    expect(resolveDragTick(snapTarget, 341.4, { metaKey: true, ctrlKey: false })).toBe(341);
    expect(resolveDragTick(snapTarget, 341.6, { metaKey: false, ctrlKey: true })).toBe(342);

    // Avoids negative zero from Math.round(-0.1).
    expect(Object.is(resolveDragTick(snapTarget, -0.1, true), 0)).toBe(true);
    expect(Object.is(resolveDragTick(snapTarget, -0.1, false), 0)).toBe(true);
  });

  it("treats Ctrl+left-click as a context click only on Apple platforms", () => {
    mockPlatform("MacIntel");
    expect(isApplePlatform()).toBe(true);
    expect(isMacContextClick({ button: 0, ctrlKey: true, metaKey: false })).toBe(true);
    expect(isMacContextClick({ button: 0, ctrlKey: false, metaKey: true })).toBe(false);
    expect(isMacContextClick({ button: 0, ctrlKey: true, metaKey: true })).toBe(false);
    expect(isMacContextClick({ button: 2, ctrlKey: true, metaKey: false })).toBe(false);

    mockPlatform("Win32");
    expect(isApplePlatform()).toBe(false);
    expect(isMacContextClick({ button: 0, ctrlKey: true, metaKey: false })).toBe(false);

    mockPlatform("Linux x86_64");
    expect(isApplePlatform()).toBe(false);
    expect(isMacContextClick({ button: 0, ctrlKey: true, metaKey: false })).toBe(false);
  });
});
