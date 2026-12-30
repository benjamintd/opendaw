/** The presets of the browser pane: what there is, what is shown, and where one would be loaded. */

import {
  FACTORY_PRESETS,
  pluginParamKey,
  type EntityId,
  type FactoryPresetDto,
  type PluginDescriptorDto,
  type SongStateDto,
} from "../contracts";
import type { GrooveItem } from "./grooves";
import { compareByRankAndId } from "./id";
import type { PatchItem } from "./patches";
import { DRUMS_URI, SAMPLER_URI, SYNTH_URI } from "./notes";
import { needsMidiTrack } from "./pluginZones";
import type { UserPreset } from "./presetStore";

export interface PresetItem {
  key: string;
  pluginUri: string;
  name: string;
  params: Readonly<Record<string, number>>;
  /** The folder of a factory preset among those of its plugin. */
  category?: string;
  /** Only of a user's own presets. */
  userId?: string;
}

export type SoundItem = PresetItem | PatchItem;
/** What the browser lists. A groove makes no sound of its own. */
export type BrowserItem = SoundItem | GrooveItem;
export const isPatch = (item: BrowserItem): item is PatchItem => "devices" in item;
export const isGroove = (item: BrowserItem): item is GrooveItem => "groove" in item;

export interface PresetFolder {
  key: string;
  label: string;
  folders: PresetFolder[];
  items: BrowserItem[];
}

export const factoryKey = (uri: string, name: string) => `${uri}#${name}`;
export const userPresetKey = (id: string) => `user#${id}`;

/** The presets of one plugin: those that ship with it by category, then the user's own. */
export function presetsOf(uri: string, userPresets: readonly UserPreset[]): Array<PresetItem & { category: string }> {
  return [
    ...FACTORY_PRESETS.filter((p) => p.plugin_uri === uri).map(({ category, name, params }) => ({
      key: factoryKey(uri, name),
      pluginUri: uri,
      name,
      params,
      category,
    })),
    ...userPresets
      .filter((p) => p.plugin_uri === uri)
      .map(({ id, name, params }) => ({
        key: userPresetKey(id),
        pluginUri: uri,
        name,
        params,
        userId: id,
        category: "User Presets",
      })),
  ];
}

export const USER_FOLDER_KEY = "user";
export const INSTRUMENT_LABELS: Readonly<Record<string, string>> = {
  [SYNTH_URI]: "Synth",
  [DRUMS_URI]: "Drums",
  [SAMPLER_URI]: "Sampler",
};
const INSTRUMENT_ORDER = Object.keys(INSTRUMENT_LABELS);

function childFolder(parent: { folders: PresetFolder[] }, key: string, label: string): PresetFolder {
  let folder = parent.folders.find((f) => f.key === key);
  if (!folder) parent.folders.push((folder = { key, label, folders: [], items: [] }));
  return folder;
}

/** An instrument has its own folder at the top, MIDI effects and effects share one each. Plugins without presets are left out. */
export function buildPresetTree(
  descriptors: readonly PluginDescriptorDto[],
  userPresets: readonly UserPreset[],
  factory: readonly FactoryPresetDto[] = FACTORY_PRESETS,
): PresetFolder[] {
  const byUri = new Map(descriptors.map((d) => [d.uri, d]));
  const order = (uri: string) => (INSTRUMENT_ORDER.indexOf(uri) + INSTRUMENT_ORDER.length + 1) % (INSTRUMENT_ORDER.length + 1);
  const instruments: PresetFolder[] = [];
  const midiEffects: PresetFolder = { key: "midi-effects", label: "MIDI Effects", folders: [], items: [] };
  const effects: PresetFolder = { key: "effects", label: "Effects", folders: [], items: [] };
  for (const { plugin_uri: uri, category, name, params } of factory) {
    const plugin = byUri.get(uri);
    if (!plugin) continue;
    const isInstrument = plugin.category === "instrument";
    const home = childFolder(
      isInstrument ? { folders: instruments } : plugin.category === "midi_effect" ? midiEffects : effects,
      uri,
      (isInstrument && INSTRUMENT_LABELS[uri]) || plugin.name,
    );
    const folder = category ? childFolder(home, `${uri}/${category}`, category) : home;
    folder.items.push({ key: factoryKey(uri, name), pluginUri: uri, name, params, category });
  }
  instruments.sort((a, b) => order(a.key) - order(b.key));

  const user: PresetFolder = { key: USER_FOLDER_KEY, label: "User Presets", folders: [], items: [] };
  for (const { id, plugin_uri: uri, name, params } of userPresets) {
    const plugin = byUri.get(uri);
    if (!plugin) continue;
    childFolder(user, `user/${uri}`, INSTRUMENT_LABELS[uri] ?? plugin.name).items.push({
      key: userPresetKey(id),
      pluginUri: uri,
      name,
      params,
      userId: id,
    });
  }
  user.folders.sort((a, b) => a.label.localeCompare(b.label));
  for (const folder of user.folders) folder.items.sort((a, b) => a.name.localeCompare(b.name));
  return [...instruments, ...(midiEffects.folders.length > 0 ? [midiEffects] : []), effects, user];
}

export type PresetRow =
  | { kind: "folder"; key: string; label: string; depth: number; open: boolean; count: number; parent: string | null }
  | { kind: "preset"; key: string; depth: number; item: PresetItem; parent: string }
  | { kind: "patch"; key: string; depth: number; item: PatchItem; parent: string }
  | { kind: "groove"; key: string; depth: number; item: GrooveItem; parent: string };

/** What a sound is found by, besides its name and its folders: the type, and the folder in the other view. */
const keywords = (item: BrowserItem) =>
  isGroove(item) ? "" : isPatch(item) ? "patch" : `${INSTRUMENT_LABELS[item.pluginUri] ?? ""} ${item.category ?? ""}`;

/** The visible rows, top to bottom. With a query, everything that has all its words, unfolded. */
export function presetRows(tree: readonly PresetFolder[], openKeys: ReadonlySet<string>, query: string): PresetRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const searching = words.length > 0;
  const rows: PresetRow[] = [];

  /** Appends the folder if it has a match, and returns how many. */
  const visit = (folder: PresetFolder, depth: number, path: string, parent: string | null): number => {
    const text = `${path} ${folder.label}`.toLowerCase();
    const items = folder.items.filter((i) => {
      const all = `${text} ${i.name} ${keywords(i)}`.toLowerCase();
      return words.every((w) => all.includes(w));
    });
    const at = rows.length;
    const open = searching || openKeys.has(folder.key);
    const row = { kind: "folder" as const, key: folder.key, label: folder.label, depth, open, count: 0, parent };
    rows.push(row);
    row.count = items.length;
    for (const child of folder.folders) row.count += visit(child, depth + 1, text, folder.key);
    for (const item of items) {
      const at = { key: item.key, depth: depth + 1, parent: folder.key };
      if (isGroove(item)) rows.push({ kind: "groove", ...at, item });
      else rows.push(isPatch(item) ? { kind: "patch", ...at, item } : { kind: "preset", ...at, item });
    }
    if (searching && row.count === 0) rows.length = at;
    else if (!open) rows.length = at + 1;
    return row.count;
  };
  for (const folder of tree) visit(folder, 0, "", null);
  return rows;
}

export type PresetTarget =
  | { kind: "plugin"; pluginId: EntityId; trackId: EntityId }
  | { kind: "add"; trackId: EntityId }
  | { kind: "new_track" }
  /** An effect, and no track is selected that could have it. */
  | { kind: "none" };

/**
 * Where a preset goes: into the plugin in focus if it is of that kind. An instrument is in focus
 * while its track is selected, as a track has one. Otherwise an instrument gets a new track, and
 * an effect is added to the selected one.
 */
export function presetTarget(
  song: SongStateDto,
  { selectedTrackId, focusedPluginId }: { selectedTrackId: EntityId | null; focusedPluginId: EntityId | null },
  plugin: PluginDescriptorDto,
): PresetTarget {
  const track = selectedTrackId ? song.tracks[selectedTrackId] : undefined;
  const isInstrument = plugin.category === "instrument";
  if (!track || track.deleted) return { kind: isInstrument ? "new_track" : "none" };
  const alike = Object.values(song.plugins)
    .filter((p) => !p.deleted && p.track_id === track.id && p.plugin_uri === plugin.uri)
    .sort((a, b) => compareByRankAndId({ rank: a.slot_rank, id: a.id }, { rank: b.slot_rank, id: b.id }));
  const focused = alike.find((p) => p.id === focusedPluginId) ?? (isInstrument ? alike.find((p) => !p.bypass) ?? alike[0] : undefined);
  if (focused) return { kind: "plugin", pluginId: focused.id, trackId: track.id };
  if (isInstrument) return { kind: "new_track" };
  if (needsMidiTrack(plugin.category) && track.kind !== "midi") return { kind: "none" };
  return { kind: "add", trackId: track.id };
}

/** Every parameter of the plugin with the preset's value, or its default. Out-of-range values are clamped. */
export function presetValues(
  plugin: PluginDescriptorDto,
  params: Readonly<Record<string, number>>,
): Array<{ paramId: number; value: number }> {
  return plugin.params.map((p) => ({
    paramId: p.param_id,
    value: Math.min(p.max, Math.max(p.min, params[p.key] ?? p.default)),
  }));
}

/** Whether the plugin sounds exactly like the preset now. */
export function isPresetLoaded(
  song: SongStateDto,
  pluginId: EntityId,
  plugin: PluginDescriptorDto,
  params: Readonly<Record<string, number>>,
): boolean {
  const defaults = new Map(plugin.params.map((p) => [p.param_id, p.default]));
  return presetValues(plugin, params).every(
    ({ paramId, value }) =>
      Math.fround(song.plugin_params[pluginParamKey(pluginId, paramId)] ?? defaults.get(paramId)!) === Math.fround(value),
  );
}
