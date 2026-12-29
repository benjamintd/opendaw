import { GATE_HYSTERESIS_DB, gateGainDb } from "./fxDsp";
import { GRAPH_HEIGHT as H, defineGraph } from "./graphSpec";

const W = 220;
const PAD = 10;
const MIN_DB = -80;

/** Input level to the right, what the gate does to it upwards. */
const inToX = (db: number) => (1 - db / MIN_DB) * W;
const gainToY = (db: number) => PAD + (db / MIN_DB) * (H - 2 * PAD);

export const GATE_GRAPH = defineGraph({
  keys: ["threshold_db", "range_db"],
  width: W,
  scene: (
    <>
      {[-60, -40, -20].map((db) => (
        <path key={db} className="daw-graph__grid" d={`M${inToX(db)} 0V${H}M0 ${gainToY(db)}H${W}`} />
      ))}
      <path className="daw-graph__axis" d={`M0 ${gainToY(0)}H${W}`} />
      {[-60, -40, -20].map((db) => (
        <text key={db} className="daw-graph__label" x={inToX(db) + 3} y={H - 4}>
          {db}
        </text>
      ))}
      <path className="daw-graph__band" data-part="hysteresis" />
      <path className="daw-graph__fill" data-part="fill" />
      <path className="daw-graph__curve daw-graph__curve--faint" data-part="closing" data-tip="Closes here" />
      <path className="daw-graph__curve-glow" data-part="curve-glow" />
      <path className="daw-graph__curve" data-part="curve" />
      <text className="daw-graph__value" data-part="hud" x={W - 6} y={H - 16} textAnchor="end" />
    </>
  ),
  nodes: [
    {
      id: "range",
      badge: "R",
      tip: "Range",
      y: {
        key: "range_db",
        toPx: (v) => gainToY(v.range_db),
        toValue: (px) => ((px - PAD) / (H - 2 * PAD)) * MIN_DB,
      },
    },
    {
      id: "threshold",
      badge: "T",
      tip: "Threshold",
      x: { key: "threshold_db", toPx: (v) => inToX(v.threshold_db), toValue: (px) => (1 - px / W) * MIN_DB },
    },
  ],
  draw(canvas, v) {
    const x = inToX(v.threshold_db);
    const closed = gainToY(gateGainDb(v, -Infinity));
    const curve = `M0 ${closed}H${x}V${gainToY(0)}H${W}`;
    canvas.path("curve", curve);
    canvas.path("curve-glow", curve);
    const closesX = inToX(v.threshold_db - GATE_HYSTERESIS_DB);
    canvas.path("closing", `M${x} ${gainToY(0)}H${closesX}V${closed}`);
    canvas.path("fill", `${curve}V${H}H0Z`);
    canvas.path("hysteresis", `M${x} 0V${H}H${closesX}V0Z`);
    canvas.move("range", x / 2, closed);
    canvas.move("threshold", x, (closed + gainToY(0)) / 2);
    canvas.text("hud", `T ${v.threshold_db.toFixed(0)} · R ${v.range_db.toFixed(0)} dB`);
  },
});
