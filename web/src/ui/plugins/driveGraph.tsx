import { driveSample } from "./fxDsp";
import { GRAPH_HEIGHT as H, defineGraph, tracePath } from "./graphSpec";

/** Square, input from -1 to 1. */
const W = H;
const MAX_OUT = 1.2;
/** dB of drive per tenfold of input: from the right edge to a tenth of the way out. */
const DB_PER_DECADE = 40;

const inToX = (x: number) => ((x + 1) / 2) * W;
const xToIn = (px: number) => (px / W) * 2 - 1;
const outToY = (y: number) => (H / 2) * (1 - y / MAX_OUT);
const nodeInput = (driveDb: number) => 10 ** (-driveDb / DB_PER_DECADE);

export const DRIVE_GRAPH = defineGraph({
  keys: ["model", "drive_db", "mix_pct"],
  width: W,
  scene: (
    <>
      {[-0.5, 0.5].map((x) => (
        <path key={x} className="daw-graph__grid" d={`M${inToX(x)} 0V${H}M0 ${outToY(x)}H${W}`} />
      ))}
      <path className="daw-graph__axis" d={`M${W / 2} 0V${H}M0 ${H / 2}H${W}`} />
      <path className="daw-graph__guide" d={`M0 ${outToY(-1)}L${W} ${outToY(1)}`} />
      <path className="daw-graph__fill" data-part="fill" />
      <path className="daw-graph__curve" data-part="curve" />
    </>
  ),
  nodes: [
    {
      id: "drive",
      tip: "Drive",
      x: {
        key: "drive_db",
        toPx: (v) => inToX(nodeInput(v.drive_db)),
        toValue: (px) => -DB_PER_DECADE * Math.log10(Math.max(1e-3, xToIn(px))),
      },
    },
  ],
  draw(canvas, v) {
    const curve = tracePath(0, W, (x) => outToY(driveSample(v, xToIn(x))));
    canvas.path("curve", curve);
    canvas.path("fill", `${curve}V${H / 2}H0Z`);
    const x = nodeInput(v.drive_db);
    canvas.move("drive", inToX(x), outToY(driveSample(v, x)));
  },
});
