import { tapePitchCents, tapeSample, tapeToneDb } from "./fxDsp";
import { GRAPH_HEIGHT as H, clamp, defineGraph, tracePath } from "./graphSpec";

/** Square, input from -1 to 1. */
const W = H;
const MAX_OUT = 1.2;
/** dB of drive per tenfold of input: from the right edge to a quarter of the way out. */
const DB_PER_DECADE = 40;

const inToX = (x: number) => ((x + 1) / 2) * W;
const xToIn = (px: number) => (px / W) * 2 - 1;
const outToY = (y: number) => (H / 2) * (1 - y / MAX_OUT);
const nodeInput = (driveDb: number) => 10 ** (-driveDb / DB_PER_DECADE);

/** The saturation: what comes out for what goes in. */
export const TAPE_GRAPH = defineGraph({
  keys: ["drive_db", "mix_pct"],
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
    const curve = tracePath(0, W, (x) => outToY(tapeSample(v, xToIn(x))));
    canvas.path("curve", curve);
    canvas.path("curve-glow", curve);
    canvas.path("fill", `${curve}V${H / 2}H0Z`);
    const x = nodeInput(v.drive_db);
    canvas.move("drive", inToX(x), outToY(tapeSample(v, x)));
    canvas.text("hud", `${v.drive_db.toFixed(1)} dB`);
  },
});

const SMALL_W = 128;
const SMALL_H = 54;
const WOBBLE_SECONDS = 4;
/** Wow and flutter together reach 68, which leaves a strip for the readout. */
const MAX_CENTS = 100;

const centsToY = (cents: number) => (SMALL_H / 2) * (1 - cents / MAX_CENTS);

/** Four seconds of the pitch. */
export const TAPE_WOBBLE_GRAPH = defineGraph({
  id: "wobble",
  keys: ["wow_pct", "flutter_pct"],
  width: SMALL_W,
  height: SMALL_H,
  scene: (
    <>
      {[1, 2, 3].map((sec) => (
        <path key={sec} className="daw-graph__grid" d={`M${(sec / WOBBLE_SECONDS) * SMALL_W} 0V${SMALL_H}`} />
      ))}
      <path className="daw-graph__axis" d={`M0 ${SMALL_H / 2}H${SMALL_W}`} />
      <path className="daw-graph__curve" data-part="curve" />
      <text className="daw-graph__value" data-part="hud" x={4} y={SMALL_H - 2} textAnchor="start" />
    </>
  ),
  nodes: [],
  draw(canvas, v) {
    const at = (x: number) => tapePitchCents(v, (x / SMALL_W) * WOBBLE_SECONDS);
    // Two points per pixel: the flutter has up to eleven waves in a second.
    let d = `M0 ${centsToY(at(0)).toFixed(2)}`;
    let most = 0;
    for (let i = 1; i <= 2 * SMALL_W; i += 1) {
      const cents = at(i / 2);
      most = Math.max(most, Math.abs(cents));
      d += `L${i / 2} ${centsToY(cents).toFixed(2)}`;
    }
    canvas.path("curve", d);
    canvas.text("hud", `±${Math.round(most)} ct`);
  },
});

const MIN_HZ = 200;
const TONE_SPAN = Math.log(20_000 / MIN_HZ);
const TONE_TOP_DB = 6;
const TONE_BOTTOM_DB = -30;
const NODE_MARGIN_PX = 7;

const hzToX = (hz: number) => (Math.log(hz / MIN_HZ) / TONE_SPAN) * SMALL_W;
const xToHz = (x: number) => MIN_HZ * Math.exp((x / SMALL_W) * TONE_SPAN);
const dbToY = (db: number) => ((TONE_TOP_DB - db) / (TONE_TOP_DB - TONE_BOTTOM_DB)) * SMALL_H;

/** What the tape loses at the top. */
export const TAPE_TONE_GRAPH = defineGraph({
  id: "tone",
  keys: ["tone_hz"],
  width: SMALL_W,
  height: SMALL_H,
  scene: (
    <>
      {[1000, 10000].map((hz) => (
        <path key={hz} className="daw-graph__grid" d={`M${hzToX(hz)} 0V${SMALL_H}`} />
      ))}
      <path className="daw-graph__axis" d={`M0 ${dbToY(0)}H${SMALL_W}`} />
      <text className="daw-graph__label" x={hzToX(1000) + 3} y={SMALL_H - 4}>
        1k
      </text>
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
    const yAt = (hz: number) => dbToY(Math.max(TONE_BOTTOM_DB - 6, tapeToneDb(v.tone_hz, hz)));
    const curve = tracePath(0, SMALL_W, (x) => yAt(xToHz(x)));
    canvas.path("curve", curve);
    canvas.path("curve-glow", curve);
    canvas.path("fill", `${curve}V${SMALL_H}H0Z`);
    canvas.move("tone", hzToX(v.tone_hz), clamp(yAt(v.tone_hz), NODE_MARGIN_PX, SMALL_H - NODE_MARGIN_PX));
  },
});
