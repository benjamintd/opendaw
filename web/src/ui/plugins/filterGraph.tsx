import { formatHz } from "../meters";
import { filterQ, filterResonancePct, filterResponseDb, sweptCutoffHz } from "./fxDsp";
import { GRAPH_HEIGHT as H, clamp, defineGraph, signed, tracePath } from "./graphSpec";

const W = 288;
const MIN_HZ = 20;
const DECADES = 3;
const TOP_DB = 26;
const BOTTOM_DB = -36;

const hzToX = (hz: number) => (Math.log10(hz / MIN_HZ) / DECADES) * W;
const xToHz = (x: number) => MIN_HZ * 10 ** ((x / W) * DECADES);
const dbToY = (db: number) => ((TOP_DB - db) / (TOP_DB - BOTTOM_DB)) * H;
const yToDb = (y: number) => TOP_DB - (y / H) * (TOP_DB - BOTTOM_DB);
/** The low-pass has the gain `Q` at its cutoff, so that the node rides on its curve. */
const peakDb = (resonancePct: number) => 20 * Math.log10(filterQ(resonancePct));

/** The filter at rest, and how far the LFO and the envelope take it. */
export const FILTER_GRAPH = defineGraph({
  keys: ["mode", "cutoff_hz", "resonance_pct", "lfo_depth_pct", "env_amount_pct", "mix_pct"],
  width: W,
  scene: (
    <>
      {[50, 100, 200, 500, 1000, 2000, 5000, 10000].map((hz) => (
        <path key={hz} className="daw-graph__grid" d={`M${hzToX(hz)} 0V${H}`} />
      ))}
      {[-24, -12, 12].map((db) => (
        <path key={db} className="daw-graph__grid" d={`M0 ${dbToY(db)}H${W}`} />
      ))}
      <path className="daw-graph__axis" d={`M0 ${dbToY(0)}H${W}`} />
      {(
        [
          [100, "100"],
          [1000, "1k"],
          [10000, "10k"],
        ] as const
      ).map(([hz, text]) => (
        <text key={hz} className="daw-graph__label" x={hzToX(hz) + 3} y={H - 4}>
          {text}
        </text>
      ))}
      <path className="daw-graph__band" data-part="lfo-range" />
      <path className="daw-graph__fill" data-part="fill" />
      <path className="daw-graph__curve daw-graph__curve--faint" data-part="lfo-low" data-tip="Lowest of the LFO" />
      <path className="daw-graph__curve daw-graph__curve--faint" data-part="lfo-high" data-tip="Highest of the LFO" />
      <path className="daw-graph__guide" data-part="envelope" data-tip="A loud input takes it here" />
      <path className="daw-graph__curve-glow" data-part="curve-glow" />
      <path className="daw-graph__curve" data-part="curve" />
      <text className="daw-graph__value" data-part="hud" x={W - 6} y={13} textAnchor="end" />
    </>
  ),
  nodes: [
    {
      id: "cutoff",
      badge: "F",
      tip: "Cutoff and resonance",
      x: { key: "cutoff_hz", toPx: (v) => hzToX(v.cutoff_hz), toValue: xToHz },
      y: {
        key: "resonance_pct",
        toPx: (v) => dbToY(peakDb(v.resonance_pct)),
        toValue: (px) => filterResonancePct(10 ** (yToDb(px) / 20)),
      },
    },
  ],
  draw(canvas, v) {
    const trace = (cutoff_hz: number) =>
      tracePath(0, W, (x) => dbToY(clamp(filterResponseDb({ ...v, cutoff_hz }, xToHz(x)), BOTTOM_DB - 6, TOP_DB + 6)));
    const curve = trace(v.cutoff_hz);
    canvas.path("curve", curve);
    canvas.path("curve-glow", curve);
    canvas.path("fill", `${curve}V${H}H0Z`);
    const moves = v.lfo_depth_pct > 0;
    const [low, high] = [-1, 1].map((lfo) => sweptCutoffHz(v, lfo, 0));
    canvas.path("lfo-low", moves ? trace(low) : "");
    canvas.path("lfo-high", moves ? trace(high) : "");
    canvas.path("lfo-range", moves ? `M${hzToX(low)} 0H${hzToX(high)}V${H}H${hzToX(low)}Z` : "");
    canvas.path("envelope", v.env_amount_pct === 0 ? "" : trace(sweptCutoffHz(v, 0, 1)));
    canvas.move("cutoff", hzToX(v.cutoff_hz), dbToY(peakDb(v.resonance_pct)));
    canvas.text("hud", `${formatHz(v.cutoff_hz)} · ${signed(peakDb(v.resonance_pct))} dB`);
  },
});
