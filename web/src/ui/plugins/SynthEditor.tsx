/**
 * Bespoke AAA Synth Editor (`daw://builtin/synth`, Vital / Plaits / Ableton Wavetable inspired).
 *
 * Modules:
 *  1. Oscillator: 4-mode Engine segmented switch (`ANALOG | FM | WAVE | STRINGS`) + 60 Hz live
 *     procedural waveform oscilloscope + Harmonics / Timbre / Morph rotary knobs.
 *  2. Filter + ADSR: Interactive draggable Filter response graph & interactive draggable ADSR
 *     envelope graph, paired with precision rotary knobs.
 *  3. Output: Spread & Level master strip.
 */

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ParamDescriptorDto, PluginDescriptorDto, PreviewTarget } from "../../contracts";
import type { DawController } from "../../state/dawStore";
import { createParamTaper } from "../tapers";
import { ALPHAS } from "../tokens";
import { defineGraph, tracePath } from "./graphSpec";
import { KnobControl } from "./KnobControl";
import { PluginGraph } from "./PluginGraph";

const ENGINE_LABELS = ["Analog", "FM", "Wave", "Strings"] as const;

// ─── Interactive Filter Graph (148 x 72 px) ──────────────────────────────────

const FLT_W = 148;
const FLT_H = 66;
const FLT_MIN_HZ = 40;
const FLT_MAX_HZ = 18_000;
const FLT_LOG_SPAN = Math.log10(FLT_MAX_HZ / FLT_MIN_HZ);

const fltHzToX = (hz: number) =>
  (Math.log10(Math.min(FLT_MAX_HZ, Math.max(FLT_MIN_HZ, hz)) / FLT_MIN_HZ) / FLT_LOG_SPAN) * FLT_W;
const fltXToHz = (x: number) => FLT_MIN_HZ * 10 ** ((x / FLT_W) * FLT_LOG_SPAN);
const fltResToY = (resPct: number) => FLT_H - 12 - (Math.min(100, Math.max(0, resPct)) / 100) * (FLT_H - 22);
const fltYToRes = (y: number) => ((FLT_H - 12 - y) / (FLT_H - 22)) * 100;

/** Approximate 2-pole resonant lowpass dB magnitude at `hz` for clean visual feedback. */
function lp2MagnitudeDb(hz: number, cutoffHz: number, resPct: number): number {
  const r = hz / Math.max(20, cutoffHz);
  const q = 0.707 + (Math.min(100, Math.max(0, resPct)) / 100) * 6.5;
  const r2 = r * r;
  const mag = 1 / Math.hypot(1 - r2, r / q);
  return 20 * Math.log10(Math.max(1e-4, mag));
}

const fltDbToY = (db: number) => {
  const clamped = Math.min(16, Math.max(-28, db));
  return 10 + ((16 - clamped) / 44) * (FLT_H - 14);
};

const SYNTH_FILTER_GRAPH = defineGraph({
  keys: ["cutoff_hz", "resonance_pct", "filter_env_pct"],
  width: FLT_W,
  height: FLT_H,
  scene: (
    <>
      {[100, 1000, 10000].map((hz) => (
        <path key={hz} className="daw-graph__grid" d={`M${fltHzToX(hz)} 0V${FLT_H}`} />
      ))}
      <path className="daw-graph__axis" d={`M0 ${fltDbToY(0)}H${FLT_W}`} />
      <path className="daw-graph__fill" data-part="fill" />
      <path className="daw-graph__curve daw-graph__curve--faint" data-part="env-curve" />
      <path className="daw-graph__curve-glow" data-part="curve-glow" />
      <path className="daw-graph__curve" data-part="curve" />
      <text className="daw-graph__label" x={4} y={11}>
        LPF
      </text>
      <text className="daw-graph__value" data-part="hud" x={FLT_W - 4} y={11} textAnchor="end" />
    </>
  ),
  nodes: [
    {
      id: "filter",
      badge: "F",
      tip: "Cutoff & Resonance",
      x: { key: "cutoff_hz", toPx: (v) => fltHzToX(v.cutoff_hz), toValue: fltXToHz },
      y: { key: "resonance_pct", toPx: (v) => fltResToY(v.resonance_pct), toValue: fltYToRes },
    },
  ],
  draw(canvas, v) {
    const curve = tracePath(0, FLT_W, (x) => fltDbToY(lp2MagnitudeDb(fltXToHz(x), v.cutoff_hz, v.resonance_pct)));
    canvas.path("curve", curve);
    canvas.path("curve-glow", curve);
    canvas.path("fill", `${curve}V${FLT_H}H0Z`);

    // Dotted envelope modulation preview showing where filter envelope sweeps cutoff.
    if (Math.abs(v.filter_env_pct) > 1) {
      const octaves = (v.filter_env_pct / 100) * 4;
      const modCutoff = Math.min(FLT_MAX_HZ, Math.max(FLT_MIN_HZ, v.cutoff_hz * 2 ** octaves));
      const envCurve = tracePath(0, FLT_W, (x) => fltDbToY(lp2MagnitudeDb(fltXToHz(x), modCutoff, v.resonance_pct)));
      canvas.path("env-curve", envCurve);
    } else {
      canvas.path("env-curve", "");
    }

    canvas.move("filter", fltHzToX(v.cutoff_hz), fltResToY(v.resonance_pct));
    const hzTxt = v.cutoff_hz >= 1000 ? `${(v.cutoff_hz / 1000).toFixed(1)}k` : `${Math.round(v.cutoff_hz)}`;
    canvas.text("hud", `${hzTxt} Hz`);
  },
});

// ─── Interactive ADSR Envelope Graph (148 x 72 px) ───────────────────────────

const ENV_W = 148;
const ENV_H = 66;
const ENV_PAD = 9;
const ENV_TOP = 21;
const ENV_BOT = ENV_H - 8;
const SEG_W = (ENV_W - 2 * ENV_PAD) / 4; // A, D, S-hold, R visual budget

const ATK_TAPER = createParamTaper({ param_id: 0, key: "", name: "", unit: "ms", min: 1, max: 5000, default: 5, step: null });
const DEC_TAPER = createParamTaper({ param_id: 0, key: "", name: "", unit: "ms", min: 5, max: 5000, default: 300, step: null });
const REL_TAPER = createParamTaper({ param_id: 0, key: "", name: "", unit: "ms", min: 5, max: 5000, default: 250, step: null });

const atkX = (ms: number) => ENV_PAD + ATK_TAPER.valueToU(ms) * SEG_W;
const decX = (atkMs: number, decMs: number) => atkX(atkMs) + DEC_TAPER.valueToU(decMs) * SEG_W;
const susY = (pct: number) => ENV_BOT - (Math.min(100, Math.max(0, pct)) / 100) * (ENV_BOT - ENV_TOP);
const relX = (atkMs: number, decMs: number, relMs: number) =>
  decX(atkMs, decMs) + SEG_W * 0.85 + REL_TAPER.valueToU(relMs) * SEG_W;

const SYNTH_ENV_GRAPH = defineGraph({
  keys: ["attack_ms", "decay_ms", "sustain_pct", "release_ms"],
  width: ENV_W,
  height: ENV_H,
  scene: (
    <>
      <path className="daw-graph__grid" d={`M0 ${(ENV_TOP + ENV_BOT) / 2}H${ENV_W}`} />
      <path className="daw-graph__axis" d={`M0 ${ENV_BOT}H${ENV_W}`} />
      <path className="daw-graph__fill" data-part="fill" />
      <path className="daw-graph__curve-glow" data-part="curve-glow" />
      <path className="daw-graph__curve" data-part="curve" />
      <text className="daw-graph__label" x={4} y={11}>
        ADSR
      </text>
      <text className="daw-graph__value" data-part="hud" x={ENV_W - 4} y={11} textAnchor="end" />
    </>
  ),
  nodes: [
    {
      id: "atk",
      badge: "A",
      tip: "Attack",
      x: {
        key: "attack_ms",
        toPx: (v) => atkX(v.attack_ms),
        toValue: (px) => ATK_TAPER.uToValue((px - ENV_PAD) / SEG_W),
      },
    },
    {
      id: "dec",
      badge: "D",
      tip: "Decay & Sustain",
      x: {
        key: "decay_ms",
        toPx: (v) => decX(v.attack_ms, v.decay_ms),
        toValue: (px, v) => DEC_TAPER.uToValue((px - atkX(v.attack_ms)) / SEG_W),
      },
      y: {
        key: "sustain_pct",
        toPx: (v) => susY(v.sustain_pct),
        toValue: (py) => ((ENV_BOT - py) / (ENV_BOT - ENV_TOP)) * 100,
      },
    },
    {
      id: "rel",
      badge: "R",
      tip: "Release",
      x: {
        key: "release_ms",
        toPx: (v) => relX(v.attack_ms, v.decay_ms, v.release_ms),
        toValue: (px, v) => REL_TAPER.uToValue((px - (decX(v.attack_ms, v.decay_ms) + SEG_W * 0.85)) / SEG_W),
      },
    },
  ],
  draw(canvas, v) {
    const x0 = ENV_PAD;
    const xa = atkX(v.attack_ms);
    const xd = decX(v.attack_ms, v.decay_ms);
    const ys = susY(v.sustain_pct);
    const xs = xd + SEG_W * 0.85;
    const xr = relX(v.attack_ms, v.decay_ms, v.release_ms);

    const curve = `M${x0.toFixed(1)} ${ENV_BOT}L${xa.toFixed(1)} ${ENV_TOP}L${xd.toFixed(1)} ${ys.toFixed(1)}L${xs.toFixed(1)} ${ys.toFixed(1)}L${xr.toFixed(1)} ${ENV_BOT}`;
    canvas.path("curve", curve);
    canvas.path("curve-glow", curve);
    canvas.path("fill", `${curve}Z`);
    canvas.move("atk", xa, ENV_TOP);
    canvas.move("dec", xd, ys);
    canvas.move("rel", xr, ENV_BOT);
    canvas.text("hud", `${Math.round(v.sustain_pct)}%`);
  },
});

// ─── Procedural 60 Hz Live Oscillator Waveform Scope (184 x 72 px) ───────────

const WAVE_W = 184;
const WAVE_H = 66;
const WAVE_MID = 39;
const WAVE_AMP = 18;

function synthWaveSample(phase: number, engine: number, harm: number, timbre: number, morph: number): number {
  const p = phase - Math.floor(phase);
  const w = p * Math.PI * 2;
  const eng = Math.round(engine);
  if (eng === 0) {
    // Analog: saw-to-pulse morph with detuned sub-oscillator harmonics & brightness fold
    const saw = 2 * p - 1;
    const pw = 0.12 + 0.76 * morph;
    const pulse = p < pw ? 1 : -1;
    const base = saw * (1 - timbre) + pulse * timbre;
    const sub = Math.sin(w * (1 + Math.round(harm * 2))) * (0.25 + 0.4 * harm);
    return Math.tanh((base + sub) * (1 + timbre * 0.9)) * 0.92;
  }
  if (eng === 1) {
    // FM: carrier modulated by harmonic ratio modulator
    const ratio = 1 + Math.round(harm * 6);
    const index = 0.2 + timbre * 5.2;
    const mod = Math.sin(w * ratio + morph * Math.PI);
    return Math.sin(w + index * mod) * 0.95;
  }
  if (eng === 2) {
    // Waveshaper: multi-fold sine + asymmetric bias
    const drive = 1 + timbre * 5.5;
    const raw = (Math.sin(w) + harm * 0.5 * Math.sin(w * 2)) * drive + (morph - 0.5) * 1.2;
    return Math.sin(raw * Math.PI * 0.5) * 0.92;
  }
  // Strings: harmonic series comb with brightness tilt
  let acc = 0;
  const partials = 2 + Math.round(timbre * 7);
  for (let k = 1; k <= partials; k += 1) {
    const detune = 1 + (harm - 0.5) * 0.06 * k;
    acc += (Math.sin(w * k * detune + morph * k * 0.5) / Math.pow(k, 1.15 - timbre * 0.5));
  }
  return Math.tanh(acc * 0.9) * 0.92;
}

const SynthWaveScope: React.FC<{
  controller: DawController;
  pluginId: string;
  descriptor: PluginDescriptorDto;
  values: Record<string, number>;
}> = ({ controller, pluginId, descriptor, values }) => {
  const glowRef = useRef<SVGPathElement | null>(null);
  const curveRef = useRef<SVGPathElement | null>(null);
  const fillRef = useRef<SVGPathElement | null>(null);
  const badgeRef = useRef<SVGTextElement | null>(null);
  const liveRef = useRef({
    engine: values.engine ?? 0,
    harmonics_pct: values.harmonics_pct ?? 50,
    timbre_pct: values.timbre_pct ?? 50,
    morph_pct: values.morph_pct ?? 50,
  });

  const redraw = () => {
    const { engine, harmonics_pct, timbre_pct, morph_pct } = liveRef.current;
    const harm = harmonics_pct / 100;
    const timbre = timbre_pct / 100;
    const morph = morph_pct / 100;
    const cycles = 2;
    const d = tracePath(0, WAVE_W, (x) => {
      const ph = (x / WAVE_W) * cycles;
      return WAVE_MID - synthWaveSample(ph, engine, harm, timbre, morph) * WAVE_AMP;
    });
    curveRef.current?.setAttribute("d", d);
    glowRef.current?.setAttribute("d", d);
    fillRef.current?.setAttribute("d", `${d}V${WAVE_MID}H0Z`);
    const engIdx = Math.min(3, Math.max(0, Math.round(engine)));
    if (badgeRef.current) badgeRef.current.textContent = ENGINE_LABELS[engIdx].toUpperCase();
  };

  useLayoutEffect(() => {
    liveRef.current = {
      engine: values.engine ?? 0,
      harmonics_pct: values.harmonics_pct ?? 50,
      timbre_pct: values.timbre_pct ?? 50,
      morph_pct: values.morph_pct ?? 50,
    };
    redraw();
  }, [values.engine, values.harmonics_pct, values.timbre_pct, values.morph_pct]);

  useEffect(() => {
    const keys = ["engine", "harmonics_pct", "timbre_pct", "morph_pct"] as const;
    const unsubs = keys.flatMap((key) => {
      const p = descriptor.params.find((d) => d.key === key);
      if (!p) return [];
      const target: PreviewTarget = { kind: "plugin_param", pluginId, paramId: p.param_id };
      return [
        controller.subscribePreviewTarget(target, (v) => {
          liveRef.current[key] = v;
          redraw();
        }),
      ];
    });
    return () => unsubs.forEach((off) => off());
  }, [controller, pluginId, descriptor]);

  return (
    <svg className="daw-graph" width={WAVE_W} height={WAVE_H} aria-hidden="true" data-testid={`synth-wave-${pluginId}`}>
      <defs>
        <linearGradient id={`synth-wave-grad-${pluginId}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="currentColor" stopOpacity={ALPHAS.tint} />
          <stop offset="100%" stopColor="currentColor" stopOpacity={ALPHAS.hairline} />
        </linearGradient>
      </defs>
      <path className="daw-graph__grid" d={`M${WAVE_W / 2} 0V${WAVE_H}M0 ${WAVE_MID}H${WAVE_W}`} />
      <path
        ref={fillRef}
        className="daw-graph__fill daw-graph__fill--grad"
        fill={`url(#synth-wave-grad-${pluginId})`}
      />
      <path ref={glowRef} className="daw-graph__curve-glow" />
      <path ref={curveRef} className="daw-graph__curve" />
      <text ref={badgeRef} className="daw-graph__value" x={6} y={12} />
    </svg>
  );
};

// ─── Main Synth Editor Component ─────────────────────────────────────────────

export interface SynthEditorProps {
  controller: DawController;
  pluginId: string;
  descriptor: PluginDescriptorDto;
  valueOf: (param: ParamDescriptorDto) => number;
  isEditor: boolean;
  autoAccent: string | null;
}

export const SynthEditor: React.FC<SynthEditorProps> = ({
  controller,
  pluginId,
  descriptor,
  valueOf,
  isEditor,
  autoAccent,
}) => {
  const byKey = useMemo(
    () => new Map(descriptor.params.map((p) => [p.key, p])),
    [descriptor.params],
  );
  const values = useMemo(
    () => Object.fromEntries(descriptor.params.map((p) => [p.key, valueOf(p)])),
    [descriptor.params, valueOf],
  );

  const engineParam = byKey.get("engine")!;
  const [liveEngine, setLiveEngine] = useState(() => Math.round(values.engine ?? 0));
  useEffect(() => setLiveEngine(Math.round(values.engine ?? 0)), [values.engine]);
  useEffect(
    () =>
      controller.subscribePreviewTarget(
        { kind: "plugin_param", pluginId, paramId: engineParam.param_id },
        (v) => setLiveEngine(Math.round(v)),
      ),
    [controller, pluginId, engineParam.param_id],
  );

  const knob = (key: string, shortLabel: string, size: "sm" | "md" = "sm") => {
    const param = byKey.get(key);
    if (!param) return null;
    const auto =
      autoAccent && controller.isTargetAutomated({ kind: "plugin_param", pluginId, paramId: param.param_id })
        ? autoAccent
        : null;
    return (
      <KnobControl
        key={param.param_id}
        controller={controller}
        pluginId={pluginId}
        param={param}
        value={values[key]}
        disabled={!isEditor}
        shortLabel={shortLabel}
        size={size}
        automatedColor={auto}
      />
    );
  };

  return (
    <div className="daw-plugin__bay" data-testid={`synth-editor-${pluginId}`}>
      {/* Oscillator Module */}
      <div className="daw-plugin__section">
        <div className="daw-seg" role="radiogroup" aria-label="Synth Engine">
          {ENGINE_LABELS.map((label, idx) => (
            <button
              key={label}
              type="button"
              role="radio"
              aria-checked={liveEngine === idx}
              className={`daw-seg__btn ${liveEngine === idx ? "daw-seg__btn--active" : ""}`}
              disabled={!isEditor}
              data-testid={`synth-engine-${pluginId}-${idx}`}
              onClick={() => void controller.setPluginParam(pluginId, engineParam.param_id, idx)}
            >
              {label}
            </button>
          ))}
        </div>
        <SynthWaveScope controller={controller} pluginId={pluginId} descriptor={descriptor} values={values} />
        <div className="daw-plugin__knob-row">
          {knob("harmonics_pct", "Harm")}
          {knob("timbre_pct", "Timbre")}
          {knob("morph_pct", "Morph")}
        </div>
      </div>

      {/* Filter & Envelope Module */}
      <div className="daw-plugin__section">
        <div className="daw-synth__screens">
          <PluginGraph
            controller={controller}
            pluginId={pluginId}
            descriptor={descriptor}
            spec={SYNTH_FILTER_GRAPH}
            values={values}
            disabled={!isEditor}
          />
          <PluginGraph
            controller={controller}
            pluginId={pluginId}
            descriptor={descriptor}
            spec={SYNTH_ENV_GRAPH}
            values={values}
            disabled={!isEditor}
          />
        </div>
        <div className="daw-plugin__knob-row">
          {knob("cutoff_hz", "Cutoff")}
          {knob("resonance_pct", "Res")}
          {knob("filter_env_pct", "F.Env")}
          {knob("attack_ms", "Atk")}
          {knob("decay_ms", "Dec")}
          {knob("sustain_pct", "Sus")}
          {knob("release_ms", "Rel")}
        </div>
      </div>

      {/* Output Strip */}
      <div className="daw-plugin__section">
        <div className="daw-plugin__section-head">
          <span>Out</span>
        </div>
        {knob("spread_pct", "Spread", "md")}
        {knob("level_db", "Level", "md")}
      </div>
    </div>
  );
};
