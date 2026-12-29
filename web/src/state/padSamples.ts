/** The user's samples on the pads of drum machines (ADR 0016 §2.2.A). */
import { TableId, type AssetHash, type AudioAssetDto, type CellWriteDto, type EntityId, type SongStateDto } from "../contracts";

export const padSampleKey = (pluginId: EntityId, pad: number): string => `${pluginId}:${pad}`;

/** `null` takes the sample off the pad. */
export const padSampleWrite = (pluginId: EntityId, pad: number, hash: AssetHash | null): CellWriteDto => [
  { table: TableId.PadSample, entity_id: pluginId, field_id: pad },
  hash === null ? { type: "unset" } : { type: "asset_hash", value: hash },
];

/** Decoded size of the song's pad samples once `asset` is on the pad `key`. */
export function padSampleBytes(song: SongStateDto, key: string, asset: AudioAssetDto): number {
  const assets = new Map([[asset.hash, asset]]);
  for (const [other, hash] of Object.entries(song.pad_samples)) {
    const plugin = song.plugins[other.split(":")[0]];
    if (other === key || !plugin || plugin.deleted) continue;
    if (song.audio_assets[hash]) assets.set(hash, song.audio_assets[hash]);
  }
  return [...assets.values()].reduce((sum, a) => sum + a.total_samples * a.channels * 4, 0);
}
