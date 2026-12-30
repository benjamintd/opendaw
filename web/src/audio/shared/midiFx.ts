/**
 * What the MIDI effects do to a pitch and a velocity, as `crates/daw-dsp/src/{chord,scale,velocity}.rs` do it.
 * The editors draw it, and the graph reader finds out which samples a song can play.
 */

export interface MidiNote {
  pitch: number;
  velocity: number;
}

const MAX_MIDI = 127;
const clamp = (v: number, low: number, high: number) => Math.min(high, Math.max(low, v));

/** `SCALE_MASKS` of `daw-model`: semitones above the root, by the values of `scale`. */
export const SCALE_STEPS: readonly (readonly number[])[] = [
  [0, 2, 4, 5, 7, 9, 11],
  [0, 2, 3, 5, 7, 8, 10],
  [0, 2, 3, 5, 7, 9, 10],
  [0, 1, 3, 5, 7, 8, 10],
  [0, 2, 4, 6, 7, 9, 11],
  [0, 2, 4, 5, 7, 9, 10],
  [0, 2, 4, 7, 9],
  [0, 3, 5, 7, 10],
  [0, 3, 5, 6, 7, 10],
  [0, 2, 3, 5, 7, 8, 11],
];

const SNAP_UP = 1;
const FOLD = 2;
const FILTER = 3;

export interface ScaleValues {
  root: number;
  scale: number;
  mode: number;
  transpose_st: number;
}

/** The pitch that a note gets, or `null` if it is dropped. */
export function scalePitch(pitch: number, v: ScaleValues): number | null {
  const steps = SCALE_STEPS[v.scale];
  const moved = pitch + v.transpose_st;
  const step = (((moved - v.root) % 12) + 12) % 12;
  const isIn = (s: number) => steps.includes((s + 12) % 12);
  let [down, up] = [0, 0];
  while (!isIn(step - down)) down += 1;
  while (!isIn(step + up)) up += 1;
  if (v.mode === FILTER && down !== 0) return null;
  const goesUp = v.mode === SNAP_UP || (v.mode === FOLD && (up < down || (up === down && step > 6)));
  const out = goesUp ? moved + up : moved - down;
  return out >= 0 && out <= MAX_MIDI ? out : null;
}

export interface VelocityValues {
  out_low: number;
  out_high: number;
  drive: number;
  fixed_mode: number;
}

const DRIVE_DEPTH = 0.45;

/** The curve of a velocity effect, before it becomes a whole number. */
export function velocityCurve(velocity: number, v: VelocityValues): number {
  if (v.fixed_mode >= 0.5) return v.out_high;
  const x = (clamp(velocity, 1, MAX_MIDI) - 1) / (MAX_MIDI - 1);
  const middle = 0.5 + (DRIVE_DEPTH * v.drive) / 100;
  const bent = x / ((1 / middle - 2) * (1 - x) + 1);
  return v.out_low + bent * (v.out_high - v.out_low);
}

/** The velocity that a note gets, before the random part. */
export const curvedVelocity = (velocity: number, v: VelocityValues): number => Math.floor(velocityCurve(velocity, v) + 0.5);

export const chordVelocity = (velocity: number, scalePct: number): number =>
  clamp(Math.floor((velocity * scalePct + 50) / 100), 1, MAX_MIDI);

/** Lowest and highest value of a whole-number parameter of one plugin: automation can move between its points. */
export type ParamRange = (paramId: number, fallback: number) => [number, number];

/** `BuiltinPluginKind`. A note length changes neither pitch nor velocity. */
const [CHORD_KIND, SCALE_KIND, VELOCITY_KIND] = [18, 19, 20];

const span = ([low, high]: [number, number]) => Array.from({ length: high - low + 1 }, (_, i) => low + i);

/** Every note that a chord, a scale or a velocity effect can make of `notes`. Others leave them as they are. */
export function reachedNotes(notes: Iterable<MidiNote>, kind: number, range: ParamRange): Map<string, MidiNote> {
  const out = new Map<string, MidiNote>();
  const add = (pitch: number, velocity: number) => {
    if (pitch >= 0 && pitch <= MAX_MIDI) out.set(`${pitch}:${velocity}`, { pitch, velocity });
  };
  if (kind === CHORD_KIND) {
    const defaults = [4, 7, 0, 0, 0];
    const shifts = new Set(defaults.flatMap((shift, i) => span(range(i + 1, shift))));
    shifts.delete(0);
    const scales = range(6, 100);
    for (const { pitch, velocity } of notes) {
      add(pitch, velocity);
      const velocities = span([chordVelocity(velocity, scales[0]), chordVelocity(velocity, scales[1])]);
      for (const shift of shifts) for (const v of velocities) add(pitch + shift, v);
    }
  } else if (kind === SCALE_KIND) {
    const [roots, scales, modes, transposes] = [1, 2, 3, 4].map((id) => span(range(id, 0)));
    const pitches = new Map<number, Set<number>>();
    const mapped = (pitch: number) => {
      const found = new Set<number>();
      for (const root of roots)
        for (const scale of scales)
          for (const mode of modes)
            for (const transpose_st of transposes) {
              const to = scalePitch(pitch, { root, scale, mode, transpose_st });
              if (to !== null) found.add(to);
            }
      return found;
    };
    for (const { pitch, velocity } of notes) {
      if (!pitches.has(pitch)) pitches.set(pitch, mapped(pitch));
      for (const to of pitches.get(pitch)!) add(to, velocity);
    }
  } else if (kind === VELOCITY_KIND) {
    const [lows, highs, drives, randoms, fixed] = [range(1, 1), range(2, 127), range(3, 0), range(4, 0), range(5, 0)];
    const random = randoms[1];
    for (const { pitch, velocity } of notes) {
      // It never falls while a setting rises, so the ends give the ends.
      const ends = span(fixed).map((fixed_mode) =>
        [0, 1].map((end) =>
          curvedVelocity(velocity, { out_low: lows[end], out_high: highs[end], drive: drives[end], fixed_mode }),
        ),
      );
      // With a range that is turned around, more drive is less.
      for (const drive of drives) {
        ends.push([0, 1].map((end) => curvedVelocity(velocity, { out_low: lows[end], out_high: highs[end], drive, fixed_mode: fixed[0] })));
      }
      const all = ends.flat();
      const low = clamp(Math.min(...all) - random, 1, MAX_MIDI);
      const high = clamp(Math.max(...all) + random, 1, MAX_MIDI);
      for (const v of span([low, high])) add(pitch, v);
    }
  } else {
    for (const { pitch, velocity } of notes) add(pitch, velocity);
  }
  return out;
}
