import { describe, expect, it } from "vitest";
import { EQ4_WIDTH, eq4HzToX, eq4XToHz } from "./eq4Graph";
import {
  Radix2Fft,
  SPECTRUM_FLOOR_DB,
  SpectrumAnalyzer,
  THIRD_OCTAVE_BANDS,
  THIRD_OCTAVE_BAND_COUNT,
  aggregateThirdOctaveBands,
  captureSpectrumSnapshot,
  dbToNormY,
  encodeMidSide,
  findPeakFrequencyHz,
  findPeakThirdOctaveBand,
  formatCursorReadout,
  formatFreqNote,
  hzToMusicalNote,
  hzToNormX,
  mixStereoToMono,
  normXToHz,
  normYToDb,
  sampleCurveAtNormX,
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

  it("separates mono center (L == R) from stereo sides (L == -R) accurately in Mid/Side mode", () => {
    const size = 4096;
    const fft = new Radix2Fft(size);
    const mid = new Float32Array(size);
    const side = new Float32Array(size);
    const mono = new Float32Array(size);

    // 1. Mono center (L == R @ 440 Hz): Mid has full peak at 440 Hz, Side is pure floor (-90 dBFS).
    const tone440 = sineBuffer(size, 440, 0.5);
    encodeMidSide(tone440, tone440, mid, side);
    mixStereoToMono(tone440, tone440, mono);
    expect(mid).toEqual(mono);

    const midBins = new Float32Array(fft.binCount);
    const sideBins = new Float32Array(fft.binCount);
    fft.computeMagnitudesDb(mid, midBins);
    fft.computeMagnitudesDb(side, sideBins);

    const midPeak = findPeakFrequencyHz(midBins, SR, size);
    expect(midPeak).not.toBeNull();
    expect(Math.abs(midPeak!.hz - 440)).toBeLessThan(1.0);
    expect(midPeak!.db).toBeGreaterThan(-8);
    expect(findPeakFrequencyHz(sideBins, SR, size)).toBeNull();
    for (let k = 0; k < sideBins.length; k++) expect(sideBins[k]).toBe(SPECTRUM_FLOOR_DB);

    // 2. Inverted stereo (L == -R @ 1000 Hz): Side peaks at 1000 Hz, Mid is pure floor (-90 dBFS).
    const tone1k = sineBuffer(size, 1_000, 0.5);
    const tone1kInv = new Float32Array(size);
    for (let i = 0; i < size; i++) tone1kInv[i] = -tone1k[i];

    encodeMidSide(tone1k, tone1kInv, mid, side);
    fft.computeMagnitudesDb(mid, midBins);
    fft.computeMagnitudesDb(side, sideBins);

    expect(findPeakFrequencyHz(midBins, SR, size)).toBeNull();
    for (let k = 0; k < midBins.length; k++) expect(midBins[k]).toBe(SPECTRUM_FLOOR_DB);
    const sidePeak = findPeakFrequencyHz(sideBins, SR, size);
    expect(sidePeak).not.toBeNull();
    expect(Math.abs(sidePeak!.hz - 1_000)).toBeLessThan(1.0);
    expect(sidePeak!.db).toBeGreaterThan(-8);

    // 3. Mixed stereo: L = 440 + 1000, R = 440 - 1000 -> Mid peaks at 440 Hz, Side peaks at 1000 Hz.
    const mixL = new Float32Array(size);
    const mixR = new Float32Array(size);
    for (let i = 0; i < size; i++) {
      mixL[i] = 0.4 * tone440[i] + 0.4 * tone1k[i];
      mixR[i] = 0.4 * tone440[i] - 0.4 * tone1k[i];
    }
    encodeMidSide(mixL, mixR, mid, side);
    fft.computeMagnitudesDb(mid, midBins);
    fft.computeMagnitudesDb(side, sideBins);
    expect(Math.abs(findPeakFrequencyHz(midBins, SR, size)!.hz - 440)).toBeLessThan(1.0);
    expect(Math.abs(findPeakFrequencyHz(sideBins, SR, size)!.hz - 1_000)).toBeLessThan(1.0);
  });

  it.each([2048, 4096] as const)(
    "aggregates 31 ISO 1/3-octave bands accurately for 440 Hz and 1 kHz tones (%i-pt FFT)",
    (size) => {
      expect(THIRD_OCTAVE_BAND_COUNT).toBe(31);
      expect(THIRD_OCTAVE_BANDS[0].nominalHz).toBe(20);
      expect(THIRD_OCTAVE_BANDS[17].nominalHz).toBe(1_000);
      expect(THIRD_OCTAVE_BANDS[30].nominalHz).toBe(20_000);

      const fft = new Radix2Fft(size);
      const bands = new Float32Array(THIRD_OCTAVE_BAND_COUNT);

      // 1 kHz full-scale sine -> peaks cleanly in the 1000 Hz band (~0 dBFS).
      const bins1k = fft.computeMagnitudesDb(sineBuffer(size, 1_000, 1.0));
      aggregateThirdOctaveBands(bins1k, SR, size, 0, bands);
      const peak1k = findPeakThirdOctaveBand(bands);
      expect(peak1k).not.toBeNull();
      expect(peak1k!.band.nominalHz).toBe(1_000);
      expect(peak1k!.db).toBeGreaterThan(-1.5);
      expect(peak1k!.db).toBeLessThanOrEqual(0.1);
      // Distant bands remain near floor.
      expect(bands[5]).toBeLessThan(-60);

      // 440 Hz half-scale sine -> peaks cleanly in the 400 Hz band ([353.55, 445.45] Hz) at ~-6 dBFS.
      const bins440 = fft.computeMagnitudesDb(sineBuffer(size, 440, 0.5));
      aggregateThirdOctaveBands(bins440, SR, size, 0, bands);
      const peak440 = findPeakThirdOctaveBand(bands);
      expect(peak440).not.toBeNull();
      expect(peak440!.band.nominalHz).toBe(400);
      expect(peak440!.db).toBeGreaterThan(-7.5);
      expect(peak440!.db).toBeLessThan(-5.0);
    },
  );

  it("supports persistent Hold and immutable Freeze A/B snapshots with zero idle redraws", () => {
    const analyzer = new SpectrumAnalyzer({
      fftSize: 4096,
      sampleRateHz: SR,
      columns: 384,
      tiltDbPerOct: 0,
      peakHoldSec: 0.1,
      peakDecayDbPerSec: 120,
      peakHoldInfinite: true,
    });

    const sine440 = sineBuffer(4096, 440, 0.5);
    const col440 = Math.round(hzToNormX(440) * (384 - 1));
    for (let i = 0; i < 15; i++) analyzer.pushSamples(sine440, 0.016);

    const snapshot = captureSpectrumSnapshot("lr_sum", analyzer, null);
    const frozenAt440 = sampleCurveAtNormX(snapshot.primaryDb, hzToNormX(440));
    expect(frozenAt440).toBeGreaterThan(-10);

    // Silence: smoothed curve decays to floor, persistent peak hold stays locked, and settles to no-op.
    const silence = new Float32Array(4096);
    for (let i = 0; i < 120; i++) analyzer.pushSamples(silence, 0.05);
    expect(analyzer.smoothedDb[col440]).toBe(SPECTRUM_FLOOR_DB);
    expect(analyzer.peakHoldDb[col440]).toBeGreaterThan(-10);
    expect(analyzer.isSettled()).toBe(true);
    expect(analyzer.pushSamples(silence, 0.016)).toBe(false);

    // Snapshot remains immutable even after resetting the live analyzer.
    analyzer.reset();
    expect(sampleCurveAtNormX(snapshot.primaryDb, hzToNormX(440))).toBeCloseTo(frozenAt440, 5);

    // Releasing infinite hold decays held peaks smoothly to floor.
    for (let i = 0; i < 15; i++) analyzer.pushSamples(sine440, 0.016);
    for (let i = 0; i < 120; i++) analyzer.pushSamples(silence, 0.05);
    analyzer.setPeakHoldInfinite(false);
    expect(analyzer.isSettled()).toBe(false);
    for (let i = 0; i < 60; i++) analyzer.pushSamples(silence, 0.05);
    expect(analyzer.isAtFloor()).toBe(true);
    expect(analyzer.peakHoldDb[col440]).toBe(SPECTRUM_FLOOR_DB);
  });

  it("reads exact levels where the slope lifts the curve above 0 dBFS", () => {
    const options = { fftSize: 4096, sampleRateHz: SR, columns: 384, tiltDbPerOct: 4.5 } as const;
    const analyzer = new SpectrumAnalyzer({ ...options, keepTiltHeadroom: true });
    // 853 bins, right in the middle of one.
    const hz = (853 * SR) / 4096;
    const loud = sineBuffer(4096, hz, 0.5);
    for (let i = 0; i < 30; i++) analyzer.pushSamples(loud, 0.016);
    expect(analyzer.levelDbAtHz(hz)).toBeCloseTo(-6, 0);
    expect(analyzer.thirdOctaveLevelDbAtHz(hz)).toBeCloseTo(-6, 0);
  });

  it("moves held peaks to a new slope, width and FFT size", () => {
    const make = (columns: number, fftSize: 2048 | 4096) =>
      new SpectrumAnalyzer({ fftSize, sampleRateHz: SR, columns, tiltDbPerOct: 0, peakHoldInfinite: true, keepTiltHeadroom: true });
    const analyzer = make(384, 4096);
    const tone = sineBuffer(4096, 250, 0.5);
    for (let i = 0; i < 30; i++) analyzer.pushSamples(tone, 0.016);
    const u = hzToNormX(250);
    const before = sampleCurveAtNormX(analyzer.peakHoldDb, u);

    analyzer.setTilt(3); // two octaves below 1 kHz
    expect(sampleCurveAtNormX(analyzer.peakHoldDb, u)).toBeCloseTo(before - 6, 1);
    analyzer.setTilt(0);
    expect(sampleCurveAtNormX(analyzer.peakHoldDb, u)).toBeCloseTo(before, 1);

    const wide = make(640, 2048);
    wide.adoptCurves(analyzer);
    expect(sampleCurveAtNormX(wide.peakHoldDb, u)).toBeCloseTo(before, 0);
    expect(wide.thirdOctPeakHoldDb).toEqual(analyzer.thirdOctPeakHoldDb);
    expect(wide.isAtFloor()).toBe(false);
  });
});
