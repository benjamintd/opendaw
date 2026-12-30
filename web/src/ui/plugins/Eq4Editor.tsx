/**
 * Bespoke `daw://builtin/eq4` editor with embedded real-time FFT spectrum overlay (PRD 0022 §3.1).
 *
 * The live spectrum renders into a Canvas 2D layer directly behind `EQ4_GRAPH` on the exact same
 * `20 Hz – 20 kHz` logarithmic axis via a 60 Hz `rAF` loop with zero React state updates per frame.
 */
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CANONICAL_SAMPLE_RATE_HZ } from "../../contracts";
import { SegmentedControl, type Segment } from "../controls/SegmentedControl";
import { ALPHAS, COLORS, hexWithAlpha } from "../tokens";
import { analysisTapCoordinator } from "./analysisTap";
import { KnobGrid, type EditorProps } from "./editorKit";
import { EQ4_GRAPH, EQ4_WIDTH, eq4XToHz } from "./eq4Graph";
import { GRAPH_HEIGHT, clamp } from "./graphSpec";
import { KnobControl } from "./KnobControl";
import { PluginGraph } from "./PluginGraph";
import {
  SPECTRUM_FLOOR_DB,
  SpectrumAnalyzer,
  dbToNormY,
  formatCursorReadout,
  hzToMusicalNote,
  normYToDb,
} from "./spectrumFft";

export type Eq4SpectrumMode = "post" | "pre" | "pre_post" | "off";

const FFT_SIZE = 4096;
/** Frames without a new audio quantum before decaying smoothly to the floor. */
const STALE_FRAMES_BEFORE_DECAY = 3;

const POST_FILL = hexWithAlpha(COLORS.role.select, ALPHAS.alpha22);
const POST_STROKE = hexWithAlpha(COLORS.role.select, ALPHAS.alpha64);
const PEAK_STROKE = hexWithAlpha(COLORS.text.primary, ALPHAS.alpha38);
const PRE_SOLO_FILL = hexWithAlpha(COLORS.text.secondary, ALPHAS.alpha22);
const PRE_SOLO_STROKE = hexWithAlpha(COLORS.text.secondary, ALPHAS.alpha64);
const PRE_UNDER_FILL = hexWithAlpha(COLORS.text.secondary, ALPHAS.alpha10);
const PRE_UNDER_STROKE = hexWithAlpha(COLORS.text.secondary, ALPHAS.alpha38);
const CROSSHAIR_STROKE = hexWithAlpha(COLORS.text.primary, ALPHAS.alpha18);

function drawFilledSpectrum(
  ctx: CanvasRenderingContext2D,
  valuesDb: Float32Array,
  fillStyle: string,
  strokeStyle: string,
): void {
  const n = valuesDb.length;
  ctx.beginPath();
  ctx.moveTo(0, GRAPH_HEIGHT);
  for (let x = 0; x < n; x++) {
    ctx.lineTo(x, dbToNormY(valuesDb[x]) * GRAPH_HEIGHT);
  }
  ctx.lineTo(n - 1, GRAPH_HEIGHT);
  ctx.closePath();
  ctx.fillStyle = fillStyle;
  ctx.fill();

  ctx.beginPath();
  for (let x = 0; x < n; x++) {
    const y = dbToNormY(valuesDb[x]) * GRAPH_HEIGHT;
    if (x === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = 1.25;
  ctx.stroke();
}

function drawPeakHoldTrace(ctx: CanvasRenderingContext2D, peakDb: Float32Array, strokeStyle: string): void {
  const n = peakDb.length;
  ctx.beginPath();
  let penDown = false;
  for (let x = 0; x < n; x++) {
    const db = peakDb[x];
    if (db <= SPECTRUM_FLOOR_DB + 0.25) {
      penDown = false;
      continue;
    }
    const y = dbToNormY(db) * GRAPH_HEIGHT;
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

function drawCrosshair(ctx: CanvasRenderingContext2D, x: number): void {
  const px = Math.round(x) + 0.5;
  ctx.beginPath();
  ctx.moveTo(px, 0);
  ctx.lineTo(px, GRAPH_HEIGHT);
  ctx.strokeStyle = CROSSHAIR_STROKE;
  ctx.lineWidth = 1;
  ctx.stroke();
}

/** `daw://builtin/eq4` */
export const Eq4Editor: React.FC<EditorProps> = ({
  controller,
  pluginId,
  descriptor,
  valueOf,
  isEditor,
  autoAccent,
  renderSwitch,
}) => {
  const [mode, setMode] = useState<Eq4SpectrumMode>("post");
  const modeRef = useRef<Eq4SpectrumMode>(mode);
  useLayoutEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const readoutRef = useRef<HTMLSpanElement | null>(null);
  const primaryAnalyzerRef = useRef<SpectrumAnalyzer | null>(null);
  const hoverRef = useRef<{ x: number; y: number } | null>(null);
  const hoverDirtyRef = useRef(false);
  const isTappedRef = useRef(false);

  const coordinator = useMemo(() => analysisTapCoordinator(controller), [controller]);
  const segments = useMemo<readonly Segment<Eq4SpectrumMode>[]>(
    () => [
      { value: "post", label: "Post", tip: "Post-EQ spectrum", testId: `eq4-mode-${pluginId}-post` },
      { value: "pre", label: "Pre", tip: "Pre-EQ spectrum", testId: `eq4-mode-${pluginId}-pre` },
      {
        value: "pre_post",
        label: "Pre+Post",
        tip: "Pre-EQ (dimmed) and Post-EQ spectrum",
        testId: `eq4-mode-${pluginId}-pre-post`,
      },
      { value: "off", label: "Off", tip: "Hide spectrum analyzer", testId: `eq4-mode-${pluginId}-off` },
    ],
    [pluginId],
  );

  // Register this EQ4 card with the shared tap coordinator and clear on unmount.
  useEffect(() => {
    const active = mode !== "off";
    const capturePre = mode === "pre" || mode === "pre_post";
    coordinator.setCard(pluginId, active, capturePre);
  }, [coordinator, pluginId, mode]);

  useEffect(
    () => () => {
      coordinator.removeCard(pluginId);
    },
    [coordinator, pluginId],
  );

  useEffect(
    () =>
      coordinator.subscribe((activePluginId) => {
        isTappedRef.current = activePluginId === pluginId;
      }),
    [coordinator, pluginId],
  );

  // 60 Hz Canvas 2D FFT render loop: zero React state updates and zero per-frame allocations.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = typeof window !== "undefined" ? Math.min(2, window.devicePixelRatio || 1) : 1;
    canvas.width = Math.round(EQ4_WIDTH * dpr);
    canvas.height = Math.round(GRAPH_HEIGHT * dpr);

    const ctx = canvas.getContext("2d");
    if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const sampleBuf = new Float32Array(FFT_SIZE);
    let currentRate = controller.audio.getSpectrumTapReader()?.sampleRateHz || CANONICAL_SAMPLE_RATE_HZ;
    let postAnalyzer = new SpectrumAnalyzer({
      fftSize: FFT_SIZE,
      sampleRateHz: currentRate,
      columns: EQ4_WIDTH,
      tiltDbPerOct: 3,
    });
    let preAnalyzer = new SpectrumAnalyzer({
      fftSize: FFT_SIZE,
      sampleRateHz: currentRate,
      columns: EQ4_WIDTH,
      tiltDbPerOct: 3,
    });

    let rafId = 0;
    let lastTimeMs = 0;
    let lastWritePos = -1;
    let lastEpoch = -1;
    let staleFrames = 0;
    let lastMode: Eq4SpectrumMode = modeRef.current;
    let drawnCleared = false;
    let lastPeakHzText = "";
    let lastPeakNoteText = "";

    const setReadout = (text: string) => {
      const el = readoutRef.current;
      if (el && el.textContent !== text) el.textContent = text;
    };

    const setPeakDataset = (hzText: string, noteText: string) => {
      if (hzText !== lastPeakHzText) {
        lastPeakHzText = hzText;
        if (hzText) canvas.dataset.peakHz = hzText;
        else delete canvas.dataset.peakHz;
      }
      if (noteText !== lastPeakNoteText) {
        lastPeakNoteText = noteText;
        if (noteText) canvas.dataset.peakNote = noteText;
        else delete canvas.dataset.peakNote;
      }
    };

    const tick = (nowMs: number) => {
      const dtSec = lastTimeMs > 0 ? Math.min(0.1, Math.max(0.001, (nowMs - lastTimeMs) / 1_000)) : 1 / 60;
      lastTimeMs = nowMs;

      const curMode = modeRef.current;
      let dirty = curMode !== lastMode;
      if (dirty) {
        lastMode = curMode;
        if (curMode === "off") {
          postAnalyzer.reset();
          preAnalyzer.reset();
          drawnCleared = false;
        }
      }

      const reader = controller.audio.getSpectrumTapReader();
      if (reader && reader.sampleRateHz > 0 && reader.sampleRateHz !== currentRate) {
        currentRate = reader.sampleRateHz;
        postAnalyzer = new SpectrumAnalyzer({
          fftSize: FFT_SIZE,
          sampleRateHz: currentRate,
          columns: EQ4_WIDTH,
          tiltDbPerOct: 3,
        });
        preAnalyzer = new SpectrumAnalyzer({
          fftSize: FFT_SIZE,
          sampleRateHz: currentRate,
          columns: EQ4_WIDTH,
          tiltDbPerOct: 3,
        });
        dirty = true;
      }

      if (curMode !== "off") {
        const tapped = isTappedRef.current && reader !== null;
        if (tapped && reader) {
          const epoch = reader.epoch();
          if (epoch !== lastEpoch) {
            lastEpoch = epoch;
            lastWritePos = -1;
            staleFrames = 0;
            postAnalyzer.reset();
            preAnalyzer.reset();
            dirty = true;
          }
          const wp = reader.writePos();
          if (wp !== lastWritePos) {
            lastWritePos = wp;
            staleFrames = 0;
            if (curMode === "post" || curMode === "pre_post") {
              const valid = reader.readMono("post", sampleBuf);
              if (valid > 0) dirty = postAnalyzer.pushSamples(sampleBuf, dtSec) || dirty;
              else dirty = postAnalyzer.decay(dtSec) || dirty;
            } else {
              dirty = postAnalyzer.decay(dtSec) || dirty;
            }
            if ((curMode === "pre" || curMode === "pre_post") && reader.hasPre()) {
              const valid = reader.readMono("pre", sampleBuf);
              if (valid > 0) dirty = preAnalyzer.pushSamples(sampleBuf, dtSec) || dirty;
              else dirty = preAnalyzer.decay(dtSec) || dirty;
            } else {
              dirty = preAnalyzer.decay(dtSec) || dirty;
            }
          } else {
            staleFrames += 1;
            if (staleFrames >= STALE_FRAMES_BEFORE_DECAY) {
              dirty = postAnalyzer.decay(dtSec) || dirty;
              dirty = preAnalyzer.decay(dtSec) || dirty;
            }
          }
        } else {
          dirty = postAnalyzer.decay(dtSec) || dirty;
          dirty = preAnalyzer.decay(dtSec) || dirty;
        }
      }

      const hover = hoverRef.current;
      const hoverChanged = hoverDirtyRef.current;
      hoverDirtyRef.current = false;

      const primary = curMode === "pre" ? preAnalyzer : postAnalyzer;
      primaryAnalyzerRef.current = primary;
      const peak = curMode === "off" ? null : primary.peakFrequencyHz();
      if (peak && peak.db > -60) {
        const note = hzToMusicalNote(peak.hz);
        setPeakDataset(peak.hz.toFixed(1), note?.name ?? "");
      } else {
        setPeakDataset("", "");
      }

      if (hover !== null) {
        const hz = eq4XToHz(hover.x);
        const specDb = curMode !== "off" ? primary.levelDbAtHz(hz) : SPECTRUM_FLOOR_DB;
        const db = specDb > SPECTRUM_FLOOR_DB + 0.5 ? specDb : normYToDb(hover.y / GRAPH_HEIGHT);
        setReadout(formatCursorReadout(hz, db));
      } else {
        setReadout("");
      }

      const bothAtFloor = postAnalyzer.isAtFloor() && preAnalyzer.isAtFloor();
      const shouldRedraw = dirty || hoverChanged || !bothAtFloor || !drawnCleared;
      if (shouldRedraw && ctx) {
        ctx.clearRect(0, 0, EQ4_WIDTH, GRAPH_HEIGHT);
        if (curMode === "pre") {
          if (!preAnalyzer.isAtFloor()) {
            drawFilledSpectrum(ctx, preAnalyzer.smoothedDb, PRE_SOLO_FILL, PRE_SOLO_STROKE);
            drawPeakHoldTrace(ctx, preAnalyzer.peakHoldDb, PEAK_STROKE);
          }
        } else if (curMode === "post") {
          if (!postAnalyzer.isAtFloor()) {
            drawFilledSpectrum(ctx, postAnalyzer.smoothedDb, POST_FILL, POST_STROKE);
            drawPeakHoldTrace(ctx, postAnalyzer.peakHoldDb, PEAK_STROKE);
          }
        } else if (curMode === "pre_post") {
          if (!preAnalyzer.isAtFloor()) {
            drawFilledSpectrum(ctx, preAnalyzer.smoothedDb, PRE_UNDER_FILL, PRE_UNDER_STROKE);
          }
          if (!postAnalyzer.isAtFloor()) {
            drawFilledSpectrum(ctx, postAnalyzer.smoothedDb, POST_FILL, POST_STROKE);
            drawPeakHoldTrace(ctx, postAnalyzer.peakHoldDb, PEAK_STROKE);
          }
        }
        if (hover !== null) drawCrosshair(ctx, hover.x);
        drawnCleared = bothAtFloor && hover === null;
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [controller]);

  const byKey = useMemo(() => new Map(descriptor.params.map((p) => [p.key, p])), [descriptor.params]);
  const graphValues = Object.fromEntries(descriptor.params.map((p) => [p.key, valueOf(p)]));

  const knob = (key: string, shortLabel: string, inlineToggle?: React.ReactNode) => {
    const param = byKey.get(key);
    if (!param) return null;
    const automatedColor =
      autoAccent && controller.isTargetAutomated({ kind: "plugin_param", pluginId, paramId: param.param_id })
        ? autoAccent
        : null;
    return (
      <KnobControl
        key={param.param_id}
        controller={controller}
        pluginId={pluginId}
        param={param}
        value={valueOf(param)}
        disabled={!isEditor}
        shortLabel={shortLabel}
        automatedColor={automatedColor}
        inlineToggle={inlineToggle}
      />
    );
  };

  const hpfToggle = byKey.get("hpf_enabled");

  const handleGraphPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = clamp(e.clientX - rect.left, 0, EQ4_WIDTH);
    const y = clamp(e.clientY - rect.top, 0, GRAPH_HEIGHT);
    hoverRef.current = { x, y };
    hoverDirtyRef.current = true;
    const hz = eq4XToHz(x);
    const primary = primaryAnalyzerRef.current;
    const specDb = modeRef.current !== "off" && primary ? primary.levelDbAtHz(hz) : SPECTRUM_FLOOR_DB;
    const db = specDb > SPECTRUM_FLOOR_DB + 0.5 ? specDb : normYToDb(y / GRAPH_HEIGHT);
    const text = formatCursorReadout(hz, db);
    if (readoutRef.current && readoutRef.current.textContent !== text) {
      readoutRef.current.textContent = text;
    }
  };

  const handleGraphPointerLeave = () => {
    hoverRef.current = null;
    hoverDirtyRef.current = true;
    if (readoutRef.current) readoutRef.current.textContent = "";
  };

  return (
    <div
      className="daw-eq4"
      data-testid={`eq4-editor-${pluginId}`}
      onPointerEnter={() => coordinator.setHovered(pluginId, true)}
      onPointerLeave={() => coordinator.setHovered(pluginId, false)}
      onPointerDownCapture={() => coordinator.markInteracted(pluginId)}
    >
      <div
        className="daw-eq4__screen"
        style={{ width: EQ4_WIDTH, height: GRAPH_HEIGHT }}
        onPointerMove={handleGraphPointerMove}
        onPointerLeave={handleGraphPointerLeave}
      >
        <canvas
          ref={canvasRef}
          className="daw-eq4__spectrum-canvas"
          aria-hidden="true"
          data-mode={mode}
          data-testid={`eq4-spectrum-${pluginId}`}
        />
        <PluginGraph
          controller={controller}
          pluginId={pluginId}
          descriptor={descriptor}
          spec={EQ4_GRAPH}
          values={graphValues}
          disabled={!isEditor}
        />
        <span
          ref={readoutRef}
          className="daw-eq4__cursor"
          aria-hidden="true"
          data-testid={`eq4-cursor-readout-${pluginId}`}
        />
      </div>
      <div className="daw-effect__column">
        <div className="daw-eq4__header">
          <SegmentedControl
            label="Spectrum analyzer"
            size="sm"
            segments={segments}
            value={mode}
            onChange={(v) => setMode(v as Eq4SpectrumMode)}
            testId={`eq4-spectrum-mode-${pluginId}`}
          />
        </div>
        <KnobGrid columns={4}>
          {knob("hpf_hz", "Low cut", hpfToggle && renderSwitch?.(hpfToggle))}
          {knob("low_freq_hz", "Low freq")}
          {knob("mid_freq_hz", "Mid freq")}
          {knob("high_freq_hz", "High freq")}
          {knob("mid_q", "Mid Q")}
          {knob("low_gain_db", "Low gain")}
          {knob("mid_gain_db", "Mid gain")}
          {knob("high_gain_db", "High gain")}
        </KnobGrid>
      </div>
    </div>
  );
};
