/**
 * Shared typed drag-and-drop session & drop validation (PRD 0018 §2.1–2.3).
 *
 * Browsers hide `dataTransfer.getData(...)` during `dragover`, so we store the active
 * drag payload in a lightweight subscribable module session while still populating
 * explicit custom MIME types on `dataTransfer`.
 */

import {
  MAX_PLUGINS_PER_TRACK,
  MAX_TRACKS,
  type EntityId,
  type PluginCategory,
  type PluginInstanceDto,
  type Role,
  type SongStateDto,
  type TrackDto,
} from "../contracts";
import type { PatchDevice } from "./patches";
import { needsMidiTrack } from "./pluginZones";
import { compareByRankAndId, evenlySpacedRanks, rankAfterChecked, rankBefore, rankBetween } from "./id";

export const MAX_TOTAL_PLUGINS = MAX_TRACKS * MAX_PLUGINS_PER_TRACK;

export const MIME_TRACK = "application/x-daw-track";
export const MIME_PLUGIN = "application/x-daw-plugin";
export const MIME_BROWSER_ITEM = "application/x-daw-browser-item";

export type DragPayload =
  | { kind: "track"; trackId: EntityId }
  | {
      kind: "plugin";
      pluginId: EntityId;
      sourceTrackId: EntityId;
      pluginUri: string;
      category: PluginCategory;
    }
  | {
      kind: "browser_item";
      pluginUri: string;
      category: PluginCategory;
      presetParams?: Readonly<Record<string, number>>;
      presetName?: string;
    }
  | { kind: "patch"; name: string; devices: readonly PatchDevice[] }
  /** Of the song's pool, or a factory groove for `null`. */
  | { kind: "groove"; name: string; grooveId: EntityId | null };

export type DropAction = "move" | "copy" | "insert" | "apply_preset" | "load_patch" | "assign_groove" | "reorder_track";
export type DropRejectReason =
  | "read_only"
  | "incompatible_track"
  | "track_full"
  | "same_track"
  | "invalid_target";

export type DropValidation =
  | { ok: true; action: DropAction; existingPluginId?: EntityId }
  | { ok: false; reason: DropRejectReason };

// ─── Module-level subscribable drag session ───────────────────────────────────

let activePayload: DragPayload | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function mimeFor(kind: DragPayload["kind"]): string {
  switch (kind) {
    case "track":
      return MIME_TRACK;
    case "plugin":
      return MIME_PLUGIN;
    case "browser_item":
    case "patch":
    case "groove":
      return MIME_BROWSER_ITEM;
  }
}

function fallbackTextFor(payload: DragPayload): string {
  switch (payload.kind) {
    case "track":
      return payload.trackId;
    case "plugin":
      return payload.pluginId;
    case "browser_item":
      return payload.pluginUri;
    case "patch":
    case "groove":
      return payload.name;
  }
}

export function getDragPayload(): DragPayload | null {
  return activePayload;
}

export function startDrag(payload: DragPayload, dataTransfer?: DataTransfer | null): void {
  activePayload = payload;
  if (dataTransfer && typeof dataTransfer.setData === "function") {
    try {
      dataTransfer.setData(mimeFor(payload.kind), JSON.stringify(payload));
      dataTransfer.setData("text/plain", fallbackTextFor(payload));
    } catch {
      // Synthetic events or restricted environments may reject setData.
    }
  }
  notify();
}

export function endDrag(): void {
  if (activePayload === null) return;
  activePayload = null;
  notify();
}

export function subscribeDrag(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Reads the active drag payload from memory first (available during `dragover`),
 * falling back to parsing typed MIME data from `dataTransfer` on `drop`.
 */
export function readDragPayload(dataTransfer?: DataTransfer | null): DragPayload | null {
  if (activePayload) return activePayload;
  if (!dataTransfer || typeof dataTransfer.getData !== "function") return null;
  for (const mime of [MIME_PLUGIN, MIME_BROWSER_ITEM, MIME_TRACK]) {
    try {
      const raw = dataTransfer.getData(mime);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as DragPayload;
      if (parsed && typeof parsed === "object" && "kind" in parsed) return parsed;
    } catch {
      // Ignore malformed MIME payloads.
    }
  }
  return null;
}

// ─── Pure Validation & Rank Helpers ───────────────────────────────────────────

function sortedTrackPlugins(song: SongStateDto, trackId: EntityId): PluginInstanceDto[] {
  return Object.values(song.plugins)
    .filter((p) => !p.deleted && p.track_id === trackId)
    .sort((a, b) => compareByRankAndId({ rank: a.slot_rank, id: a.id }, { rank: b.slot_rank, id: b.id }));
}

function countLivePlugins(song: SongStateDto): number {
  let count = 0;
  for (const p of Object.values(song.plugins)) {
    if (!p.deleted) count += 1;
  }
  return count;
}

/** Whether the song has room for a patch in place of what is on the track. `null` is for a new track. */
export function hasRoomForPatch(song: SongStateDto, devices: readonly PatchDevice[], trackId: EntityId | null): boolean {
  const replaced = trackId === null ? 0 : sortedTrackPlugins(song, trackId).length;
  return (
    devices.length <= MAX_PLUGINS_PER_TRACK &&
    countLivePlugins(song) - replaced + devices.length <= MAX_TOTAL_PLUGINS
  );
}

/** A patch takes the place of the whole chain, so it may be dropped anywhere on an instrument track. */
function canDropPatch(song: SongStateDto, devices: readonly PatchDevice[], track: TrackDto): DropValidation {
  if (track.kind !== "midi") return { ok: false, reason: "incompatible_track" };
  if (!hasRoomForPatch(song, devices, track.id)) return { ok: false, reason: "track_full" };
  return { ok: true, action: "load_patch" };
}

/**
 * Validates dropping a drag payload onto a track header or mixer strip (PRD 0018 §2.3).
 *
 * - Blocks viewer/read-only role.
 * - Rejects dropping an instrument or MIDI effect onto `audio`, `bus`, or `master` tracks.
 * - Enforces `MAX_PLUGINS_PER_TRACK = 8` when adding, moving from another track, or copying
 *   (except dropping a same-URI instrument preset onto a `midi` track that already hosts
 *   that instrument, which applies the preset in place).
 */
export function canDropOnTrack(
  song: SongStateDto,
  payload: DragPayload,
  targetTrackId: EntityId,
  copy: boolean,
  role: Role = "editor",
): DropValidation {
  if (role !== "editor") return { ok: false, reason: "read_only" };
  const targetTrack = song.tracks[targetTrackId];
  if (!targetTrack || targetTrack.deleted) return { ok: false, reason: "invalid_target" };

  if (payload.kind === "track") {
    if (targetTrack.kind === "master") return { ok: false, reason: "incompatible_track" };
    if (payload.trackId === targetTrackId) return { ok: false, reason: "same_track" };
    const srcTrack = song.tracks[payload.trackId];
    if (!srcTrack || srcTrack.deleted || srcTrack.kind === "master") {
      return { ok: false, reason: "invalid_target" };
    }
    return { ok: true, action: "reorder_track" };
  }

  if (payload.kind === "patch") return canDropPatch(song, payload.devices, targetTrack);
  if (payload.kind === "groove") {
    return targetTrack.kind === "midi" ? { ok: true, action: "assign_groove" } : { ok: false, reason: "incompatible_track" };
  }

  const targetPlugins = sortedTrackPlugins(song, targetTrackId);

  if (payload.kind === "browser_item") {
    if (needsMidiTrack(payload.category) && targetTrack.kind !== "midi") {
      return { ok: false, reason: "incompatible_track" };
    }
    if (payload.category === "instrument" && targetTrack.kind === "midi" && payload.presetParams !== undefined) {
      const alike = targetPlugins.filter((p) => p.plugin_uri === payload.pluginUri);
      const existing = alike.find((p) => !p.bypass) ?? alike[0];
      if (existing) {
        return { ok: true, action: "apply_preset", existingPluginId: existing.id };
      }
    }
    if (targetPlugins.length >= MAX_PLUGINS_PER_TRACK || countLivePlugins(song) >= MAX_TOTAL_PLUGINS) {
      return { ok: false, reason: "track_full" };
    }
    return { ok: true, action: "insert" };
  }

  // payload.kind === "plugin"
  const srcPlugin = song.plugins[payload.pluginId];
  if (!srcPlugin || srcPlugin.deleted) return { ok: false, reason: "invalid_target" };
  if (needsMidiTrack(payload.category) && targetTrack.kind !== "midi") {
    return { ok: false, reason: "incompatible_track" };
  }

  if (payload.sourceTrackId === targetTrackId) {
    if (!copy) return { ok: false, reason: "same_track" };
    if (targetPlugins.length >= MAX_PLUGINS_PER_TRACK || countLivePlugins(song) >= MAX_TOTAL_PLUGINS) {
      return { ok: false, reason: "track_full" };
    }
    return { ok: true, action: "copy" };
  }

  if (targetPlugins.length >= MAX_PLUGINS_PER_TRACK) {
    return { ok: false, reason: "track_full" };
  }
  if (copy && countLivePlugins(song) >= MAX_TOTAL_PLUGINS) {
    return { ok: false, reason: "track_full" };
  }
  return { ok: true, action: copy ? "copy" : "move" };
}

/**
 * Validates dropping a `plugin` or `browser_item` into a specific slot in `DeviceChain`.
 * Unlike `canDropOnTrack`:
 * - Intra-chain `plugin` moves (`sourceTrackId === targetTrackId && !copy`) are allowed.
 * - Dropping a `browser_item` into a slot gap always inserts a new plugin at that slot.
 */
export function canDropInChain(
  song: SongStateDto,
  payload: DragPayload,
  targetTrackId: EntityId,
  copy: boolean,
  role: Role = "editor",
): DropValidation {
  if (role !== "editor") return { ok: false, reason: "read_only" };
  if (payload.kind === "track" || payload.kind === "groove") return { ok: false, reason: "invalid_target" };
  const targetTrack = song.tracks[targetTrackId];
  if (!targetTrack || targetTrack.deleted) return { ok: false, reason: "invalid_target" };

  if (payload.kind === "patch") return canDropPatch(song, payload.devices, targetTrack);

  const targetPlugins = sortedTrackPlugins(song, targetTrackId);

  if (payload.kind === "browser_item") {
    if (needsMidiTrack(payload.category) && targetTrack.kind !== "midi") {
      return { ok: false, reason: "incompatible_track" };
    }
    if (targetPlugins.length >= MAX_PLUGINS_PER_TRACK || countLivePlugins(song) >= MAX_TOTAL_PLUGINS) {
      return { ok: false, reason: "track_full" };
    }
    return { ok: true, action: "insert" };
  }

  const srcPlugin = song.plugins[payload.pluginId];
  if (!srcPlugin || srcPlugin.deleted) return { ok: false, reason: "invalid_target" };
  if (needsMidiTrack(payload.category) && targetTrack.kind !== "midi") {
    return { ok: false, reason: "incompatible_track" };
  }
  if (payload.sourceTrackId === targetTrackId && !copy) {
    return { ok: true, action: "move" };
  }
  if (targetPlugins.length >= MAX_PLUGINS_PER_TRACK) {
    return { ok: false, reason: "track_full" };
  }
  if (copy && countLivePlugins(song) >= MAX_TOTAL_PLUGINS) {
    return { ok: false, reason: "track_full" };
  }
  return { ok: true, action: copy ? "copy" : "move" };
}

/** Whether dropping `payload` onto empty space below tracks / empty timeline spawns a new MIDI track. */
export function canDropToSpawnTrack(song: SongStateDto, payload: DragPayload | null, role: Role = "editor"): boolean {
  if (role !== "editor" || !payload) return false;
  if (payload.kind !== "patch" && (payload.kind !== "browser_item" || payload.category !== "instrument")) return false;
  let liveTracks = 0;
  for (const t of Object.values(song.tracks)) {
    if (!t.deleted) liveTracks += 1;
  }
  if (liveTracks >= MAX_TRACKS) return false;
  return payload.kind === "patch"
    ? hasRoomForPatch(song, payload.devices, null)
    : countLivePlugins(song) < MAX_TOTAL_PLUGINS;
}

/**
 * Computes the exact `slotRank` and any minimal sibling rank rebalances needed to insert
 * `insertedId` at `clampedIndex` within `orderedItems` (already sorted by `(rank, id)`).
 */
export function planInsertRank(
  orderedItems: ReadonlyArray<{ id: EntityId; rank: string }>,
  insertedId: EntityId,
  targetIndex: number,
): { slotRank: string; siblingUpdates: Array<{ id: EntityId; rank: string }> } {
  const clamped = Math.max(0, Math.min(orderedItems.length, targetIndex));
  const prev = clamped > 0 ? orderedItems[clamped - 1].rank : null;
  const next = clamped < orderedItems.length ? orderedItems[clamped].rank : null;

  let single: string | null = null;
  if (prev === null && next === null) single = "V";
  else if (prev === null) single = rankBefore(next);
  else if (next === null) single = rankAfterChecked(prev);
  else single = rankBetween(prev, next);

  if (single !== null) {
    return { slotRank: single, siblingUpdates: [] };
  }

  const nextOrder = [
    ...orderedItems.slice(0, clamped),
    { id: insertedId, rank: "" },
    ...orderedItems.slice(clamped),
  ];
  const fresh = evenlySpacedRanks(nextOrder.length);
  let slotRank = "V";
  const siblingUpdates: Array<{ id: EntityId; rank: string }> = [];
  for (let i = 0; i < nextOrder.length; i += 1) {
    const item = nextOrder[i];
    if (item.id === insertedId) {
      slotRank = fresh[i];
    } else if (item.rank !== fresh[i]) {
      siblingUpdates.push({ id: item.id, rank: fresh[i] });
    }
  }
  return { slotRank, siblingUpdates };
}
