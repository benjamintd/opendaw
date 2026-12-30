import { SCALE_STEPS, scalePitch } from "../../audio/shared/midiFx";
import { isBlackKey } from "../../state/notes";
import { GRAPH_HEIGHT as H, defineGraph, signed } from "./graphSpec";

const W = 240;
const KEYS = 12;
const KEY_W = W / KEYS;
/** Notes come in at the top, and leave on the keys at the bottom. */
const IN_Y = 28;
const KEYS_Y = 104;
const DOT = 2.5;
/** Any octave in the middle of the range. */
const FIRST_PITCH = 60;

const keyToX = (key: number) => (key + 0.5) * KEY_W;
const dot = (x: number, y: number) => `M${x - DOT} ${y}a${DOT} ${DOT} 0 1 0 ${2 * DOT} 0a${DOT} ${DOT} 0 1 0 ${-2 * DOT} 0Z`;
const keyShape = (key: number) => {
  const inset = isBlackKey(key) ? 3 : 1;
  const height = (isBlackKey(key) ? 0.66 : 1) * (H - KEYS_Y - 6);
  return `M${key * KEY_W + inset} ${KEYS_Y}h${KEY_W - 2 * inset}v${height}h${2 * inset - KEY_W}Z`;
};

/** Where each of the twelve notes goes. */
export const SCALE_GRAPH = defineGraph({
  keys: ["root", "scale", "mode", "transpose_st"],
  width: W,
  scene: (
    <>
      {Array.from({ length: KEYS }, (_, key) => (
        <path key={key} className="daw-midi-key" d={keyShape(key)} />
      ))}
      <path className="daw-midi-note daw-midi-note--soft" data-part="scale" />
      <path className="daw-midi-note" data-part="root" />
      <path className="daw-graph__curve daw-graph__curve--faint" data-part="moved" />
      <path className="daw-graph__curve" data-part="kept" />
      <path className="daw-midi-note" data-part="dots" />
      <path className="daw-midi-key" data-part="dropped" />
      <text className="daw-graph__value" data-part="hud" x={6} y={13} textAnchor="start" />
    </>
  ),
  nodes: [],
  draw(canvas, values) {
    const v = {
      root: Math.round(values.root),
      scale: Math.round(values.scale),
      mode: Math.round(values.mode),
      transpose_st: 0,
    };
    const steps = SCALE_STEPS[v.scale];
    canvas.path("root", keyShape(v.root));
    canvas.path("scale", steps.slice(1).map((step) => keyShape((v.root + step) % KEYS)).join(""));
    let [kept, moved, dots, dropped] = ["", "", "", ""];
    for (let key = 0; key < KEYS; key++) {
      const to = scalePitch(FIRST_PITCH + key, v);
      if (to === null) {
        dropped += dot(keyToX(key), IN_Y);
        continue;
      }
      const line = `M${keyToX(key)} ${IN_Y}L${keyToX(to - FIRST_PITCH)} ${KEYS_Y - 4}`;
      if (to === FIRST_PITCH + key) kept += line;
      else moved += line;
      dots += dot(keyToX(key), IN_Y);
    }
    canvas.path("kept", kept);
    canvas.path("moved", moved);
    canvas.path("dots", dots);
    canvas.path("dropped", dropped);
    const transpose = Math.round(values.transpose_st);
    canvas.text("hud", transpose === 0 ? `${steps.length} notes` : `${steps.length} notes · ${signed(transpose, 0)} st first`);
  },
});
