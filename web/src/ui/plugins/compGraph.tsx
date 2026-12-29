import { compOutputDb, compOverDb } from "./dsp";
import { GRAPH_HEIGHT as H, clamp, defineGraph, tracePath } from "./graphSpec";

/** Square, so that 1:1 is the diagonal. */
const W = H;
const MIN_DB = -60;
const MAX_DB = 12;
const PX_PER_DB = W / (MAX_DB - MIN_DB);
/** Input level of the ratio node: above any threshold, so that the ratio always moves it. */
const RATIO_NODE_IN_DB = 8;
const NODE_MARGIN_PX = 6;

const inToX = (db: number) => (db - MIN_DB) * PX_PER_DB;
const xToIn = (x: number) => x / PX_PER_DB + MIN_DB;
const outToY = (db: number) => H - inToX(db);
const yToOut = (y: number) => xToIn(H - y);
/** Makeup gain can push the curve out of the graph, but not the nodes. */
const nodeY = (db: number) => clamp(outToY(db), NODE_MARGIN_PX, H - NODE_MARGIN_PX);

export const COMP_GRAPH = defineGraph({
  keys: ["threshold_db", "ratio", "knee_db", "makeup_db", "mix_pct"],
  width: W,
  scene: (
    <>
      {[-48, -36, -24, -12, 0].map((db) => (
        <path key={db} className="daw-graph__grid" d={`M${inToX(db)} 0V${H}M0 ${outToY(db)}H${W}`} />
      ))}
      {[-48, -24, 0].map((db) => (
        <text key={db} className="daw-graph__label" x={inToX(db) + 3} y={H - 4}>
          {db}
        </text>
      ))}
      <path className="daw-graph__band" data-part="knee" />
      <path className="daw-graph__guide" d={`M0 ${H}L${W} 0`} />
      <path className="daw-graph__fill" data-part="fill" />
      <path className="daw-graph__guide" data-part="threshold-guide" />
      <path className="daw-graph__curve daw-graph__curve--faint" data-part="no-makeup" />
      <path className="daw-graph__curve-glow" data-part="curve-glow" />
      <path className="daw-graph__curve" data-part="curve" />
      <text className="daw-graph__value" data-part="hud" x={6} y={13} textAnchor="start" />
    </>
  ),
  nodes: [
    {
      id: "threshold",
      badge: "T",
      tip: "Threshold",
      x: { key: "threshold_db", toPx: (v) => inToX(v.threshold_db), toValue: xToIn },
    },
    {
      id: "ratio",
      badge: "R",
      tip: "Ratio",
      // Follows the pointer exactly at 100% mix; a lower mix flattens what the ratio does.
      y: {
        key: "ratio",
        toPx: (v) => outToY(compOutputDb({ ...v, mix_pct: 100 }, RATIO_NODE_IN_DB)),
        toValue: (px, v) => {
          const reductionDb = RATIO_NODE_IN_DB + v.makeup_db - yToOut(px);
          const slope = reductionDb / compOverDb(v, RATIO_NODE_IN_DB);
          return slope >= 1 ? Infinity : 1 / (1 - Math.max(0, slope));
        },
      },
    },
  ],
  draw(canvas, v) {
    const trace = (makeup_db: number) => tracePath(0, W, (x) => outToY(compOutputDb({ ...v, makeup_db }, xToIn(x))));
    const curve = trace(v.makeup_db);
    canvas.path("curve", curve);
    canvas.path("curve-glow", curve);
    canvas.path("fill", `${curve}V${H}H0Z`);
    canvas.path("no-makeup", v.makeup_db === 0 ? "" : trace(0));
    const x = inToX(v.threshold_db);
    const halfKnee = (v.knee_db / 2) * PX_PER_DB;
    canvas.path("knee", `M${x - halfKnee} 0H${x + halfKnee}V${H}H${x - halfKnee}Z`);
    canvas.path("threshold-guide", `M${x} 0V${H}`);
    canvas.move("threshold", x, nodeY(compOutputDb(v, v.threshold_db)));
    canvas.move("ratio", inToX(RATIO_NODE_IN_DB), nodeY(compOutputDb(v, RATIO_NODE_IN_DB)));
    canvas.text("hud", `${v.threshold_db.toFixed(0)} dB · ${v.ratio.toFixed(1)}:1`);
  },
});
