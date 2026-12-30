/**
 * Which preset each plugin has, and whether it was edited since. Only this browser knows: the song
 * holds values, not names. What nobody loaded here is recognized by its values, and stays known
 * while they change, so a preset that another user loads gets its name too.
 */

import { pluginParamKey, type EntityId, type PluginDescriptorDto, type SongStateDto } from "../contracts";
import { presetsOf, presetValues } from "./presets";
import type { UserPreset } from "./presetStore";

export interface LoadedPreset {
  /** The key of its `PresetItem`. */
  key: string;
  name: string;
  /** A parameter was changed. Automation does not count: it leaves the parameter's own value alone. */
  edited: boolean;
}

interface Candidate {
  key: string;
  name: string;
  values: Float32Array;
}

interface Entry {
  key: string;
  /** What the preset replaced, to know it again when the load is undone. */
  before: { values: Float32Array; entry: Entry | null } | null;
  /** How many entries `before` leads to. */
  depth: number;
}

interface PluginRecord {
  values: Float32Array;
  candidates: readonly Candidate[];
  entry: Entry | null;
  status: LoadedPreset | null;
}

/** Undoing more loads than this in a row leaves the last name, as edited. */
const MAX_DEPTH = 64;

const isSame = (a: Float32Array, b: Float32Array) => a.length === b.length && a.every((v, i) => v === b[i]);

export interface LoadedPresetsHost {
  getSong(): SongStateDto;
  getPlugins(): readonly PluginDescriptorDto[];
  getUserPresets(): readonly UserPreset[];
}

export class LoadedPresets {
  private readonly records = new Map<EntityId, PluginRecord>();
  private readonly candidatesByUri = new Map<string, readonly Candidate[]>();
  private candidatesFrom: readonly UserPreset[] | null = null;
  private observedSong: SongStateDto | null = null;

  constructor(private readonly host: LoadedPresetsHost) {}

  /** To be called when the song may have changed, also for plugins that are not on screen. */
  observe(): void {
    const song = this.host.getSong();
    if (song === this.observedSong) return;
    this.observedSong = song;
    for (const id of this.records.keys()) if (!song.plugins[id]) this.records.delete(id);
    for (const id of Object.keys(song.plugins)) this.get(id);
  }

  /** The same object until it changes. Null when no preset is known, or the plugin was removed. */
  get(pluginId: EntityId): LoadedPreset | null {
    const song = this.host.getSong();
    const plugin = song.plugins[pluginId];
    const descriptor = this.host.getPlugins().find((d) => d.uri === plugin?.plugin_uri);
    // The record of a removed plugin stays, as the removal can be undone.
    if (!descriptor || plugin.deleted) return null;
    const candidates = this.candidatesOf(descriptor);
    const values = Float32Array.from(
      descriptor.params,
      (p) => song.plugin_params[pluginParamKey(pluginId, p.param_id)] ?? p.default,
    );
    const record = this.records.get(pluginId);
    if (record && record.candidates === candidates && isSame(record.values, values)) return record.status;
    const entry = this.nextEntry(record, candidates, values);
    return this.put(pluginId, values, candidates, entry);
  }

  /** The preset that was just loaded or saved, where its values alone leave a doubt. */
  remember(pluginId: EntityId, key: string): void {
    this.get(pluginId);
    const record = this.records.get(pluginId);
    if (!record) return;
    const { before, depth } = record.entry ?? { before: null, depth: 0 };
    this.put(pluginId, record.values, record.candidates, { key, before, depth });
  }

  private put(
    pluginId: EntityId,
    values: Float32Array,
    candidates: readonly Candidate[],
    entry: Entry | null,
  ): LoadedPreset | null {
    const preset = entry && candidates.find((c) => c.key === entry.key);
    const old = this.records.get(pluginId)?.status ?? null;
    let status = preset ? { key: preset.key, name: preset.name, edited: !isSame(preset.values, values) } : null;
    if (old && status && old.key === status.key && old.name === status.name && old.edited === status.edited) status = old;
    this.records.set(pluginId, { values, candidates, entry, status });
    return status;
  }

  private nextEntry(
    record: PluginRecord | undefined,
    candidates: readonly Candidate[],
    values: Float32Array,
  ): Entry | null {
    const find = (entry: Entry | null) => (entry ? candidates.find((c) => c.key === entry.key) : undefined);
    const fits = (entry: Entry | null) => {
      const preset = find(entry);
      return preset !== undefined && isSame(preset.values, values);
    };
    let entry = record?.entry ?? null;
    if (fits(entry)) return entry;
    for (let e = entry; e?.before; e = e.before.entry) {
      if (!isSame(e.before.values, values)) continue;
      entry = e.before.entry;
      break;
    }
    if (fits(entry)) return entry;
    const exact = candidates.find((c) => isSame(c.values, values));
    if (exact) {
      const depth = record?.entry ? record.entry.depth + 1 : 1;
      if (!record || depth > MAX_DEPTH) return { key: exact.key, before: null, depth: 0 };
      return { key: exact.key, before: { values: record.values, entry: record.entry }, depth };
    }
    // A preset that was deleted has no name to show.
    return find(entry) ? entry : null;
  }

  private candidatesOf(plugin: PluginDescriptorDto): readonly Candidate[] {
    const user = this.host.getUserPresets();
    if (user !== this.candidatesFrom) {
      this.candidatesFrom = user;
      this.candidatesByUri.clear();
    }
    let candidates = this.candidatesByUri.get(plugin.uri);
    if (!candidates) {
      candidates = presetsOf(plugin.uri, user).map(({ key, name, params }) => ({
        key,
        name,
        values: Float32Array.from(presetValues(plugin, params), (v) => v.value),
      }));
      this.candidatesByUri.set(plugin.uri, candidates);
    }
    return candidates;
  }
}
