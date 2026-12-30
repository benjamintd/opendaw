import { formatParamValue } from "../meters";
import { defineGraph } from "./graphSpec";

/** `NOTE_LENGTH_BEATS` of `daw-model`. */
const LENGTH_BEATS = [0.125, 0.25, 0.5, 1, 2, 4];
const LENGTH_NAMES = ["1/32", "1/16", "1/8", "1/4", "1/2", "1/1"];
const NOTE_OFF = 1;

export const syncedLengthMs = (choice: number, bpm: number): number => (LENGTH_BEATS[Math.round(choice)] * 60_000) / bpm;

const W = 240;
const LEFT = 10;
/** The key goes up here, always after the same stretch: its length does not matter. */
const KEY_W = 44;
/** The set length at 100%. */
const LENGTH_W = 86;
const KEY_Y = 52;
const NOTE_Y = 100;
const KEY_H = 12;
const NOTE_H = 20;

const startOf = (trigger: number) => LEFT + (Math.round(trigger) === NOTE_OFF ? KEY_W : 0);
const bar = (x: number, y: number, w: number, h: number) => `M${x} ${y}h${w.toFixed(1)}v${h}h${(-w).toFixed(1)}Z`;

/** The key above, and the note that it plays below. */
export const NOTE_LENGTH_GRAPH = defineGraph({
  keys: ["sync", "length_sync", "length_ms", "gate_pct", "trigger"],
  context: ["bpm"],
  width: W,
  scene: (
    <>
      <path className="daw-graph__grid" d={`M0 ${KEY_Y + KEY_H + 16}H${W}`} />
      <path className="daw-midi-key" d={bar(LEFT, KEY_Y, KEY_W, KEY_H)} />
      <text className="daw-graph__label" x={LEFT} y={KEY_Y - 5}>
        Key
      </text>
      <path className="daw-graph__guide" data-part="start" />
      <path className="daw-graph__axis" data-part="full" />
      <path className="daw-midi-note" data-part="note" />
      <text className="daw-graph__value" data-part="hud" x={6} y={13} textAnchor="start" />
    </>
  ),
  nodes: [
    {
      id: "gate",
      badge: "G",
      tip: "Gate",
      x: {
        key: "gate_pct",
        toPx: (v) => startOf(v.trigger) + (v.gate_pct / 100) * LENGTH_W,
        toValue: (px, v) => ((px - startOf(v.trigger)) / LENGTH_W) * 100,
      },
    },
  ],
  draw(canvas, v) {
    const x = startOf(v.trigger);
    const width = (v.gate_pct / 100) * LENGTH_W;
    canvas.path("start", `M${x} ${KEY_Y}V${NOTE_Y + NOTE_H}`);
    canvas.path("full", `M${x + LENGTH_W} ${NOTE_Y - 8}V${NOTE_Y + NOTE_H + 8}`);
    canvas.path("note", bar(x, NOTE_Y, width, NOTE_H));
    canvas.move("gate", x + width, NOTE_Y + NOTE_H / 2);
    const isSynced = v.sync >= 0.5;
    const ms = (isSynced ? syncedLengthMs(v.length_sync, v.bpm) : v.length_ms) * (v.gate_pct / 100);
    canvas.text("hud", `${isSynced ? `${LENGTH_NAMES[Math.round(v.length_sync)]} · ` : ""}${formatParamValue("ms", ms)}`);
  },
});
