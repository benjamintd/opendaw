import { describe, expect, it } from "vitest";
import {
  PEAK_FIXED_UNITY,
  clearMeterClip,
  createMeterBallisticsState,
  dbToMeterNorm,
  formatDb,
  formatHz,
  formatLcdTime,
  formatMs,
  formatPan,
  linearPeakToMeterNorm,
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
  });
});
