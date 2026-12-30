import { velocityCurve } from "../../audio/shared/midiFx";
import { GRAPH_HEIGHT as H, clamp, defineGraph, tracePath } from "./graphSpec";

/** Square: velocity in to the right, velocity out upwards. */
const W = H;
const MAX = 127;
const MIDDLE = (1 + MAX) / 2;
const DRIVE_DEPTH = 0.45;

const inToX = (velocity: number) => ((velocity - 1) / (MAX - 1)) * W;
const xToIn = (px: number) => 1 + (px / W) * (MAX - 1);
const outToY = (velocity: number) => H - ((velocity - 1) / (MAX - 1)) * H;
const yToOut = (px: number) => 1 + ((H - px) / H) * (MAX - 1);
const EDGE_PX = 8;

export const VELOCITY_GRAPH = defineGraph({
  keys: ["out_low", "out_high", "drive", "random", "fixed_mode"],
  width: W,
  scene: (
    <>
      {[32, 96].map((v) => (
        <path key={v} className="daw-graph__grid" d={`M${inToX(v)} 0V${H}M0 ${outToY(v)}H${W}`} />
      ))}
      <path className="daw-graph__axis" d={`M${inToX(MIDDLE)} 0V${H}M0 ${outToY(MIDDLE)}H${W}`} />
      <path className="daw-graph__guide" d={`M0 ${H}L${W} 0`} />
      <path className="daw-graph__fill" data-part="random" />
      <path className="daw-graph__curve" data-part="curve" />
      <text className="daw-graph__value" data-part="hud" x={6} y={13} textAnchor="start" />
    </>
  ),
  nodes: [
    {
      id: "low",
      badge: "L",
      tip: "Lowest velocity",
      y: { key: "out_low", toPx: (v) => outToY(v.out_low), toValue: (px, v) => (v.fixed_mode >= 0.5 ? null : yToOut(px)) },
    },
    {
      id: "drive",
      badge: "D",
      tip: "Drive",
      y: {
        key: "drive",
        toPx: (v) => outToY(velocityCurve(MIDDLE, v)),
        toValue: (px, v) => {
          const range = v.out_high - v.out_low;
          if (v.fixed_mode >= 0.5 || Math.abs(range) < 1) return null;
          return (((yToOut(px) - v.out_low) / range - 0.5) / DRIVE_DEPTH) * 100;
        },
      },
    },
    {
      id: "high",
      badge: "H",
      tip: "Highest velocity",
      y: { key: "out_high", toPx: (v) => outToY(v.out_high), toValue: yToOut },
    },
  ],
  draw(canvas, v) {
    const outAt = (px: number, add = 0) => outToY(clamp(velocityCurve(xToIn(px), v) + add, 1, MAX));
    canvas.path("curve", tracePath(0, W, (x) => outAt(x)));
    const random = Math.round(v.random);
    const upper = tracePath(0, W, (x) => outAt(x, random));
    const lower = tracePath(0, W, (x) => outAt(W - x, -random)).replace(/[ML]([\d.]+)/g, (_, x: string) => `L${(W - Number(x)).toFixed(1)}`);
    canvas.path("random", random > 0 ? `${upper}${lower}Z` : "");
    const inside = (y: number) => clamp(y, EDGE_PX, H - EDGE_PX);
    canvas.move("low", EDGE_PX, inside(outAt(0)));
    canvas.move("drive", W / 2, inside(outAt(W / 2)));
    canvas.move("high", W - EDGE_PX, inside(outAt(W)));
    for (const node of ["low", "drive"]) canvas.toggle(node, "daw-graph__node--off", v.fixed_mode >= 0.5);
    canvas.text("hud", v.fixed_mode >= 0.5 ? `${Math.round(v.out_high)}` : `${Math.round(v.out_low)}–${Math.round(v.out_high)}`);
  },
});
