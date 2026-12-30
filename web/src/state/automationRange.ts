/**
 * Replaces a range of an automation lane, and leaves the curve outside it as it was (PRD 0012
 * §3.5). Recorded passes and pasted ranges both end up here.
 */

import {
  AutomationCurveTag,
  AutomationField,
  MAX_SONG_TICKS,
  MAX_WRITES_PER_BATCH,
  TableId,
  type AutomationCurve,
  type AutomationTargetDto,
  type CellWriteDto,
  type PluginDescriptorDto,
  type PreviewTarget,
  type SongStateDto,
} from "../contracts";
import type { TaperCurve } from "../ui/tapers";
import {
  automationTargetBounds,
  automationTargetKey,
  clampAutomationTick,
  evalAutomationAt,
  previewToAutomationTarget,
  sanitizeAutomationValue,
  trackAutomationTargets,
  type AutomationIndex,
  type CompiledAutomationPoint,
} from "./automation";
import { automationTrackId } from "./automationLanes";
import { generateUuidV7 } from "./id";
import { thinRuns } from "./automationThinning";
import { cellWrite, newAutomationPointWrites } from "./writes";

const WRITES_PER_POINT = 5;
export const MAX_NEW_POINTS_PER_BATCH = Math.floor(MAX_WRITES_PER_BATCH / WRITES_PER_POINT);
/** With more points to delete than this, there is no room for new ones, and it takes several batches. */
const MAX_TOMBSTONES_PER_BATCH = 1_000;
/** How finely a curved segment is sampled when a range cuts it. */
const RESAMPLE_STEPS = 32;
const RESAMPLE_POINTS = 8;

/** What a lane is, whether or not it has points yet. */
export interface AutomationLaneSpec {
  readonly key: string;
  readonly target: AutomationTargetDto;
  readonly previewTarget: PreviewTarget;
  readonly taper: TaperCurve;
  /** Bool, enum and other stepped parameters never glide. */
  readonly stepped: boolean;
  /** The value of the control where nothing is automated. */
  readonly staticValue: number;
  readonly bounds: NonNullable<ReturnType<typeof automationTargetBounds>>;
}

export interface CurvePoint {
  readonly tick: number;
  readonly value: number;
  /** Shape from here to the next point. */
  readonly curve: AutomationCurve;
}

export interface RangeEdit {
  readonly lane: AutomationLaneSpec;
  /** What is in `[startTick, endTick)` goes; from `endTick` on the curve is the old one again. */
  readonly startTick: number;
  readonly endTick: number;
  /** In ascending ticks, inside the range. */
  readonly points: readonly CurvePoint[];
  /** The number of points to aim for; without it every point stays. Steps always do. */
  readonly thinTo?: number;
  /** The curve goes through the points, and is not held at both edges of the range. */
  readonly plain?: boolean;
}

export interface RangeContext {
  readonly song: SongStateDto;
  readonly index: AutomationIndex;
  tickToSample(tick: number): number;
}

/** `null` if the target is gone. */
export function automationLaneSpec(
  song: SongStateDto,
  previewTarget: PreviewTarget,
  descriptors: readonly PluginDescriptorDto[],
): AutomationLaneSpec | null {
  const target = previewToAutomationTarget(previewTarget);
  const key = automationTargetKey(target);
  const trackId = automationTrackId(song, previewTarget);
  const bounds = automationTargetBounds(song, target, descriptors);
  const meta = trackId && trackAutomationTargets(song, trackId, descriptors, new Set()).find((t) => t.key === key);
  if (!meta || !bounds) return null;
  return {
    key,
    target,
    previewTarget,
    taper: meta.taper,
    stepped: meta.defaultCurve === "step",
    staticValue: meta.defaultValue,
    bounds,
  };
}

export const isCurved = (curve: AutomationCurve) => curve !== "linear" && curve !== "step";

/** Consecutive new points. */
interface Run {
  readonly lane: AutomationLaneSpec;
  readonly points: readonly CurvePoint[];
  readonly thin: boolean;
  /** The first point is one that the lane has already. */
  readonly startsOnOld: boolean;
}

/** Linear points along a curved segment, both ends included. */
export function resample(
  lane: AutomationLaneSpec,
  segment: readonly [CompiledAutomationPoint, CompiledAutomationPoint],
  fromTick: number,
  toTick: number,
  ctx: Pick<RangeContext, "tickToSample">,
): CurvePoint[] {
  const points: CurvePoint[] = [];
  for (let i = 0; i <= RESAMPLE_STEPS; i += 1) {
    const tick = Math.round(fromTick + ((toTick - fromTick) * i) / RESAMPLE_STEPS);
    if (tick === points.at(-1)?.tick) continue;
    const value = evalAutomationAt(segment, ctx.tickToSample(tick)) ?? lane.staticValue;
    points.push({ tick, value, curve: "linear" });
  }
  return points;
}

/** The writes for all `edits`, which are for different lanes. They fit in one batch if that is possible at all. */
export function rangeEditWrites(edits: readonly RangeEdit[], ctx: RangeContext): CellWriteDto[] {
  const changes: CellWriteDto[] = [];
  const runs: Run[] = [];
  let comfortablePoints = 0;
  const byKey = new Map(edits.map((e) => [e.lane.key, e]));
  for (const pt of Object.values(ctx.song.automation_points)) {
    if (pt.deleted) continue;
    const edit = byKey.get(automationTargetKey(pt.target));
    const tick = clampAutomationTick(pt.tick);
    if (!edit || tick < edit.startTick || tick >= edit.endTick) continue;
    changes.push(cellWrite(TableId.Automation, pt.id, AutomationField.Deleted, { type: "bool", value: true }));
  }
  const tombstones = changes.length;

  for (const { lane, startTick, endTick, points, thinTo, plain } of edits) {
    const old = ctx.index.lanesByKey.get(lane.key) ?? [];
    const oldValue = (tick: number) => evalAutomationAt(old, ctx.tickToSample(tick)) ?? lane.staticValue;
    const single = (tick: number, curve: AutomationCurve) =>
      runs.push({ lane, points: [{ tick, value: oldValue(tick), curve }], thin: false, startsOnOld: false });

    // Hold the old curve up to the last tick before the range.
    const next = old.findIndex((p) => p.tick >= startTick);
    const before = next < 0 ? old.at(-1) : old[next - 1];
    const anchorTick = startTick - 1;
    if (plain) {
      // The first point of a lane does not move what comes before it.
      if (old.length === 0 && startTick > 0) single(0, lane.stepped ? "step" : "linear");
    } else if (anchorTick >= 0 && before?.tick !== anchorTick && before?.curve !== "step") {
      if (before && next >= 0 && isCurved(before.curve)) {
        // Cut short, the shape would be another one: draw what is left of it.
        changes.push(
          cellWrite(TableId.Automation, before.id, AutomationField.Curve, {
            type: "enum_tag",
            value: AutomationCurveTag.Linear,
          }),
        );
        const left = resample(lane, [before, old[next]], before.tick, anchorTick, ctx);
        runs.push({ lane, points: left, thin: true, startsOnOld: true });
        comfortablePoints += RESAMPLE_POINTS;
      } else single(anchorTick, lane.stepped || points[0]?.curve === "step" ? "step" : "linear");
    }

    if (thinTo === undefined) runs.push({ lane, points, thin: false, startsOnOld: false });
    else {
      // Every step stays, and only the lines between them are thinned.
      for (let from = 0; from < points.length; ) {
        const step = points[from].curve === "step";
        let to = from + 1;
        while (to < points.length && (points[to].curve === "step") === step) to += 1;
        runs.push({ lane, points: points.slice(from, to), thin: !step, startsOnOld: false });
        from = to;
      }
    }
    comfortablePoints += thinTo ?? 0;

    if (!plain && endTick <= MAX_SONG_TICKS && !old.some((p) => p.tick === endTick)) {
      const after = old.findIndex((p) => p.tick > endTick);
      const from = after > 0 ? old[after - 1] : undefined;
      if (from && isCurved(from.curve)) {
        const right = resample(lane, [from, old[after]], endTick, old[after].tick, ctx);
        // The last one is the old point itself.
        runs.push({ lane, points: right.slice(0, -1), thin: true, startsOnOld: false });
        comfortablePoints += RESAMPLE_POINTS;
      } else single(endTick, from?.curve ?? (lane.stepped ? "step" : "linear"));
    }
  }

  // Both ends of a run stay, and so does all of one that is not thinned.
  const fixed = runs.reduce(
    (sum, r) => sum + (r.thin ? Math.min(2, r.points.length) : r.points.length) - (r.startsOnOld ? 1 : 0),
    0,
  );
  const roomForWrites = tombstones > MAX_TOMBSTONES_PER_BATCH ? MAX_WRITES_PER_BATCH : MAX_WRITES_PER_BATCH - changes.length;
  const kept = thinRuns(
    runs.map(({ lane, points, thin }) => ({
      points: thin ? points.map((p) => ({ x: ctx.tickToSample(p.tick), value: p.value })) : [],
      taper: lane.taper,
    })),
    {
      maxPoints: Math.min(MAX_NEW_POINTS_PER_BATCH, Math.floor(roomForWrites / WRITES_PER_POINT)) - fixed,
      comfortablePoints,
    },
  );

  runs.forEach(({ lane, points, thin, startsOnOld }, i) => {
    points.forEach((p, k) => {
      if ((thin && !kept[i][k]) || (startsOnOld && k === 0)) return;
      changes.push(
        ...newAutomationPointWrites(generateUuidV7(), {
          target: lane.target,
          tick: p.tick,
          value: sanitizeAutomationValue(p.value, lane.bounds),
          curve: p.curve,
        }),
      );
    });
  });
  return changes;
}
