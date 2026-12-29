import { delayTapDb } from "./dsp";
import { GRAPH_HEIGHT as H, clamp, defineGraph, type GraphAxis } from "./graphSpec";

const W = 280;
const PAD = 8;
const MAX_MS = 2000;
const FLOOR_DB = -48;
const MID_Y = H / 2;
const TAP_PX = MID_Y - 14;
/** Keeps both nodes apart, and in reach, when the mix is down. */
const MIN_NODE_PX = 12;

const msToX = (ms: number) => PAD + (ms / MAX_MS) * (W - 2 * PAD);
const xToMs = (x: number) => ((x - PAD) / (W - 2 * PAD)) * MAX_MS;
const dbToPx = (db: number) => clamp(1 - db / FLOOR_DB, 0, 1) * TAP_PX;

const timeAxis = <K extends string>(key: K): GraphAxis<K> => ({ key, toPx: (v) => msToX(v[key]), toValue: xToMs });

/** Left goes up from the middle line, right goes down. */
function taps(timeMs: number, v: { feedback_pct: number; mix_pct: number }, up: 1 | -1): string {
  let d = "";
  for (let n = 1; n * timeMs <= MAX_MS; n += 1) {
    const px = dbToPx(delayTapDb(v, n));
    if (px <= 0) break;
    d += `M${msToX(n * timeMs).toFixed(2)} ${MID_Y}v${(-up * px).toFixed(2)}`;
  }
  return d;
}

export const DELAY_GRAPH = defineGraph({
  keys: ["time_l_ms", "time_r_ms", "feedback_pct", "mix_pct"],
  width: W,
  scene: (
    <>
      {[0, 250, 500, 750, 1000, 1250, 1500, 1750, 2000].map((ms) => (
        <path key={ms} className="daw-graph__grid" d={`M${msToX(ms)} 0V${H}`} />
      ))}
      {[500, 1000, 1500].map((ms) => (
        <text key={ms} className="daw-graph__label" x={msToX(ms) + 3} y={H - 4}>
          {ms / 1000} s
        </text>
      ))}
      <text className="daw-graph__label" x={PAD + 5} y={12}>
        L
      </text>
      <text className="daw-graph__label" x={PAD + 5} y={H - 4}>
        R
      </text>
      <path className="daw-graph__axis" d={`M0 ${MID_Y}H${W}`} />
      <path className="daw-graph__tap daw-graph__tap--dry" data-part="dry" />
      <path className="daw-graph__tap" data-part="taps" />
    </>
  ),
  nodes: [
    { id: "left", tip: "Left time", x: timeAxis("time_l_ms") },
    { id: "right", tip: "Right time", x: timeAxis("time_r_ms") },
  ],
  draw(canvas, v) {
    const dry = dbToPx(20 * Math.log10(Math.max(1e-10, 1 - v.mix_pct / 100)));
    canvas.path("dry", dry > 0 ? `M${msToX(0)} ${MID_Y - dry}v${2 * dry}` : "");
    canvas.path("taps", taps(v.time_l_ms, v, 1) + taps(v.time_r_ms, v, -1));
    const first = Math.max(MIN_NODE_PX, dbToPx(delayTapDb(v, 1)));
    canvas.move("left", msToX(v.time_l_ms), MID_Y - first);
    canvas.move("right", msToX(v.time_r_ms), MID_Y + first);
  },
});
