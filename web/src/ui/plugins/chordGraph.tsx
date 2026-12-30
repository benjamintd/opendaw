import { GRAPH_HEIGHT as H, defineGraph, signed } from "./graphSpec";

export const SHIFT_KEYS = ["shift_1", "shift_2", "shift_3", "shift_4", "shift_5"] as const;

const W = 240;
const TOP = 20;
const BOTTOM = H - 10;
const SPAN_ST = 24;
const NOTE_H = 5;
const LEFT = 12;
/** Where the first added note starts at the longest strum. */
const STRUM_W = 36;
const MAX_STRUM_MS = 80;

const stToY = (st: number) => (TOP + BOTTOM) / 2 - (st / SPAN_ST) * ((BOTTOM - TOP) / 2);
const strumToPx = (ms: number) => (ms / MAX_STRUM_MS) * STRUM_W;

/** The notes that a key adds, in the order they start, each pitch once as in `crates/daw-dsp/src/chord.rs`. */
export function chordShifts(v: Record<(typeof SHIFT_KEYS)[number], number>): number[] {
  return [...new Set(SHIFT_KEYS.map((key) => Math.round(v[key])))].filter((st) => st !== 0);
}

/** The played note in the middle, and the added ones around it, later by the strum. */
export const CHORD_GRAPH = defineGraph({
  keys: [...SHIFT_KEYS, "vel_scale_pct", "strum_ms"],
  width: W,
  scene: (
    <>
      {[-24, -12, 12, 24].map((st) => (
        <path key={st} className="daw-graph__grid" d={`M0 ${stToY(st)}H${W}`} />
      ))}
      <path className="daw-graph__axis" d={`M0 ${stToY(0)}H${W}`} />
      <path className="daw-midi-note daw-midi-note--soft" data-part="added" />
      <path className="daw-midi-note" data-part="played" />
      <text className="daw-graph__value" data-part="hud" x={6} y={13} textAnchor="start" />
    </>
  ),
  nodes: [
    {
      id: "strum",
      badge: "S",
      tip: "Strum",
      x: {
        key: "strum_ms",
        toPx: (v) => LEFT + strumToPx(v.strum_ms),
        toValue: (px) => ((px - LEFT) / STRUM_W) * MAX_STRUM_MS,
      },
    },
  ],
  draw(canvas, v) {
    const shifts = chordShifts(v);
    const note = (st: number, x: number, height: number) =>
      `M${x.toFixed(1)} ${(stToY(st) - height / 2).toFixed(1)}H${W - LEFT}v${height.toFixed(1)}H${x.toFixed(1)}Z`;
    canvas.path("played", note(0, LEFT, NOTE_H));
    // As thick as they are loud.
    const height = NOTE_H * Math.sqrt(v.vel_scale_pct / 100);
    canvas.path("added", shifts.map((st, i) => note(st, LEFT + strumToPx(v.strum_ms) * (i + 1), height)).join(""));
    canvas.move("strum", LEFT + strumToPx(v.strum_ms), stToY(shifts[0] ?? 0));
    canvas.text("hud", shifts.length > 0 ? shifts.map((st) => signed(st, 0)).join(" ") : "No voices");
  },
});
