import { describe, expect, it } from "vitest";
import { BUILTIN_PLUGINS, findPluginParam } from "../contracts";
import { createFaderTaper, createParamTaper, stepDragNorm } from "./tapers";

describe("Slider & Knob Taper Laws (ADR 0008 §2.4.3)", () => {
  it("maps studio fader breakpoints with 0 dB at 75% travel and exact round-trip", () => {
    const trackFader = createFaderTaper("track");
    expect(trackFader.uToValue(0)).toBeCloseTo(-96, 6);
    expect(trackFader.uToValue(0.2)).toBeCloseTo(-36, 6);
    expect(trackFader.uToValue(0.75)).toBeCloseTo(0, 6);
    expect(trackFader.uToValue(1.0)).toBeCloseTo(12, 6);

    const clipFader = createFaderTaper("clip");
    expect(clipFader.uToValue(0.75)).toBeCloseTo(0, 6);
    expect(clipFader.uToValue(1.0)).toBeCloseTo(24, 6);

    for (const fader of [trackFader, clipFader]) {
      for (const u of [0, 0.05, 0.2, 0.5, 0.75, 0.9, 1.0]) {
        expect(fader.valueToU(fader.uToValue(u))).toBeCloseTo(u, 6);
      }
    }
  });

  it("round-trips every BUILTIN_PLUGINS parameter across all 4 taper classes", () => {
    // Verify specific ADR 0008 callouts: reverb.pre_delay_ms (quadratic) & eq4.mid_q (log)
    const preDelay = findPluginParam("daw://builtin/reverb", 3)!;
    const preDelayTaper = createParamTaper(preDelay);
    expect(preDelayTaper.kind).toBe("quadratic");
    expect(preDelayTaper.uToValue(0.5)).toBeCloseTo(25.0, 6); // 100 * 0.5^2
    expect(preDelayTaper.valueToU(25.0)).toBeCloseTo(0.5, 6);

    const midQ = findPluginParam("daw://builtin/eq4", 7)!;
    const midQTaper = createParamTaper(midQ);
    expect(midQTaper.kind).toBe("log");

    for (const plugin of BUILTIN_PLUGINS) {
      for (const param of plugin.params) {
        const taper = createParamTaper(param);
        if (taper.kind === "bool") {
          expect(taper.uToValue(0)).toBe(0);
          expect(taper.uToValue(0.49)).toBe(0);
          expect(taper.uToValue(0.5)).toBe(1);
          expect(taper.valueToU(0)).toBe(0);
          expect(taper.valueToU(1)).toBe(1);
          continue;
        }
        for (const u of [0, 0.15, 0.5, 0.85, 1.0]) {
          const v = taper.uToValue(u);
          expect(v).toBeGreaterThanOrEqual(param.min - 1e-6);
          expect(v).toBeLessThanOrEqual(param.max + 1e-6);
          // A stepped control lands on a step, so only the value survives the round trip.
          if (param.step !== null) expect(taper.uToValue(taper.valueToU(v))).toBeCloseTo(v, 6);
          else expect(taper.valueToU(v)).toBeCloseTo(u, 5);
        }
      }
    }
  });

  it("applies incremental Shift+Drag 10x fine resolution with zero mid-drag jump", () => {
    let u = 0.5;
    // Normal drag +10 px over 100 px range -> +0.10
    u = stepDragNorm(u, 10, 100, false);
    expect(u).toBeCloseTo(0.6, 6);

    // Toggle Shift ON mid-drag with 0 delta -> zero jump!
    u = stepDragNorm(u, 0, 100, true);
    expect(u).toBeCloseTo(0.6, 6);

    // Drag +10 px with Shift held -> +0.01 (10x finer)
    u = stepDragNorm(u, 10, 100, true);
    expect(u).toBeCloseTo(0.61, 6);

    // Release Shift with 0 delta -> zero jump!
    u = stepDragNorm(u, 0, 100, false);
    expect(u).toBeCloseTo(0.61, 6);
  });
});
