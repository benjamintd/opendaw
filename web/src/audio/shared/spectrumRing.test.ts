// @vitest-environment node
import { describe, expect, it } from "vitest";
import { QUANTUM, SPECTRUM_CAPACITY, SPECTRUM_SAB_BYTES, Spec, createEngineSabs } from "./layout.ts";
import {
  createSpectrumTapReader,
  spectrumReadMono,
  spectrumReadStereo,
  spectrumReset,
  spectrumWrite,
} from "./spectrumRing.ts";

describe("spectrumRing SAB", () => {
  it("writes and reads simultaneous pre and post stereo frames across wrap-around", () => {
    const sabs = createEngineSabs();
    expect(sabs.spectrum.byteLength).toBe(SPECTRUM_SAB_BYTES);
    const ring = new Int32Array(sabs.spectrum);
    const samples = new Float32Array(sabs.spectrum);
    const staging = new Float32Array(4 * QUANTUM);

    // Push more than SPECTRUM_CAPACITY frames so indices wrap cleanly past 4_096.
    const totalQuanta = SPECTRUM_CAPACITY / QUANTUM + 6;
    for (let q = 0; q < totalQuanta; q++) {
      for (let i = 0; i < QUANTUM; i++) {
        const frame = q * QUANTUM + i;
        staging[i] = frame * 0.001; // preL
        staging[QUANTUM + i] = frame * 0.002; // preR
        staging[2 * QUANTUM + i] = -frame * 0.001; // postL
        staging[3 * QUANTUM + i] = -frame * 0.003; // postR
      }
      spectrumWrite(ring, samples, staging, 0, 1);
    }

    const wp = Atomics.load(ring, Spec.WritePos);
    expect(wp).toBe(totalQuanta * QUANTUM);
    expect(Atomics.load(ring, Spec.HasPre)).toBe(1);

    const outL = new Float32Array(256);
    const outR = new Float32Array(256);
    const validPre = spectrumReadStereo(samples, wp, ring[Spec.OriginPos], "pre", outL, outR);
    expect(validPre).toBe(256);
    const firstFrame = wp - 256;
    expect(outL[0]).toBeCloseTo(firstFrame * 0.001, 5);
    expect(outR[0]).toBeCloseTo(firstFrame * 0.002, 5);
    expect(outL[255]).toBeCloseTo((wp - 1) * 0.001, 5);

    const monoPost = new Float32Array(256);
    const validPost = spectrumReadMono(samples, wp, ring[Spec.OriginPos], "post", monoPost);
    expect(validPost).toBe(256);
    expect(monoPost[0]).toBeCloseTo(0.5 * (-firstFrame * 0.001 + -firstFrame * 0.003), 5);
    expect(monoPost[255]).toBeCloseTo(0.5 * (-(wp - 1) * 0.001 + -(wp - 1) * 0.003), 5);
  });

  it("resets valid history on tap switch without leaking stale audio", () => {
    const sabs = createEngineSabs();
    const ring = new Int32Array(sabs.spectrum);
    const samples = new Float32Array(sabs.spectrum);
    const staging = new Float32Array(4 * QUANTUM);
    staging.fill(0.75);

    for (let q = 0; q < 8; q++) spectrumWrite(ring, samples, staging, 0, 1);
    const reader = createSpectrumTapReader(sabs.spectrum, 48_000);
    expect(reader.epoch()).toBe(0);

    // Switch tapped plugin -> reset bumps epoch & originPos.
    spectrumReset(ring);
    expect(reader.epoch()).toBe(1);
    expect(reader.hasPre()).toBe(false);

    // Push only 1 quantum (128 frames) of post-only signal.
    staging.fill(0);
    staging.fill(0.25, 2 * QUANTUM, 4 * QUANTUM);
    spectrumWrite(ring, samples, staging, 0, 0);

    const out = new Float32Array(256);
    const valid = reader.readMono("post", out);
    expect(valid).toBe(128);
    // Leading 128 samples must be zero-padded, never 0.75 from the previous plugin.
    expect(out[0]).toBe(0);
    expect(out[127]).toBe(0);
    expect(out[128]).toBeCloseTo(0.25, 6);
    expect(out[255]).toBeCloseTo(0.25, 6);

    // Pre was not captured, so readMono("pre") returns 0 valid frames and zeroes out.
    const preOut = new Float32Array(256).fill(1);
    expect(reader.readMono("pre", preOut)).toBe(0);
    expect(preOut.every((v) => v === 0)).toBe(true);
  });
});
