/** Copy and paste of a range of automation (PRD 0012 §3.5), as pure functions. */

import { MAX_SONG_TICKS, type CellWriteDto, type EntityId, type PluginDescriptorDto, type PreviewTarget } from "../contracts";
import { automationTargetKey, clampAutomationTick, evalAutomationAt, type CompiledAutomationPoint } from "./automation";
import {
  automationLaneSpec,
  isCurved,
  rangeEditWrites,
  resample,
  type AutomationLaneSpec,
  type CurvePoint,
  type RangeContext,
  type RangeEdit,
} from "./automationRange";

export interface CopiedLane {
  /** As it was when copied. */
  readonly lane: AutomationLaneSpec;
  /** Ticks count from the start of the copied range. */
  readonly points: readonly CurvePoint[];
}

export interface AutomationClipboard {
  readonly kind: "automation";
  readonly lengthTicks: number;
  readonly lanes: readonly CopiedLane[];
}

/** The curve from `start` to `end`, with a point at both edges, in ticks from `start`. */
function sliceLane(
  lane: AutomationLaneSpec,
  old: readonly CompiledAutomationPoint[],
  start: number,
  end: number,
  ctx: RangeContext,
): CurvePoint[] {
  const flat = lane.stepped ? "step" : "linear";
  const ticks = [start, ...old.map((p) => p.tick).filter((tick) => tick > start && tick < end), end];
  const points: CurvePoint[] = [];
  ticks.forEach((tick, i) => {
    const next = old.findIndex((p) => p.tick > tick);
    const segment = next > 0 ? ([old[next - 1], old[next]] as const) : null;
    const curve = segment?.[0].curve ?? flat;
    const until = ticks[i + 1];
    const isCut = until !== undefined && segment !== null && (segment[0].tick !== tick || segment[1].tick !== until);
    if (until === tick) return;
    // Part of a curved shape is no such shape.
    if (isCut && isCurved(curve)) points.push(...resample(lane, segment, tick, until, ctx).slice(0, -1));
    else points.push({ tick, value: evalAutomationAt(old, ctx.tickToSample(tick)) ?? lane.staticValue, curve });
  });
  return points.map((p) => ({ ...p, tick: p.tick - start }));
}

/** The lanes between two ticks. Lanes without points are left out; `null` if there is nothing to copy. */
export function copyAutomationRange(
  targets: readonly PreviewTarget[],
  startTick: number,
  endTick: number,
  ctx: RangeContext,
  descriptors: readonly PluginDescriptorDto[],
): AutomationClipboard | null {
  const lanes: CopiedLane[] = [];
  for (const target of targets) {
    const lane = automationLaneSpec(ctx.song, target, descriptors);
    const old = lane && ctx.index.lanesByKey.get(lane.key);
    if (!lane || !old) continue;
    lanes.push({ lane, points: sliceLane(lane, old, startTick, endTick, ctx) });
  }
  return lanes.length > 0 ? { kind: "automation", lengthTicks: endTick - startTick, lanes } : null;
}

/** The range that the selected points span, on every lane that has one of them. */
export function copyAutomationPoints(
  ids: ReadonlySet<EntityId>,
  ctx: RangeContext,
  descriptors: readonly PluginDescriptorDto[],
): AutomationClipboard | null {
  const points = [...ids].map((id) => ctx.song.automation_points[id]).filter((p) => p && !p.deleted);
  const targets = new Set(points.map((p) => automationTargetKey(p.target)));
  const ticks = points.map((p) => clampAutomationTick(p.tick));
  if (ticks.length === 0) return null;
  return copyAutomationRange(
    [...targets].flatMap((key) => ctx.index.targetsByKey.get(key) ?? []),
    ticks.reduce((a, b) => Math.min(a, b)),
    ticks.reduce((a, b) => Math.max(a, b)),
    ctx,
    descriptors,
  );
}

/**
 * Puts the clipboard at `atTick` and replaces what is there. The curve around it stays. A single
 * lane goes on `onto`, if given: with the same values if it has the same scale, else at the same
 * height. Everything else goes on the lanes it came from.
 */
export function pasteAutomationWrites(
  clipboard: AutomationClipboard,
  atTick: number,
  ctx: RangeContext,
  descriptors: readonly PluginDescriptorDto[],
  onto?: PreviewTarget,
): CellWriteDto[] {
  const start = clampAutomationTick(atTick);
  const edits: RangeEdit[] = [];
  for (const { lane: from, points } of clipboard.lanes) {
    const target = clipboard.lanes.length === 1 && onto ? onto : from.previewTarget;
    const lane = automationLaneSpec(ctx.song, target, descriptors);
    if (!lane) continue;
    const sameScale =
      lane.taper.kind === from.taper.kind && lane.taper.min === from.taper.min && lane.taper.max === from.taper.max;
    edits.push({
      lane,
      startTick: start,
      endTick: start + clipboard.lengthTicks + 1,
      points: points
        .map(({ tick, value, curve }) => ({
          tick: start + tick,
          value: sameScale ? value : lane.taper.uToValue(from.taper.valueToU(value)),
          curve: lane.stepped ? ("step" as const) : curve,
        }))
        .filter((p) => p.tick <= MAX_SONG_TICKS),
      // One point on its own is a point, not a range: the curve goes through it.
      plain: clipboard.lengthTicks === 0,
    });
  }
  return rangeEditWrites(edits, ctx);
}
