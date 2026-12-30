import { describe, expect, it } from "vitest";
import { EQ4_WIDTH, eq4HzToX, eq4XToHz } from "./eq4Graph";
import {
  Radix2Fft,
  SPECTRUM_FLOOR_DB,
  SpectrumAnalyzer,
  dbToNormY,
  findPeakFrequencyHz,
  formatCursorReadout,
  formatFreqNote,
  hzToMusicalNote,
  hzToNormX,
  normXToHz,
  normYToDb,
} from "./spectrumFft";

const SR = 48_000;

function sineBuffer(size: number, freqHz: number, amp = 1.0): Float32Array {
  const buf = new Float32Array(size);
  const w = (2 * Math.PI * freqHz) / SR;
  for (let i = 0; i < size; i++) buf[i] = amp * Math.sin(w * i);
  return buf;
}

describe("spectrumFft", () => {
  it.each([2048, 4096] as const)("detects a 440 Hz sine wave accurately at 440 Hz / A4 (%i-pt FFT)", (size) => {
    const fft = new Radix2Fft(size);
    const bins = fft.computeMagnitudesDb(sineBuffer(size, 440, 1.0));
    const peak = findPeakFrequencyHz(bins, SR, size);
    expect(peak).not.toBeNull();
    expect(Math.abs(peak!.hz - 440)).toBeLessThan(1.0);
    // Hann-windowed off-bin sine has at most -1.42 dB scalloping loss.
    expect(peak!.db).toBeGreaterThan(-1.6);
    expect(peak!.db).toBeLessThanOrEqual(0.1);

    const note = hzToMusicalNote(peak!.hz);
    expect(note).not.toBeNull();
    expect(note!.name).toBe("A4");
    expect(Math.abs(note!.cents)).toBeLessThanOrEqual(3);
    expect(formatFreqNote(440)).toBe("440 Hz · A4");
  });

  it("calibrates bin-centered sine amplitude accurately in dBFS", () => {
    const size = 4096;
    const fft = new Radix2Fft(size);
    const binHz = SR / size;
    const exactHz = 64 * binHz; // 750 Hz, exact bin center

    const fullBins = fft.computeMagnitudesDb(sineBuffer(size, exactHz, 1.0));
    expect(fullBins[64]).toBeCloseTo(0.0, 2);

    const halfBins = fft.computeMagnitudesDb(sineBuffer(size, exactHz, 0.5));
    expect(halfBins[64]).toBeCloseTo(-6.02, 1);
  });

  it("matches eq4Graph 20 Hz – 20 kHz logarithmic axis and dBFS mapping", () => {
    for (const hz of [20, 50, 100, 440, 1000, 5000, 20_000]) {
      expect(hzToNormX(hz) * EQ4_WIDTH).toBeCloseTo(eq4HzToX(hz), 5);
      expect(normXToHz(hzToNormX(hz))).toBeCloseTo(hz, 4);
      expect(eq4XToHz(eq4HzToX(hz))).toBeCloseTo(hz, 4);
    }
    expect(dbToNormY(0)).toBe(0);
    expect(dbToNormY(SPECTRUM_FLOOR_DB)).toBe(1);
    expect(normYToDb(0.5)).toBeCloseTo(-45, 5);
    expect(formatCursorReadout(440, -12.34)).toBe("440 Hz · A4 · -12.3 dBFS");
  });

  it("applies configurable visual tilt (0 / 3 / 4.5 dB/oct) pivoted at 1 kHz", () => {
    const a0 = new SpectrumAnalyzer({ fftSize: 4096, sampleRateHz: SR, columns: EQ4_WIDTH, tiltDbPerOct: 0 });
    const a3 = new SpectrumAnalyzer({ fftSize: 4096, sampleRateHz: SR, columns: EQ4_WIDTH, tiltDbPerOct: 3 });
    const a45 = new SpectrumAnalyzer({ fftSize: 4096, sampleRateHz: SR, columns: EQ4_WIDTH, tiltDbPerOct: 4.5 });

    // Equal-amplitude sines at 500 Hz (-1 oct) and 2000 Hz (+1 oct) at -20 dBFS so tilt never clips 0 dBFS.
    const tone2k = sineBuffer(4096, 2000, 0.1);
    const col2k = Math.round(hzToNormX(2000) * (EQ4_WIDTH - 1));
    a0.pushSamples(tone2k, 0.016);
    a3.pushSamples(tone2k, 0.016);
    a45.pushSamples(tone2k, 0.016);

    expect(a3.rawDb[col2k] - a0.rawDb[col2k]).toBeCloseTo(3.0, 1);
    expect(a45.rawDb[col2k] - a0.rawDb[col2k]).toBeCloseTo(4.5, 1);

    const tone500 = sineBuffer(4096, 500, 0.1);
    const col500 = Math.round(hzToNormX(500) * (EQ4_WIDTH - 1));
    a0.pushSamples(tone500, 0.016);
    a3.pushSamples(tone500, 0.016);
    a45.pushSamples(tone500, 0.016);

    expect(a3.rawDb[col500] - a0.rawDb[col500]).toBeCloseTo(-3.0, 1);
    expect(a45.rawDb[col500] - a0.rawDb[col500]).toBeCloseTo(-4.5, 1);
  });

  it("smooths with ballistics, holds peak, and decays cleanly to -90 dBFS floor in silence", () => {
    const analyzer = new SpectrumAnalyzer({
      fftSize: 4096,
      sampleRateHz: SR,
      columns: EQ4_WIDTH,
      tiltDbPerOct: 0,
      peakHoldSec: 0.2,
      peakDecayDbPerSec: 60,
    });
    expect(analyzer.isAtFloor()).toBe(true);

    const sine = sineBuffer(4096, 440, 0.5);
    const col440 = Math.round(hzToNormX(440) * (EQ4_WIDTH - 1));
    for (let i = 0; i < 12; i++) analyzer.pushSamples(sine, 0.016);

    expect(analyzer.isAtFloor()).toBe(false);
    const activeLevel = analyzer.smoothedDb[col440];
    expect(activeLevel).toBeGreaterThan(-12);
    expect(analyzer.peakHoldDb[col440]).toBeGreaterThanOrEqual(activeLevel);

    const peak = analyzer.peakFrequencyHz();
    expect(peak).not.toBeNull();
    expect(Math.abs(peak!.hz - 440)).toBeLessThan(1.0);

    // Silence: peak holds briefly above decaying smoothed curve, then everything reaches -90 dBFS floor.
    const silence = new Float32Array(4096);
    for (let i = 0; i < 6; i++) analyzer.pushSamples(silence, 0.016);
    expect(analyzer.peakHoldDb[col440]).toBeGreaterThan(analyzer.smoothedDb[col440]);

    for (let i = 0; i < 200; i++) analyzer.pushSamples(silence, 0.05);
    expect(analyzer.isAtFloor()).toBe(true);
    expect(analyzer.smoothedDb[col440]).toBe(SPECTRUM_FLOOR_DB);
    expect(analyzer.peakHoldDb[col440]).toBe(SPECTRUM_FLOOR_DB);
    // Further silence steps report no change so the canvas stops redrawing.
    expect(analyzer.pushSamples(silence, 0.016)).toBe(false);
  });
});
