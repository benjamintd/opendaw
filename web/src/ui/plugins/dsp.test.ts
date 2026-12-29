import { describe, expect, it } from "vitest";
import {
  REVERB_FIRST_ECHO_SEC,
  cascadeDb,
  compOutputDb,
  delayTapDb,
  eq4Stages,
  reverbRt60AtSec,
  roomSizeToRt60Sec,
  rt60SecToRoomSize,
} from "./dsp";

// Every expected value below was measured on the daw-dsp nodes, not computed here.

describe("eq4 response", () => {
  const FREQS = [20, 60, 100, 250, 1000, 3000, 6000, 8000, 15000, 20000];
  /** Parameters by param_id, then dB at FREQS from the transform of the node's impulse response. */
  it.each([
    [[1, 80, 100, 0, 1000, 0, 1, 8000, 0], [-24.136, -6.195, -1.493, -0.046, 0, 0, 0, 0, 0, 0]],
    [[0, 80, 120, 6, 1000, -9, 2.5, 8000, 4.5], [6.004, 5.624, 3.997, 0.202, -8.998, -0.161, 0.917, 2.227, 4.395, 4.497]],
    [[1, 200, 400, -18, 6000, 18, 10, 16000, -12], [-57.945, -38.928, -30.173, -16.126, -0.784, 0.117, 17.947, 0.488, -4.478, -11.31]],
    [[1, 20, 40, 18, 200, 12, 0.3, 2000, 18], [14.845, 10.438, 10.436, 11.747, 5.843, 14.797, 17.843, 18.001, 18.012, 18.002]],
  ])("matches Eq4Node for %j", (v, expected) => {
    const stages = eq4Stages({
      hpf_enabled: v[0],
      hpf_hz: v[1],
      low_freq_hz: v[2],
      low_gain_db: v[3],
      mid_freq_hz: v[4],
      mid_gain_db: v[5],
      mid_q: v[6],
      high_freq_hz: v[7],
      high_gain_db: v[8],
    });
    // The node rounds its coefficients to f32, which shows at the lowest frequencies.
    FREQS.forEach((hz, i) => expect(Math.abs(cascadeDb(stages, hz) - expected[i]), `${hz} Hz`).toBeLessThan(0.1));
  });
});

describe("comp transfer curve", () => {
  const INPUTS = [-48, -30, -20, -18, -16, -9, 0, 6];
  it.each([
    [[-18, 4, 6, 0, 100], [-48, -30, -20.062, -18.562, -17.562, -15.75, -13.5, -12]],
    [[-30, 20, 24, 12, 100], [-36, -20.85, -17.579, -17.4, -17.3, -16.95, -16.5, -16.2]],
    [[-10, 2, 0, -6, 50], [-50.492, -32.492, -22.492, -20.492, -18.492, -11.656, -3.864, 1.56]],
    [[0, 8, 12, 3, 25], [-47.147, -29.147, -19.147, -17.147, -15.147, -8.147, 0.454, 5.49]],
  ])("matches CompNode settled on a constant level for %j", ([threshold_db, ratio, knee_db, makeup_db, mix_pct], expected) => {
    const params = { threshold_db, ratio, knee_db, makeup_db, mix_pct };
    INPUTS.forEach((db, i) => expect(compOutputDb(params, db), `${db} dB`).toBeCloseTo(expected[i], 2));
  });
});

describe("delay taps", () => {
  it.each([
    [35, 25, [-12.041, -21.16, -30.278, -39.397, -48.516]],
    [80, 100, [0, -1.938, -3.876, -5.815, -7.753]],
  ])("matches DelayNode at %d%% feedback, %d%% mix", (feedback_pct, mix_pct, expected) => {
    expected.forEach((db, i) => expect(delayTapDb({ feedback_pct, mix_pct }, i + 1)).toBeCloseTo(db, 2));
  });
});

describe("reverb decay", () => {
  /** RT60 fitted to the band energy of ReverbNode's impulse response around 100 Hz and 5 kHz. */
  it.each([
    [50, 5000, 1.286, 0.554],
    [100, 16000, 5.016, 3.227],
    [25, 2000, 0.418, 0.191],
    [75, 1000, 2.7, 0.207],
  ])("matches ReverbNode at %d%% size, %d Hz damping", (room_size_pct, damping_hz, low, high) => {
    const p = { room_size_pct, damping_hz };
    expect(reverbRt60AtSec(p, 100) / low).toBeCloseTo(1, 1);
    expect(roomSizeToRt60Sec(room_size_pct) / low).toBeCloseTo(1, 1);
    expect(Math.abs(reverbRt60AtSec(p, 5000) / high - 1)).toBeLessThan(0.15);
  });

  it("starts at the sample where ReverbNode's impulse response does", () => {
    expect(REVERB_FIRST_ECHO_SEC * 48_000).toBe(1117);
  });

  it("inverts room size", () => {
    for (const pct of [5, 20, 50, 100]) expect(rt60SecToRoomSize(roomSizeToRt60Sec(pct))).toBeCloseTo(pct, 9);
  });
});
