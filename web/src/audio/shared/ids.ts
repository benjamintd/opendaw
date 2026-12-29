/** UUID / hash text ↔ raw bytes. SABs and WASM carry IDs as raw bytes in memory order. */

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += HEX[bytes[i]];
  return out;
}

export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) throw new Error(`invalid hex: ${hex}`);
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function uuidToBytes(uuid: string): Uint8Array<ArrayBuffer> {
  const bytes = hexToBytes(uuid.replaceAll("-", ""));
  if (bytes.length !== 16) throw new Error(`invalid UUID: ${uuid}`);
  return bytes;
}

export function bytesToUuid(bytes: Uint8Array): string {
  const h = bytesToHex(bytes);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** The 16 raw bytes as four native-endian words, for copying into SABs and WASM memory. */
export function uuidToWords(uuid: string): Int32Array<ArrayBuffer> {
  return new Int32Array(uuidToBytes(uuid).buffer);
}

export function hashToWords(hash: string): Int32Array<ArrayBuffer> {
  const bytes = hexToBytes(hash);
  if (bytes.length !== 32) throw new Error(`invalid asset hash: ${hash}`);
  return new Int32Array(bytes.buffer);
}
