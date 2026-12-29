import { describe, expect, it } from "vitest";
import { driveSample, driveToneDb, gateGainDb, limiterOutputDb, modAt, utilitySideGain } from "./fxDsp";

// Every expected value below was measured on the daw-dsp nodes, not computed here.

describe("studio effects", () => {
  it.each([
    [0, -1, [-30, -12, -6, -1.1]],
    [12, -6, [-18, -6.1, -6.1, -6.1]],
  ])("matches LimiterNode at %d dB gain, %d dB ceiling", (gain_db, ceiling_db, expected) => {
    [-30, -12, -6, 0].forEach((db, i) => expect(limiterOutputDb({ gain_db, ceiling_db }, db)).toBeCloseTo(expected[i], 2));
  });

  it.each([
    [-45, -60, [-60, -60, 0, 0, 0, 0]],
    [-20, -12, [-12, -12, -12, -12, 0, 0]],
  ])("matches GateNode at %d dB, %d dB range", (threshold_db, range_db, expected) => {
    [-60, -46, -44, -21, -19, 0].forEach((db, i) => expect(gateGainDb({ threshold_db, range_db }, db)).toBe(expected[i]));
  });

  it.each([
    [0, 0, [-0.928, -0.297, 0.099, 0.489, 0.928]],
    [0, 12, [-0.987, -0.54, 0.196, 0.776, 0.987]],
    [1, 0, [-0.85, -0.295, 0.099, 0.479, 0.85]],
    [1, 12, [-0.502, -0.472, 0.194, 0.502, 0.502]],
    [2, 0, [-1.079, -0.329, 0.098, 0.406, 0.616]],
    [2, 30, [-0.288, -0.288, 0.129, 0.129, 0.129]],
    [3, 0, [-0.601, -0.601, 0.398, 1.002, 1.001]],
    [3, 12, [-0.301, -0.301, 0.502, 0.502, 0.502]],
  ])("matches the DriveNode model %d at %d dB", (model, drive_db, expected) => {
    // The oversampling filters still ring by 0.2% where this was measured.
    [-1, -0.3, 0.1, 0.5, 1].forEach((x, i) => {
      expect(Math.abs(driveSample({ model, drive_db, mix_pct: 100 }, x) - expected[i])).toBeLessThan(0.004);
      expect(driveSample({ model, drive_db, mix_pct: 0 }, x)).toBe(x);
    });
  });

  it.each([
    [8000, 0, [-0.46, -0.05, -0.07, -0.46, -1.29, -4.26]],
    [1000, 0, [-0.47, -0.09, -3.01, -9.42, -14.0, -20.71]],
    [16000, 1, [-17.59, -1.54, 0.51, 4.85, -2.62, -40.14]],
    [3000, 1, [-17.59, -1.54, 0.07, 2.27, -7.96, -50.33]],
  ])("matches the filters of DriveNode at %d Hz tone, cabinet %d", (tone_hz, cab_sim, expected) => {
    [30, 100, 1000, 2800, 5000, 12000].forEach((hz, i) =>
      expect(Math.abs(driveToneDb({ tone_hz, cab_sim }, hz) - expected[i])).toBeLessThan(0.03),
    );
  });

  it("matches the LFO of ModNode", () => {
    const secs = [0.05, 0.15, 0.25, 20 / 48];
    const chorus = [16.468, 17.994, 14, 10.363];
    const tremolo = [1, 0.2, 1, 0.8];
    secs.forEach((sec, i) => {
      expect(modAt({ mode: 0, rate_hz: 2, depth_pct: 60 }, sec, "l")).toBeCloseTo(chorus[i], 2);
      expect(modAt({ mode: 2, rate_hz: 5, depth_pct: 80 }, sec, "l")).toBeCloseTo(tremolo[i], 2);
    });
  });

  it.each([
    [100, 120, [0.0624, 0.5704, 0.996, 1]],
    [150, 400, [0.0084, 0.0935, 1.0607, 1.4988]],
    [60, 0, [0.6, 0.6, 0.6, 0.6]],
  ])("matches UtilityNode at %d%% width, mono below %d Hz", (width_pct, mono_below_hz, expected) => {
    [30, 100, 400, 2000].forEach((hz, i) =>
      expect(utilitySideGain({ width_pct, mono_below_hz }, hz)).toBeCloseTo(expected[i], 3),
    );
  });
});
