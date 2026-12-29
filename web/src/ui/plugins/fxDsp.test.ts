import { describe, expect, it } from "vitest";
import {
  driveSample,
  driveToneDb,
  filterQ,
  filterResonancePct,
  filterResponseDb,
  gateGainDb,
  limiterOutputDb,
  modAt,
  sweptCutoffHz,
  syncedDelayMs,
  syncedRateHz,
  tapeDelayMs,
  tapePitchCents,
  tapeSample,
  tapeToneDb,
  utilitySideGain,
} from "./fxDsp";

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

  // The same cases as in `crates/daw-dsp/tests/sync_tests.rs`.
  it("matches the synced times of DelayNode and ModNode", () => {
    expect([1, 2, 3, 4].map((sync) => syncedDelayMs(sync, 120))).toEqual([500, 250, 375, 125]);
    expect(syncedDelayMs(0, 120)).toBeNull();
    expect([syncedDelayMs(1, 30), syncedDelayMs(1, 20), syncedDelayMs(3, 20)]).toEqual([2000, 1500, 1125]);
    expect([syncedRateHz(0, 120), syncedRateHz(1, 120), syncedRateHz(4, 90)]).toEqual([null, 2, 6]);
  });

  it.each([
    [0, 1000, 0, 100, [0, -0.26, -3.01, -19.34, -42.74]],
    [0, 1000, 80, 100, [0.09, 2.45, 16.66, -18.3, -42.68]],
    [1, 1000, 40, 100, [-26.76, -10.75, 0, -15.59, -28.14]],
    [2, 300, 20, 100, [-18.44, 1.93, 0.52, 0.06, 0]],
    [3, 1000, 50, 100, [-0.01, -0.22, -139.01, -0.07, 0]],
    [0, 1000, 30, 50, [0.03, 0.81, -0.3, -7.09, -6.08]],
  ])("matches FilterNode in mode %d at %d Hz, %d%% resonance, %d%% mix", (mode, cutoff_hz, resonance_pct, mix_pct, expected) => {
    [100, 500, 1000, 3000, 10000].forEach((hz, i) => {
      const db = filterResponseDb({ mode, cutoff_hz, resonance_pct, mix_pct }, hz);
      // Nothing is left at the notch, there or here.
      if (expected[i] < -100) expect(db).toBeLessThan(-100);
      else expect(Math.abs(db - expected[i])).toBeLessThan(0.03);
    });
  });

  it("sweeps the filter as FilterNode does", () => {
    const p = { cutoff_hz: 1000, lfo_depth_pct: 100, env_amount_pct: -40 };
    expect([sweptCutoffHz(p, 1, 0), sweptCutoffHz(p, -1, 0), sweptCutoffHz(p, 0, 1)]).toEqual([8000, 125, 250]);
    expect(sweptCutoffHz({ ...p, cutoff_hz: 9000 }, 1, 0)).toBe(20_000);
    expect(filterQ(100)).toBeCloseTo(12);
    expect(filterResonancePct(filterQ(35))).toBeCloseTo(35);
  });

  it.each([
    [0, 100, [-0.7299, -0.1977, 0.0997, 0.382, 0.7299]],
    [12, 100, [-0.5012, -0.3372, 0.1906, 0.4731, 0.5012]],
    [24, 60, [-0.5107, -0.2307, 0.1821, 0.3107, 0.5107]],
  ])("matches the saturation of TapeNode at %d dB, %d%% mix", (drive_db, mix_pct, expected) => {
    [-0.9, -0.2, 0.1, 0.4, 0.9].forEach((x, i) =>
      expect(Math.abs(tapeSample({ drive_db, mix_pct }, x) - expected[i])).toBeLessThan(0.001),
    );
  });

  it("matches the tone of TapeNode", () => {
    // The shaper takes 0.02 dB from the level that this was measured at, and the oversampling a little more.
    [-0.02, -0.28, -3.03, -25.71].forEach((db, i) =>
      expect(Math.abs(tapeToneDb(2000, [100, 1000, 2000, 8000][i]) - db)).toBeLessThan(0.05),
    );
    [-0.48, -5.91].forEach((db, i) =>
      expect(Math.abs(tapeToneDb(12000, [8000, 14000][i]) - db)).toBeLessThan(0.1),
    );
  });

  it.each([
    [100, 0, [12.511, 12.989, 5.18, 4.213]],
    [0, 100, [0.039, 0.423, 0.069, 0.16]],
    [50, 50, [6.275, 6.706, 2.625, 2.187]],
  ])("matches the wobble of TapeNode at %d%% wow, %d%% flutter", (wow_pct, flutter_pct, expected) => {
    const p = { wow_pct, flutter_pct };
    [0.25, 0.5, 1, 1.6].forEach((sec, i) => {
      expect(Math.abs(tapeDelayMs(p, sec) - expected[i])).toBeLessThan(0.02);
      const slope = (tapeDelayMs(p, sec + 1e-5) - tapeDelayMs(p, sec - 1e-5)) / 2e-5 / 1000;
      expect(tapePitchCents(p, sec)).toBeCloseTo(1200 * Math.log2(1 - slope), 3);
    });
  });
});
