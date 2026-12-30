/** The sounds of the browser by musical role (PRD 0024 §3): patches and presets of all plugins together. */

import {
  FACTORY_PATCHES,
  FACTORY_PRESETS,
  type FactoryPatchDto,
  type FactoryPresetDto,
  type PluginDescriptorDto,
} from "../contracts";
import { grooveItems } from "./grooves";
import { isPlayable, type PatchItem } from "./patches";
import type { UserPatch } from "./patchStore";
import { DRUMS_URI } from "./notes";
import { buildPresetTree, factoryKey, type PresetFolder, type SoundItem } from "./presets";
import type { UserPreset } from "./presetStore";

/** In the order of the browser. One that has nothing in it is not shown. */
export const SOUND_CATEGORIES = [
  "Bass",
  "Drums",
  "Keys",
  "Strings",
  "Brass",
  "Guitars",
  "Leads",
  "Pads",
  "Plucks",
  "FX & Risers",
  "Audio Effects",
  "MIDI Effects",
  "Grooves",
] as const;
export type SoundCategory = (typeof SOUND_CATEGORIES)[number];

/** Plugins that are no instruments, by their own category. All others are audio effects. */
const EFFECT_CATEGORIES: Readonly<Record<string, SoundCategory>> = { midi_effect: "MIDI Effects" };

/** Folders of the synth's presets, and the names of the presets that belong elsewhere than their folder. */
const PRESET_CATEGORIES: Readonly<Record<string, SoundCategory>> = {
  Bass: "Bass",
  "Keys & Bells": "Keys",
  Lead: "Leads",
  Pluck: "Plucks",
  "Pad & Strings": "Pads",
  "Brass & FX": "FX & Risers",

  "Solina Ensemble": "Strings",
  "Eighties Strings": "Strings",
  "Pizzicato Synth": "Strings",
  "Polysynth Brass": "Brass",
  "Juno Brass": "Brass",
  "Synthwave Stab": "Brass",
  "Orchestral Horns": "Brass",
  "Rave Hoover": "Leads",

  "Grand Piano": "Keys",
  "Electric Piano": "Keys",
  "Fingered Bass": "Bass",
  "Acoustic Guitar": "Guitars",
};

/** `null` when nothing says where the preset belongs. */
export function presetCategory(
  plugin: Pick<PluginDescriptorDto, "uri" | "category">,
  preset: { name: string; category?: string },
): SoundCategory | null {
  if (plugin.category !== "instrument") return EFFECT_CATEGORIES[plugin.category] ?? "Audio Effects";
  if (plugin.uri === DRUMS_URI) return "Drums";
  return PRESET_CATEGORIES[preset.name] ?? PRESET_CATEGORIES[preset.category ?? ""] ?? null;
}

const factoryPatchKey = (name: string) => `patch#${name}`;
export const userPatchKey = (id: string) => `user-patch#${id}`;

export function buildCategoryTree(
  descriptors: readonly PluginDescriptorDto[],
  userPresets: readonly UserPreset[],
  userPatches: readonly UserPatch[],
  presets: readonly FactoryPresetDto[] = FACTORY_PRESETS,
  patches: readonly FactoryPatchDto[] = FACTORY_PATCHES,
): PresetFolder[] {
  const byUri = new Map(descriptors.map((d) => [d.uri, d]));
  const folders = new Map<string, PresetFolder>(
    SOUND_CATEGORIES.map((label) => [label, { key: `category/${label}`, label, folders: [], items: [] }]),
  );
  for (const { category, name, devices } of patches) {
    if (isPlayable(devices, descriptors)) folders.get(category)?.items.push({ key: factoryPatchKey(name), name, devices, category });
  }
  for (const preset of presets) {
    const { plugin_uri: uri, category, name, params } = preset;
    const plugin = byUri.get(uri);
    if (!plugin) continue;
    // A sound that nobody sorted is still to be found.
    const home = folders.get(presetCategory(plugin, preset) ?? "Keys")!;
    const item: SoundItem = { key: factoryKey(uri, name), pluginUri: uri, name, params, category };
    if (plugin.category === "instrument") {
      home.items.push(item);
      continue;
    }
    let folder = home.folders.find((f) => f.key === uri);
    if (!folder) home.folders.push((folder = { key: uri, label: plugin.name, folders: [], items: [] }));
    folder.items.push(item);
  }

  const grooves = folders.get("Grooves")!;
  for (const item of grooveItems()) {
    const { category: label } = item.groove;
    let folder = grooves.folders.find((f) => f.label === label);
    if (!folder) grooves.folders.push((folder = { key: `grooves/${label}`, label, folders: [], items: [] }));
    folder.items.push(item);
  }

  const user = buildPresetTree(descriptors, userPresets, []).at(-1)!;
  const own: PatchItem[] = userPatches
    .filter((p) => isPlayable(p.devices, descriptors))
    .map(({ id, name, devices }) => ({ key: userPatchKey(id), name, devices, userId: id }))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (own.length > 0) user.folders.unshift({ key: "user/patches", label: "Patches", folders: [], items: own });
  return [...[...folders.values()].filter((f) => f.items.length + f.folders.length > 0), user];
}
