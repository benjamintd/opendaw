/**
 * Records rides of live parameters as automation passes (PRD 0012 §3.5, PRD 0021 §2.5).
 *
 * A state machine without a clock, a transport or a song: every call says where the song is. It
 * does not know what moves a control either, a pointer or a MIDI controller.
 */

import { CANONICAL_SAMPLE_RATE_HZ, MAX_SONG_TICKS, PPQ } from "../contracts";
import type { AutomationLaneSpec, CurvePoint, RangeEdit } from "./automationRange";
import { thinRuns } from "./automationThinning";

export type AutomationMode = "read" | "touch" | "latch";

/** Where the song is. Every wrap of the loop starts another pass. */
export interface SongPosition {
  readonly pass: number;
  readonly tick: number;
  /** `null` while no loop is ahead. */
  readonly loop: { readonly startTick: number; readonly endTick: number } | null;
}

export interface RideSample {
  tick: number;
  value: number;
  /** `"step"` for stepped lanes or discrete MIDI button writes (PRD 0021 §2.5). */
  curve?: "linear" | "step";
}

export interface FinishedPass {
  readonly lane: AutomationLaneSpec;
  readonly startTick: number;
  /** Where the control was let go. */
  readonly endTick: number;
  readonly samples: readonly RideSample[];
  /** The curve has to be back here at the latest: the song did not go on past the loop end. */
  readonly limitTick: number | null;
}

export interface Ride {
  readonly lane: AutomationLaneSpec;
  /** Goes on without a hand on the control. */
  latched: boolean;
  held: boolean;
  value: number;
  pass: number;
  startTick: number;
  /** Bounded; the last one is the latest change, not the latest moment. */
  samples: RideSample[];
}

/** Per ride. Above it, the samples that matter least go. */
export const MAX_RIDE_SAMPLES = 4_096;
/** After a rest of this length the value held still, and did not glide to the next one. */
const REST_TICKS = PPQ / 10;
export const PUNCH_OUT_RAMP_SAMPLES = CANONICAL_SAMPLE_RATE_HZ / 10;
const THIN_POINTS_PER_BEAT = 2;
const MIN_THIN_POINTS = 16;

export class AutomationRecorder {
  private readonly active = new Map<string, Ride>();

  get rides(): ReadonlyMap<string, Ride> {
    return this.active;
  }

  /** Moves a control, and punches in if it is not being recorded yet. `latched` rides outlive the hand. */
  move(
    lane: AutomationLaneSpec,
    value: number,
    at: SongPosition,
    latched: boolean,
    curve?: "linear" | "step",
  ): FinishedPass[][] {
    const finished = this.advance(at);
    const sampleCurve: "linear" | "step" = lane.stepped || curve === "step" ? "step" : "linear";
    const ride = this.active.get(lane.key);
    if (ride) {
      ride.held = true;
      ride.latched = latched;
      ride.value = value;
      this.capture(ride, at.pass < ride.pass ? 0 : at.tick, sampleCurve);
    } else {
      this.active.set(lane.key, {
        lane,
        latched,
        held: true,
        value,
        pass: at.pass,
        startTick: at.tick,
        samples: [{ tick: at.tick, value, curve: sampleCurve }],
      });
    }
    return finished;
  }

  /** Marks active rides as no longer held without finishing them yet (e.g. controller CC on loop wrap). */
  unhold(keys: Iterable<string>): void {
    for (const key of keys) {
      const ride = this.active.get(key);
      if (ride) ride.held = false;
    }
  }

  /** The hand leaves these controls: touched ones punch out together, latched ones stay where they are. */
  release(keys: Iterable<string>, at: SongPosition): FinishedPass[][] {
    const finished = this.advance(at);
    const out: string[] = [];
    for (const key of keys) {
      const ride = this.active.get(key);
      if (!ride) continue;
      ride.held = false;
      if (!ride.latched) out.push(key);
    }
    return [...finished, this.finish(out, at)].filter((group) => group.length > 0);
  }

  /** Finishes a pass where the loop wraps, and starts the next one if the control is still held. */
  advance(at: SongPosition): FinishedPass[][] {
    const finished: FinishedPass[][] = [];
    for (;;) {
      const group: FinishedPass[] = [];
      for (const [key, ride] of [...this.active]) {
        if (ride.pass >= at.pass) continue;
        const from = at.loop?.startTick ?? at.tick;
        const to = at.loop?.endTick ?? ride.samples.at(-1)!.tick + 1;
        group.push(finishedPass(ride, Math.max(ride.startTick, to - 1), Math.max(ride.startTick + 1, to)));
        if (!ride.held) {
          this.active.delete(key);
          continue;
        }
        // After a long silence, one pass at the held value stands for all that were missed.
        const lastCurve = ride.samples.at(-1)?.curve;
        ride.pass = Math.max(ride.pass + 1, at.pass - 1);
        ride.startTick = from;
        ride.samples = [{ tick: from, value: ride.value, ...(lastCurve ? { curve: lastCurve } : {}) }];
      }
      if (group.length === 0) return finished;
      finished.push(group);
    }
  }

  /** Stop, seek, or a mode that no longer records: ends these rides, or all, whoever holds them. */
  finish(keys: Iterable<string>, at: SongPosition | null): FinishedPass[] {
    const group: FinishedPass[] = [];
    for (const key of [...keys]) {
      const ride = this.active.get(key);
      if (!ride) continue;
      this.active.delete(key);
      const last = ride.samples.at(-1)!.tick;
      const endTick = at && at.pass >= ride.pass ? Math.max(last, at.tick) : last;
      const loopEnd = at?.loop?.endTick;
      group.push(finishedPass(ride, endTick, loopEnd !== undefined && loopEnd > endTick ? loopEnd : null));
    }
    return group;
  }

  private capture(ride: Ride, tick: number, sampleCurve: "linear" | "step"): void {
    const { samples, value, lane } = ride;
    const last = samples.at(-1)!;
    const isStep = lane.stepped || sampleCurve === "step";
    // Events may arrive a little out of order; time does not go back.
    const at = Math.max(tick, last.tick);
    if (isStep && value === last.value && (lane.stepped || last.curve === "step")) return;
    if (at === last.tick) {
      last.value = value;
      last.curve = sampleCurve;
      return;
    }
    // Up to a step the old value holds; nothing leads into it.
    if (isStep) last.curve = "step";
    else if (last.curve !== "step" && at - last.tick > REST_TICKS && value !== last.value) {
      samples.push({ tick: at - REST_TICKS / 2, value: last.value, curve: "linear" });
    }
    samples.push({ tick: at, value, curve: sampleCurve });
    if (samples.length < MAX_RIDE_SAMPLES) return;
    // Nobody hears single steps at such a rate. The first and the last one stay.
    const allStepped = lane.stepped || samples.every((s) => s.curve === "step");
    const kept = allStepped
      ? samples.map((_, i) => i % 2 === 0 || i === samples.length - 1)
      : thinRuns([{ points: samples.map((s) => ({ x: s.tick, value: s.value })), taper: lane.taper }], {
          maxPoints: MAX_RIDE_SAMPLES / 2,
          comfortablePoints: MAX_RIDE_SAMPLES / 2,
          epsilonU: 0,
        })[0];
    ride.samples = samples.filter((_, i) => kept[i]);
  }
}

const finishedPass = (ride: Ride, endTick: number, limitTick: number | null): FinishedPass => ({
  lane: ride.lane,
  startTick: ride.startTick,
  endTick,
  samples: ride.samples,
  limitTick,
});

/** The pass as it goes on the lane, with the way back to the old curve. */
export function passEdit(
  pass: FinishedPass,
  tempo: { tickToSample(tick: number): number; sampleToTick(sample: number): number },
): RangeEdit {
  const { lane, startTick, samples, limitTick } = pass;
  const last = samples.at(-1)!;
  const outTick = Math.max(pass.endTick, last.tick);
  const points: CurvePoint[] = samples.map(({ tick, value, curve = "linear" }) => ({
    tick,
    value,
    curve: lane.stepped ? "step" : curve,
  }));
  const endsOnStep = points.at(-1)!.curve === "step";
  // From a step it goes back at once: between two choices, or two states of a button, there is nothing to ramp through.
  const backTick = endsOnStep
    ? outTick + 1
    : Math.round(tempo.sampleToTick(tempo.tickToSample(outTick) + PUNCH_OUT_RAMP_SAMPLES));
  if (!endsOnStep && outTick > last.tick) points.push({ tick: outTick, value: last.value, curve: "linear" });
  const beats = (outTick - startTick) / PPQ;
  return {
    lane,
    startTick,
    endTick: Math.min(limitTick ?? MAX_SONG_TICKS + 1, Math.max(outTick + 1, backTick)),
    points,
    thinTo: lane.stepped ? undefined : Math.max(MIN_THIN_POINTS, Math.round(beats * THIN_POINTS_PER_BEAT)),
  };
}
