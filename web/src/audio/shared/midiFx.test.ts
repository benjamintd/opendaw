import { describe, expect, it } from "vitest";
import { chordVelocity, curvedVelocity, scalePitch } from "./midiFx.ts";

/** The same numbers as in `crates/daw-dsp/tests/midi_fx_tests.rs`. */
describe("the rules of the MIDI effects", () => {
  const octave = (scale: number, mode: number) =>
    Array.from({ length: 12 }, (_, i) => scalePitch(60 + i, { root: 0, scale, mode, transpose_st: 0 }));

  it("puts notes in a scale", () => {
    expect(octave(0, 0)).toEqual([60, 60, 62, 62, 64, 65, 65, 67, 67, 69, 69, 71]);
    expect(octave(0, 1)).toEqual([60, 62, 62, 64, 64, 65, 67, 67, 69, 69, 71, 71]);
    expect(octave(0, 2)).toEqual([60, 60, 62, 62, 64, 65, 65, 67, 69, 69, 71, 71]);
    expect(octave(0, 3)).toEqual([60, null, 62, null, 64, 65, null, 67, null, 69, null, 71]);
    expect(octave(7, 2)).toEqual([60, 60, 63, 63, 63, 65, 65, 67, 67, 70, 70, 72]);
    expect(scalePitch(120, { root: 0, scale: 0, mode: 0, transpose_st: 12 })).toBeNull();
    expect(scalePitch(0, { root: 1, scale: 0, mode: 0, transpose_st: -3 })).toBeNull();
  });

  it("bends velocities", () => {
    const at = (v: Partial<Parameters<typeof curvedVelocity>[1]>) =>
      [1, 64, 127].map((velocity) => curvedVelocity(velocity, { out_low: 1, out_high: 127, drive: 0, fixed_mode: 0, ...v }));
    expect(at({})).toEqual([1, 64, 127]);
    expect(at({ out_low: 40, out_high: 80 })).toEqual([40, 60, 80]);
    expect(at({ out_low: 127, out_high: 1 })).toEqual([127, 64, 1]);
    expect(at({ out_high: 90, fixed_mode: 1 })).toEqual([90, 90, 90]);
    expect(at({ drive: 100 })[1]).toBeGreaterThan(110);
    expect([chordVelocity(100, 50), chordVelocity(100, 200), chordVelocity(1, 1)]).toEqual([50, 127, 1]);
  });
});
