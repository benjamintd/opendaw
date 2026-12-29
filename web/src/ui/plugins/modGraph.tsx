import { MOD_MAX, TREMOLO, modAt, syncedRateHz } from "./fxDsp";
import { GRAPH_HEIGHT as H, clamp, defineGraph, tracePath } from "./graphSpec";

const W = 280;
const PAD = 10;
const SECONDS = 2;
const MIN_HZ = 0.05;
const MAX_HZ = 10;
const SPAN = Math.log(MAX_HZ / MIN_HZ);

const hzToX = (hz: number) => PAD + (Math.log(clamp(hz, MIN_HZ, MAX_HZ) / MIN_HZ) / SPAN) * (W - 2 * PAD);
const depthToY = (pct: number) => PAD + (1 - pct / 100) * (H - 2 * PAD);

const rateOf = (v: Record<"rate_hz" | "sync" | "bpm", number>) => syncedRateHz(v.sync, v.bpm) ?? v.rate_hz;

/** Two seconds of the LFO, with a node for rate and depth on top. */
export const MOD_GRAPH = defineGraph({
  keys: ["mode", "rate_hz", "depth_pct", "sync"],
  context: ["bpm"],
  width: W,
  scene: (
    <>
      {[0.5, 1, 1.5].map((sec) => (
        <path key={sec} className="daw-graph__grid" d={`M${(sec / SECONDS) * W} 0V${H}`} />
      ))}
      <text className="daw-graph__label" x={W / 2 + 3} y={H - 4}>
        1 s
      </text>
      <text className="daw-graph__label" x={3} y={12} data-part="max" />
      <path className="daw-graph__curve daw-graph__curve--faint" data-part="right" />
      <path className="daw-graph__curve-glow" data-part="curve-glow" />
      <path className="daw-graph__curve" data-part="curve" />
      <text className="daw-graph__value" data-part="hud" x={W - 6} y={H - 4} textAnchor="end" />
    </>
  ),
  nodes: [
    {
      id: "lfo",
      badge: "LF",
      tip: "Rate and depth",
      x: {
        key: "rate_hz",
        toPx: (v) => hzToX(rateOf(v)),
        toValue: (px, v) =>
          syncedRateHz(v.sync, v.bpm) === null ? MIN_HZ * Math.exp(((px - PAD) / (W - 2 * PAD)) * SPAN) : null,
      },
      y: {
        key: "depth_pct",
        toPx: (v) => depthToY(v.depth_pct),
        toValue: (px) => (1 - (px - PAD) / (H - 2 * PAD)) * 100,
      },
    },
  ],
  draw(canvas, values) {
    const v = { ...values, rate_hz: rateOf(values) };
    const mode = clamp(Math.round(v.mode), 0, MOD_MAX.length - 1);
    const trace = (channel: "l" | "r") =>
      tracePath(0, W, (x) => depthToY((modAt(v, (x / W) * SECONDS, channel) / MOD_MAX[mode]) * 100));
    const curve = trace("l");
    canvas.path("curve", curve);
    canvas.path("curve-glow", curve);
    canvas.path("right", mode === TREMOLO ? "" : trace("r"));
    canvas.text("max", mode === TREMOLO ? "0 dB" : `${MOD_MAX[mode]} ms`);
    canvas.move("lfo", hzToX(v.rate_hz), depthToY(v.depth_pct));
    canvas.text("hud", `${v.rate_hz.toFixed(2)} Hz · ${v.depth_pct.toFixed(0)}%`);
  },
});
