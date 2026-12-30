/**
 * Bespoke `daw://builtin/spectrum` standalone utility analyzer (PRD 0022 §3.2).
 *
 * High-resolution 20 Hz – 20 kHz / -90..0 dBFS Canvas 2D spectrum analyzer driven at 60 Hz via
 * `rAF` with zero React state updates per frame, settling to zero redraws in silence.
 * Supports `Fill | Line | 1/3-Oct`, `L+R | L/R | M/S`, `2048 | 4096`, `0 | 3 | 4.5 dB/oct` slope,
 * `Hold` (decaying vs persistent peak hold), `Freeze` (immutable A/B overlay), and `Expand`.
 */
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CANONICAL_SAMPLE_RATE_HZ } from "../../contracts";
import { Button } from "../controls/Button";
import { SegmentedControl, type Segment } from "../controls/SegmentedControl";
import { ALPHAS, COLORS, TYPOGRAPHY, hexWithAlpha } from "../tokens";
import { analysisTapCoordinator } from "./analysisTap";
import type { EditorProps } from "./editorKit";
import { GRAPH_HEIGHT, clamp } from "./graphSpec";
import {
  SPECTRUM_FLOOR_DB,
  SpectrumAnalyzer,
  THIRD_OCTAVE_BANDS,
  THIRD_OCTAVE_BAND_COUNT,
  captureSpectrumSnapshot,
  dbToNormY,
  encodeMidSide,
  formatCursorReadout,
  formatFreqNote,
  hzToMusicalNote,
  hzToNormX,
  mixStereoToMono,
  normXToHz,
  normYToDb,
  sampleCurveAtNormX,
  tiltGainDb,
  type SpectrumChannelMode,
  type SpectrumDisplayMode,
  type SpectrumFftSize,
  type SpectrumFreezeSnapshot,
  type SpectrumTiltDbPerOct,
} from "./spectrumFft";

export const SPECTRUM_COMPACT_WIDTH = 384;
export const SPECTRUM_EXPANDED_WIDTH = 640;
export const SPECTRUM_HEIGHT = GRAPH_HEIGHT;

const MAX_FFT_SIZE = 4096;
/** Frames without a new audio quantum before decaying smoothly to the floor. */
const STALE_FRAMES_BEFORE_DECAY = 3;

const GRID_HZ = [30, 50, 100, 200, 500, 1_000, 2_000, 5_000, 10_000] as const;
const DECADE_HZ = new Set<number>([100, 1_000, 10_000]);
const GRID_DB = [-15, -30, -45, -60, -75] as const;

const COMPACT_FREQ_LABELS: readonly (readonly [number, string])[] = [
  [50, "50"],
  [100, "100"],
  [200, "200"],
  [500, "500"],
  [1_000, "1k"],
  [2_000, "2k"],
  [5_000, "5k"],
  [10_000, "10k"],
];

const EXPANDED_FREQ_LABELS: readonly (readonly [number, string])[] = [
  [30, "30"],
  ...COMPACT_FREQ_LABELS,
];

const GRID_MINOR = hexWithAlpha(COLORS.text.primary, ALPHAS.alpha06);
const GRID_MAJOR = hexWithAlpha(COLORS.text.primary, ALPHAS.alpha10);
const GRID_LABEL = COLORS.text.tertiary;
const CROSSHAIR_STROKE = hexWithAlpha(COLORS.text.primary, ALPHAS.alpha18);

const PRIMARY_FILL = hexWithAlpha(COLORS.role.select, ALPHAS.alpha22);
const PRIMARY_STROKE = hexWithAlpha(COLORS.role.select, ALPHAS.alpha64);
const PRIMARY_LINE = COLORS.role.select;

const RIGHT_FILL = hexWithAlpha(COLORS.role.signal, ALPHAS.alpha22);
const RIGHT_STROKE = hexWithAlpha(COLORS.role.signal, ALPHAS.alpha64);
const RIGHT_LINE = COLORS.role.signal;

const SIDE_FILL = hexWithAlpha(COLORS.role.agent, ALPHAS.alpha22);
const SIDE_STROKE = hexWithAlpha(COLORS.role.agent, ALPHAS.alpha64);
const SIDE_LINE = COLORS.role.agent;

const PEAK_STROKE = hexWithAlpha(COLORS.text.primary, ALPHAS.alpha38);
const PEAK_CAP = hexWithAlpha(COLORS.text.primary, ALPHAS.alpha64);

const FROZEN_PRIMARY_STROKE = hexWithAlpha(COLORS.role.solo, ALPHAS.alpha64);
const FROZEN_SECONDARY_STROKE = hexWithAlpha(COLORS.role.solo, ALPHAS.alpha38);
const FROZEN_CAP = hexWithAlpha(COLORS.role.solo, ALPHAS.alpha92);

const AXIS_FONT = `500 ${TYPOGRAPHY.textXs.sizePx}px ${TYPOGRAPHY.fontMono}`;

function drawGrid(ctx: CanvasRenderingContext2D, width: number, height: number, expanded: boolean): void {
  ctx.lineWidth = 1;
  for (const hz of GRID_HZ) {
    const x = Math.round(hzToNormX(hz) * width) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
    ctx.strokeStyle = DECADE_HZ.has(hz) ? GRID_MAJOR : GRID_MINOR;
    ctx.stroke();
  }
  for (const db of GRID_DB) {
    const y = Math.round(dbToNormY(db) * height) + 0.5;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.strokeStyle = GRID_MINOR;
    ctx.stroke();
  }

  ctx.font = AXIS_FONT;
  ctx.fillStyle = GRID_LABEL;
  ctx.textBaseline = "bottom";
  ctx.textAlign = "left";
  const labels = expanded ? EXPANDED_FREQ_LABELS : COMPACT_FREQ_LABELS;
  for (const [hz, text] of labels) {
    const x = Math.round(hzToNormX(hz) * width) + 3;
    ctx.fillText(text, x, height - 3);
  }

  ctx.textAlign = "right";
  ctx.textBaseline = "top";
  for (const db of GRID_DB) {
    const y = Math.round(dbToNormY(db) * height) + 2;
    ctx.fillText(`${db}`, width - 4, y);
  }
}

function drawFilledCurve(
  ctx: CanvasRenderingContext2D,
  valuesDb: Float32Array,
  height: number,
  fillStyle: string,
  strokeStyle: string,
): void {
  const n = valuesDb.length;
  ctx.beginPath();
  ctx.moveTo(0, height);
  for (let x = 0; x < n; x++) {
    ctx.lineTo(x, dbToNormY(valuesDb[x]) * height);
  }
  ctx.lineTo(n - 1, height);
  ctx.closePath();
  ctx.fillStyle = fillStyle;
  ctx.fill();

  ctx.beginPath();
  for (let x = 0; x < n; x++) {
    const y = dbToNormY(valuesDb[x]) * height;
    if (x === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = 1.25;
  ctx.stroke();
}

function drawLineCurve(
  ctx: CanvasRenderingContext2D,
  valuesDb: Float32Array,
  height: number,
  strokeStyle: string,
  lineWidth = 1.5,
): void {
  const n = valuesDb.length;
  ctx.beginPath();
  for (let x = 0; x < n; x++) {
    const y = dbToNormY(valuesDb[x]) * height;
    if (x === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.stroke();
}

function drawPeakHoldCurve(
  ctx: CanvasRenderingContext2D,
  peakDb: Float32Array,
  height: number,
  strokeStyle: string,
): void {
  const n = peakDb.length;
  ctx.beginPath();
  let penDown = false;
  for (let x = 0; x < n; x++) {
    const db = peakDb[x];
    if (db <= SPECTRUM_FLOOR_DB + 0.25) {
      penDown = false;
      continue;
    }
    const y = dbToNormY(db) * height;
    if (!penDown) {
      ctx.moveTo(x, y);
      penDown = true;
    } else {
      ctx.lineTo(x, y);
    }
  }
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = 1;
  ctx.stroke();
}

function drawThirdOctaveBars(
  ctx: CanvasRenderingContext2D,
  primaryDb: Float32Array,
  primaryPeakDb: Float32Array,
  secondaryDb: Float32Array | null,
  secondaryPeakDb: Float32Array | null,
  width: number,
  height: number,
  secondaryFill: string,
  secondaryStroke: string,
): void {
  const dual = secondaryDb !== null && secondaryPeakDb !== null;
  for (let i = 0; i < THIRD_OCTAVE_BAND_COUNT; i++) {
    const band = THIRD_OCTAVE_BANDS[i];
    const x0 = Math.floor(band.x0Norm * width) + 1;
    const x1 = Math.max(x0 + 2, Math.floor(band.x1Norm * width) - 1);
    const bandW = x1 - x0;

    if (!dual) {
      const db = primaryDb[i];
      if (db > SPECTRUM_FLOOR_DB + 0.25) {
        const y = dbToNormY(db) * height;
        ctx.fillStyle = PRIMARY_FILL;
        ctx.fillRect(x0, y, bandW, height - y);
        ctx.fillStyle = PRIMARY_STROKE;
        ctx.fillRect(x0, y, bandW, 1.5);
      }
      const pDb = primaryPeakDb[i];
      if (pDb > SPECTRUM_FLOOR_DB + 0.25) {
        const py = Math.round(dbToNormY(pDb) * height);
        ctx.fillStyle = PEAK_CAP;
        ctx.fillRect(x0, py, bandW, 1.5);
      }
    } else {
      const halfW = Math.max(1, Math.floor((bandW - 1) / 2));
      const rightX = x0 + halfW + 1;
      const rightW = Math.max(1, x1 - rightX);

      const db1 = primaryDb[i];
      if (db1 > SPECTRUM_FLOOR_DB + 0.25) {
        const y = dbToNormY(db1) * height;
        ctx.fillStyle = PRIMARY_FILL;
        ctx.fillRect(x0, y, halfW, height - y);
        ctx.fillStyle = PRIMARY_STROKE;
        ctx.fillRect(x0, y, halfW, 1.5);
      }
      const p1 = primaryPeakDb[i];
      if (p1 > SPECTRUM_FLOOR_DB + 0.25) {
        const py = Math.round(dbToNormY(p1) * height);
        ctx.fillStyle = PEAK_CAP;
        ctx.fillRect(x0, py, halfW, 1.5);
      }

      const db2 = secondaryDb[i];
      if (db2 > SPECTRUM_FLOOR_DB + 0.25) {
        const y = dbToNormY(db2) * height;
        ctx.fillStyle = secondaryFill;
        ctx.fillRect(rightX, y, rightW, height - y);
        ctx.fillStyle = secondaryStroke;
        ctx.fillRect(rightX, y, rightW, 1.5);
      }
      const p2 = secondaryPeakDb[i];
      if (p2 > SPECTRUM_FLOOR_DB + 0.25) {
        const py = Math.round(dbToNormY(p2) * height);
        ctx.fillStyle = PEAK_CAP;
        ctx.fillRect(rightX, py, rightW, 1.5);
      }
    }
  }
}

function drawFrozenCurve(
  ctx: CanvasRenderingContext2D,
  valuesDb: Float32Array,
  width: number,
  height: number,
  strokeStyle: string,
  slopeDelta: number,
): void {
  ctx.save();
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  let penDown = false;
  for (let x = 0; x < width; x++) {
    const u = width > 1 ? x / (width - 1) : 0;
    const db = sampleCurveAtNormX(valuesDb, u);
    if (db <= SPECTRUM_FLOOR_DB + 0.25) {
      penDown = false;
      continue;
    }
    const y = dbToNormY(db + tiltGainDb(normXToHz(u), slopeDelta)) * height;
    if (!penDown) {
      ctx.moveTo(x, y);
      penDown = true;
    } else {
      ctx.lineTo(x, y);
    }
  }
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = 1.25;
  ctx.stroke();
  ctx.restore();
}

function drawFrozenThirdOctaveCaps(
  ctx: CanvasRenderingContext2D,
  snap: SpectrumFreezeSnapshot,
  width: number,
  height: number,
  slopeDelta: number,
): void {
  const secondary = snap.secondaryThirdOctDb;
  for (let i = 0; i < THIRD_OCTAVE_BAND_COUNT; i++) {
    const band = THIRD_OCTAVE_BANDS[i];
    const x0 = Math.floor(band.x0Norm * width) + 1;
    const x1 = Math.max(x0 + 2, Math.floor(band.x1Norm * width) - 1);
    // Side by side like the bars, when the snapshot has two channels.
    const split = secondary ? x0 + Math.max(1, Math.floor((x1 - x0 - 1) / 2)) : x1;
    const cap = (db: number, from: number, to: number) => {
      if (db <= SPECTRUM_FLOOR_DB + 0.25) return;
      const y = Math.round(dbToNormY(db + tiltGainDb(band.centerHz, slopeDelta)) * height);
      ctx.fillRect(from, y, Math.max(1, to - from), 2);
    };
    ctx.fillStyle = FROZEN_CAP;
    cap(snap.primaryThirdOctDb[i], x0, split);
    if (secondary) {
      ctx.fillStyle = FROZEN_SECONDARY_STROKE;
      cap(secondary[i], split + 1, x1);
    }
  }
}

function drawCrosshair(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  const px = Math.round(x) + 0.5;
  const py = Math.round(y) + 0.5;
  ctx.beginPath();
  ctx.moveTo(px, 0);
  ctx.lineTo(px, height);
  ctx.moveTo(0, py);
  ctx.lineTo(width, py);
  ctx.strokeStyle = CROSSHAIR_STROKE;
  ctx.lineWidth = 1;
  ctx.stroke();
}

function formatDualCursorReadout(
  hz: number,
  dbA: number,
  dbB: number,
  labelA: string,
  labelB: string,
  cursorYDb: number,
): string {
  const hasA = dbA > SPECTRUM_FLOOR_DB + 0.5;
  const hasB = dbB > SPECTRUM_FLOOR_DB + 0.5;
  if (!hasA && !hasB) return formatCursorReadout(hz, cursorYDb);
  const fmt = (db: number) => (db <= SPECTRUM_FLOOR_DB + 0.5 ? `${SPECTRUM_FLOOR_DB}` : db.toFixed(1));
  return `${formatFreqNote(hz)} · ${labelA} ${fmt(dbA)} / ${labelB} ${fmt(dbB)} dBFS`;
}

/** `daw://builtin/spectrum` */
export const SpectrumEditor: React.FC<EditorProps> = ({ controller, pluginId }) => {
  const [displayMode, setDisplayMode] = useState<SpectrumDisplayMode>("fill");
  const [channelMode, setChannelMode] = useState<SpectrumChannelMode>("lr_sum");
  const [fftSize, setFftSize] = useState<SpectrumFftSize>(4096);
  const [slope, setSlope] = useState<SpectrumTiltDbPerOct>(3);
  const [hold, setHold] = useState(false);
  const [frozen, setFrozen] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const canvasWidth = expanded ? SPECTRUM_EXPANDED_WIDTH : SPECTRUM_COMPACT_WIDTH;

  const displayModeRef = useRef<SpectrumDisplayMode>(displayMode);
  const channelModeRef = useRef<SpectrumChannelMode>(channelMode);
  const fftSizeRef = useRef<SpectrumFftSize>(fftSize);
  const slopeRef = useRef<SpectrumTiltDbPerOct>(slope);
  const holdRef = useRef<boolean>(hold);
  const expandedRef = useRef<boolean>(expanded);
  const frozenSnapshotRef = useRef<SpectrumFreezeSnapshot | null>(null);
  const frozenPeakHzRef = useRef<string>("");
  const configDirtyRef = useRef(true);

  useLayoutEffect(() => {
    displayModeRef.current = displayMode;
    channelModeRef.current = channelMode;
    fftSizeRef.current = fftSize;
    slopeRef.current = slope;
    holdRef.current = hold;
    expandedRef.current = expanded;
    configDirtyRef.current = true;
  }, [displayMode, channelMode, fftSize, slope, hold, expanded]);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const readoutRef = useRef<HTMLSpanElement | null>(null);
  const primaryAnalyzerRef = useRef<SpectrumAnalyzer | null>(null);
  const secondaryAnalyzerRef = useRef<SpectrumAnalyzer | null>(null);
  const hoverRef = useRef<{ x: number; y: number } | null>(null);
  const hoverDirtyRef = useRef(false);
  const isTappedRef = useRef(false);

  const coordinator = useMemo(() => analysisTapCoordinator(controller), [controller]);

  const modeSegments = useMemo<readonly Segment<SpectrumDisplayMode>[]>(
    () => [
      { value: "fill", label: "Fill", tip: "Filled spectrum curve", testId: `spectrum-mode-${pluginId}-fill` },
      { value: "line", label: "Line", tip: "Line spectrum curve", testId: `spectrum-mode-${pluginId}-line` },
      {
        value: "third_oct",
        label: "1/3-Oct",
        tip: "ISO 1/3-octave band bars",
        testId: `spectrum-mode-${pluginId}-third-oct`,
      },
    ],
    [pluginId],
  );

  const channelSegments = useMemo<readonly Segment<SpectrumChannelMode>[]>(
    () => [
      { value: "lr_sum", label: "L+R", tip: "Mono sum (L + R)", testId: `spectrum-ch-${pluginId}-lr-sum` },
      { value: "lr_split", label: "L/R", tip: "Separate Left and Right", testId: `spectrum-ch-${pluginId}-lr-split` },
      { value: "ms", label: "M/S", tip: "Mid and Side channels", testId: `spectrum-ch-${pluginId}-ms` },
    ],
    [pluginId],
  );

  const sizeSegments = useMemo<readonly Segment<SpectrumFftSize>[]>(
    () => [
      { value: 2048, label: "2048", tip: "2048-point FFT (faster response)", testId: `spectrum-size-${pluginId}-2048` },
      {
        value: 4096,
        label: "4096",
        tip: "4096-point FFT (higher low-end precision)",
        testId: `spectrum-size-${pluginId}-4096`,
      },
    ],
    [pluginId],
  );

  const slopeSegments = useMemo<readonly Segment<SpectrumTiltDbPerOct>[]>(
    () => [
      { value: 0, label: "0", tip: "0 dB/oct (flat)", testId: `spectrum-slope-${pluginId}-0` },
      { value: 3, label: "3", tip: "3 dB/oct (pink noise flat)", testId: `spectrum-slope-${pluginId}-3` },
      { value: 4.5, label: "4.5", tip: "4.5 dB/oct tilt", testId: `spectrum-slope-${pluginId}-4-5` },
    ],
    [pluginId],
  );

  // Register this Spectrum card with the shared analysis tap coordinator (post-only; pass-through).
  useEffect(() => {
    coordinator.setCard(pluginId, true, false);
    return () => {
      coordinator.removeCard(pluginId);
    };
  }, [coordinator, pluginId]);

  useEffect(
    () =>
      coordinator.subscribe((activePluginId) => {
        isTappedRef.current = activePluginId === pluginId;
      }),
    [coordinator, pluginId],
  );

  // 60 Hz Canvas 2D FFT loop: zero React state updates and zero per-frame heap allocations.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = typeof window !== "undefined" ? Math.min(2, window.devicePixelRatio || 1) : 1;
    const ctx = canvas.getContext("2d");

    // Pre-allocated stereo + channel scratch buffers (reused via subarray for 2048-pt mode).
    const stereoL4096 = new Float32Array(MAX_FFT_SIZE);
    const stereoR4096 = new Float32Array(MAX_FFT_SIZE);
    const primary4096 = new Float32Array(MAX_FFT_SIZE);
    const secondary4096 = new Float32Array(MAX_FFT_SIZE);

    const stereoL2048 = stereoL4096.subarray(0, 2048);
    const stereoR2048 = stereoR4096.subarray(0, 2048);
    const primary2048 = primary4096.subarray(0, 2048);
    const secondary2048 = secondary4096.subarray(0, 2048);

    let currentWidth = expandedRef.current ? SPECTRUM_EXPANDED_WIDTH : SPECTRUM_COMPACT_WIDTH;
    let currentFftSize: SpectrumFftSize = fftSizeRef.current;
    let currentRate = controller.audio.getSpectrumTapReader()?.sampleRateHz || CANONICAL_SAMPLE_RATE_HZ;
    let currentSlope: SpectrumTiltDbPerOct = slopeRef.current;
    let currentHold = holdRef.current;
    let currentChannelMode: SpectrumChannelMode = channelModeRef.current;

    const resizeCanvas = (w: number) => {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(SPECTRUM_HEIGHT * dpr);
      if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resizeCanvas(currentWidth);

    const makeAnalyzer = (w: number, size: SpectrumFftSize, rate: number) =>
      new SpectrumAnalyzer({
        fftSize: size,
        sampleRateHz: rate,
        columns: w,
        tiltDbPerOct: currentSlope,
        peakHoldInfinite: currentHold,
        keepTiltHeadroom: true,
      });

    let primaryAnalyzer = makeAnalyzer(currentWidth, currentFftSize, currentRate);
    let secondaryAnalyzer = makeAnalyzer(currentWidth, currentFftSize, currentRate);
    primaryAnalyzerRef.current = primaryAnalyzer;
    secondaryAnalyzerRef.current = secondaryAnalyzer;

    let rafId = 0;
    let lastTimeMs = 0;
    let lastWritePos = -1;
    let lastEpoch = -1;
    /** The tap was on another card, and the ring may still hold what that one captured. */
    let awaitingTap = false;
    let staleFrames = 0;
    let drawnSettled = false;

    let lastPeakHzText = "";
    let lastPeakNoteText = "";
    let lastSecPeakHzText = "";
    let lastSecPeakNoteText = "";
    let lastPeakBandText = "";
    let lastFrozenPeakText = "";

    const setReadout = (text: string) => {
      const el = readoutRef.current;
      if (el && el.textContent !== text) el.textContent = text;
    };

    const setDataset = (
      key: "peakHz" | "peakNote" | "secondaryPeakHz" | "secondaryPeakNote" | "peakBandHz" | "frozenPeakHz",
      prev: string,
      next: string,
    ): string => {
      if (next === prev) return prev;
      if (next) canvas.dataset[key] = next;
      else delete canvas.dataset[key];
      return next;
    };

    const updateCursorReadout = (hover: { x: number; y: number } | null) => {
      if (hover === null) {
        setReadout("");
        return;
      }
      const hz = normXToHz(hover.x / currentWidth);
      const cursorYDb = normYToDb(hover.y / SPECTRUM_HEIGHT);
      const dMode = displayModeRef.current;
      const cMode = channelModeRef.current;
      const levelOf = (a: SpectrumAnalyzer) =>
        dMode === "third_oct" ? a.thirdOctaveLevelDbAtHz(hz) : a.levelDbAtHz(hz);

      if (cMode === "lr_sum") {
        const specDb = levelOf(primaryAnalyzer);
        const db = specDb > SPECTRUM_FLOOR_DB + 0.5 ? specDb : cursorYDb;
        setReadout(formatCursorReadout(hz, db));
      } else {
        const [lblA, lblB] = cMode === "ms" ? ["M", "S"] : ["L", "R"];
        setReadout(formatDualCursorReadout(hz, levelOf(primaryAnalyzer), levelOf(secondaryAnalyzer), lblA, lblB, cursorYDb));
      }
    };

    const tick = (nowMs: number) => {
      const dtSec = lastTimeMs > 0 ? Math.min(0.1, Math.max(0.001, (nowMs - lastTimeMs) / 1_000)) : 1 / 60;
      lastTimeMs = nowMs;

      let dirty = configDirtyRef.current;
      configDirtyRef.current = false;

      const curExpanded = expandedRef.current;
      const targetWidth = curExpanded ? SPECTRUM_EXPANDED_WIDTH : SPECTRUM_COMPACT_WIDTH;
      const targetFftSize = fftSizeRef.current;
      const reader = controller.audio.getSpectrumTapReader();
      const targetRate = reader && reader.sampleRateHz > 0 ? reader.sampleRateHz : currentRate;

      if (targetWidth !== currentWidth || targetFftSize !== currentFftSize || targetRate !== currentRate) {
        if (targetWidth !== currentWidth) {
          currentWidth = targetWidth;
          resizeCanvas(currentWidth);
        }
        currentFftSize = targetFftSize;
        currentRate = targetRate;
        const [oldPrimary, oldSecondary] = [primaryAnalyzer, secondaryAnalyzer];
        primaryAnalyzer = makeAnalyzer(currentWidth, currentFftSize, currentRate);
        secondaryAnalyzer = makeAnalyzer(currentWidth, currentFftSize, currentRate);
        primaryAnalyzer.adoptCurves(oldPrimary);
        secondaryAnalyzer.adoptCurves(oldSecondary);
        primaryAnalyzerRef.current = primaryAnalyzer;
        secondaryAnalyzerRef.current = secondaryAnalyzer;
        lastWritePos = -1;
        dirty = true;
      }

      const targetSlope = slopeRef.current;
      if (targetSlope !== currentSlope) {
        currentSlope = targetSlope;
        primaryAnalyzer.setTilt(currentSlope);
        secondaryAnalyzer.setTilt(currentSlope);
        lastWritePos = -1;
        dirty = true;
      }

      const targetHold = holdRef.current;
      if (targetHold !== currentHold) {
        currentHold = targetHold;
        primaryAnalyzer.setPeakHoldInfinite(currentHold);
        secondaryAnalyzer.setPeakHoldInfinite(currentHold);
        dirty = true;
      }

      const curChannelMode = channelModeRef.current;
      if (curChannelMode !== currentChannelMode) {
        currentChannelMode = curChannelMode;
        primaryAnalyzer.reset();
        secondaryAnalyzer.reset();
        lastWritePos = -1;
        dirty = true;
      }

      const isDual = curChannelMode !== "lr_sum";
      const tapped = isTappedRef.current && reader !== null;

      if (tapped && reader) {
        const epoch = reader.epoch();
        if (epoch !== lastEpoch) {
          lastEpoch = epoch;
          lastWritePos = -1;
          staleFrames = 0;
          // Back from another card, the curves and held peaks are still those of this plugin.
          if (!awaitingTap) {
            primaryAnalyzer.reset();
            secondaryAnalyzer.reset();
          }
          awaitingTap = false;
          dirty = true;
        }
        const wp = reader.writePos();
        if (wp !== lastWritePos && !awaitingTap) {
          lastWritePos = wp;
          staleFrames = 0;
          const bufL = currentFftSize === 2048 ? stereoL2048 : stereoL4096;
          const bufR = currentFftSize === 2048 ? stereoR2048 : stereoR4096;
          const bufP = currentFftSize === 2048 ? primary2048 : primary4096;
          const bufS = currentFftSize === 2048 ? secondary2048 : secondary4096;

          const valid = reader.readStereo("post", bufL, bufR);
          // A part-filled window starts with a step, which would smear over a held peak.
          if (valid === currentFftSize) {
            if (curChannelMode === "lr_sum") {
              mixStereoToMono(bufL, bufR, bufP);
              dirty = primaryAnalyzer.pushSamples(bufP, dtSec) || dirty;
              dirty = secondaryAnalyzer.decay(dtSec) || dirty;
            } else if (curChannelMode === "lr_split") {
              dirty = primaryAnalyzer.pushSamples(bufL, dtSec) || dirty;
              dirty = secondaryAnalyzer.pushSamples(bufR, dtSec) || dirty;
            } else {
              encodeMidSide(bufL, bufR, bufP, bufS);
              dirty = primaryAnalyzer.pushSamples(bufP, dtSec) || dirty;
              dirty = secondaryAnalyzer.pushSamples(bufS, dtSec) || dirty;
            }
          } else {
            dirty = primaryAnalyzer.decay(dtSec) || dirty;
            dirty = secondaryAnalyzer.decay(dtSec) || dirty;
          }
        } else {
          staleFrames += 1;
          if (staleFrames >= STALE_FRAMES_BEFORE_DECAY) {
            dirty = primaryAnalyzer.decay(dtSec) || dirty;
            if (isDual) dirty = secondaryAnalyzer.decay(dtSec) || dirty;
          }
        }
      } else {
        if (reader) {
          lastEpoch = reader.epoch();
          awaitingTap = true;
        }
        dirty = primaryAnalyzer.decay(dtSec) || dirty;
        if (isDual) dirty = secondaryAnalyzer.decay(dtSec) || dirty;
      }

      const peak = primaryAnalyzer.peakFrequencyHz();
      if (peak && peak.db > -60) {
        const note = hzToMusicalNote(peak.hz);
        lastPeakHzText = setDataset("peakHz", lastPeakHzText, peak.hz.toFixed(1));
        lastPeakNoteText = setDataset("peakNote", lastPeakNoteText, note?.name ?? "");
      } else {
        lastPeakHzText = setDataset("peakHz", lastPeakHzText, "");
        lastPeakNoteText = setDataset("peakNote", lastPeakNoteText, "");
      }

      const secPeak = isDual ? secondaryAnalyzer.peakFrequencyHz() : null;
      if (secPeak && secPeak.db > -60) {
        const note = hzToMusicalNote(secPeak.hz);
        lastSecPeakHzText = setDataset("secondaryPeakHz", lastSecPeakHzText, secPeak.hz.toFixed(1));
        lastSecPeakNoteText = setDataset("secondaryPeakNote", lastSecPeakNoteText, note?.name ?? "");
      } else {
        lastSecPeakHzText = setDataset("secondaryPeakHz", lastSecPeakHzText, "");
        lastSecPeakNoteText = setDataset("secondaryPeakNote", lastSecPeakNoteText, "");
      }

      const peakBand = primaryAnalyzer.peakThirdOctaveBand();
      lastPeakBandText = setDataset(
        "peakBandHz",
        lastPeakBandText,
        peakBand && peakBand.db > -60 ? String(peakBand.band.nominalHz) : "",
      );

      lastFrozenPeakText = setDataset(
        "frozenPeakHz",
        lastFrozenPeakText,
        frozenSnapshotRef.current ? frozenPeakHzRef.current : "",
      );

      const hover = hoverRef.current;
      const hoverChanged = hoverDirtyRef.current;
      hoverDirtyRef.current = false;
      updateCursorReadout(hover);

      const settled = primaryAnalyzer.isSettled() && (!isDual || secondaryAnalyzer.isSettled());
      const shouldRedraw = dirty || hoverChanged || !settled || !drawnSettled;
      if (shouldRedraw && ctx) {
        ctx.clearRect(0, 0, currentWidth, SPECTRUM_HEIGHT);
        drawGrid(ctx, currentWidth, SPECTRUM_HEIGHT, curExpanded);

        const dMode = displayModeRef.current;
        const secFill = curChannelMode === "ms" ? SIDE_FILL : RIGHT_FILL;
        const secStroke = curChannelMode === "ms" ? SIDE_STROKE : RIGHT_STROKE;
        const secLine = curChannelMode === "ms" ? SIDE_LINE : RIGHT_LINE;

        if (dMode === "third_oct") {
          if (!primaryAnalyzer.isAtFloor() || (isDual && !secondaryAnalyzer.isAtFloor())) {
            drawThirdOctaveBars(
              ctx,
              primaryAnalyzer.thirdOctSmoothedDb,
              primaryAnalyzer.thirdOctPeakHoldDb,
              isDual ? secondaryAnalyzer.thirdOctSmoothedDb : null,
              isDual ? secondaryAnalyzer.thirdOctPeakHoldDb : null,
              currentWidth,
              SPECTRUM_HEIGHT,
              secFill,
              secStroke,
            );
          }
        } else if (dMode === "fill") {
          if (isDual && !secondaryAnalyzer.isAtFloor()) {
            drawFilledCurve(ctx, secondaryAnalyzer.smoothedDb, SPECTRUM_HEIGHT, secFill, secStroke);
            drawPeakHoldCurve(ctx, secondaryAnalyzer.peakHoldDb, SPECTRUM_HEIGHT, PEAK_STROKE);
          }
          if (!primaryAnalyzer.isAtFloor()) {
            drawFilledCurve(ctx, primaryAnalyzer.smoothedDb, SPECTRUM_HEIGHT, PRIMARY_FILL, PRIMARY_STROKE);
            drawPeakHoldCurve(ctx, primaryAnalyzer.peakHoldDb, SPECTRUM_HEIGHT, PEAK_STROKE);
          }
        } else {
          if (isDual && !secondaryAnalyzer.isAtFloor()) {
            drawLineCurve(ctx, secondaryAnalyzer.smoothedDb, SPECTRUM_HEIGHT, secLine);
            drawPeakHoldCurve(ctx, secondaryAnalyzer.peakHoldDb, SPECTRUM_HEIGHT, PEAK_STROKE);
          }
          if (!primaryAnalyzer.isAtFloor()) {
            drawLineCurve(ctx, primaryAnalyzer.smoothedDb, SPECTRUM_HEIGHT, PRIMARY_LINE);
            drawPeakHoldCurve(ctx, primaryAnalyzer.peakHoldDb, SPECTRUM_HEIGHT, PEAK_STROKE);
          }
        }

        const snap = frozenSnapshotRef.current;
        if (snap) {
          const slopeDelta = currentSlope - snap.tiltDbPerOct;
          if (dMode === "third_oct") {
            drawFrozenThirdOctaveCaps(ctx, snap, currentWidth, SPECTRUM_HEIGHT, slopeDelta);
          } else {
            if (snap.secondaryDb) {
              drawFrozenCurve(ctx, snap.secondaryDb, currentWidth, SPECTRUM_HEIGHT, FROZEN_SECONDARY_STROKE, slopeDelta);
            }
            drawFrozenCurve(ctx, snap.primaryDb, currentWidth, SPECTRUM_HEIGHT, FROZEN_PRIMARY_STROKE, slopeDelta);
          }
        }

        if (hover !== null) {
          drawCrosshair(ctx, hover.x, hover.y, currentWidth, SPECTRUM_HEIGHT);
        }
        drawnSettled = settled;
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [controller]);

  const handleToggleFreeze = () => {
    if (frozen) {
      frozenSnapshotRef.current = null;
      frozenPeakHzRef.current = "";
      setFrozen(false);
    } else {
      const primary = primaryAnalyzerRef.current;
      const secondary = channelModeRef.current !== "lr_sum" ? secondaryAnalyzerRef.current : null;
      if (primary) {
        frozenSnapshotRef.current = captureSpectrumSnapshot(channelModeRef.current, primary, secondary);
        const peak = primary.peakFrequencyHz();
        frozenPeakHzRef.current = peak && peak.db > -60 ? peak.hz.toFixed(1) : "";
      }
      setFrozen(true);
    }
    configDirtyRef.current = true;
  };

  const handleScreenPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const w = expandedRef.current ? SPECTRUM_EXPANDED_WIDTH : SPECTRUM_COMPACT_WIDTH;
    const x = clamp(e.clientX - rect.left, 0, w);
    const y = clamp(e.clientY - rect.top, 0, SPECTRUM_HEIGHT);
    hoverRef.current = { x, y };
    hoverDirtyRef.current = true;

    const hz = normXToHz(x / w);
    const cursorYDb = normYToDb(y / SPECTRUM_HEIGHT);
    const primary = primaryAnalyzerRef.current;
    const secondary = secondaryAnalyzerRef.current;
    const dMode = displayModeRef.current;
    const cMode = channelModeRef.current;
    const levelOf = (a: SpectrumAnalyzer | null) => {
      if (!a) return SPECTRUM_FLOOR_DB;
      return dMode === "third_oct" ? a.thirdOctaveLevelDbAtHz(hz) : a.levelDbAtHz(hz);
    };

    let text: string;
    if (cMode === "lr_sum") {
      const specDb = levelOf(primary);
      const db = specDb > SPECTRUM_FLOOR_DB + 0.5 ? specDb : cursorYDb;
      text = formatCursorReadout(hz, db);
    } else {
      const [lblA, lblB] = cMode === "ms" ? ["M", "S"] : ["L", "R"];
      text = formatDualCursorReadout(hz, levelOf(primary), levelOf(secondary), lblA, lblB, cursorYDb);
    }
    if (readoutRef.current && readoutRef.current.textContent !== text) {
      readoutRef.current.textContent = text;
    }
  };

  const handleScreenPointerLeave = () => {
    hoverRef.current = null;
    hoverDirtyRef.current = true;
    if (readoutRef.current) readoutRef.current.textContent = "";
  };

  const showLegend = channelMode !== "lr_sum" || frozen;

  return (
    <div
      className={`daw-spectrum ${expanded ? "daw-spectrum--expanded" : ""}`}
      data-testid={`spectrum-editor-${pluginId}`}
      onPointerEnter={() => coordinator.setHovered(pluginId, true)}
      onPointerLeave={() => coordinator.setHovered(pluginId, false)}
      onPointerDownCapture={() => coordinator.markInteracted(pluginId)}
    >
      <div
        className="daw-spectrum__screen"
        style={{ width: canvasWidth, height: SPECTRUM_HEIGHT }}
        onPointerMove={handleScreenPointerMove}
        onPointerLeave={handleScreenPointerLeave}
      >
        <canvas
          ref={canvasRef}
          className="daw-spectrum__canvas"
          aria-label="Real-time frequency spectrum"
          data-display-mode={displayMode}
          data-channel-mode={channelMode}
          data-fft-size={fftSize}
          data-slope={slope}
          data-hold={hold ? "true" : "false"}
          data-frozen={frozen ? "true" : "false"}
          data-expanded={expanded ? "true" : "false"}
          data-testid={`spectrum-canvas-${pluginId}`}
        />
        <span
          ref={readoutRef}
          className="daw-spectrum__cursor"
          aria-hidden="true"
          data-testid={`spectrum-cursor-readout-${pluginId}`}
        />
        {showLegend && (
          <div className="daw-spectrum__legend" aria-hidden="true" data-testid={`spectrum-legend-${pluginId}`}>
            {channelMode === "lr_split" && (
              <>
                <span className="daw-spectrum__legend-item daw-spectrum__legend-item--primary">L</span>
                <span className="daw-spectrum__legend-item daw-spectrum__legend-item--right">R</span>
              </>
            )}
            {channelMode === "ms" && (
              <>
                <span className="daw-spectrum__legend-item daw-spectrum__legend-item--primary">M</span>
                <span className="daw-spectrum__legend-item daw-spectrum__legend-item--side">S</span>
              </>
            )}
            {frozen && (
              <span className="daw-spectrum__legend-item daw-spectrum__legend-item--frozen">A/B</span>
            )}
          </div>
        )}
      </div>

      <div className="daw-spectrum__controls">
        <div className="daw-spectrum__row">
          <span className="daw-spectrum__row-label">Mode</span>
          <SegmentedControl
            label="Display mode"
            size="sm"
            segments={modeSegments}
            value={displayMode}
            onChange={(v) => setDisplayMode(v as SpectrumDisplayMode)}
            testId={`spectrum-mode-${pluginId}`}
          />
        </div>
        <div className="daw-spectrum__row">
          <span className="daw-spectrum__row-label">Ch</span>
          <SegmentedControl
            label="Channel mode"
            size="sm"
            segments={channelSegments}
            value={channelMode}
            onChange={(v) => setChannelMode(v as SpectrumChannelMode)}
            testId={`spectrum-channels-${pluginId}`}
          />
        </div>
        <div className="daw-spectrum__row">
          <span className="daw-spectrum__row-label">Size</span>
          <SegmentedControl
            label="FFT size"
            size="sm"
            segments={sizeSegments}
            value={fftSize}
            onChange={(v) => setFftSize(v as SpectrumFftSize)}
            testId={`spectrum-size-${pluginId}`}
          />
        </div>
        <div className="daw-spectrum__row">
          <span className="daw-spectrum__row-label">Slope</span>
          <SegmentedControl
            label="Slope dB/oct"
            size="sm"
            segments={slopeSegments}
            value={slope}
            onChange={(v) => setSlope(v as SpectrumTiltDbPerOct)}
            testId={`spectrum-slope-${pluginId}`}
          />
        </div>
        <div className="daw-spectrum__actions">
          <Button
            size="sm"
            on={hold}
            onClick={() => setHold((prev) => !prev)}
            tip={hold ? "Release persistent peak hold" : "Hold maximum peaks"}
            testId={`spectrum-hold-${pluginId}`}
          >
            Hold
          </Button>
          <Button
            size="sm"
            on={frozen}
            tone="solo"
            onClick={handleToggleFreeze}
            tip={frozen ? "Clear frozen A/B reference" : "Freeze A/B reference curve"}
            testId={`spectrum-freeze-${pluginId}`}
          >
            Freeze
          </Button>
          <Button
            size="sm"
            on={expanded}
            onClick={() => setExpanded((prev) => !prev)}
            tip={expanded ? "Compact view" : "Expand mastering view"}
            testId={`spectrum-expand-${pluginId}`}
          >
            Expand
          </Button>
        </div>
      </div>
    </div>
  );
};
