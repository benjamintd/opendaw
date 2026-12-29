/**
 * UUIDv7 & Rank fractional-indexing helpers matching ADR 0001 §2.3.
 */

import type { EntityId } from "../contracts";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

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

/** Generates a valid ADR 0001 `Rank` strictly greater than `prev` (never ending in `'0'`). */
export function rankAfter(prev: string | null): string {
  if (!prev) return "V";
  const lastIdx = BASE62.indexOf(prev[prev.length - 1]);
  if (lastIdx >= 0 && lastIdx < BASE62.length - 1) {
    return prev.slice(0, -1) + BASE62[lastIdx + 1];
  }
  return `${prev}V`;
}

export function compareByRankAndId<T extends { rank: string; id: EntityId }>(a: T, b: T): number {
  if (a.rank !== b.rank) return a.rank < b.rank ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Longest prefix of `text` that fits in `maxBytes` of UTF-8 without splitting a character. */
export function truncateUtf8(text: string, maxBytes: number): string {
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(maxBytes));
  return text.slice(0, read);
}
