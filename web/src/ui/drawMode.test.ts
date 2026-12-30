import { describe, expect, it } from "vitest";
import { MAX_SONG_TICKS, MAX_WRITES_PER_BATCH, PPQ } from "../contracts";
import {
  DRAW_MODE_HOLD_MS,
  DrawKeyHold,
  buildFreehandAutomationStroke,
  buildSteppedAutomationStroke,
  capSteppedPoints,
  clampVelocity,
  insertFreehandSample,
  paintVelocityForY,
  segmentIntersectsRect,
  type FreehandSample,
} from "./drawMode";

describe("DrawKeyHold (tap vs hold B)", () => {
  it("toggles draw mode on a short tap (< 200 ms, no drag)", () => {
    const hold = new DrawKeyHold();
    // Off -> tap -> stays On
    expect(hold.keyDown(false, 1_000)).toBe(true);
    expect(hold.isHeld).toBe(true);
    expect(hold.keyUp(1_000 + DRAW_MODE_HOLD_MS - 1)).toBe(true);
    expect(hold.isHeld).toBe(false);

    // On -> tap -> turns Off
    expect(hold.keyDown(true, 2_000)).toBe(true);
    expect(hold.keyUp(2_000 + 50)).toBe(false);
    expect(hold.isHeld).toBe(false);
  });

  it("reverts to previous state when held >= 200 ms", () => {
    const hold = new DrawKeyHold();
    expect(hold.keyDown(false, 1_000)).toBe(true);
    expect(hold.keyUp(1_000 + DRAW_MODE_HOLD_MS)).toBe(false);

    expect(hold.keyDown(true, 2_000)).toBe(true);
    expect(hold.keyUp(2_000 + DRAW_MODE_HOLD_MS + 100)).toBe(true);
  });

  it("reverts to previous state when a draw stroke occurs while held, even if < 200 ms", () => {
    const hold = new DrawKeyHold();
    expect(hold.keyDown(false, 1_000)).toBe(true);
    hold.markUsed();
    expect(hold.keyUp(1_000 + 40)).toBe(false);
  });

  it("ignores repeated keyDown while held, restores on blur, and respects cancel", () => {
    const hold = new DrawKeyHold();
    expect(hold.keyDown(false, 1_000)).toBe(true);
    // Repeated keyDown does not reset downAtMs or flip state
    expect(hold.keyDown(true, 1_250)).toBe(true);
    expect(hold.keyUp(1_260)).toBe(false);

    expect(hold.keyDown(false, 2_000)).toBe(true);
    expect(hold.blur()).toBe(false);
    expect(hold.keyUp(2_100)).toBeNull();

    expect(hold.keyDown(false, 3_000)).toBe(true);
    hold.cancel();
    expect(hold.keyUp(3_500)).toBeNull();
  });
});

describe("Draw mode note & automation geometry helpers", () => {
  it("maps vertical drag to clamped velocities 1..127 (up louder, down softer)", () => {
    expect(paintVelocityForY(100, 100)).toBe(100);
    expect(paintVelocityForY(100, 80)).toBe(120);
    expect(paintVelocityForY(100, 10)).toBe(127);
    expect(paintVelocityForY(100, 160)).toBe(40);
    expect(paintVelocityForY(100, 300)).toBe(1);
    expect(clampVelocity(Number.NaN)).toBe(100);
  });

  it("detects segment-rect intersections for erase strokes", () => {
    // Horizontal sweep across rect [10..30, 50..60]
    expect(segmentIntersectsRect(0, 55, 40, 55, 10, 50, 20, 10)).toBe(true);
    // Diagonal sweep through corner
    expect(segmentIntersectsRect(0, 40, 40, 70, 10, 50, 20, 10)).toBe(true);
    // Single click inside vs outside
    expect(segmentIntersectsRect(15, 55, 15, 55, 10, 50, 20, 10)).toBe(true);
    expect(segmentIntersectsRect(5, 55, 5, 55, 10, 50, 20, 10)).toBe(false);
    // Miss completely above
    expect(segmentIntersectsRect(0, 20, 40, 20, 10, 50, 20, 10)).toBe(false);
  });

  it("keeps freehand samples strictly tick-ascending and overwrites backtracked ticks", () => {
    const samples: FreehandSample[] = [{ tick: 0, value: 0 }];
    insertFreehandSample(samples, 0, 240, -6);
    insertFreehandSample(samples, 240, 480, -12);
    insertFreehandSample(samples, 480, 720, -18);
    // Backtrack from 720 to 360 overwrites 480
    insertFreehandSample(samples, 720, 360, -3);
    expect(samples).toEqual([
      { tick: 0, value: 0 },
      { tick: 240, value: -6 },
      { tick: 360, value: -3 },
      { tick: 720, value: -18 },
    ]);
    // Forward again from 360 to 600 overwrites nothing before 360 and stays sorted
    insertFreehandSample(samples, 360, 600, -9);
    expect(samples.map((s) => s.tick)).toEqual([0, 240, 360, 600, 720]);
  });

  it("builds stepped automation strokes with one flat step per grid step", () => {
    const steps = new Map<number, number>([
      [2, -6],
      [0, -12],
      [1, 0],
    ]);
    const plan = buildSteppedAutomationStroke(steps, PPQ)!;
    expect(plan.startTick).toBe(0);
    expect(plan.endTick).toBe(3 * PPQ);
    expect(plan.thinTo).toBeUndefined();
    expect(plan.points).toEqual([
      { tick: 0, value: -12, curve: "step" },
      { tick: PPQ, value: 0, curve: "step" },
      { tick: 2 * PPQ, value: -6, curve: "step" },
    ]);
  });

  it("builds freehand strokes with RDP thinning for continuous params and deduplicated steps for discrete params", () => {
    const cont = buildFreehandAutomationStroke(
      [
        { tick: 0, value: 0 },
        { tick: 480, value: -6 },
        { tick: 960, value: -12 },
      ],
      false,
    )!;
    expect(cont.startTick).toBe(0);
    expect(cont.endTick).toBe(961);
    expect(cont.thinTo).toBeGreaterThanOrEqual(16);
    expect(cont.points.every((p) => p.curve === "linear")).toBe(true);

    const disc = buildFreehandAutomationStroke(
      [
        { tick: 0, value: 0 },
        { tick: 240, value: 0 },
        { tick: 480, value: 1 },
        { tick: 720, value: 1 },
        { tick: 960, value: 0 },
      ],
      true,
    )!;
    expect(disc.thinTo).toBeUndefined();
    expect(disc.points).toEqual([
      { tick: 0, value: 0, curve: "step" },
      { tick: 480, value: 1, curve: "step" },
      { tick: 960, value: 0, curve: "step" },
    ]);

    // Clamps endTick cleanly at MAX_SONG_TICKS + 1
    const atEnd = buildFreehandAutomationStroke([{ tick: MAX_SONG_TICKS, value: 0 }], false)!;
    expect(atEnd.endTick).toBe(MAX_SONG_TICKS + 1);
  });

  it("caps stepped points to fit strictly within MAX_WRITES_PER_BATCH", () => {
    const many = Array.from({ length: 400 }, (_, i) => ({
      tick: i * 240,
      value: i % 2 === 0 ? -6 : -12,
      curve: "step" as const,
    }));
    const maxPts = Math.floor((MAX_WRITES_PER_BATCH - 16) / 5);
    const capped = capSteppedPoints(many, maxPts);
    expect(capped.length).toBeLessThanOrEqual(maxPts);
    expect(capped[0].tick).toBe(0);
    expect(capped.at(-1)!.tick).toBe(399 * 240);
    expect(capped.length * 5).toBeLessThanOrEqual(MAX_WRITES_PER_BATCH);
  });
});
