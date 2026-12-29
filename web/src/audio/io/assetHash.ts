import { blake3 } from "@noble/hashes/blake3.js";
import type { AssetHash, AudioAssetDto, AudioCodec } from "../../contracts/types.ts";
import { bytesToHex, hexToBytes } from "../shared/ids.ts";

const DOMAIN = "daw-asset-v1";
/** `AudioCodec` discriminants (ADR 0001 §2.3). */
const CODEC_TAGS: Record<AudioCodec, number> = { flac: 0, pcm_f32_le: 1 };

export function blake3Hex(bytes: Uint8Array): string {
  return bytesToHex(blake3(bytes));
}

/** Canonical `AssetHash` (ADR 0002 §2.1). `peaks_hash` is deliberately not covered. */
export function computeAssetHash(asset: Omit<AudioAssetDto, "hash" | "peaks_hash">): AssetHash {
  const n = asset.chunk_hashes.length;
  const bytes = new Uint8Array(DOMAIN.length + 18 + n * 32);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < DOMAIN.length; i++) bytes[i] = DOMAIN.charCodeAt(i);
  let at = DOMAIN.length;
  view.setUint32(at, asset.sample_rate_hz, true);
  view.setUint8(at + 4, asset.channels);
  view.setUint32(at + 5, asset.total_samples % 2 ** 32, true);
  view.setUint32(at + 9, Math.floor(asset.total_samples / 2 ** 32), true);
  view.setUint8(at + 13, CODEC_TAGS[asset.codec]);
  view.setUint32(at + 14, n, true);
  at += 18;
  for (const hash of asset.chunk_hashes) {
    bytes.set(hexToBytes(hash), at);
    at += 32;
  }
  return blake3Hex(bytes);
}
