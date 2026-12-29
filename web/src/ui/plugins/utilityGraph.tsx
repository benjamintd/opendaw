import { MIN_MONO_BELOW_HZ, utilitySideGain } from "./fxDsp";
import { GRAPH_HEIGHT as H, defineGraph, tracePath } from "./graphSpec";

const W = 220;
const PAD = 10;
const MIN_HZ = 20;
const DECADES = 3;
const MAX_WIDTH = 200;
const WIDTH_NODE_X = W - 30;

const hzToX = (hz: number) => (Math.log10(Math.max(MIN_HZ, hz) / MIN_HZ) / DECADES) * W;
const xToHz = (x: number) => MIN_HZ * 10 ** ((x / W) * DECADES);
const widthToY = (pct: number) => PAD + (1 - pct / MAX_WIDTH) * (H - 2 * PAD);

/** Stereo width over frequency. */
export const UTILITY_GRAPH = defineGraph({
  keys: ["width_pct", "mono_below_hz"],
  width: W,
  scene: (
    <>
      {[100, 1000, 10000].map((hz) => (
        <path key={hz} className="daw-graph__grid" d={`M${hzToX(hz)} 0V${H}`} />
      ))}
      {[0, 200].map((pct) => (
        <path key={pct} className="daw-graph__grid" d={`M0 ${widthToY(pct)}H${W}`} />
      ))}
      <path className="daw-graph__axis" d={`M0 ${widthToY(100)}H${W}`} />
      {[
        [100, "100"],
        [1000, "1k"],
        [10000, "10k"],
      ].map(([hz, text]) => (
        <text key={hz} className="daw-graph__label" x={Number(hz) < 10_000 ? hzToX(Number(hz)) + 3 : W - 3} y={H - 13} textAnchor={Number(hz) < 10_000 ? "start" : "end"}>
          {text}
        </text>
      ))}
      <path className="daw-graph__fill" data-part="fill" />
      <path className="daw-graph__curve-glow" data-part="curve-glow" />
      <path className="daw-graph__curve" data-part="curve" />
      <text className="daw-graph__value" data-part="hud" x={6} y={H - 26} textAnchor="start" />
    </>
  ),
  nodes: [
    {
      id: "width",
      badge: "W",
      tip: "Width",
      y: {
        key: "width_pct",
        toPx: (v) => widthToY(v.width_pct),
        toValue: (px) => (1 - (px - PAD) / (H - 2 * PAD)) * MAX_WIDTH,
      },
    },
    {
      id: "mono",
      badge: "M",
      tip: "Mono below",
      // The left edge is off.
      x: { key: "mono_below_hz", toPx: (v) => hzToX(v.mono_below_hz), toValue: (px) => (px < 1 ? 0 : xToHz(px)) },
    },
  ],
  draw(canvas, v) {
    const curve = tracePath(0, W, (x) => widthToY(utilitySideGain(v, xToHz(x)) * 100));
    canvas.path("curve", curve);
    canvas.path("curve-glow", curve);
    canvas.path("fill", `${curve}V${widthToY(0)}H0Z`);
    canvas.move("width", WIDTH_NODE_X, widthToY(v.width_pct));
    canvas.move("mono", Math.max(6, hzToX(v.mono_below_hz)), widthToY(0));
    canvas.toggle("mono", "daw-graph__node--off", v.mono_below_hz < MIN_MONO_BELOW_HZ);
    const mono = v.mono_below_hz < MIN_MONO_BELOW_HZ ? "" : ` · MONO < ${v.mono_below_hz.toFixed(0)} Hz`;
    canvas.text("hud", `${v.width_pct.toFixed(0)}%${mono}`);
  },
});
