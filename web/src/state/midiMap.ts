/**
 * MIDI Controller Mapping & MIDI Learn engine + local persistence (PRD 0021 Phase 1).
 *
 * Intercepts Web MIDI events BEFORE `NoteInput` so mapped buttons/pads/CCs never leak into
 * instrument playback. Supports Toggle, Momentary, Cycle, Jump, and Absolute (TaperCurve +
 * Immediate / Pickup / Value Scaling takeover), plus macro multi-mapping (1 physical control ->
 * N independent targets). Designed with clean event hooks for Phase 2 live automation recording.
 */

import {
  pluginParamKey,
  previewTargetKey,
  type EntityId,
  type PluginDescriptorDto,
  type PreviewTarget,
  type Role,
  type SongStateDto,
} from "../contracts";
import { formatDb, formatPan, formatParamValue } from "../ui/meters";
import { clamp01, createFaderTaper, createPanTaper, createParamTaper, type TaperCurve } from "../ui/tapers";
import type { MidiEvent } from "./midi";
import type { MidiInputInfo } from "./noteInput";

export const MAX_MIDI_MAPPINGS = 256;
export const ANY_MIDI_INPUT = "any";
const STORAGE_KEY_PREFIX = "garageblood:midi-map:v1:";
const TAKEOVER_EPS = 0.02;
const PITCH_BEND_MIN = -8192;
const PITCH_BEND_SPAN = 16383;

const TRACK_GAIN_TAPER = createFaderTaper("track");
const ROUTE_GAIN_TAPER = createFaderTaper("route");
const TRACK_PAN_TAPER = createPanTaper();

export type MidiSourceKind = "cc" | "note" | "pitch_bend";

export interface MidiSource {
  /** Specific Web MIDI input id, or `"any"` to match all connected inputs. */
  readonly inputId: string;
  /** MIDI channel 1..16. */
  readonly channel: number;
  readonly kind: MidiSourceKind;
  /** CC number (0..119), MIDI note pitch (0..127), or `0` for `pitch_bend`. */
  readonly number: number;
}

export type MidiMapTarget =
  | { readonly kind: "track_gain"; readonly trackId: EntityId }
  | { readonly kind: "track_pan"; readonly trackId: EntityId }
  | { readonly kind: "route_gain"; readonly routeId: EntityId }
  | { readonly kind: "plugin_param"; readonly pluginId: EntityId; readonly paramId: number }
  | { readonly kind: "track_mute"; readonly trackId: EntityId }
  | { readonly kind: "track_solo"; readonly trackId: EntityId }
  | { readonly kind: "track_arm"; readonly trackId: EntityId }
  | { readonly kind: "plugin_bypass"; readonly pluginId: EntityId }
  | { readonly kind: "transport_play_stop" }
  | { readonly kind: "transport_record" }
  | { readonly kind: "transport_loop" }
  | { readonly kind: "automation_arm" };

export type MidiMapMode = "absolute" | "toggle" | "momentary" | "cycle" | "jump";
export type MidiTakeoverMode = "immediate" | "pickup" | "value_scaling";
export type MidiTargetValueKind = "continuous" | "bool" | "enum";

export interface MidiMapping {
  readonly id: string;
  readonly source: MidiSource;
  readonly target: MidiMapTarget;
  readonly mode: MidiMapMode;
  /** Normalized range endpoints `[0..1]` in perceptual taper space. */
  readonly minU: number;
  readonly maxU: number;
  readonly invert: boolean;
  /** Configured enum choice index for `jump` mode on enum targets. */
  readonly jumpIndex?: number;
}

export interface MidiMapDocument {
  readonly version: 1;
  readonly takeoverMode: MidiTakeoverMode;
  readonly mappings: readonly MidiMapping[];
}

export interface ResolvedMidiTarget {
  readonly exists: boolean;
  readonly valueKind: MidiTargetValueKind;
  readonly label: string;
  readonly groupLabel: string;
  readonly taper?: TaperCurve;
  readonly enumCount?: number;
  readonly enumLabels?: readonly string[];
  readonly formatValue?: (v: number) => string;
  readonly currentValue?: number;
  readonly currentBool?: boolean;
  readonly previewTarget?: PreviewTarget;
  readonly isAutomatable: boolean;
}

/** Emitted when a mapped MIDI controller drives an automatable parameter (PRD 0021 Phase 2 / BEN-74). */
export interface MidiMappedParamEvent {
  readonly mapping: MidiMapping;
  readonly target: PreviewTarget;
  readonly value: number;
  readonly timeMs: number;
  readonly gesture: MidiParamGesture;
  readonly inputId?: string;
}

export interface DisconnectedMomentaryHold {
  readonly mapping: MidiMapping;
  readonly resolved: ResolvedMidiTarget;
  readonly inputId: string;
}

export type MidiParamGesture = "cc" | "step" | "momentary_press" | "momentary_release";

export interface MidiMapperHost {
  getRole(): Role;
  getSong(): SongStateDto;
  getPluginDescriptors(): readonly PluginDescriptorDto[];
  getArmedTrackId(): EntityId | null;
  isPlaying(): boolean;
  isRecording(): boolean;
  isLoopEnabled(): boolean;
  isAutomationArmed(): boolean;
  liveParamValue(target: PreviewTarget): number | null;
  applyParamValue(
    target: PreviewTarget,
    value: number,
    timeMs: number,
    gesture: MidiParamGesture,
    inputId?: string,
  ): void;
  setTrackMute(trackId: EntityId, mute: boolean): void;
  setTrackSolo(trackId: EntityId, solo: boolean): void;
  setTrackArm(trackId: EntityId, armed: boolean): void;
  setPluginBypass(pluginId: EntityId, bypass: boolean): void;
  setTransportPlay(playing: boolean): void;
  toggleTransportPlayStop(): void;
  toggleTransportRecord(): void;
  setTransportLoop(enabled: boolean): void;
  setAutomationArmed(armed: boolean): void;
  onChange(): void;
  onMappedParamChange?: (ev: MidiMappedParamEvent) => void;
}

export interface MidiMapStore {
  load(songId: string): MidiMapDocument;
  save(songId: string, doc: MidiMapDocument): void;
}

// ─── Keys & Formatting ───────────────────────────────────────────────────────

export function midiMapTargetKey(target: MidiMapTarget): string {
  switch (target.kind) {
    case "track_gain":
    case "track_pan":
    case "route_gain":
    case "plugin_param":
      return previewTargetKey(target);
    case "track_mute":
      return `track_mute:${target.trackId}`;
    case "track_solo":
      return `track_solo:${target.trackId}`;
    case "track_arm":
      return `track_arm:${target.trackId}`;
    case "plugin_bypass":
      return `plugin_bypass:${target.pluginId}`;
    case "transport_play_stop":
    case "transport_record":
    case "transport_loop":
    case "automation_arm":
      return target.kind;
  }
}

export function midiTargetToPreview(target: MidiMapTarget): PreviewTarget | null {
  switch (target.kind) {
    case "track_gain":
    case "track_pan":
    case "route_gain":
    case "plugin_param":
      return target;
    default:
      return null;
  }
}

export function midiSourceKey(source: MidiSource): string {
  return `${source.inputId}:${source.channel}:${source.kind}:${source.number}`;
}

export function formatMidiSourceShort(source: MidiSource): string {
  switch (source.kind) {
    case "cc":
      return `CC ${source.number}`;
    case "note":
      return `N${source.number}`;
    case "pitch_bend":
      return "PB";
  }
}

export function formatMidiSourceFull(source: MidiSource, inputs: readonly MidiInputInfo[] = []): string {
  const short = formatMidiSourceShort(source);
  const inputName =
    source.inputId === ANY_MIDI_INPUT
      ? null
      : (inputs.find((i) => i.id === source.inputId)?.name ?? null);
  return inputName ? `${inputName} · Ch ${source.channel} · ${short}` : `Ch ${source.channel} · ${short}`;
}

export function defaultModeFor(
  sourceKind: MidiSourceKind,
  targetValueKind: MidiTargetValueKind,
  initialCcValue?: number,
): MidiMapMode {
  if (sourceKind === "note") {
    if (targetValueKind === "enum") return "cycle";
    return "toggle";
  }
  if (sourceKind === "cc" && targetValueKind === "bool" && initialCcValue === 127) {
    return "toggle";
  }
  return "absolute";
}

export function sourceMatchesEvent(source: MidiSource, inputId: string, event: MidiEvent): boolean {
  if (source.inputId !== ANY_MIDI_INPUT && source.inputId !== inputId) return false;
  if (source.channel !== event.channel) return false;
  switch (source.kind) {
    case "cc":
      return event.kind === "cc" && event.controller === source.number;
    case "note":
      return (event.kind === "on" || event.kind === "off") && event.pitch === source.number;
    case "pitch_bend":
      return event.kind === "pitch_bend";
  }
}

// ─── Target Resolution ───────────────────────────────────────────────────────

export function resolveMidiTargetInfo(
  song: SongStateDto,
  descriptors: readonly PluginDescriptorDto[],
  target: MidiMapTarget,
  state?: {
    armedTrackId?: EntityId | null;
    isPlaying?: boolean;
    isRecording?: boolean;
    loopEnabled?: boolean;
    automationArmed?: boolean;
    liveValue?: number | null;
  },
): ResolvedMidiTarget {
  switch (target.kind) {
    case "track_gain": {
      const track = song.tracks[target.trackId];
      if (!track || track.deleted) {
        return { exists: false, valueKind: "continuous", label: "Gain", groupLabel: "Deleted track", isAutomatable: true };
      }
      return {
        exists: true,
        valueKind: "continuous",
        label: "Gain",
        groupLabel: track.name,
        taper: TRACK_GAIN_TAPER,
        formatValue: formatDb,
        currentValue: state?.liveValue ?? track.gain_db,
        previewTarget: target,
        isAutomatable: true,
      };
    }
    case "track_pan": {
      const track = song.tracks[target.trackId];
      if (!track || track.deleted) {
        return { exists: false, valueKind: "continuous", label: "Pan", groupLabel: "Deleted track", isAutomatable: true };
      }
      return {
        exists: true,
        valueKind: "continuous",
        label: "Pan",
        groupLabel: track.name,
        taper: TRACK_PAN_TAPER,
        formatValue: formatPan,
        currentValue: state?.liveValue ?? track.pan,
        previewTarget: target,
        isAutomatable: true,
      };
    }
    case "route_gain": {
      const route = song.routes[target.routeId];
      const src = route && !route.deleted ? song.tracks[route.src_track_id] : undefined;
      const dst = route && !route.deleted ? song.tracks[route.dst_track_id] : undefined;
      if (!route || route.deleted || !src || src.deleted || !dst || dst.deleted) {
        return { exists: false, valueKind: "continuous", label: "Send", groupLabel: "Deleted send", isAutomatable: true };
      }
      return {
        exists: true,
        valueKind: "continuous",
        label: `Send → ${dst.name}`,
        groupLabel: src.name,
        taper: ROUTE_GAIN_TAPER,
        formatValue: formatDb,
        currentValue: state?.liveValue ?? route.gain_db,
        previewTarget: target,
        isAutomatable: true,
      };
    }
    case "plugin_param": {
      const plugin = song.plugins[target.pluginId];
      const track = plugin && !plugin.deleted ? song.tracks[plugin.track_id] : undefined;
      const desc = plugin ? descriptors.find((d) => d.uri === plugin.plugin_uri) : undefined;
      const param = desc?.params.find((p) => p.param_id === target.paramId);
      if (!plugin || plugin.deleted || !track || track.deleted || !desc || !param) {
        return { exists: false, valueKind: "continuous", label: "Parameter", groupLabel: "Deleted plugin", isAutomatable: true };
      }
      const val = state?.liveValue ?? song.plugin_params[pluginParamKey(plugin.id, param.param_id)] ?? param.default;
      const formatValue = (v: number) => formatParamValue(param.unit, v, param.enum_labels);
      if (param.unit === "bool") {
        return {
          exists: true,
          valueKind: "bool",
          label: `${desc.name}: ${param.name}`,
          groupLabel: track.name,
          formatValue,
          currentValue: val,
          currentBool: val >= 0.5,
          previewTarget: target,
          isAutomatable: true,
        };
      }
      if (param.unit === "enum") {
        const enumCount = param.enum_labels?.length ?? Math.max(2, Math.round(param.max - param.min) + 1);
        return {
          exists: true,
          valueKind: "enum",
          label: `${desc.name}: ${param.name}`,
          groupLabel: track.name,
          enumCount,
          enumLabels: param.enum_labels,
          formatValue,
          currentValue: val,
          previewTarget: target,
          isAutomatable: true,
        };
      }
      return {
        exists: true,
        valueKind: "continuous",
        label: `${desc.name}: ${param.name}`,
        groupLabel: track.name,
        taper: createParamTaper(param),
        formatValue,
        currentValue: val,
        previewTarget: target,
        isAutomatable: true,
      };
    }
    case "track_mute": {
      const track = song.tracks[target.trackId];
      if (!track || track.deleted) {
        return { exists: false, valueKind: "bool", label: "Mute", groupLabel: "Deleted track", isAutomatable: false };
      }
      return {
        exists: true,
        valueKind: "bool",
        label: "Mute",
        groupLabel: track.name,
        currentBool: track.mute,
        isAutomatable: false,
      };
    }
    case "track_solo": {
      const track = song.tracks[target.trackId];
      if (!track || track.deleted || track.kind === "master") {
        return { exists: false, valueKind: "bool", label: "Solo", groupLabel: "Deleted track", isAutomatable: false };
      }
      return {
        exists: true,
        valueKind: "bool",
        label: "Solo",
        groupLabel: track.name,
        currentBool: track.solo,
        isAutomatable: false,
      };
    }
    case "track_arm": {
      const track = song.tracks[target.trackId];
      if (!track || track.deleted || (track.kind !== "audio" && track.kind !== "midi")) {
        return { exists: false, valueKind: "bool", label: "Record Arm", groupLabel: "Deleted track", isAutomatable: false };
      }
      return {
        exists: true,
        valueKind: "bool",
        label: "Record Arm",
        groupLabel: track.name,
        currentBool: state?.armedTrackId === track.id,
        isAutomatable: false,
      };
    }
    case "plugin_bypass": {
      const plugin = song.plugins[target.pluginId];
      const track = plugin && !plugin.deleted ? song.tracks[plugin.track_id] : undefined;
      const desc = plugin ? descriptors.find((d) => d.uri === plugin.plugin_uri) : undefined;
      if (!plugin || plugin.deleted || !track || track.deleted) {
        return { exists: false, valueKind: "bool", label: "Bypass", groupLabel: "Deleted plugin", isAutomatable: false };
      }
      return {
        exists: true,
        valueKind: "bool",
        label: `${desc?.name ?? "Plugin"}: Bypass`,
        groupLabel: track.name,
        currentBool: plugin.bypass,
        isAutomatable: false,
      };
    }
    case "transport_play_stop":
      return {
        exists: true,
        valueKind: "bool",
        label: "Play / Stop",
        groupLabel: "Transport",
        currentBool: state?.isPlaying ?? false,
        isAutomatable: false,
      };
    case "transport_record":
      return {
        exists: true,
        valueKind: "bool",
        label: "Record",
        groupLabel: "Transport",
        currentBool: state?.isRecording ?? false,
        isAutomatable: false,
      };
    case "transport_loop":
      return {
        exists: true,
        valueKind: "bool",
        label: "Loop",
        groupLabel: "Transport",
        currentBool: state?.loopEnabled ?? false,
        isAutomatable: false,
      };
    case "automation_arm":
      return {
        exists: true,
        valueKind: "bool",
        label: "Automation Arm",
        groupLabel: "Transport",
        currentBool: state?.automationArmed ?? false,
        isAutomatable: false,
      };
  }
}

// ─── JSON Serialization & Local Persistence ──────────────────────────────────

const VALID_MODES = new Set<MidiMapMode>(["absolute", "toggle", "momentary", "cycle", "jump"]);
const VALID_TAKEOVER = new Set<MidiTakeoverMode>(["immediate", "pickup", "value_scaling"]);
const VALID_SOURCE_KINDS = new Set<MidiSourceKind>(["cc", "note", "pitch_bend"]);

function parseSource(raw: unknown): MidiSource | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.inputId !== "string" || r.inputId.length === 0) return null;
  if (typeof r.channel !== "number" || !Number.isInteger(r.channel) || r.channel < 1 || r.channel > 16) return null;
  if (typeof r.kind !== "string" || !VALID_SOURCE_KINDS.has(r.kind as MidiSourceKind)) return null;
  if (typeof r.number !== "number" || !Number.isInteger(r.number)) return null;
  const kind = r.kind as MidiSourceKind;
  if (kind === "cc" && (r.number < 0 || r.number > 119)) return null;
  if (kind === "note" && (r.number < 0 || r.number > 127)) return null;
  const number = kind === "pitch_bend" ? 0 : r.number;
  return { inputId: r.inputId, channel: r.channel, kind, number };
}

function parseTarget(raw: unknown): MidiMapTarget | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  switch (r.kind) {
    case "track_gain":
    case "track_pan":
    case "track_mute":
    case "track_solo":
    case "track_arm":
      return nonEmpty(r.trackId) ? { kind: r.kind, trackId: r.trackId } : null;
    case "route_gain":
      return nonEmpty(r.routeId) ? { kind: "route_gain", routeId: r.routeId } : null;
    case "plugin_param":
      return nonEmpty(r.pluginId) && typeof r.paramId === "number" && Number.isInteger(r.paramId) && r.paramId >= 0
        ? { kind: "plugin_param", pluginId: r.pluginId, paramId: r.paramId }
        : null;
    case "plugin_bypass":
      return nonEmpty(r.pluginId) ? { kind: "plugin_bypass", pluginId: r.pluginId } : null;
    case "transport_play_stop":
    case "transport_record":
    case "transport_loop":
    case "automation_arm":
      return { kind: r.kind };
    default:
      return null;
  }
}

function parseMapping(raw: unknown, fallbackId: string): MidiMapping | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const source = parseSource(r.source);
  const target = parseTarget(r.target);
  if (!source || !target) return null;
  const mode = typeof r.mode === "string" && VALID_MODES.has(r.mode as MidiMapMode) ? (r.mode as MidiMapMode) : "absolute";
  const minU = typeof r.minU === "number" ? clamp01(r.minU) : 0;
  const maxU = typeof r.maxU === "number" ? clamp01(r.maxU) : 1;
  const invert = Boolean(r.invert);
  const id = typeof r.id === "string" && r.id.length > 0 ? r.id : fallbackId;
  const jumpIndex =
    typeof r.jumpIndex === "number" && Number.isInteger(r.jumpIndex) && r.jumpIndex >= 0 ? r.jumpIndex : undefined;
  return {
    id,
    source,
    target,
    mode,
    minU,
    maxU,
    invert,
    ...(jumpIndex !== undefined ? { jumpIndex } : {}),
  };
}

export function exportMidiMapJson(doc: MidiMapDocument): string {
  return JSON.stringify(
    {
      version: 1,
      takeoverMode: doc.takeoverMode,
      mappings: doc.mappings,
    },
    null,
    2,
  );
}

export function parseMidiMapJson(text: string): MidiMapDocument | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 || !Array.isArray(obj.mappings)) return null;
  const takeoverMode: MidiTakeoverMode =
    typeof obj.takeoverMode === "string" && VALID_TAKEOVER.has(obj.takeoverMode as MidiTakeoverMode)
      ? (obj.takeoverMode as MidiTakeoverMode)
      : "immediate";
  const mappings: MidiMapping[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < obj.mappings.length && mappings.length < MAX_MIDI_MAPPINGS; i += 1) {
    const parsed = parseMapping(obj.mappings[i], `m-${i + 1}`);
    if (!parsed) return null;
    let id = parsed.id;
    while (seenIds.has(id)) id = `${id}-${i}`;
    seenIds.add(id);
    mappings.push(id === parsed.id ? parsed : { ...parsed, id });
  }
  return { version: 1, takeoverMode, mappings };
}

export const EMPTY_MIDI_MAP_DOC: MidiMapDocument = {
  version: 1,
  takeoverMode: "immediate",
  mappings: [],
};

export class LocalMidiMapStore implements MidiMapStore {
  constructor(private readonly storage: Pick<Storage, "getItem" | "setItem"> | null) {}

  load(songId: string): MidiMapDocument {
    if (!this.storage || !songId) return EMPTY_MIDI_MAP_DOC;
    try {
      const raw = this.storage.getItem(`${STORAGE_KEY_PREFIX}${songId}`);
      if (!raw) return EMPTY_MIDI_MAP_DOC;
      return parseMidiMapJson(raw) ?? EMPTY_MIDI_MAP_DOC;
    } catch {
      return EMPTY_MIDI_MAP_DOC;
    }
  }

  save(songId: string, doc: MidiMapDocument): void {
    if (!this.storage || !songId) return;
    try {
      this.storage.setItem(`${STORAGE_KEY_PREFIX}${songId}`, exportMidiMapJson(doc));
    } catch {
      // Storage full or blocked: keep in-memory mappings working.
    }
  }
}

// ─── MidiMapper Engine ───────────────────────────────────────────────────────

interface TakeoverState {
  caught: boolean;
  lastInputU: number | null;
  lastAppliedU: number | null;
}

export class MidiMapper {
  private songId = "";
  private mappings: MidiMapping[] = [];
  private takeoverMode: MidiTakeoverMode = "immediate";
  private learningTarget: MidiMapTarget | null = null;
  private nextId = 1;

  /** Per-mapping button edge state (for CC buttons & momentary holds). */
  private readonly pressedByMappingId = new Map<string, boolean>();
  /** Per-mapping active momentary holds (including inputId for disconnect cleanup). */
  private readonly momentaryHeld = new Map<string, { mapping: MidiMapping; inputId: string }>();
  /** Per-mapping continuous takeover state. */
  private readonly takeoverState = new Map<string, TakeoverState>();

  constructor(
    private readonly host: MidiMapperHost,
    private readonly store: MidiMapStore,
  ) {}

  getMappings(): readonly MidiMapping[] {
    return this.mappings;
  }

  getTakeoverMode(): MidiTakeoverMode {
    return this.takeoverMode;
  }

  getLearningTarget(): MidiMapTarget | null {
    return this.learningTarget;
  }

  mappingsForTarget(target: MidiMapTarget): MidiMapping[] {
    const key = midiMapTargetKey(target);
    return this.mappings.filter((m) => midiMapTargetKey(m.target) === key);
  }

  loadForSong(songId: string): void {
    this.songId = songId;
    this.resetRuntimeState();
    const doc = this.store.load(songId);
    this.mappings = [...doc.mappings];
    this.takeoverMode = doc.takeoverMode;
    this.syncNextId();
    this.host.onChange();
  }

  resetRuntimeState(): void {
    this.learningTarget = null;
    this.pressedByMappingId.clear();
    this.momentaryHeld.clear();
    this.takeoverState.clear();
  }

  startLearning(target: MidiMapTarget): boolean {
    if (this.host.getRole() !== "editor") return false;
    this.learningTarget = target;
    this.host.onChange();
    return true;
  }

  cancelLearning(): void {
    if (!this.learningTarget) return;
    this.learningTarget = null;
    this.host.onChange();
  }

  setTakeoverMode(mode: MidiTakeoverMode): void {
    if (this.host.getRole() !== "editor" || this.takeoverMode === mode) return;
    this.takeoverMode = mode;
    this.takeoverState.clear();
    this.persist();
    this.host.onChange();
  }

  addMapping(spec: Omit<MidiMapping, "id"> & { id?: string }): MidiMapping | null {
    if (this.host.getRole() !== "editor") return null;
    const srcKey = midiSourceKey(spec.source);
    const tgtKey = midiMapTargetKey(spec.target);
    const existingIdx = this.mappings.findIndex(
      (m) => midiSourceKey(m.source) === srcKey && midiMapTargetKey(m.target) === tgtKey,
    );
    const mapping: MidiMapping = {
      id: spec.id ?? this.allocateId(),
      source: spec.source,
      target: spec.target,
      mode: spec.mode,
      minU: clamp01(spec.minU),
      maxU: clamp01(spec.maxU),
      invert: Boolean(spec.invert),
      ...(spec.jumpIndex !== undefined ? { jumpIndex: spec.jumpIndex } : {}),
    };
    if (existingIdx >= 0) {
      this.mappings = this.mappings.map((m, i) => (i === existingIdx ? { ...mapping, id: m.id } : m));
      const updated = this.mappings[existingIdx];
      this.takeoverState.delete(updated.id);
      this.pressedByMappingId.delete(updated.id);
      this.persist();
      this.host.onChange();
      return updated;
    }
    if (this.mappings.length >= MAX_MIDI_MAPPINGS) return null;
    this.mappings = [...this.mappings, mapping];
    this.persist();
    this.host.onChange();
    return mapping;
  }

  updateMapping(
    id: string,
    patch: Partial<Pick<MidiMapping, "mode" | "minU" | "maxU" | "invert" | "jumpIndex" | "source">>,
  ): boolean {
    if (this.host.getRole() !== "editor") return false;
    const idx = this.mappings.findIndex((m) => m.id === id);
    if (idx < 0) return false;
    const prev = this.mappings[idx];
    const next: MidiMapping = {
      ...prev,
      ...patch,
      minU: patch.minU !== undefined ? clamp01(patch.minU) : prev.minU,
      maxU: patch.maxU !== undefined ? clamp01(patch.maxU) : prev.maxU,
      invert: patch.invert !== undefined ? Boolean(patch.invert) : prev.invert,
    };
    this.mappings = this.mappings.map((m, i) => (i === idx ? next : m));
    this.takeoverState.delete(id);
    this.pressedByMappingId.delete(id);
    this.persist();
    this.host.onChange();
    return true;
  }

  removeMapping(id: string): boolean {
    if (this.host.getRole() !== "editor") return false;
    const next = this.mappings.filter((m) => m.id !== id);
    if (next.length === this.mappings.length) return false;
    this.mappings = next;
    this.takeoverState.delete(id);
    this.pressedByMappingId.delete(id);
    this.momentaryHeld.delete(id);
    this.persist();
    this.host.onChange();
    return true;
  }

  clearTarget(target: MidiMapTarget): boolean {
    if (this.host.getRole() !== "editor") return false;
    const key = midiMapTargetKey(target);
    const removedIds = this.mappings.filter((m) => midiMapTargetKey(m.target) === key).map((m) => m.id);
    if (removedIds.length === 0) return false;
    this.mappings = this.mappings.filter((m) => midiMapTargetKey(m.target) !== key);
    for (const id of removedIds) {
      this.takeoverState.delete(id);
      this.pressedByMappingId.delete(id);
      this.momentaryHeld.delete(id);
    }
    this.persist();
    this.host.onChange();
    return true;
  }

  exportJson(): string {
    return exportMidiMapJson({
      version: 1,
      takeoverMode: this.takeoverMode,
      mappings: this.mappings,
    });
  }

  importJson(text: string): { ok: boolean; count: number; error?: string } {
    if (this.host.getRole() !== "editor") {
      return { ok: false, count: 0, error: "Read-only role" };
    }
    const parsed = parseMidiMapJson(text);
    if (!parsed) {
      return { ok: false, count: 0, error: "Invalid MIDI map JSON" };
    }
    this.resetRuntimeState();
    this.mappings = [...parsed.mappings];
    this.takeoverMode = parsed.takeoverMode;
    this.syncNextId();
    this.persist();
    this.host.onChange();
    return { ok: true, count: this.mappings.length };
  }

  /** Detaches active momentary holds belonging to disconnected inputs without applying them yet. */
  detachDisconnectedMomentary(inputIds: readonly string[]): DisconnectedMomentaryHold[] {
    const lost = new Set(inputIds);
    const detached: DisconnectedMomentaryHold[] = [];
    for (const [id, held] of [...this.momentaryHeld]) {
      if (!lost.has(held.inputId)) continue;
      this.momentaryHeld.delete(id);
      this.pressedByMappingId.set(id, false);
      if (this.host.getRole() !== "editor") continue;
      const resolved = this.resolve(held.mapping.target);
      if (resolved.exists) detached.push({ mapping: held.mapping, resolved, inputId: held.inputId });
    }
    return detached;
  }

  /** Applies the release action for a previously detached momentary hold. */
  applyDisconnectedMomentary(hold: DisconnectedMomentaryHold, timeMs = performance.now()): void {
    if (this.host.getRole() !== "editor") return;
    this.applyMomentary(hold.mapping, hold.resolved, false, timeMs, hold.inputId);
  }

  /** Releases active momentary holds if a MIDI controller is unplugged mid-press. */
  onDevicesDisconnected(inputIds: readonly string[], timeMs = performance.now()): void {
    for (const hold of this.detachDisconnectedMomentary(inputIds)) {
      this.applyDisconnectedMomentary(hold, timeMs);
    }
  }

  /**
   * Processes an incoming Web MIDI event BEFORE `NoteInput`.
   * Returns `true` when the event was consumed (either by MIDI Learn or by an active mapping).
   */
  handleMidiEvent(inputId: string, event: MidiEvent, timeMs: number): boolean {
    if (event.kind === "all_off") return false;

    // 1. Viewer role: MIDI Learn & parameter writes disabled read-only.
    if (this.host.getRole() !== "editor") {
      if (this.learningTarget) {
        this.learningTarget = null;
        this.host.onChange();
      }
      return false;
    }

    // 2. MIDI Learn capture: bind on Note On (vel > 0), CC, or Pitch Bend.
    if (this.learningTarget) {
      const source = this.eventToLearnSource(inputId, event);
      if (source) {
        const target = this.learningTarget;
        this.learningTarget = null;
        const resolved = this.resolve(target);
        const mode = defaultModeFor(source.kind, resolved.valueKind, event.kind === "cc" ? event.value : undefined);
        this.addMapping({
          source,
          target,
          mode,
          minU: 0,
          maxU: 1,
          invert: false,
        });
        return true;
      }
      // Consume stray note-off while learning so nothing leaks.
      if (event.kind === "off") return true;
      return false;
    }

    // 3. Dispatch to all matching mappings (supports macro multi-mapping: 1 source -> N targets).
    const matches = this.mappings.filter((m) => sourceMatchesEvent(m.source, inputId, event));
    if (matches.length === 0) return false;

    let consumed = false;
    for (const mapping of matches) {
      const resolved = this.resolve(mapping.target);
      if (!resolved.exists) {
        // Orphaned mapping safely no-ops; resumes automatically if target deletion is undone.
        continue;
      }
      consumed = true;
      this.applyMapping(mapping, resolved, inputId, event, timeMs);
    }
    return consumed;
  }

  private eventToLearnSource(inputId: string, event: MidiEvent): MidiSource | null {
    switch (event.kind) {
      case "on":
        return { inputId: inputId || ANY_MIDI_INPUT, channel: event.channel, kind: "note", number: event.pitch };
      case "cc":
        return { inputId: inputId || ANY_MIDI_INPUT, channel: event.channel, kind: "cc", number: event.controller };
      case "pitch_bend":
        return { inputId: inputId || ANY_MIDI_INPUT, channel: event.channel, kind: "pitch_bend", number: 0 };
      default:
        return null;
    }
  }

  private resolve(target: MidiMapTarget): ResolvedMidiTarget {
    const preview = midiTargetToPreview(target);
    return resolveMidiTargetInfo(this.host.getSong(), this.host.getPluginDescriptors(), target, {
      armedTrackId: this.host.getArmedTrackId(),
      isPlaying: this.host.isPlaying(),
      isRecording: this.host.isRecording(),
      loopEnabled: this.host.isLoopEnabled(),
      automationArmed: this.host.isAutomationArmed(),
      liveValue: preview ? this.host.liveParamValue(preview) : null,
    });
  }

  private applyMapping(
    mapping: MidiMapping,
    resolved: ResolvedMidiTarget,
    inputId: string,
    event: MidiEvent,
    timeMs: number,
  ): void {
    switch (mapping.mode) {
      case "absolute":
        this.applyAbsolute(mapping, resolved, event, timeMs, inputId);
        return;
      case "toggle":
      case "momentary":
      case "cycle":
      case "jump": {
        const edge = this.detectButtonEdge(mapping.id, event);
        if (edge === "none") return;
        if (mapping.mode === "momentary") {
          const pressed = edge === "press";
          if (pressed) this.momentaryHeld.set(mapping.id, { mapping, inputId });
          else this.momentaryHeld.delete(mapping.id);
          this.applyMomentary(mapping, resolved, pressed, timeMs, inputId);
          return;
        }
        if (edge !== "press") return;
        if (mapping.mode === "toggle") this.applyToggle(mapping, resolved, timeMs, inputId);
        else if (mapping.mode === "cycle") this.applyCycle(mapping, resolved, timeMs, inputId);
        else if (mapping.mode === "jump") this.applyJump(mapping, resolved, timeMs, inputId);
        return;
      }
    }
  }

  private detectButtonEdge(mappingId: string, event: MidiEvent): "press" | "release" | "none" {
    if (event.kind === "on") {
      this.pressedByMappingId.set(mappingId, true);
      return "press";
    }
    if (event.kind === "off") {
      this.pressedByMappingId.set(mappingId, false);
      return "release";
    }
    const isDown = event.kind === "cc" ? event.value >= 64 : event.kind === "pitch_bend" ? event.value > 0 : false;
    const wasDown = this.pressedByMappingId.get(mappingId) ?? false;
    this.pressedByMappingId.set(mappingId, isDown);
    if (isDown && !wasDown) return "press";
    if (!isDown && wasDown) return "release";
    return "none";
  }

  private endpoints(mapping: MidiMapping): [lowU: number, highU: number] {
    return mapping.invert ? [mapping.maxU, mapping.minU] : [mapping.minU, mapping.maxU];
  }

  private mapU(mapping: MidiMapping, norm01: number): number {
    const [lowU, highU] = this.endpoints(mapping);
    return clamp01(lowU + clamp01(norm01) * (highU - lowU));
  }

  private applyAbsolute(
    mapping: MidiMapping,
    resolved: ResolvedMidiTarget,
    event: MidiEvent,
    timeMs: number,
    inputId: string,
  ): void {
    let rawNorm: number;
    if (event.kind === "cc") rawNorm = event.value / 127;
    else if (event.kind === "pitch_bend") rawNorm = (event.value - PITCH_BEND_MIN) / PITCH_BEND_SPAN;
    else if (event.kind === "on") rawNorm = event.velocity / 127;
    else rawNorm = 0;

    if (resolved.valueKind === "continuous" && resolved.taper && resolved.previewTarget) {
      const targetU = this.mapU(mapping, rawNorm);
      const currentU = resolved.taper.valueToU(resolved.currentValue ?? resolved.taper.min);
      const appliedU = this.applyTakeover(mapping, targetU, currentU);
      if (appliedU === null) return;
      const value = resolved.taper.uToValue(appliedU);
      this.emitAutomatable(mapping, resolved.previewTarget, value, timeMs, "cc", inputId);
      return;
    }

    if (resolved.valueKind === "enum" && resolved.enumCount && resolved.previewTarget) {
      const u = this.mapU(mapping, rawNorm);
      const idx = Math.min(resolved.enumCount - 1, Math.max(0, Math.floor(u * resolved.enumCount)));
      this.emitAutomatable(mapping, resolved.previewTarget, idx, timeMs, "step", inputId);
      return;
    }

    if (resolved.valueKind === "bool") {
      const on = mapping.invert ? rawNorm < 0.5 : rawNorm >= 0.5;
      this.setBoolTarget(mapping, resolved, on, timeMs, "step", inputId);
    }
  }

  private applyTakeover(mapping: MidiMapping, targetU: number, currentU: number): number | null {
    let st = this.takeoverState.get(mapping.id);
    if (!st) {
      st = { caught: this.takeoverMode === "immediate", lastInputU: null, lastAppliedU: null };
      this.takeoverState.set(mapping.id, st);
    }

    // Detect external edits (mouse, preset load, undo, automation) that moved param away from lastAppliedU.
    if (st.caught && st.lastAppliedU !== null && Math.abs(currentU - st.lastAppliedU) > TAKEOVER_EPS) {
      if (this.takeoverMode !== "immediate") st.caught = false;
    }

    if (this.takeoverMode === "immediate") {
      st.caught = true;
      st.lastInputU = targetU;
      st.lastAppliedU = targetU;
      return targetU;
    }

    const crossed =
      st.lastInputU !== null &&
      ((st.lastInputU < currentU && targetU >= currentU) || (st.lastInputU > currentU && targetU <= currentU));

    if (this.takeoverMode === "pickup") {
      if (st.caught || crossed || Math.abs(targetU - currentU) <= TAKEOVER_EPS) {
        st.caught = true;
        st.lastInputU = targetU;
        st.lastAppliedU = targetU;
        return targetU;
      }
      st.lastInputU = targetU;
      return null;
    }

    // Value Scaling: smoothly scale remaining travel toward endpoints until caught up.
    if (st.caught || crossed || Math.abs(targetU - currentU) <= TAKEOVER_EPS) {
      st.caught = true;
      st.lastInputU = targetU;
      st.lastAppliedU = targetU;
      return targetU;
    }
    if (st.lastInputU === null) {
      st.lastInputU = targetU;
      return null;
    }
    const delta = targetU - st.lastInputU;
    if (delta === 0) return null;
    const loBound = Math.min(mapping.minU, mapping.maxU);
    const hiBound = Math.max(mapping.minU, mapping.maxU);
    let appliedU: number;
    if (delta > 0) {
      const remIn = Math.max(1e-6, hiBound - st.lastInputU);
      const remParam = Math.max(0, hiBound - currentU);
      appliedU = currentU + Math.min(1, delta / remIn) * remParam;
    } else {
      const remIn = Math.max(1e-6, st.lastInputU - loBound);
      const remParam = Math.max(0, currentU - loBound);
      appliedU = currentU - Math.min(1, -delta / remIn) * remParam;
    }
    appliedU = Math.min(hiBound, Math.max(loBound, appliedU));
    if (Math.abs(appliedU - targetU) <= TAKEOVER_EPS) {
      st.caught = true;
      appliedU = targetU;
    }
    st.lastInputU = targetU;
    st.lastAppliedU = appliedU;
    return appliedU;
  }

  private applyToggle(
    mapping: MidiMapping,
    resolved: ResolvedMidiTarget,
    timeMs: number,
    inputId: string,
  ): void {
    if (resolved.valueKind === "bool") {
      if (mapping.target.kind === "transport_play_stop") {
        this.host.toggleTransportPlayStop();
        return;
      }
      if (mapping.target.kind === "transport_record") {
        this.host.toggleTransportRecord();
        return;
      }
      this.setBoolTarget(mapping, resolved, !(resolved.currentBool ?? false), timeMs, "step", inputId);
      return;
    }
    const [lowU, highU] = this.endpoints(mapping);
    if (resolved.valueKind === "continuous" && resolved.taper && resolved.previewTarget) {
      const curU = resolved.taper.valueToU(resolved.currentValue ?? resolved.taper.min);
      const atHigh = Math.abs(curU - highU) <= Math.abs(curU - lowU);
      const nextU = atHigh ? lowU : highU;
      this.emitAutomatable(mapping, resolved.previewTarget, resolved.taper.uToValue(nextU), timeMs, "step", inputId);
      return;
    }
    if (resolved.valueKind === "enum" && resolved.enumCount && resolved.previewTarget) {
      const loIdx = Math.round(lowU * (resolved.enumCount - 1));
      const hiIdx = Math.round(highU * (resolved.enumCount - 1));
      const curIdx = Math.round(resolved.currentValue ?? 0);
      const nextIdx = curIdx === hiIdx ? loIdx : hiIdx;
      this.emitAutomatable(mapping, resolved.previewTarget, nextIdx, timeMs, "step", inputId);
    }
  }

  private applyMomentary(
    mapping: MidiMapping,
    resolved: ResolvedMidiTarget,
    pressed: boolean,
    timeMs: number,
    inputId: string,
  ): void {
    const gesture: MidiParamGesture = pressed ? "momentary_press" : "momentary_release";
    if (resolved.valueKind === "bool") {
      const desired = mapping.invert ? !pressed : pressed;
      this.setBoolTarget(mapping, resolved, desired, timeMs, gesture, inputId);
      return;
    }
    const [lowU, highU] = this.endpoints(mapping);
    const nextU = pressed ? highU : lowU;
    if (resolved.valueKind === "continuous" && resolved.taper && resolved.previewTarget) {
      this.emitAutomatable(mapping, resolved.previewTarget, resolved.taper.uToValue(nextU), timeMs, gesture, inputId);
      return;
    }
    if (resolved.valueKind === "enum" && resolved.enumCount && resolved.previewTarget) {
      const idx = Math.round(nextU * (resolved.enumCount - 1));
      this.emitAutomatable(mapping, resolved.previewTarget, idx, timeMs, gesture, inputId);
    }
  }

  private applyCycle(
    mapping: MidiMapping,
    resolved: ResolvedMidiTarget,
    timeMs: number,
    inputId: string,
  ): void {
    if (resolved.valueKind === "enum" && resolved.enumCount && resolved.previewTarget) {
      const maxValid = resolved.enumCount - 1;
      const a = Math.round(clamp01(mapping.minU) * maxValid);
      const b = Math.round(clamp01(mapping.maxU) * maxValid);
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      const span = hi - lo + 1;
      const cur = Math.round(resolved.currentValue ?? 0);
      const step = mapping.invert ? -1 : 1;
      const next =
        cur < lo || cur > hi
          ? mapping.invert
            ? hi
            : lo
          : lo + (((cur - lo + step) % span) + span) % span;
      this.emitAutomatable(mapping, resolved.previewTarget, next, timeMs, "step", inputId);
      return;
    }
    if (resolved.valueKind === "bool") {
      this.applyToggle(mapping, resolved, timeMs, inputId);
      return;
    }
    if (resolved.valueKind === "continuous" && resolved.taper && resolved.previewTarget) {
      const lo = Math.min(mapping.minU, mapping.maxU);
      const hi = Math.max(mapping.minU, mapping.maxU);
      const stepU = resolved.taper.stepU ?? (hi - lo) / 4;
      const curU = resolved.taper.valueToU(resolved.currentValue ?? resolved.taper.min);
      const dir = mapping.invert ? -1 : 1;
      let nextU = curU + dir * stepU;
      if (nextU > hi + 1e-6) nextU = lo;
      else if (nextU < lo - 1e-6) nextU = hi;
      this.emitAutomatable(
        mapping,
        resolved.previewTarget,
        resolved.taper.uToValue(clamp01(nextU)),
        timeMs,
        "step",
        inputId,
      );
    }
  }

  private applyJump(
    mapping: MidiMapping,
    resolved: ResolvedMidiTarget,
    timeMs: number,
    inputId: string,
  ): void {
    const [, highU] = this.endpoints(mapping);
    if (resolved.valueKind === "enum" && resolved.enumCount && resolved.previewTarget) {
      const rawIdx = mapping.jumpIndex ?? Math.round(highU * (resolved.enumCount - 1));
      const idx = Math.min(resolved.enumCount - 1, Math.max(0, rawIdx));
      this.emitAutomatable(mapping, resolved.previewTarget, idx, timeMs, "step", inputId);
      return;
    }
    if (resolved.valueKind === "continuous" && resolved.taper && resolved.previewTarget) {
      this.emitAutomatable(mapping, resolved.previewTarget, resolved.taper.uToValue(highU), timeMs, "step", inputId);
      return;
    }
    if (resolved.valueKind === "bool") {
      this.setBoolTarget(mapping, resolved, !mapping.invert, timeMs, "step", inputId);
    }
  }

  private setBoolTarget(
    mapping: MidiMapping,
    resolved: ResolvedMidiTarget,
    desired: boolean,
    timeMs: number,
    gesture: MidiParamGesture,
    inputId: string,
  ): void {
    const t = mapping.target;
    switch (t.kind) {
      case "plugin_param":
        if (resolved.previewTarget) {
          this.emitAutomatable(mapping, resolved.previewTarget, desired ? 1 : 0, timeMs, gesture, inputId);
        }
        return;
      case "track_mute":
        this.host.setTrackMute(t.trackId, desired);
        return;
      case "track_solo":
        this.host.setTrackSolo(t.trackId, desired);
        return;
      case "track_arm":
        this.host.setTrackArm(t.trackId, desired);
        return;
      case "plugin_bypass":
        this.host.setPluginBypass(t.pluginId, desired);
        return;
      case "transport_play_stop":
        this.host.setTransportPlay(desired);
        return;
      case "transport_record":
        if (this.host.isRecording() !== desired) this.host.toggleTransportRecord();
        return;
      case "transport_loop":
        this.host.setTransportLoop(desired);
        return;
      case "automation_arm":
        this.host.setAutomationArmed(desired);
        return;
    }
  }

  private emitAutomatable(
    mapping: MidiMapping,
    target: PreviewTarget,
    value: number,
    timeMs: number,
    gesture: MidiParamGesture,
    inputId: string,
  ): void {
    this.host.applyParamValue(target, value, timeMs, gesture, inputId);
    this.host.onMappedParamChange?.({ mapping, target, value, timeMs, gesture, inputId });
  }

  private persist(): void {
    this.store.save(this.songId, {
      version: 1,
      takeoverMode: this.takeoverMode,
      mappings: this.mappings,
    });
  }

  private allocateId(): string {
    const id = `mm-${this.nextId}`;
    this.nextId += 1;
    return id;
  }

  private syncNextId(): void {
    let maxNum = 0;
    for (const m of this.mappings) {
      const match = /^mm-(\d+)$/.exec(m.id);
      if (match) maxNum = Math.max(maxNum, Number(match[1]));
    }
    this.nextId = maxNum + 1;
  }
}
