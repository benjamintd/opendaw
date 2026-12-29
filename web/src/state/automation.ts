/**
 * Pure automation lane indexing, evaluation, and parameter metadata (PRD 0012).
 *
 * Matches `daw-graph` (same-tick highest-EntityId dedup, domain clamp) and
 * `daw-dsp/src/engine.rs` (`eval_automation_lane`, which moves in physical units along the curve).
 */

import {
  MAX_ROUTE_GAIN_DB,
  MAX_SONG_TICKS,
  MAX_TRACK_GAIN_DB,
  MIN_GAIN_DB,
  pluginParamKey,
  previewTargetKey,
  type AutomationCurve,
  type AutomationTargetDto,
  type EntityId,
  type PluginDescriptorDto,
  type PreviewTarget,
  type SongStateDto,
} from "../contracts";
import { formatDb, formatPan, formatParamValue } from "../ui/meters";
import { createFaderTaper, createPanTaper, createParamTaper, type TaperCurve } from "../ui/tapers";
import { curveShape } from "./curves";
import { compareByRankAndId } from "./id";
import { TempoMap } from "./tempoMap";

const TRACK_GAIN_TAPER = createFaderTaper("track");
const ROUTE_GAIN_TAPER = createFaderTaper("route");
const TRACK_PAN_TAPER = createPanTaper();

export interface CompiledAutomationPoint {
  readonly id: EntityId;
  readonly tick: number;
  readonly sample: number;
  readonly value: number;
  readonly curve: AutomationCurve;
}

export interface AutomationLaneMeta {
  readonly target: AutomationTargetDto;
  readonly previewTarget: PreviewTarget;
  readonly key: string;
  readonly trackId: EntityId;
  readonly label: string;
  readonly taper: TaperCurve;
  readonly defaultValue: number;
  readonly formatValue: (v: number) => string;
  readonly step: number | null;
  readonly defaultCurve: AutomationCurve;
  readonly hasPoints: boolean;
}

export interface AutomationIndex {
  readonly lanesByKey: ReadonlyMap<string, readonly CompiledAutomationPoint[]>;
  readonly targetsByKey: ReadonlyMap<string, PreviewTarget>;
  readonly automatedKeys: ReadonlySet<string>;
}

export function automationTargetToPreview(target: AutomationTargetDto): PreviewTarget {
  switch (target.type) {
    case "track_gain":
      return { kind: "track_gain", trackId: target.value };
    case "track_pan":
      return { kind: "track_pan", trackId: target.value };
    case "route_gain":
      return { kind: "route_gain", routeId: target.value };
    case "plugin_param":
      return { kind: "plugin_param", pluginId: target.value.plugin_id, paramId: target.value.param_id };
  }
}

export function previewToAutomationTarget(target: PreviewTarget): AutomationTargetDto {
  switch (target.kind) {
    case "track_gain":
      return { type: "track_gain", value: target.trackId };
    case "track_pan":
      return { type: "track_pan", value: target.trackId };
    case "route_gain":
      return { type: "route_gain", value: target.routeId };
    case "plugin_param":
      return { type: "plugin_param", value: { plugin_id: target.pluginId, param_id: target.paramId } };
  }
}

export function automationTargetKey(target: AutomationTargetDto): string {
  return previewTargetKey(automationTargetToPreview(target));
}

export function clampAutomationTick(tick: number): number {
  if (!Number.isFinite(tick)) return 0;
  return Math.min(MAX_SONG_TICKS, Math.max(0, Math.round(tick)));
}

/** Clamps, quantizes bool/stepped parameters, rounds to f32, and normalizes -0 -> 0. */
export function sanitizeAutomationValue(
  value: number,
  bounds: { min: number; max: number; step?: number | null; isBool?: boolean },
): number {
  let v = Number.isFinite(value) ? value : bounds.min;
  v = Math.min(bounds.max, Math.max(bounds.min, v));
  if (bounds.isBool) {
    v = v >= 0.5 ? 1 : 0;
  } else if (bounds.step !== undefined && bounds.step !== null && bounds.step > 0) {
    v = bounds.min + Math.round((v - bounds.min) / bounds.step) * bounds.step;
    v = Math.min(bounds.max, Math.max(bounds.min, v));
  }
  const f = Math.fround(v);
  return Object.is(f, -0) ? 0 : f;
}

export function automationTargetBounds(
  song: SongStateDto,
  target: AutomationTargetDto,
  descriptors: readonly PluginDescriptorDto[],
): { min: number; max: number; step: number | null; isBool: boolean } | null {
  switch (target.type) {
    case "track_gain": {
      const track = song.tracks[target.value];
      if (!track || track.deleted) return null;
      return { min: MIN_GAIN_DB, max: MAX_TRACK_GAIN_DB, step: null, isBool: false };
    }
    case "track_pan": {
      const track = song.tracks[target.value];
      if (!track || track.deleted) return null;
      return { min: -1, max: 1, step: null, isBool: false };
    }
    case "route_gain": {
      const route = song.routes[target.value];
      if (!route || route.deleted) return null;
      const src = song.tracks[route.src_track_id];
      const dst = song.tracks[route.dst_track_id];
      if (!src || src.deleted || !dst || dst.deleted) return null;
      return { min: MIN_GAIN_DB, max: MAX_ROUTE_GAIN_DB, step: null, isBool: false };
    }
    case "plugin_param": {
      const plugin = song.plugins[target.value.plugin_id];
      if (!plugin || plugin.deleted) return null;
      const track = song.tracks[plugin.track_id];
      if (!track || track.deleted) return null;
      const param = descriptors
        .find((d) => d.uri === plugin.plugin_uri)
        ?.params.find((p) => p.param_id === target.value.param_id);
      if (!param) return null;
      return { min: param.min, max: param.max, step: param.step, isBool: param.unit === "bool" };
    }
  }
}

/**
 * Builds cached, sorted, deduplicated automation lanes for every active target in `song`.
 * Same-tick collisions resolve identically to `daw-graph`: highest `EntityId` wins.
 */
export function buildAutomationIndex(
  song: SongStateDto,
  descriptors: readonly PluginDescriptorDto[],
  tempoMap?: TempoMap,
): AutomationIndex {
  const tempo = tempoMap ?? TempoMap.fromEvents(Object.values(song.tempo_events));
  const rawByKey = new Map<
    string,
    {
      previewTarget: PreviewTarget;
      bounds: { min: number; max: number; step: number | null; isBool: boolean };
      points: Array<{ id: EntityId; tick: number; value: number; curve: AutomationCurve }>;
    }
  >();

  for (const pt of Object.values(song.automation_points)) {
    if (pt.deleted) continue;
    const key = automationTargetKey(pt.target);
    let bucket = rawByKey.get(key);
    if (!bucket) {
      const bounds = automationTargetBounds(song, pt.target, descriptors);
      if (!bounds) continue;
      bucket = { previewTarget: automationTargetToPreview(pt.target), bounds, points: [] };
      rawByKey.set(key, bucket);
    }
    bucket.points.push({
      id: pt.id,
      tick: clampAutomationTick(pt.tick),
      value: sanitizeAutomationValue(pt.value, bucket.bounds),
      curve: pt.curve,
    });
  }

  const lanesByKey = new Map<string, readonly CompiledAutomationPoint[]>();
  const targetsByKey = new Map<string, PreviewTarget>();
  const automatedKeys = new Set<string>();

  for (const [key, { previewTarget, points }] of rawByKey) {
    // Sort ascending by tick, then ascending by EntityId so the highest EntityId is last on ties.
    points.sort((a, b) => (a.tick !== b.tick ? a.tick - b.tick : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const deduped: CompiledAutomationPoint[] = [];
    for (const pt of points) {
      const compiled: CompiledAutomationPoint = {
        id: pt.id,
        tick: pt.tick,
        sample: tempo.tickToSample(pt.tick),
        value: pt.value,
        curve: pt.curve,
      };
      if (deduped.length > 0 && deduped[deduped.length - 1].tick === pt.tick) {
        deduped[deduped.length - 1] = compiled;
      } else {
        deduped.push(compiled);
      }
    }
    if (deduped.length > 0) {
      lanesByKey.set(key, deduped);
      targetsByKey.set(key, previewTarget);
      automatedKeys.add(key);
    }
  }

  return { lanesByKey, targetsByKey, automatedKeys };
}

/**
 * Exact pure-TS mirror of `daw-dsp/src/engine.rs` `eval_automation_lane`.
 * Values move in physical units over sample time, along the curve of the point before.
 */
export function evalAutomationAt(
  points: readonly CompiledAutomationPoint[],
  sample: number,
): number | null {
  const n = points.length;
  if (n === 0) return null;
  if (sample <= points[0].sample) return points[0].value;
  if (sample >= points[n - 1].sample) return points[n - 1].value;

  // Binary search for largest index lo with points[lo].sample <= sample.
  let lo = 0;
  let hi = n - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].sample <= sample) lo = mid;
    else hi = mid;
  }
  const p0 = points[lo];
  const p1 = points[lo + 1];
  if (p0.curve === "step" || p1.sample <= p0.sample) return p0.value;
  const t = (sample - p0.sample) / (p1.sample - p0.sample);
  return p0.value + (p1.value - p0.value) * curveShape(p0.curve, t);
}

/**
 * Lists all valid automation targets for `trackId`, with automated lanes first.
 * `Master` omits Sends (routes).
 */
export function trackAutomationTargets(
  song: SongStateDto,
  trackId: EntityId,
  descriptors: readonly PluginDescriptorDto[],
  automatedKeys: ReadonlySet<string>,
): AutomationLaneMeta[] {
  const track = song.tracks[trackId];
  if (!track || track.deleted) return [];

  const items: AutomationLaneMeta[] = [];
  const push = (meta: Omit<AutomationLaneMeta, "key" | "hasPoints">) => {
    const key = previewTargetKey(meta.previewTarget);
    items.push({ ...meta, key, hasPoints: automatedKeys.has(key) });
  };

  push({
    target: { type: "track_gain", value: trackId },
    previewTarget: { kind: "track_gain", trackId },
    trackId,
    label: "Gain",
    taper: TRACK_GAIN_TAPER,
    defaultValue: track.gain_db,
    formatValue: formatDb,
    step: null,
    defaultCurve: "linear",
  });

  push({
    target: { type: "track_pan", value: trackId },
    previewTarget: { kind: "track_pan", trackId },
    trackId,
    label: "Pan",
    taper: TRACK_PAN_TAPER,
    defaultValue: track.pan,
    formatValue: formatPan,
    step: null,
    defaultCurve: "linear",
  });

  const plugins = Object.values(song.plugins)
    .filter((p) => !p.deleted && p.track_id === trackId)
    .sort((a, b) => compareByRankAndId({ rank: a.slot_rank, id: a.id }, { rank: b.slot_rank, id: b.id }));

  for (const plugin of plugins) {
    const desc = descriptors.find((d) => d.uri === plugin.plugin_uri);
    if (!desc) continue;
    for (const param of desc.params) {
      const staticVal = song.plugin_params[pluginParamKey(plugin.id, param.param_id)] ?? param.default;
      const isDiscrete = param.unit === "bool" || param.unit === "enum" || (param.step !== null && param.step > 0);
      push({
        target: { type: "plugin_param", value: { plugin_id: plugin.id, param_id: param.param_id } },
        previewTarget: { kind: "plugin_param", pluginId: plugin.id, paramId: param.param_id },
        trackId,
        label: `${desc.name}: ${param.name}`,
        taper: createParamTaper(param),
        defaultValue: staticVal,
        formatValue: (v) => formatParamValue(param.unit, v, param.enum_labels),
        step: param.unit === "bool" ? 1 : param.step,
        defaultCurve: isDiscrete ? "step" : "linear",
      });
    }
  }

  if (track.kind !== "master") {
    const routes = Object.values(song.routes)
      .filter((r) => !r.deleted && r.src_track_id === trackId)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const route of routes) {
      const dst = song.tracks[route.dst_track_id];
      if (!dst || dst.deleted) continue;
      push({
        target: { type: "route_gain", value: route.id },
        previewTarget: { kind: "route_gain", routeId: route.id },
        trackId,
        label: `Send → ${dst.name}`,
        taper: ROUTE_GAIN_TAPER,
        defaultValue: route.gain_db,
        formatValue: formatDb,
        step: null,
        defaultCurve: "linear",
      });
    }
  }

  // Stable partition: automated lanes first, preserving Gain -> Pan -> Plugins -> Sends within each group.
  const active = items.filter((i) => i.hasPoints);
  const inactive = items.filter((i) => !i.hasPoints);
  return [...active, ...inactive];
}

/** Resolves the active lane metadata for a track, falling back cleanly to Gain if its target disappeared. */
export function resolveTrackAutomationLane(
  song: SongStateDto,
  trackId: EntityId,
  selectedKey: string | undefined,
  descriptors: readonly PluginDescriptorDto[],
  automatedKeys: ReadonlySet<string>,
): AutomationLaneMeta | null {
  const targets = trackAutomationTargets(song, trackId, descriptors, automatedKeys);
  if (targets.length === 0) return null;
  if (selectedKey) {
    const match = targets.find((t) => t.key === selectedKey);
    if (match) return match;
  }
  return targets.find((t) => t.target.type === "track_gain") ?? targets[0];
}
