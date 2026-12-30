/** Pure arrangement marker ordering, section range math, and defaults (PRD 0013 §2.4). */

import { MAX_SONG_TICKS, type EntityId, type MarkerDto, type SongStateDto } from "../contracts";
import { clipEndSample } from "./clips";
import { truncateUtf8 } from "./id";
import { TRACK_PALETTE } from "../ui/tokens";

export const MAX_MARKER_NAME_BYTES = 64;

/** Active markers sorted deterministically by `(tick, id)` ascending. */
export function orderedMarkers(song: Pick<SongStateDto, "markers">): MarkerDto[] {
  return Object.values(song.markers ?? {})
    .filter((m) => !m.deleted)
    .sort((a, b) => a.tick - b.tick || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function clampMarkerTick(tick: number): number {
  if (!Number.isFinite(tick)) return 0;
  return Math.min(MAX_SONG_TICKS, Math.max(0, Math.round(tick)));
}

/** Strips NUL bytes, trims whitespace, and enforces `1..=64` UTF-8 bytes; returns `null` if empty. */
export function sanitizeMarkerName(raw: string): string | null {
  const cleaned = raw.replace(/\0/g, "").trim();
  if (!cleaned) return null;
  return truncateUtf8(cleaned, MAX_MARKER_NAME_BYTES) || null;
}

/** Picks the lowest unused `Marker N` name among active markers. */
export function defaultMarkerName(song: Pick<SongStateDto, "markers">): string {
  const used = new Set(orderedMarkers(song).map((m) => m.name));
  for (let n = 1; n <= used.size + 1; n += 1) {
    const candidate = `Marker ${n}`;
    if (!used.has(candidate)) return candidate;
  }
  return `Marker ${used.size + 1}`;
}

/** Cycles through the curated palette (excluding Master Slate), starting at Amber. */
export function defaultMarkerColorRgb(song: Pick<SongStateDto, "markers">): number {
  const count = orderedMarkers(song).length;
  const paletteCount = TRACK_PALETTE.length - 1;
  return TRACK_PALETTE[(count + 2) % paletteCount].rgb24;
}

/** End tick of the last active clip on an active track, or 0 if the song has no active clips. */
export function songEndTick(
  song: SongStateDto,
  tempo: { tickToSample(tick: number): number; sampleToTick(sample: number): number },
): number {
  let maxSample = 0;
  for (const clip of Object.values(song.clips)) {
    if (clip.deleted) continue;
    const track = song.tracks[clip.track_id];
    if (!track || track.deleted) continue;
    const end = clipEndSample(clip, tempo);
    if (end > maxSample) maxSample = end;
  }
  return maxSample > 0 ? tempo.sampleToTick(maxSample) : 0;
}

/**
 * Computes the half-open section range `[marker.tick, nextStrictlyGreaterMarkerTick ?? song_end_tick)`
 * in ticks. Guarantees a strictly positive span even when two markers share the exact same tick
 * or when the marker sits at/past the last clip (`fallbackBarTicks`).
 */
export function markerSectionRangeTicks(
  song: SongStateDto,
  markerId: EntityId,
  songEnd: number,
  fallbackBarTicks: number,
): { startTick: number; endTick: number } | null {
  const active = orderedMarkers(song);
  const marker = active.find((m) => m.id === markerId);
  if (!marker) return null;
  const next = active.find((m) => m.tick > marker.tick);
  if (next) return { startTick: marker.tick, endTick: next.tick };
  const endTick = songEnd > marker.tick ? songEnd : Math.min(MAX_SONG_TICKS, marker.tick + Math.max(1, fallbackBarTicks));
  if (endTick <= marker.tick) return null;
  return { startTick: marker.tick, endTick };
}
