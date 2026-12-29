import { createParamTaper } from "../tapers";
import { cascadeDb, eq4Stages } from "./dsp";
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
  [100, "100"],
  [1000, "1k"],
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
      {[12, -12].map((db) => (
        <text key={db} className="daw-graph__label" x={3} y={dbToY(db) - 3}>
          {db > 0 ? `+${db}` : db}
        </text>
      ))}
      <path className="daw-graph__fill" data-part="fill" />
      <g data-part="hpf-guide">
        <path className="daw-graph__guide" d={`M0 0V${H}`} />
      </g>
      <path className="daw-graph__curve" data-part="curve" />
    </>
  ),
  nodes: [
    { id: "hpf", tip: "High-pass", x: freqAxis("hpf_hz"), click: { key: "hpf_enabled", value: 1 } },
    { id: "low", tip: "Low shelf", x: freqAxis("low_freq_hz"), y: gainAxis("low_gain_db") },
    { id: "high", tip: "High shelf", x: freqAxis("high_freq_hz"), y: gainAxis("high_gain_db") },
    {
      id: "mid",
      tip: "Mid bell (Alt+Drag: Q)",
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
    const stages = eq4Stages(v);
    const curve = tracePath(0, W, (x) => dbToY(cascadeDb(stages, xToHz(x))));
    canvas.path("curve", curve);
    canvas.path("fill", `${curve}V${dbToY(0)}H0Z`);
    canvas.move("hpf", hzToX(v.hpf_hz), HPF_Y);
    canvas.move("hpf-guide", hzToX(v.hpf_hz), 0);
    canvas.toggle("hpf", "daw-graph__node--off", v.hpf_enabled < 0.5);
    canvas.toggle("hpf-guide", "daw-graph__node--off", v.hpf_enabled < 0.5);
    canvas.move("low", hzToX(v.low_freq_hz), dbToY(v.low_gain_db));
    canvas.move("mid", hzToX(v.mid_freq_hz), dbToY(v.mid_gain_db));
    canvas.move("high", hzToX(v.high_freq_hz), dbToY(v.high_gain_db));
  },
});
