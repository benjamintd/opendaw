import rawFactoryPresets from "../../../crates/daw-model/tests/vectors/factory_presets_v1.json";

export interface FactoryPresetDto {
  plugin_uri: string;
  /** Folder within the plugin, or empty. */
  category: string;
  name: string;
  /** By parameter key. What is missing goes to its default. */
  params: Readonly<Record<string, number>>;
}

/** Mirrors `daw_model::presets::factory_presets`; a Rust test keeps the file in step. */
export const FACTORY_PRESETS = rawFactoryPresets as unknown as readonly FactoryPresetDto[];
