/**
 * UUIDv7 & exact base-62 Rank fractional-indexing helpers matching `crates/daw-model/src/types.rs` (ADR 0001 §2.3).
 */

import type { EntityId } from "../contracts";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
export const MAX_RANK_BYTES = 64;

let lastUuidMs = 0;
let uuidSeq = 0;

/** Generates a RFC 9562 monotonic UUIDv7 lowercase hyphenated string. */
export function generateUuidV7(nowMs = Date.now()): EntityId {
  let ts = Math.floor(nowMs);
  if (ts <= lastUuidMs) {
    uuidSeq = (uuidSeq + 1) & 0xfff;
    if (uuidSeq === 0) {
      ts = lastUuidMs + 1;
    } else {
      ts = lastUuidMs;
    }
  } else {
    uuidSeq = 0;
  }
  lastUuidMs = ts;

  const bytes = new Uint8Array(16);
  // 48-bit big-endian timestamp
  bytes[0] = Math.floor(ts / 0x10000000000) & 0xff;
  bytes[1] = Math.floor(ts / 0x100000000) & 0xff;
  bytes[2] = (ts >>> 24) & 0xff;
  bytes[3] = (ts >>> 16) & 0xff;
  bytes[4] = (ts >>> 8) & 0xff;
  bytes[5] = ts & 0xff;

  // Version 7 + 12-bit monotonic counter
  bytes[6] = 0x70 | ((uuidSeq >>> 8) & 0x0f);
  bytes[7] = uuidSeq & 0xff;

  // Variant 10xx + random bits
  const rand = new Uint8Array(8);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(rand);
  } else {
    for (let i = 0; i < 8; i += 1) {
      rand[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[8] = 0x80 | (rand[0] & 0x3f);
  for (let i = 1; i < 8; i += 1) {
    bytes[8 + i] = rand[i];
  }

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-/;

/** The timestamp and counter of a UUIDv7, which fragments of one take share. */
export function siblingPrefix(id: EntityId): string | null {
  return UUID_V7.test(id) ? id.slice(0, 18) : null;
}

const LAST_SUFFIX = 0xbfff_ffff_ffff_ffffn;

/** A new ID that sorts after `id` and before the next one made, for a fragment cut from it. */
export function siblingId(id: EntityId): EntityId {
  const fresh = generateUuidV7();
  const prefix = siblingPrefix(id);
  if (prefix === null) return fresh;
  const suffixOf = (uuid: EntityId) => BigInt(`0x${uuid.slice(18).replaceAll("-", "")}`);
  const from = suffixOf(id);
  if (from >= LAST_SUFFIX) return fresh;
  const hex = (from + 1n + (suffixOf(fresh) % (LAST_SUFFIX - from))).toString(16).padStart(16, "0");
  return `${prefix}-${hex.slice(0, 4)}-${hex.slice(4)}`;
}

function digitAt(rank: string, idx: number): number {
  if (idx >= rank.length) return 0;
  const d = BASE62.indexOf(rank[idx]);
  return d >= 0 ? d : 0;
}

/** Returns a strictly smaller valid rank (`res < next`), or `null` on 64-byte overflow. */
export function rankBefore(next: string | null): string | null {
  if (!next) return "V";
  let firstNz = -1;
  for (let i = 0; i < next.length; i += 1) {
    if (next[i] !== "0") {
      firstNz = i;
      break;
    }
  }
  if (firstNz < 0) return null;
  const d = BASE62.indexOf(next[firstNz]);
  if (d < 0) return null;
  if (d >= 2) {
    return "0".repeat(firstNz) + BASE62[Math.floor(d / 2)];
  }
  // d == 1: need "0"*(firstNz + 1) + "V"
  if (firstNz + 2 > MAX_RANK_BYTES) return null;
  return `${"0".repeat(firstNz + 1)}V`;
}

/** Returns a strictly greater valid rank (`res > prev`), or `null` on 64-byte overflow. */
export function rankAfterChecked(prev: string | null): string | null {
  if (!prev) return "V";
  let out = "";
  for (let i = 0; i < MAX_RANK_BYTES; i += 1) {
    const d = digitAt(prev, i);
    if (d < 61) {
      const mid = d + Math.floor((62 - d) / 2);
      return out + BASE62[mid];
    }
    out += "z";
  }
  return null;
}

/** Generates a valid ADR 0001 `Rank` strictly greater than `prev` (never ending in `'0'`). */
export function rankAfter(prev: string | null): string {
  return rankAfterChecked(prev) ?? "V";
}

/** Returns a strictly intermediate valid rank (`a < mid < b`), or `null` if `a >= b` or overflow. */
export function rankBetween(a: string, b: string): string | null {
  if (a >= b) return null;
  let out = "";
  for (let i = 0; i < MAX_RANK_BYTES; i += 1) {
    const da = digitAt(a, i);
    const db = digitAt(b, i);
    if (da === db) {
      out += BASE62[da];
      continue;
    }
    if (db - da >= 2) {
      const mid = da + Math.floor((db - da) / 2);
      return out + BASE62[mid];
    }
    // db - da == 1: keep da and extend strictly above `a` (automatically < `b`).
    out += BASE62[da];
    for (let j = i + 1; j < MAX_RANK_BYTES; j += 1) {
      const aj = digitAt(a, j);
      if (aj < 61) {
        const mid = aj + Math.floor((62 - aj) / 2);
        return out + BASE62[mid];
      }
      out += "z";
    }
    return null;
  }
  return null;
}

/** Generates `n` evenly spaced valid 2-byte base-62 ranks (none ending in `'0'`, supports up to 3,782 items). */
export function evenlySpacedRanks(count: number): string[] {
  if (count <= 0) return [];
  // All valid 2-char base-62 strings whose second char is in 1..61 (62 * 61 = 3782 slots).
  const totalSlots = 62 * 61;
  const ranks: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const slot = Math.floor(((i + 1) * totalSlots) / (count + 1));
    const hi = Math.floor(slot / 61);
    const lo = (slot % 61) + 1; // never '0'
    ranks.push(BASE62[hi] + BASE62[lo]);
  }
  return ranks;
}

/**
 * Computes minimal rank assignments to place `movedId` at `targetIndex` within `orderedItems`
 * (an array already sorted by `(rank, id)`).
 *
 * Uses a single write via `rankBefore`/`rankAfterChecked`/`rankBetween` whenever possible,
 * and falls back to rebalancing all siblings cleanly if `a == b` (concurrent tie) or 64-byte overflow occurs.
 */
export function planReorderRanks(
  orderedItems: ReadonlyArray<{ id: EntityId; rank: string }>,
  movedId: EntityId,
  targetIndex: number,
): Array<{ id: EntityId; rank: string }> {
  const without = orderedItems.filter((item) => item.id !== movedId);
  if (without.length === orderedItems.length) return [];
  const clamped = Math.max(0, Math.min(without.length, targetIndex));
  const currentIndex = orderedItems.findIndex((item) => item.id === movedId);
  if (currentIndex === clamped) return [];

  const prev = clamped > 0 ? without[clamped - 1].rank : null;
  const next = clamped < without.length ? without[clamped].rank : null;

  let single: string | null = null;
  if (prev === null && next === null) single = "V";
  else if (prev === null) single = rankBefore(next);
  else if (next === null) single = rankAfterChecked(prev);
  else single = rankBetween(prev, next);

  if (single !== null) {
    return [{ id: movedId, rank: single }];
  }

  // Rebalance all items in the desired order into evenly spaced 2-byte ranks.
  const nextOrder = [...without.slice(0, clamped), { id: movedId, rank: "" }, ...without.slice(clamped)];
  const fresh = evenlySpacedRanks(nextOrder.length);
  const existingRankById = new Map(orderedItems.map((i) => [i.id, i.rank]));
  const updates: Array<{ id: EntityId; rank: string }> = [];
  for (let i = 0; i < nextOrder.length; i += 1) {
    const id = nextOrder[i].id;
    if (existingRankById.get(id) !== fresh[i]) {
      updates.push({ id, rank: fresh[i] });
    }
  }
  return updates;
}

export function compareByRankAndId<T extends { rank: string; id: EntityId }>(a: T, b: T): number {
  if (a.rank !== b.rank) return a.rank < b.rank ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Longest prefix of `text` that fits in `maxBytes` of UTF-8 without splitting a character. */
/** Of a track, preset or patch. */
export const MAX_NAME_BYTES = 64;

export function truncateUtf8(text: string, maxBytes: number): string {
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(maxBytes));
  return text.slice(0, read);
}
