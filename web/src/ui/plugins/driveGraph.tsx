import { driveSample, driveToneDb } from "./fxDsp";
import { GRAPH_HEIGHT as H, clamp, defineGraph, tracePath } from "./graphSpec";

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
      <path className="daw-graph__curve-glow" data-part="curve-glow" />
      <path className="daw-graph__curve" data-part="curve" />
      <text className="daw-graph__value" data-part="hud" x={6} y={13} textAnchor="start" />
    </>
  ),
  nodes: [
    {
      id: "drive",
      badge: "D",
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
    canvas.path("curve-glow", curve);
    canvas.path("fill", `${curve}V${H / 2}H0Z`);
    const x = nodeInput(v.drive_db);
    canvas.move("drive", inToX(x), outToY(driveSample(v, x)));
    canvas.text("hud", `${v.drive_db.toFixed(1)} dB`);
  },
});

const TONE_W = 208;
const TONE_H = 54;
const MIN_HZ = 40;
const TONE_SPAN = Math.log(20_000 / MIN_HZ);
const TOP_DB = 9;
const BOTTOM_DB = -30;

const hzToX = (hz: number) => (Math.log(hz / MIN_HZ) / TONE_SPAN) * TONE_W;
const xToHz = (x: number) => MIN_HZ * Math.exp((x / TONE_W) * TONE_SPAN);
const dbToY = (db: number) => ((TOP_DB - db) / (TOP_DB - BOTTOM_DB)) * TONE_H;
const NODE_MARGIN_PX = 7;

/** The filters after the shaper. */
export const DRIVE_TONE_GRAPH = defineGraph({
  id: "tone",
  keys: ["tone_hz", "cab_sim"],
  width: TONE_W,
  height: TONE_H,
  scene: (
    <>
      {[100, 1000, 10000].map((hz) => (
        <path key={hz} className="daw-graph__grid" d={`M${hzToX(hz)} 0V${TONE_H}`} />
      ))}
      <path className="daw-graph__axis" d={`M0 ${dbToY(0)}H${TONE_W}`} />
      {[
        [100, "100"],
        [1000, "1k"],
        [10000, "10k"],
      ].map(([hz, text]) => (
        <text key={hz} className="daw-graph__label" x={hzToX(Number(hz)) + 3} y={TONE_H - 4}>
          {text}
        </text>
      ))}
      <path className="daw-graph__fill" data-part="fill" />
      <path className="daw-graph__curve-glow" data-part="curve-glow" />
      <path className="daw-graph__curve" data-part="curve" />
    </>
  ),
  nodes: [
    {
      id: "tone",
      badge: "T",
      tip: "Tone",
      x: { key: "tone_hz", toPx: (v) => hzToX(v.tone_hz), toValue: xToHz },
    },
  ],
  draw(canvas, v) {
    const yAt = (hz: number) => dbToY(Math.max(BOTTOM_DB - 6, driveToneDb(v, hz)));
    const curve = tracePath(0, TONE_W, (x) => yAt(xToHz(x)));
    canvas.path("curve", curve);
    canvas.path("curve-glow", curve);
    canvas.path("fill", `${curve}V${TONE_H}H0Z`);
    canvas.move("tone", hzToX(v.tone_hz), clamp(yAt(v.tone_hz), NODE_MARGIN_PX, TONE_H - NODE_MARGIN_PX));
  },
});
