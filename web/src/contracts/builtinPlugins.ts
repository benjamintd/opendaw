import rawBuiltinPlugins from "../../../crates/daw-model/tests/vectors/builtin_plugins_v1.json";
import type { ParamDescriptorDto, PluginDescriptorDto } from "./types";

/**
 * Canonical v0.1 built-in plugin descriptors imported directly from
 * `crates/daw-model/tests/vectors/builtin_plugins_v1.json` (zero drift).
 */
export const BUILTIN_PLUGINS: readonly PluginDescriptorDto[] =
  rawBuiltinPlugins as readonly PluginDescriptorDto[];

export function findBuiltinPlugin(uri: string): PluginDescriptorDto | undefined {
  return BUILTIN_PLUGINS.find((p) => p.uri === uri);
}

export function findPluginParam(
  uri: string,
  paramId: number,
): ParamDescriptorDto | undefined {
  const plugin = findBuiltinPlugin(uri);
  return plugin?.params.find((p) => p.param_id === paramId);
}
