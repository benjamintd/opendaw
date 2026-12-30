import { describe, expect, it } from "vitest";
import {
  PEAK_FIXED_UNITY,
  clearMeterClip,
  createMeterBallisticsState,
  dbToMeterNorm,
  formatDb,
  formatHz,
  formatLcdTime,
  formatPosition,
  formatMs,
  formatPan,
  linearPeakToMeterNorm,
  parseDb,
  parsePan,
  parseParamValue,
  updateMeterBallistics,
} from "./meters";

describe("Peak Meter Math & Ballistics (ADR 0008 §2.4.1)", () => {
  it("matches exact piecewise breakpoints and silence guards", () => {
    expect(linearPeakToMeterNorm(0)).toBe(0);
    expect(linearPeakToMeterNorm(-0.5)).toBe(0);
    expect(linearPeakToMeterNorm(Number.NaN)).toBe(0);
    expect(linearPeakToMeterNorm(Number.POSITIVE_INFINITY)).toBe(0);

    expect(dbToMeterNorm(-100)).toBe(0);
    expect(dbToMeterNorm(-60)).toBeCloseTo(0.0, 6);
    expect(dbToMeterNorm(-36)).toBeCloseTo(0.15, 6);
    expect(dbToMeterNorm(-18)).toBeCloseTo(0.35, 6);
    expect(dbToMeterNorm(0)).toBeCloseTo(0.85, 6);
    expect(dbToMeterNorm(6)).toBeCloseTo(1.0, 6);
    expect(dbToMeterNorm(12)).toBeCloseTo(1.0, 6);

    // Linear 1.0 == 0 dBFS -> 0.85
    expect(linearPeakToMeterNorm(1.0)).toBeCloseTo(0.85, 6);
    // Linear 0.12589254 ≈ -18 dBFS -> 0.35
    expect(linearPeakToMeterNorm(Math.pow(10, -18 / 20))).toBeCloseTo(0.35, 5);
  });

  it("latches clip strictly on integer peakFixed >= 1_000_000", () => {
    const st = createMeterBallisticsState();
    updateMeterBallistics(st, PEAK_FIXED_UNITY - 1, 0.016);
    expect(st.clipped).toBe(false);

    updateMeterBallistics(st, PEAK_FIXED_UNITY, 0.016);
    expect(st.clipped).toBe(true);

    clearMeterClip(st);
    expect(st.clipped).toBe(false);
  });

  it("clamps dt <= 0.1 s for backgrounded tabs and holds peak for 1.5 s before 24 dB/s decay", () => {
    const st = createMeterBallisticsState();
    // Hit 0 dBFS
    updateMeterBallistics(st, PEAK_FIXED_UNITY, 0.016);
    expect(st.displayDb).toBeCloseTo(0, 5);
    expect(st.peakHoldDb).toBeCloseTo(0, 5);
    expect(st.peakHoldRemainingSec).toBeCloseTo(1.5, 5);

    // Huge dt (5.0 s backgrounded tab) must clamp to 0.1 s -> 2.4 dB bar decay, peak still held
    updateMeterBallistics(st, 0, 5.0);
    expect(st.displayDb).toBeCloseTo(-2.4, 5);
    expect(st.peakHoldDb).toBeCloseTo(0, 5);
    expect(st.peakHoldRemainingSec).toBeCloseTo(1.4, 5);

    // Advance 14 more frames of 0.1 s (total 1.5 s hold expires)
    for (let i = 0; i < 14; i += 1) {
      updateMeterBallistics(st, 0, 0.1);
    }
    expect(st.peakHoldRemainingSec).toBeCloseTo(0, 5);
    expect(st.peakHoldDb).toBeCloseTo(0, 5);

    // Next 0.1 s frame decays peak hold at 24 dB/s -> -2.4 dB
    updateMeterBallistics(st, 0, 0.1);
    expect(st.peakHoldDb).toBeCloseTo(-2.4, 5);
  });

  it("formats physical units and LCD time including negative count-in", () => {
    expect(formatDb(-96)).toBe("-∞ dB");
    expect(formatDb(-120)).toBe("-∞ dB");
    expect(formatDb(-3.5)).toBe("-3.5 dB");
    expect(formatDb(0)).toBe("0.0 dB");
    expect(formatDb(2.5)).toBe("+2.5 dB");

    expect(formatHz(100)).toBe("100 Hz");
    expect(formatHz(1200)).toBe("1.20 kHz");
    expect(formatMs(14.2)).toBe("14.2 ms");
    expect(formatMs(250)).toBe("250 ms");

    expect(formatPan(-0.35)).toBe("L35");
    expect(formatPan(0)).toBe("C");
    expect(formatPan(0.2)).toBe("R20");

    expect(formatLcdTime(0, 4, 4)).toBe("001.1.000");
    expect(formatLcdTime(3840, 4, 4)).toBe("002.1.000");
    expect(formatLcdTime(-3840, 4, 4)).toBe("-001.1.000");
    expect(formatLcdTime(-960, 4, 4)).toBe("-001.4.000");
    expect(formatPosition(0, 4, 4)).toBe("1.1.000");
    expect(formatPosition(-960, 4, 4)).toBe("-1.4.000");
    expect(formatPosition(99 * 3840, 4, 4)).toBe("100.1.000");
  });

  it("parses decibel strings including infinity forms and rejects invalid input", () => {
    expect(parseDb("-6", -96)).toBe(-6);
    expect(parseDb("-6.5 dB", -96)).toBe(-6.5);
    expect(parseDb("  -6.5DB ", -96)).toBe(-6.5);
    expect(parseDb("+3", -96)).toBe(3);
    expect(parseDb("+3.2 dB", -96)).toBe(3.2);
    expect(parseDb("0", -96)).toBe(0);
    expect(parseDb("-0", -96)).toBe(0);
    expect(Object.is(parseDb("-0", -96), -0)).toBe(false);
    expect(parseDb("−4.5 dB", -96)).toBe(-4.5);

    expect(parseDb("-inf", -96)).toBe(-96);
    expect(parseDb("inf", -96)).toBe(-96);
    expect(parseDb("-∞", -96)).toBe(-96);
    expect(parseDb("-∞ dB", -96)).toBe(-96);
    expect(parseDb("∞", -72)).toBe(-72);
    expect(parseDb("-infinity", -60)).toBe(-60);

    expect(parseDb("", -96)).toBeNull();
    expect(parseDb("   ", -96)).toBeNull();
    expect(parseDb("dB", -96)).toBeNull();
    expect(parseDb("abc", -96)).toBeNull();
    expect(parseDb("12 Hz", -96)).toBeNull();
    expect(parseDb("+inf", -96)).toBeNull();
  });

  it("parses stereo pan strings across center, L/R, percent, and normalized -1..1 edge cases", () => {
    // Center
    expect(parsePan("C")).toBe(0);
    expect(parsePan("c")).toBe(0);
    expect(parsePan("center")).toBe(0);
    expect(parsePan("0")).toBe(0);
    expect(parsePan("-0")).toBe(0);
    expect(Object.is(parsePan("-0"), -0)).toBe(false);

    // Directional L/R (always percentage / 100)
    expect(parsePan("25L")).toBe(-0.25);
    expect(parsePan("L25")).toBe(-0.25);
    expect(parsePan("25 L")).toBe(-0.25);
    expect(parsePan("50L")).toBe(-0.5);
    expect(parsePan("50R")).toBe(0.5);
    expect(parsePan("R50")).toBe(0.5);
    expect(parsePan("50 R")).toBe(0.5);
    expect(parsePan("100R")).toBe(1);
    expect(parsePan("L100")).toBe(-1);
    expect(parsePan("1L")).toBe(-0.01);
    expect(parsePan("R1")).toBe(0.01);
    expect(parsePan("L0")).toBe(0);

    // Bare percentages (|v| > 1) and explicit %
    expect(parsePan("-25")).toBe(-0.25);
    expect(parsePan("+50")).toBe(0.5);
    expect(parsePan("50")).toBe(0.5);
    expect(parsePan("-50")).toBe(-0.5);
    expect(parsePan("-100")).toBe(-1);
    expect(parsePan("100")).toBe(1);
    expect(parsePan("1%")).toBe(0.01);
    expect(parsePan("-1%")).toBe(-0.01);

    // Direct normalized -1..1 edge cases (|v| <= 1 without L/R or %)
    expect(parsePan("-1")).toBe(-1);
    expect(parsePan("1")).toBe(1);
    expect(parsePan("+1")).toBe(1);
    expect(parsePan("0.5")).toBe(0.5);
    expect(parsePan("-0.5")).toBe(-0.5);
    expect(parsePan("-0.25")).toBe(-0.25);

    // Clamping out-of-range pan inputs
    expect(parsePan("150R")).toBe(1);
    expect(parsePan("-150")).toBe(-1);

    // Invalid inputs
    expect(parsePan("")).toBeNull();
    expect(parsePan("abc")).toBeNull();
    expect(parsePan("L-25")).toBeNull();
    expect(parsePan("25X")).toBeNull();
  });

  it("parses unit-aware plugin parameter values across db, hz, ms, percent, ratio, linear, bool, enum", () => {
    // dB
    expect(parseParamValue("db", "-12.5 dB", -96)).toBe(-12.5);
    expect(parseParamValue("db", "-∞", -60)).toBe(-60);

    // Hz / kHz
    expect(parseParamValue("hz", "80", 20)).toBe(80);
    expect(parseParamValue("hz", "80 Hz", 20)).toBe(80);
    expect(parseParamValue("hz", "1.2k", 20)).toBe(1200);
    expect(parseParamValue("hz", "1.2 kHz", 20)).toBe(1200);
    expect(parseParamValue("hz", "2.5KHZ", 20)).toBe(2500);
    expect(parseParamValue("hz", "bad", 20)).toBeNull();

    // ms / s
    expect(parseParamValue("ms", "250", 0)).toBe(250);
    expect(parseParamValue("ms", "250ms", 0)).toBe(250);
    expect(parseParamValue("ms", "14.2 ms", 0)).toBe(14.2);
    expect(parseParamValue("ms", "1.5s", 0)).toBe(1500);
    expect(parseParamValue("ms", "1.5 sec", 0)).toBe(1500);
    expect(parseParamValue("ms", "10 Hz", 0)).toBeNull();

    // percent
    expect(parseParamValue("percent", "50", 0)).toBe(50);
    expect(parseParamValue("percent", "50%", 0)).toBe(50);
    expect(parseParamValue("percent", "-25 %", -100)).toBe(-25);
    expect(parseParamValue("percent", "abc", 0)).toBeNull();

    // ratio
    expect(parseParamValue("ratio", "4", 1)).toBe(4);
    expect(parseParamValue("ratio", "4:1", 1)).toBe(4);
    expect(parseParamValue("ratio", "4.5 : 1", 1)).toBe(4.5);
    expect(parseParamValue("ratio", "8:2", 1)).toBe(4);
    expect(parseParamValue("ratio", "4:0", 1)).toBeNull();
    expect(parseParamValue("ratio", "abc", 1)).toBeNull();

    // linear / semitones
    expect(parseParamValue("linear", "0.71", 0.1)).toBe(0.71);
    expect(parseParamValue("linear", "-12st", -24)).toBe(-12);
    expect(parseParamValue("linear", "+3.5 st", -24)).toBe(3.5);
    expect(parseParamValue("linear", "nope", 0)).toBeNull();

    // non-numeric units
    expect(parseParamValue("bool", "1", 0)).toBeNull();
    expect(parseParamValue("enum", "0", 0)).toBeNull();
  });
});
