import rawFactoryPatches from "../../../crates/daw-model/tests/vectors/factory_patches_v1.json";
import type { FactoryPresetDto } from "./factoryPresets";

export interface FactoryPatchDto {
  /** The musical role that it is browsed by. */
  category: string;
  name: string;
  /** In the order of the track's chain. Each is the preset it started from, with the patch's own values in it. */
  devices: readonly FactoryPresetDto[];
}

/** Mirrors `daw_model::patches::factory_patches`; a Rust test keeps the file in step. */
export const FACTORY_PATCHES = rawFactoryPatches as unknown as readonly FactoryPatchDto[];
