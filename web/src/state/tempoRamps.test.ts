import { describe, expect, it } from "vitest";
import vectors from "../../../crates/daw-model/tests/vectors/tempo_ramps_v1.json";
import { type TempoEventDto } from "../contracts";
import { CURVES, curveShape } from "./curves";
import { bootHarness } from "./testHarness";
import { TempoMap } from "./tempoMap";
import { tempoChanges, tempoMapOf } from "./tempoChanges";

describe("tempo ramps", () => {
  it("divides ramps exactly like Rust", () => {
    expect(vectors).toHaveLength(7);
    for (const { events, segments } of vectors) {
      const map = TempoMap.fromEvents(events as TempoEventDto[]);
      const got = map.segments.map((s) => [Number(s.startTick), Number(s.startSample), Number(s.bpmMilli)]);
      expect(got).toEqual(segments);
      for (const tick of [0, 1, 119, 120, 3_839, 3_840, 3_999, 123_456, 399_999, 400_001]) {
        expect(map.sampleToTick(map.tickToSample(tick))).toBe(tick);
      }
    }
  });

  it("has shapes that start at 0, never go back, and end at 1", () => {
    for (const { curve } of CURVES) {
      const values = Array.from({ length: 101 }, (_, i) => curveShape(curve, i / 100));
      expect(values[0]).toBe(0);
      expect(values.every((v, i) => i === 0 || v >= values[i - 1])).toBe(true);
      expect(values[100]).toBeCloseTo(curve === "step" ? 0 : 1, 12);
    }
    expect(curveShape("exponential", 0.5)).toBeLessThan(0.5);
    expect(curveShape("logarithmic", 0.5)).toBeGreaterThan(0.5);
  });

  it("sets a shape, continues it in a new change, and undoes to steps", async () => {
    const h = await bootHarness();
    const song = () => h.controller.getSnapshot().song;
    const curves = () => tempoChanges(song()).map((c) => c.curve);
    await h.controller.setTempoAt(3_840, 60_000);
    expect(curves()).toEqual(["step", "step"]);
    await h.controller.setTempoCurve(1_000, "linear");
    expect(curves()).toEqual(["linear", "step"]);
    expect(tempoMapOf(song()).getBpmMilliAtTick(1_920)).toBeCloseTo(90_000, -4);
    await h.controller.setTempoAt(1_920, 90_000);
    expect(curves()).toEqual(["linear", "linear", "step"]);
    await h.controller.undo();
    await h.controller.undo();
    expect(curves()).toEqual(["step", "step"]);
  });
});
