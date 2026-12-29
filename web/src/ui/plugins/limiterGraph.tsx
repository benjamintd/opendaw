import { limiterOutputDb } from "./fxDsp";
import { GRAPH_HEIGHT as H, clamp, defineGraph, tracePath } from "./graphSpec";

/** Square, so that 1:1 is the diagonal. */
const W = H;
const MIN_DB = -48;
const MAX_DB = 6;
const PX_PER_DB = W / (MAX_DB - MIN_DB);
const NODE_MARGIN_PX = 6;
const CEILING_NODE_X = 12;

const inToX = (db: number) => (db - MIN_DB) * PX_PER_DB;
const xToIn = (x: number) => x / PX_PER_DB + MIN_DB;
const outToY = (db: number) => H - inToX(db);

export const LIMITER_GRAPH = defineGraph({
  keys: ["ceiling_db", "gain_db"],
  width: W,
  scene: (
    <>
      {[-36, -24, -12, 0].map((db) => (
        <path key={db} className="daw-graph__grid" d={`M${inToX(db)} 0V${H}M0 ${outToY(db)}H${W}`} />
      ))}
      {[-24, -12, 0].map((db) => (
        <text key={db} className="daw-graph__label" x={inToX(db) + 3} y={H - 4}>
          {db}
        </text>
      ))}
      <path className="daw-graph__guide" d={`M0 ${H}L${W} 0`} />
      <path className="daw-graph__fill" data-part="fill" />
      <path className="daw-graph__guide" data-part="ceiling-guide" />
      <path className="daw-graph__curve" data-part="curve" />
    </>
  ),
  nodes: [
    {
      id: "gain",
      tip: "Input gain",
      // Where the limiter sets in.
      x: {
        key: "gain_db",
        toPx: (v) => inToX(v.ceiling_db - v.gain_db),
        toValue: (px, v) => v.ceiling_db - xToIn(px),
      },
    },
    {
      id: "ceiling",
      tip: "Ceiling",
      y: { key: "ceiling_db", toPx: (v) => outToY(v.ceiling_db), toValue: (px) => xToIn(H - px) },
    },
  ],
  draw(canvas, v) {
    const curve = tracePath(0, W, (x) => outToY(limiterOutputDb(v, xToIn(x))));
    canvas.path("curve", curve);
    canvas.path("fill", `${curve}V${H}H0Z`);
    const y = outToY(v.ceiling_db);
    canvas.path("ceiling-guide", `M0 ${y}H${W}`);
    canvas.move("gain", clamp(inToX(v.ceiling_db - v.gain_db), CEILING_NODE_X + 16, W - NODE_MARGIN_PX), y);
    canvas.move("ceiling", CEILING_NODE_X, y);
  },
});
