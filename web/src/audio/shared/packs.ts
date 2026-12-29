/**
 * Sample packs in shared memory (ADR 0016 §2.2.B). The IO worker decodes zones into it and the
 * AudioWorklet reads them, so there is no copy per thread and nothing to stream.
 *
 * Layout: one `Int32` flag per zone, set once its frames are complete, then all zones as
 * interleaved stereo `Int16`, in registry order.
 */
import rawKits from "../../../../crates/daw-model/tests/vectors/drum_kits_v1.json";
import rawPacks from "../../../../crates/daw-model/tests/vectors/sample_packs_v1.json";

export interface PackZone {
  root: number;
  frames: number;
  flac_bytes: number;
  flac_hash: string;
}

export interface SamplePack {
  key: string;
  name: string;
  credit: string;
  layer_velocities: number[];
  zones: PackZone[];
}

/** Mirrors `daw_model::packs::SAMPLE_PACKS`; a Rust test keeps the file in step. */
export const SAMPLE_PACKS: readonly SamplePack[] = rawPacks;
/** By the index that the engine uses, `daw_model::packs::pack`: the sampler's packs, then the drum kits. */
export const ALL_PACKS: readonly SamplePack[] = [...rawPacks, ...rawKits];
export const ACOUSTIC_KIT = rawPacks.length;

export interface PackLayout {
  /** Index of each zone's first `Int16` in the buffer. */
  offsets: Int32Array;
  bytes: number;
}

export function packLayout(zones: readonly Pick<PackZone, "frames">[]): PackLayout {
  const offsets = new Int32Array(zones.length);
  let at = zones.length * 2;
  zones.forEach((zone, i) => {
    offsets[i] = at;
    at += zone.frames * 2;
  });
  return { offsets, bytes: Math.ceil(at / 2) * 4 };
}

/** The recording a note plays; same rule as `SamplePack::{zone_index, layer}`. */
export function zoneForNote(pack: Pick<SamplePack, "layer_velocities" | "zones">, pitch: number, velocity: number): number {
  const nearest = (values: number[], x: number) =>
    values.reduce((best, v, i) => (Math.abs(v - x) < Math.abs(values[best] - x) ? i : best), 0);
  const layers = pack.layer_velocities.length;
  const roots = pack.zones.filter((_, i) => i % layers === 0).map((z) => z.root);
  return nearest(roots, pitch) * layers + nearest(pack.layer_velocities, velocity);
}
