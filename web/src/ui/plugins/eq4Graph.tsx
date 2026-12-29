import { createParamTaper } from "../tapers";
import { ALPHAS } from "../tokens";
import { biquadDb, cascadeDb, eq4Stages, highShelf, highpass, lowShelf, peaking } from "./dsp";
import { GRAPH_HEIGHT as H, defineGraph, tracePath, type GraphAxis } from "./graphSpec";

const W = 304;
const MIN_HZ = 20;
const DECADES = 3;
const MAX_DB = 24;
const HPF_Y = 150;
const Q_DRAG_PX = 120;
const Q_TAPER = createParamTaper({ param_id: 0, key: "", name: "", unit: "linear", min: 0.3, max: 10, default: 1, step: null });

const hzToX = (hz: number) => (Math.log10(hz / MIN_HZ) / DECADES) * W;
const xToHz = (x: number) => MIN_HZ * 10 ** ((x / W) * DECADES);
const dbToY = (db: number) => (H / 2) * (1 - db / MAX_DB);
const yToDb = (y: number) => MAX_DB * (1 - y / (H / 2));

const freqAxis = <K extends string>(key: K): GraphAxis<K> => ({ key, toPx: (v) => hzToX(v[key]), toValue: xToHz });
const gainAxis = <K extends string>(key: K): GraphAxis<K> => ({ key, toPx: (v) => dbToY(v[key]), toValue: yToDb });

const LABELS = [
  [50, "50"],
  [100, "100"],
  [500, "500"],
  [1000, "1k"],
  [5000, "5k"],
  [10000, "10k"],
] as const;

export const EQ4_GRAPH = defineGraph({
  keys: [
    "hpf_enabled",
    "hpf_hz",
    "low_freq_hz",
    "low_gain_db",
    "mid_freq_hz",
    "mid_gain_db",
    "mid_q",
    "high_freq_hz",
    "high_gain_db",
  ],
  width: W,
  scene: (
    <>
      <defs>
        <linearGradient id="eq4-fill-grad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="currentColor" stopOpacity={ALPHAS.tint} />
          <stop offset="50%" stopColor="currentColor" stopOpacity={ALPHAS.hairline} />
          <stop offset="100%" stopColor="currentColor" stopOpacity={ALPHAS.tint} />
        </linearGradient>
      </defs>
      {[50, 100, 200, 500, 1000, 2000, 5000, 10000].map((hz) => (
        <path key={hz} className="daw-graph__grid" d={`M${hzToX(hz)} 0V${H}`} />
      ))}
      {[-18, -12, -6, 6, 12, 18].map((db) => (
        <path key={db} className="daw-graph__grid" d={`M0 ${dbToY(db)}H${W}`} />
      ))}
      <path className="daw-graph__axis" d={`M0 ${dbToY(0)}H${W}`} />
      {LABELS.map(([hz, text]) => (
        <text key={hz} className="daw-graph__label" x={hzToX(hz) + 3} y={H - 4}>
          {text}
        </text>
      ))}
      {[12, 0, -12].map((db) => (
        <text key={db} className="daw-graph__label" x={4} y={dbToY(db) - 3}>
          {db > 0 ? `+${db}` : db}
        </text>
      ))}
      {/* FabFilter Pro-Q 4 inspired per-band color-coded translucent lobes */}
      <path className="daw-graph__band-lobe daw-graph__band-lobe--hpf" data-part="lobe-hpf" />
      <path className="daw-graph__band-lobe daw-graph__band-lobe--low" data-part="lobe-low" />
      <path className="daw-graph__band-lobe daw-graph__band-lobe--mid" data-part="lobe-mid" />
      <path className="daw-graph__band-lobe daw-graph__band-lobe--high" data-part="lobe-high" />
      <path className="daw-graph__fill daw-graph__fill--grad" fill="url(#eq4-fill-grad)" data-part="fill" />
      <g data-part="hpf-guide">
        <path className="daw-graph__guide" d={`M0 0V${H}`} />
      </g>
      <path className="daw-graph__curve-glow" data-part="curve-glow" />
      <path className="daw-graph__curve" data-part="curve" />
      <text className="daw-graph__value" data-part="hud" x={W - 6} y={13} textAnchor="end" />
    </>
  ),
  nodes: [
    { id: "hpf", badge: "HP", tip: "High-pass", x: freqAxis("hpf_hz"), click: { key: "hpf_enabled", value: 1 } },
    { id: "low", badge: "L", tip: "Low shelf", x: freqAxis("low_freq_hz"), y: gainAxis("low_gain_db") },
    { id: "high", badge: "H", tip: "High shelf", x: freqAxis("high_freq_hz"), y: gainAxis("high_gain_db") },
    {
      id: "mid",
      badge: "M",
      tip: "Mid bell (Alt+Drag / Wheel: Q)",
      x: freqAxis("mid_freq_hz"),
      y: gainAxis("mid_gain_db"),
      alt: {
        key: "mid_q",
        toPx: (v) => -Q_TAPER.valueToU(v.mid_q) * Q_DRAG_PX,
        toValue: (px) => Q_TAPER.uToValue(-px / Q_DRAG_PX),
      },
    },
  ],
  draw(canvas, v) {
    const zeroY = dbToY(0);
    const stages = eq4Stages(v);
    const curve = tracePath(0, W, (x) => dbToY(cascadeDb(stages, xToHz(x))));
    canvas.path("curve", curve);
    canvas.path("curve-glow", curve);
    canvas.path("fill", `${curve}V${zeroY}H0Z`);

    // Individual translucent band lobes (drawn only when that band is active/non-zero)
    const hpfOn = v.hpf_enabled >= 0.5;
    if (hpfOn) {
      const hp = highpass(v.hpf_hz);
      canvas.path("lobe-hpf", `${tracePath(0, W, (x) => dbToY(biquadDb(hp, xToHz(x))))}V${zeroY}H0Z`);
    } else {
      canvas.path("lobe-hpf", "");
    }
    if (Math.abs(v.low_gain_db) > 0.05) {
      const ls = lowShelf(v.low_freq_hz, v.low_gain_db);
      canvas.path("lobe-low", `${tracePath(0, W, (x) => dbToY(biquadDb(ls, xToHz(x))))}V${zeroY}H0Z`);
    } else {
      canvas.path("lobe-low", "");
    }
    if (Math.abs(v.mid_gain_db) > 0.05) {
      const pk = peaking(v.mid_freq_hz, v.mid_gain_db, v.mid_q);
      canvas.path("lobe-mid", `${tracePath(0, W, (x) => dbToY(biquadDb(pk, xToHz(x))))}V${zeroY}H0Z`);
    } else {
      canvas.path("lobe-mid", "");
    }
    if (Math.abs(v.high_gain_db) > 0.05) {
      const hs = highShelf(v.high_freq_hz, v.high_gain_db);
      canvas.path("lobe-high", `${tracePath(0, W, (x) => dbToY(biquadDb(hs, xToHz(x))))}V${zeroY}H0Z`);
    } else {
      canvas.path("lobe-high", "");
    }

    canvas.move("hpf", hzToX(v.hpf_hz), HPF_Y);
    canvas.move("hpf-guide", hzToX(v.hpf_hz), 0);
    canvas.toggle("hpf", "daw-graph__node--off", !hpfOn);
    canvas.toggle("hpf-guide", "daw-graph__node--off", !hpfOn);
    canvas.move("low", hzToX(v.low_freq_hz), dbToY(v.low_gain_db));
    canvas.move("mid", hzToX(v.mid_freq_hz), dbToY(v.mid_gain_db));
    canvas.move("high", hzToX(v.high_freq_hz), dbToY(v.high_gain_db));
    const midFreq = v.mid_freq_hz >= 1000 ? `${(v.mid_freq_hz / 1000).toFixed(2)}k` : `${Math.round(v.mid_freq_hz)}`;
    canvas.text("hud", `M ${midFreq} · Q ${v.mid_q.toFixed(1)}`);
  },
});
