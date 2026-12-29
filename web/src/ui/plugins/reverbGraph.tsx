import React from "react";
import { REVERB_FIRST_ECHO_SEC, reverbRt60AtSec, roomSizeToRt60Sec, rt60SecToRoomSize } from "./dsp";
import { GRAPH_HEIGHT as H, defineGraph, tracePath } from "./graphSpec";

const W = 264;
const PAD = 10;
/** Longest pre-delay plus longest RT60, with some room. */
const MAX_SEC = 5.3;
const TOP_Y = 18;
const BOTTOM_Y = H - 24;
const DAMPED_HZ = 5000;

/** Square root, so that a 15 ms pre-delay and a 5 s tail are both readable. */
const secToX = (sec: number) => PAD + Math.sqrt(sec / MAX_SEC) * (W - 2 * PAD);
const xToSec = (x: number) => (Math.max(0, x - PAD) / (W - 2 * PAD)) ** 2 * MAX_SEC;
const dbToY = (db: number) => TOP_Y + (db / -60) * (BOTTOM_Y - TOP_Y);
const onsetSec = (preDelayMs: number) => preDelayMs / 1000 + REVERB_FIRST_ECHO_SEC;

/** From the first echo to 60 dB under it. */
function decay(startSec: number, rt60Sec: number): string {
  return tracePath(secToX(startSec), secToX(startSec + rt60Sec), (x) => dbToY((-60 * (xToSec(x) - startSec)) / rt60Sec));
}

export const REVERB_GRAPH = defineGraph({
  keys: ["room_size_pct", "damping_hz", "pre_delay_ms"],
  width: W,
  scene: (
    <>
      {[0.1, 0.5, 1, 2, 5].map((sec) => (
        <React.Fragment key={sec}>
          <path className="daw-graph__grid" d={`M${secToX(sec)} 0V${H}`} />
          <text className="daw-graph__label" x={secToX(sec) + 3} y={H - 4}>
            {sec === 2 ? "2s" : sec < 5 ? `${sec}s` : null}
          </text>
        </React.Fragment>
      ))}
      {[-20, -40].map((db) => (
        <path key={db} className="daw-graph__grid" d={`M0 ${dbToY(db)}H${W}`} />
      ))}
      <path className="daw-graph__axis" d={`M0 ${BOTTOM_Y}H${W}`} />
      <path className="daw-graph__fill" data-part="fill" />
      <path className="daw-graph__fill" data-part="damped-fill" data-tip="Decay at 5 kHz" />
      <path className="daw-graph__guide" data-part="pre-guide" />
      <path className="daw-graph__curve daw-graph__curve--faint" data-part="damped" />
      <path className="daw-graph__curve-glow" data-part="curve-glow" />
      <path className="daw-graph__curve" data-part="curve" />
      <text className="daw-graph__value" data-part="rt60" x={W - PAD} y={14} textAnchor="end" />
    </>
  ),
  nodes: [
    {
      id: "pre-delay",
      badge: "P",
      tip: "Pre-delay",
      x: { key: "pre_delay_ms", toPx: (v) => secToX(v.pre_delay_ms / 1000), toValue: (px) => xToSec(px) * 1000 },
    },
    {
      id: "size",
      badge: "RT",
      tip: "Room size",
      x: {
        key: "room_size_pct",
        toPx: (v) => secToX(onsetSec(v.pre_delay_ms) + roomSizeToRt60Sec(v.room_size_pct)),
        toValue: (px, v) => rt60SecToRoomSize(xToSec(px) - onsetSec(v.pre_delay_ms)),
      },
    },
  ],
  draw(canvas, v) {
    const start = onsetSec(v.pre_delay_ms);
    const rt60 = roomSizeToRt60Sec(v.room_size_pct);
    const curve = decay(start, rt60);
    const damped = decay(start, reverbRt60AtSec(v, DAMPED_HZ));
    const attack = `M${secToX(start)} ${BOTTOM_Y}V${TOP_Y}`;
    canvas.path("curve", attack + curve);
    canvas.path("curve-glow", attack + curve);
    canvas.path("damped", damped);
    canvas.path("fill", `${curve}H${secToX(start)}Z`);
    canvas.path("damped-fill", `${damped}H${secToX(start)}Z`);
    canvas.path("pre-guide", `M${secToX(v.pre_delay_ms / 1000)} ${TOP_Y}V${BOTTOM_Y}`);
    canvas.text("rt60", `RT60 ${rt60.toFixed(2)}s · PRE ${Math.round(v.pre_delay_ms)}ms`);
    canvas.move("pre-delay", secToX(v.pre_delay_ms / 1000), TOP_Y);
    canvas.move("size", secToX(start + rt60), BOTTOM_Y);
  },
});
