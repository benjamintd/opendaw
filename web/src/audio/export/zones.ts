/** The recordings of sample packs that an offline render plays, from the cache or the server. */

import type { BlobClient } from "../io/blobClient";
import { decodeFlac16 } from "../io/flac";
import { readFromOpfsReadOnly } from "../io/opfsRead";
import { ALL_PACKS } from "../shared/packs";
import { computeExportZoneNeeds } from "./exportJob";

const OPFS_PACKS_DIR = "packs";
const MAX_ZONE_LOADS = 6;

interface ZoneSink {
  load_zone(pack: number, zone: number, pcm: Int16Array): void;
}

async function loadZone(exporter: ZoneSink, pack: number, index: number, client: BlobClient): Promise<void> {
  const zone = ALL_PACKS[pack].zones[index];
  let bytes = await readFromOpfsReadOnly(OPFS_PACKS_DIR, zone.flac_hash);
  // Missing, or cut short by a crash.
  if (bytes?.byteLength !== zone.flac_bytes) bytes = await client.get("packs", zone.flac_hash);
  if (!bytes) throw new Error("Missing sample — retry");
  const pcm = new Int16Array(zone.frames * 2);
  if (decodeFlac16(bytes, pcm) !== zone.frames) throw new Error("Damaged sample — retry");
  exporter.load_zone(pack, index, pcm);
}

/** The recordings that the notes of the graph play, a few at a time. */
export async function loadZones(
  exporter: ZoneSink,
  graph: Uint8Array,
  client: BlobClient,
  isCancelled: () => boolean,
): Promise<void> {
  const zones = computeExportZoneNeeds(graph);
  const loadNext = async (): Promise<void> => {
    for (let next = zones.pop(); next !== undefined && !isCancelled(); next = zones.pop()) {
      await loadZone(exporter, next.pack, next.zone, client);
    }
  };
  await Promise.all(Array.from({ length: MAX_ZONE_LOADS }, loadNext));
}
