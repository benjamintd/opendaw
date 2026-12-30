/**
 * Automation lane geometry, hit-testing, and taper-accurate Canvas 2D rendering (PRD 0012).
 * Pure: no React, no side effects, strictly legal ADR 0008 tokens.
 */

import type { EntityId, TrackDto } from "../contracts";
import type { CurvePoint } from "../state/automationRange";
import { curveShape } from "../state/curves";
import {
  evalAutomationAt,
  sanitizeAutomationValue,
  type AutomationIndex,
  type AutomationLaneMeta,
  type CompiledAutomationPoint,
} from "../state/automation";
import type { Ride } from "../state/automationRecorder";
import type { AutomationRow } from "./rowLayout";
import type { TaperCurve } from "./tapers";
import { rowY, sampleToX, xToSample, type TimelineView } from "./timelineView";
import { ALPHAS, COLORS, TYPOGRAPHY, hexWithAlpha, mixRgb24, mixRgb24WithAlpha } from "./tokens";

export const AUTO_LANE_PAD_Y_PX = 5;
export const AUTO_POINT_RADIUS_PX = 3.5;
const AUTO_POINT_HIT_RADIUS_PX = 7;
const AUTO_SEGMENT_HIT_DIST_PX = 6;
const CURVE_STEP_PX = 4;
const MAX_SUBDIVISIONS = 64;
const FONT_BADGE = `${TYPOGRAPHY.textXs.sizePx}px ${TYPOGRAPHY.fontMono}`;

export interface AutomationPointDraft {
  readonly id: EntityId;
  readonly tick: number;
  readonly value: number;
}

export interface AutomationStrokeDraft {
  readonly startTick: number;
  readonly endTick: number;
  readonly points: readonly CurvePoint[];
  readonly pointerX: number;
  readonly pointerY: number;
  readonly value: number;
  /** What the lane plays where it has no points. */
  readonly staticValue: number;
}

export interface AutomationDraft {
  readonly trackId: EntityId;
  readonly targetKey: string;
  readonly points: ReadonlyMap<EntityId, AutomationPointDraft>;
  /** Point being hovered or dragged, for live value tooltip rendering. */
  readonly activePointId: EntityId | null;
  /** Live preview of a draw-mode stroke replacing `[startTick, endTick)`. */
  readonly stroke?: AutomationStrokeDraft | null;
}

export interface AutomationLaneLayout {
  readonly track: TrackDto;
  readonly topPx: number;
  readonly heightPx: number;
  readonly meta: AutomationLaneMeta;
  readonly points: readonly CompiledAutomationPoint[];
}

export function laneVerticalSpan(topPx: number, heightPx: number): { yTop: number; yBottom: number; span: number } {
  const pad = Math.min(AUTO_LANE_PAD_Y_PX, Math.max(2, Math.floor(heightPx / 6)));
  const yTop = topPx + pad;
  const yBottom = Math.max(yTop + 1, topPx + heightPx - pad);
  return { yTop, yBottom, span: yBottom - yTop };
}

export function valueToLaneY(topPx: number, heightPx: number, taper: TaperCurve, value: number): number {
  const { yBottom, span } = laneVerticalSpan(topPx, heightPx);
  return yBottom - taper.valueToU(value) * span;
}

export function laneYToValue(
  topPx: number,
  heightPx: number,
  taper: TaperCurve,
  y: number,
  step: number | null,
): number {
  const { yTop, yBottom, span } = laneVerticalSpan(topPx, heightPx);
  const u = Math.min(1, Math.max(0, (yBottom - Math.min(yBottom, Math.max(yTop, y))) / span));
  return sanitizeAutomationValue(taper.uToValue(u), {
    min: taper.min,
    max: taper.max,
    step,
    isBool: taper.kind === "bool",
  });
}

/** Merges any active pointer drag draft into a lane's compiled points, preserving tick sort order. */
export function effectiveLanePoints(
  points: readonly CompiledAutomationPoint[],
  draft: AutomationDraft | null,
  targetKey: string,
  view: TimelineView,
): readonly CompiledAutomationPoint[] {
  if (!draft || draft.targetKey !== targetKey) return points;
  if (draft.stroke && draft.stroke.points.length > 0) {
    const { startTick, endTick, points: strokePoints, staticValue } = draft.stroke;
    const kept = points.filter((pt) => pt.tick < startTick || pt.tick >= endTick);
    // As `rangeEditWrites` does, hold the old curve at both edges.
    const oldAt = (tick: number): CurvePoint[] => {
      if (tick < 0 || kept.some((pt) => pt.tick === tick)) return [];
      const value = evalAutomationAt(points, view.tempo.tickToSample(tick)) ?? staticValue;
      return [{ tick, value, curve: points.filter((pt) => pt.tick <= tick).at(-1)?.curve ?? "linear" }];
    };
    const drawn = [...oldAt(startTick - 1), ...strokePoints, ...oldAt(endTick)];
    const preview: CompiledAutomationPoint[] = drawn.map((pt, i) => ({
      id: `draw-preview-${i}`,
      tick: pt.tick,
      sample: view.tempo.tickToSample(pt.tick),
      value: pt.value,
      curve: pt.curve,
    }));
    const merged = [...kept, ...preview];
    merged.sort((a, b) => (a.tick !== b.tick ? a.tick - b.tick : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return merged;
  }
  if (draft.points.size === 0) return points;
  const merged = points.map((pt) => {
    const d = draft.points.get(pt.id);
    if (!d) return pt;
    return {
      ...pt,
      tick: d.tick,
      sample: view.tempo.tickToSample(d.tick),
      value: d.value,
    };
  });
  merged.sort((a, b) => (a.tick !== b.tick ? a.tick - b.tick : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return merged;
}

function layoutAutomationRow(
  view: TimelineView,
  row: AutomationRow,
  index: AutomationIndex,
  draft: AutomationDraft | null,
): AutomationLaneLayout {
  const { track, lane: meta, heightPx } = row;
  const points = effectiveLanePoints(index.lanesByKey.get(meta.key) ?? [], draft, meta.key, view);
  return { track, topPx: rowY(view, row.topPx), heightPx, meta, points };
}

export function visibleAutomationLanes(
  view: TimelineView,
  index: AutomationIndex,
  draft: AutomationDraft | null,
): AutomationLaneLayout[] {
  return view.rows.tracks.flatMap(({ subRows }) =>
    subRows.flatMap((row) => {
      const topPx = rowY(view, row.topPx);
      const isVisible = topPx + row.heightPx >= view.lanesTopPx && topPx <= view.heightPx;
      return row.kind === "automation" && isVisible ? [layoutAutomationRow(view, row, index, draft)] : [];
    }),
  );
}

export type AutomationHit =
  | { kind: "auto-point"; lane: AutomationLaneLayout; point: CompiledAutomationPoint }
  | { kind: "auto-segment"; lane: AutomationLaneLayout; left: CompiledAutomationPoint; right: CompiledAutomationPoint }
  | { kind: "auto-baseline"; lane: AutomationLaneLayout }
  | { kind: "auto-lane"; lane: AutomationLaneLayout };

export function hitTestAutomation(
  view: TimelineView,
  row: AutomationRow,
  index: AutomationIndex,
  x: number,
  y: number,
): AutomationHit {
  const lane = layoutAutomationRow(view, row, index, null);
  const { points, meta, topPx, heightPx } = lane;

  // 1. Check points first (closest within hit radius).
  let closestPt: CompiledAutomationPoint | null = null;
  let closestDist = AUTO_POINT_HIT_RADIUS_PX;
  for (const pt of points) {
    const px = pt.tick * view.pxPerTick - view.scrollX;
    const py = valueToLaneY(topPx, heightPx, meta.taper, pt.value);
    const d = Math.hypot(x - px, y - py);
    if (d <= closestDist) {
      closestDist = d;
      closestPt = pt;
    }
  }
  if (closestPt) return { kind: "auto-point", lane, point: closestPt };

  // 2. Empty lane: check dashed static baseline.
  if (points.length === 0) {
    const baseY = valueToLaneY(topPx, heightPx, meta.taper, meta.defaultValue);
    if (Math.abs(y - baseY) <= AUTO_SEGMENT_HIT_DIST_PX) return { kind: "auto-baseline", lane };
    return { kind: "auto-lane", lane };
  }

  // 3. Check active curve at x (segment between two points, or flat extensions before first / after last).
  const sampleAtX = xToSample(view, x);
  const evalVal = evalAutomationAt(points, sampleAtX);
  if (evalVal !== null) {
    const curveY = valueToLaneY(topPx, heightPx, meta.taper, evalVal);
    if (Math.abs(y - curveY) <= AUTO_SEGMENT_HIT_DIST_PX) {
      // Find surrounding segment if strictly between two points.
      for (let i = 0; i < points.length - 1; i += 1) {
        const left = points[i];
        const right = points[i + 1];
        const x0 = left.tick * view.pxPerTick - view.scrollX;
        const x1 = right.tick * view.pxPerTick - view.scrollX;
        if (x >= x0 && x <= x1) {
          return { kind: "auto-segment", lane, left, right };
        }
      }
      return { kind: "auto-baseline", lane };
    }
  }

  return { kind: "auto-lane", lane };
}

/**
 * Draws all visible automation curves, fills, dashed static baselines,
 * point handles, and live drag value badge.
 */
export function drawAutomationLanes(
  ctx: CanvasRenderingContext2D,
  opts: {
    view: TimelineView;
    index: AutomationIndex;
    selectedIds: ReadonlySet<EntityId>;
    draft: AutomationDraft | null;
    hoveredPointId: EntityId | null;
    /** What is being written, by lane key. */
    rides?: ReadonlyMap<string, Ride>;
    playheadX?: number;
  },
): void {
  const { view, index, selectedIds, draft, hoveredPointId, rides, playheadX = 0 } = opts;
  for (const lane of visibleAutomationLanes(view, index, draft)) {
    drawSingleAutomationLane(ctx, view, lane, selectedIds, draft, hoveredPointId);
    const ride = rides?.get(lane.meta.key);
    if (ride) drawRide(ctx, view, lane, ride, playheadX);
  }
}

/** The pass being written, up to the playhead, over the curve that it is going to replace. */
function drawRide(
  ctx: CanvasRenderingContext2D,
  view: TimelineView,
  { topPx, heightPx, meta }: AutomationLaneLayout,
  { lane, samples, startTick }: Ride,
  playheadX: number,
): void {
  const xOf = (tick: number) => tick * view.pxPerTick - view.scrollX;
  const yOf = (value: number) => valueToLaneY(topPx, heightPx, meta.taper, value);
  const startX = xOf(startTick);
  // The last value is held. Just after a loop wrap, the playhead is before the samples.
  const endX = Math.max(playheadX, xOf(samples[samples.length - 1].tick));

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, topPx, view.widthPx, heightPx);
  ctx.clip();
  ctx.fillStyle = hexWithAlpha(COLORS.sem.record, ALPHAS.tint);
  ctx.fillRect(startX, topPx, endX - startX, heightPx);

  ctx.strokeStyle = COLORS.sem.record;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  let y = yOf(samples[0].value);
  let prevStep = lane.stepped || samples[0].curve === "step";
  ctx.moveTo(startX, y);
  for (const { tick, value, curve } of samples) {
    const x = xOf(tick);
    if (prevStep) ctx.lineTo(x, y);
    y = yOf(value);
    ctx.lineTo(x, y);
    prevStep = lane.stepped || curve === "step";
  }
  ctx.lineTo(endX, y);
  ctx.stroke();
  ctx.restore();
}

function drawSingleAutomationLane(
  ctx: CanvasRenderingContext2D,
  view: TimelineView,
  lane: AutomationLaneLayout,
  selectedIds: ReadonlySet<EntityId>,
  draft: AutomationDraft | null,
  hoveredPointId: EntityId | null,
): void {
  const { track, topPx, heightPx, meta, points } = lane;
  const { yBottom } = laneVerticalSpan(topPx, heightPx);
  const strokeColor = mixRgb24WithAlpha(track.color_rgb, COLORS.surface.inkBright, 0.25, ALPHAS.primary);
  const fillColor = mixRgb24WithAlpha(track.color_rgb, COLORS.surface.inkBright, 0.25, ALPHAS.tint);
  const mutedLineColor = mixRgb24WithAlpha(track.color_rgb, COLORS.surface.inkBright, 0.25, ALPHAS.muted);
  const solidAccent = mixRgb24(track.color_rgb, COLORS.surface.inkBright, 0.25);

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, topPx, view.widthPx, heightPx);
  ctx.clip();

  if (points.length === 0) {
    // Dashed static baseline at current parameter value.
    const y = Math.floor(valueToLaneY(topPx, heightPx, meta.taper, meta.defaultValue)) + 0.5;
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = mutedLineColor;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(view.widthPx, y);
    ctx.stroke();
    ctx.restore();
    return;
  }

  // Build piecewise curve vertices across the viewport, as daw-dsp interpolates in physical units.
  const verts = buildCurveVertices(view, lane);
  if (verts.length >= 2) {
    // Area fill under curve (--alpha-22)
    ctx.fillStyle = fillColor;
    ctx.beginPath();
    ctx.moveTo(verts[0][0], yBottom);
    for (const [vx, vy] of verts) ctx.lineTo(vx, vy);
    ctx.lineTo(verts[verts.length - 1][0], yBottom);
    ctx.closePath();
    ctx.fill();

    // Curve stroke (--alpha-92)
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(verts[0][0], verts[0][1]);
    for (let i = 1; i < verts.length; i += 1) ctx.lineTo(verts[i][0], verts[i][1]);
    ctx.stroke();
  }

  // Breakpoint handles
  let badgePoint: { x: number; y: number; text: string } | null = null;
  for (const pt of points) {
    const px = pt.tick * view.pxPerTick - view.scrollX;
    if (px < -10 || px > view.widthPx + 10) continue;
    const py = valueToLaneY(topPx, heightPx, meta.taper, pt.value);
    const isSelected = selectedIds.has(pt.id);
    const isHovered = hoveredPointId === pt.id;
    const isActiveDraft = draft?.activePointId === pt.id;
    const r = isSelected || isHovered || isActiveDraft ? AUTO_POINT_RADIUS_PX + 1 : AUTO_POINT_RADIUS_PX;

    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.fillStyle = isSelected ? COLORS.surface.inkBright : solidAccent;
    ctx.fill();
    ctx.lineWidth = isSelected ? 1.5 : 1;
    ctx.strokeStyle = isSelected ? COLORS.sem.mute : COLORS.surface.bg0;
    ctx.stroke();

    if (isActiveDraft || isHovered) {
      badgePoint = { x: px, y: py, text: meta.formatValue(pt.value) };
    }
  }

  if (draft?.targetKey === meta.key && draft.stroke) {
    badgePoint = {
      x: draft.stroke.pointerX,
      y: draft.stroke.pointerY,
      text: meta.formatValue(draft.stroke.value),
    };
  }

  if (badgePoint) {
    drawValueBadge(ctx, view.widthPx, topPx, badgePoint.x, badgePoint.y, badgePoint.text);
  }

  ctx.restore();
}

function buildCurveVertices(view: TimelineView, lane: AutomationLaneLayout): Array<[number, number]> {
  const { points, meta, topPx, heightPx } = lane;
  const verts: Array<[number, number]> = [];
  if (points.length === 0) return verts;

  const first = points[0];
  const firstX = first.tick * view.pxPerTick - view.scrollX;
  const firstY = valueToLaneY(topPx, heightPx, meta.taper, first.value);
  if (firstX > 0) verts.push([0, firstY]);
  verts.push([firstX, firstY]);

  const nonLinearTaper = meta.taper.kind !== "linear" && meta.taper.kind !== "bool";

  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const x0 = p0.tick * view.pxPerTick - view.scrollX;
    const x1 = p1.tick * view.pxPerTick - view.scrollX;
    const y0 = valueToLaneY(topPx, heightPx, meta.taper, p0.value);
    const y1 = valueToLaneY(topPx, heightPx, meta.taper, p1.value);

    // Skip segments completely outside the viewport cleanly while preserving edge continuity.
    if (x1 < -16) {
      verts[verts.length - 1] = [x1, y1];
      continue;
    }
    if (x0 > view.widthPx + 16) break;

    if (p0.curve === "step" || meta.taper.kind === "bool" || p1.sample <= p0.sample) {
      verts.push([x1, y0], [x1, y1]);
      continue;
    }

    if ((!nonLinearTaper && p0.curve === "linear") || Math.abs(p1.value - p0.value) < 1e-6 || x1 - x0 <= CURVE_STEP_PX) {
      verts.push([x1, y1]);
      continue;
    }

    // Sampled, as neither the shape nor the tapered axis is a straight line.
    const visStart = Math.max(0, x0);
    const visEnd = Math.min(view.widthPx, x1);
    const steps = Math.max(
      2,
      Math.min(MAX_SUBDIVISIONS, Math.ceil(Math.max(1, visEnd - visStart) / CURVE_STEP_PX)),
    );
    const s0 = p0.sample;
    const s1 = p1.sample;
    const spanS = s1 - s0;
    for (let k = 1; k < steps; k += 1) {
      const frac = k / steps;
      const sx = visStart + (visEnd - visStart) * frac;
      const sample = xToSample(view, sx);
      const t = Math.min(1, Math.max(0, (sample - s0) / spanS));
      const v = p0.value + (p1.value - p0.value) * curveShape(p0.curve, t);
      verts.push([sx, valueToLaneY(topPx, heightPx, meta.taper, v)]);
    }
    verts.push([x1, y1]);
  }

  const last = points[points.length - 1];
  const lastX = sampleToX(view, last.sample);
  const lastY = valueToLaneY(topPx, heightPx, meta.taper, last.value);
  if (lastX < view.widthPx) verts.push([view.widthPx, lastY]);
  return verts;
}

function drawValueBadge(
  ctx: CanvasRenderingContext2D,
  widthPx: number,
  laneTopPx: number,
  px: number,
  py: number,
  text: string,
): void {
  ctx.font = FONT_BADGE;
  const textW = ctx.measureText(text).width;
  const bw = Math.ceil(textW) + 8;
  const bh = 16;
  const bx = Math.min(widthPx - bw - 2, Math.max(2, Math.round(px - bw / 2)));
  const by = py - bh - 6 >= laneTopPx + 1 ? Math.round(py - bh - 6) : Math.round(py + 7);
  ctx.fillStyle = COLORS.surface.bg0;
  ctx.fillRect(bx, by, bw, bh);
  ctx.strokeStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.borderStrong);
  ctx.lineWidth = 1;
  ctx.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
  ctx.fillStyle = COLORS.surface.inkBright;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, bx + bw / 2, by + bh / 2 + 0.5);
}
