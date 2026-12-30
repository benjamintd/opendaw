import { clamp, defineGraph, GRAPH_HEIGHT as H } from "./graphSpec";

/** Values of `style`, as in `arp_style` of `daw-model`. */
const [DOWN, UP_DOWN, DOWN_UP, ORDER, RANDOM, CHORD] = [1, 2, 3, 4, 5, 6];
const ACCENT = 2;
const FIXED = 1;

/** C, G, E: a chord whose order of keys is not that of its pitches. */
const PRESSED = [0, 7, 4];
const SORTED = [0, 4, 7];
const SHOWN_STEPS = 8;
const MAX_OCTAVES = 4;
/** Looks random; the engine has its own numbers for every plugin. */
const SHUFFLE = [5, 0, 7, 2, 10, 3, 8, 1];

export interface ArpStep {
  /** Semitones above the lowest note. */
  pitches: number[];
  accent: boolean;
}

/** What `crates/daw-dsp/src/arp.rs` plays for the chord, from the start of a pattern. */
export function arpPattern(style: number, octaves: number): ArpStep[] {
  const chord = style === ORDER ? PRESSED : SORTED;
  const notes = chord.length * octaves;
  const round = Math.max(1, 2 * notes - 2);
  const rising = (i: number) => (i < notes ? i : 2 * notes - 2 - i);
  const pitch = (choice: number) => chord[choice % chord.length] + 12 * Math.floor(choice / chord.length);
  return Array.from({ length: SHOWN_STEPS }, (_, step) => {
    const single = (choice: number, length = notes) => ({ pitches: [pitch(choice)], accent: step % length === 0 });
    switch (style) {
      case DOWN:
        return single(notes - 1 - (step % notes));
      case UP_DOWN:
        return single(rising(step % round), round);
      case DOWN_UP:
        return single(notes - 1 - rising(step % round), round);
      case RANDOM:
        return single(SHUFFLE[step] % notes);
      case CHORD:
        return { pitches: chord.map((p) => p + 12 * (step % octaves)), accent: step % 4 === 0 };
      default:
        return single(step % notes);
    }
  });
}

const W = 240;
const STEP_W = W / SHOWN_STEPS;
const TOP = 18;
const BOTTOM = H - 8;
const SPAN = 12 * MAX_OCTAVES;
const NOTE_H = 5;

const pitchToY = (semitones: number) => BOTTOM - ((semitones + 1) / SPAN) * (BOTTOM - TOP);
const octavesToY = (octaves: number) => pitchToY(12 * octaves - 5);
/** Where a step starts: every second one waits for the swing. */
const stepToX = (step: number, swingPct: number) =>
  (Math.floor(step / 2) * 2 + (step % 2) * (swingPct / 50)) * STEP_W;

const block = (x: number, y: number, w: number) => `M${x.toFixed(1)} ${y.toFixed(1)}h${w.toFixed(1)}v${NOTE_H}h${(-w).toFixed(1)}Z`;

/** Eight steps of a C major chord, with a node for gate and octaves. */
export const ARP_GRAPH = defineGraph({
  keys: ["style", "gate_pct", "octaves", "swing_pct", "velocity_mode", "fixed_vel"],
  width: W,
  scene: (
    <>
      {Array.from({ length: SHOWN_STEPS - 1 }, (_, i) => (
        <path key={i} className="daw-graph__grid" d={`M${(i + 1) * STEP_W} 0V${H}`} />
      ))}
      {[1, 2, 3].map((octave) => (
        <path key={octave} className="daw-graph__axis" d={`M0 ${pitchToY(12 * octave - 2.5)}H${W}`} />
      ))}
      <path className="daw-arp-note daw-arp-note--soft" data-part="soft" />
      <path className="daw-arp-note" data-part="loud" />
      <text className="daw-graph__value" data-part="hud" x={6} y={13} textAnchor="start" />
    </>
  ),
  nodes: [
    {
      id: "gate",
      badge: "G",
      tip: "Gate and octaves",
      x: {
        key: "gate_pct",
        toPx: (v) => (v.gate_pct / 100) * STEP_W,
        toValue: (px) => (px / STEP_W) * 100,
      },
      y: {
        key: "octaves",
        toPx: (v) => octavesToY(v.octaves),
        toValue: (px) => Math.round(((BOTTOM - px) / (BOTTOM - TOP)) * MAX_OCTAVES + 1 / 3),
      },
    },
  ],
  draw(canvas, v) {
    const octaves = clamp(Math.round(v.octaves), 1, MAX_OCTAVES);
    const accented = Math.round(v.velocity_mode) === ACCENT;
    let [soft, loud] = ["", ""];
    arpPattern(Math.round(v.style), octaves).forEach(({ pitches, accent }, step) => {
      const x = stepToX(step, v.swing_pct);
      const length = ((stepToX(step + 1, v.swing_pct) - x) * v.gate_pct) / 100;
      const notes = pitches.map((p) => block(x, pitchToY(p) - NOTE_H / 2, Math.min(length, W - x))).join("");
      if (accented && !accent) soft += notes;
      else loud += notes;
    });
    canvas.path("soft", soft);
    canvas.path("loud", loud);
    canvas.move("gate", (v.gate_pct / 100) * STEP_W, octavesToY(octaves));
    const velocity = Math.round(v.velocity_mode) === FIXED ? ` · vel ${Math.round(v.fixed_vel)}` : "";
    canvas.text("hud", `${v.gate_pct.toFixed(0)}% · ${octaves} oct${velocity}`);
  },
});
