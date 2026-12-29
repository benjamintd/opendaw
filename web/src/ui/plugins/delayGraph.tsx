import { delayTapDb } from "./dsp";
import { syncedDelayMs } from "./fxDsp";
import { GRAPH_HEIGHT as H, clamp, defineGraph, type GraphAxis } from "./graphSpec";

const W = 264;
const PAD = 10;
const MAX_MS = 2000;
const FLOOR_DB = -48;
const MID_Y = H / 2;
const TAP_PX = MID_Y - 16;
/** Keeps both nodes apart, and in reach, when the mix is down. */
const MIN_NODE_PX = 14;

const msToX = (ms: number) => PAD + (ms / MAX_MS) * (W - 2 * PAD);
const xToMs = (x: number) => ((x - PAD) / (W - 2 * PAD)) * MAX_MS;
const dbToPx = (db: number) => clamp(1 - db / FLOOR_DB, 0, 1) * TAP_PX;

type TimeKey = "time_l_ms" | "time_r_ms";
type Values = Record<TimeKey | "sync" | "bpm", number>;

const timeOf = (key: TimeKey, v: Values) => syncedDelayMs(v.sync, v.bpm) ?? v[key];

const timeAxis = (key: TimeKey): GraphAxis<TimeKey | "sync" | "bpm" | "feedback_pct" | "mix_pct"> => ({
  key,
  toPx: (v) => msToX(timeOf(key, v)),
  toValue: (px, v) => (syncedDelayMs(v.sync, v.bpm) === null ? xToMs(px) : null),
});

const MIN_LINE_PX = 4;
const MIN_LABEL_PX = 18;
const BEAT_LABELS = [1, 2, 3, 4, 5, 6, 7, 8] as const;

/** Lines every `beats`, unless they would run together. */
function gridLines(beats: number, bpm: number): string {
  const ms = (beats * 60_000) / bpm;
  if (msToX(ms) - msToX(0) < MIN_LINE_PX) return "";
  let d = "";
  for (let n = 1; n * ms <= MAX_MS + 0.5; n += 1) d += `M${msToX(n * ms).toFixed(1)} 0V${H}`;
  return d;
}

/** Left goes up from the middle line, right goes down. */
function taps(timeMs: number, v: { feedback_pct: number; mix_pct: number }, up: 1 | -1): { stems: string; env: string } {
  let stems = "";
  const pts: Array<[number, number]> = [];
  for (let n = 1; n * timeMs <= MAX_MS; n += 1) {
    const px = dbToPx(delayTapDb(v, n));
    if (px <= 0) break;
    const x = msToX(n * timeMs);
    const y = MID_Y - up * px;
    stems += `M${x.toFixed(2)} ${MID_Y}V${y.toFixed(2)}`;
    pts.push([x, y]);
  }
  const env =
    pts.length >= 2
      ? `M${pts.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join("L")}`
      : "";
  return { stems, env };
}

export const DELAY_GRAPH = defineGraph({
  keys: ["time_l_ms", "time_r_ms", "feedback_pct", "mix_pct", "sync"],
  context: ["bpm"],
  width: W,
  scene: (
    <>
      {/* Seconds while the times are free, sixteenths and beats of the song while they are synced. */}
      <path className="daw-graph__grid" data-part="grid" />
      <path className="daw-graph__axis" data-part="beats" />
      {BEAT_LABELS.map((n) => (
        <text key={n} className="daw-graph__label" x={3} y={H - 4} data-part={`mark-${n}`} />
      ))}
      <text className="daw-graph__label" x={PAD + 4} y={13}>
        L
      </text>
      <text className="daw-graph__label" x={PAD + 4} y={H - 4}>
        R
      </text>
      <path className="daw-graph__axis" d={`M0 ${MID_Y}H${W}`} />
      <path className="daw-graph__curve daw-graph__curve--faint" data-part="env" />
      <path className="daw-graph__tap daw-graph__tap--dry" data-part="dry" />
      <path className="daw-graph__tap-glow" data-part="taps-glow" />
      <path className="daw-graph__tap" data-part="taps" />
      <text className="daw-graph__value" data-part="hud" x={W - PAD} y={13} textAnchor="end" />
    </>
  ),
  nodes: [
    { id: "left", badge: "L", tip: "Left time", x: timeAxis("time_l_ms") },
    { id: "right", badge: "R", tip: "Right time", x: timeAxis("time_r_ms") },
  ],
  draw(canvas, v) {
    const dry = dbToPx(20 * Math.log10(Math.max(1e-10, 1 - v.mix_pct / 100)));
    canvas.path("dry", dry > 0 ? `M${msToX(0)} ${MID_Y - dry}v${2 * dry}` : "");
    const synced = syncedDelayMs(v.sync, v.bpm) !== null;
    const [timeL, timeR] = [timeOf("time_l_ms", v), timeOf("time_r_ms", v)];
    canvas.path("grid", synced ? gridLines(0.25, v.bpm) : gridLines(0.5, 120));
    canvas.path("beats", synced ? gridLines(1, v.bpm) : "");
    const beatMs = synced ? 60_000 / v.bpm : 500;
    let step = 1;
    while ((step * beatMs * (W - 2 * PAD)) / MAX_MS < MIN_LABEL_PX) step *= 2;
    for (const n of BEAT_LABELS) {
      const ms = n * step * beatMs;
      // The last one would be cut off at the edge.
      const fits = ms < MAX_MS - 100;
      canvas.text(`mark-${n}`, !fits ? "" : synced ? `${n * step}` : `${ms / 1000}s`);
      if (fits) canvas.move(`mark-${n}`, msToX(ms), 0);
    }
    const left = taps(timeL, v, 1);
    const right = taps(timeR, v, -1);
    const allStems = left.stems + right.stems;
    canvas.path("taps", allStems);
    canvas.path("taps-glow", allStems);
    canvas.path("env", left.env + right.env);
    const first = Math.max(MIN_NODE_PX, dbToPx(delayTapDb(v, 1)));
    canvas.move("left", msToX(timeL), MID_Y - first);
    canvas.move("right", msToX(timeR), MID_Y + first);
    for (const node of ["left", "right"]) canvas.toggle(node, "daw-graph__node--off", synced);
    canvas.text("hud", synced ? `${Math.round(timeL)} ms` : `${Math.round(timeL)} / ${Math.round(timeR)} ms`);
  },
});
