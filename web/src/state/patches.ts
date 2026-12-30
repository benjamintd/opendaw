/** Patches: an instrument with the effects behind it, loaded onto a track in one step (PRD 0024 §3). */

import {
  PluginField,
  TableId,
  pluginParamKey,
  type CellWriteDto,
  type EntityId,
  type PluginDescriptorDto,
  type PluginInstanceDto,
  type SongStateDto,
} from "../contracts";
import { compareByRankAndId, evenlySpacedRanks, generateUuidV7 } from "./id";
import type { UserPatchDevice } from "./patchStore";
import { isPresetLoaded, presetValues } from "./presets";
import { cellWrite, newPluginWrites } from "./writes";

export interface PatchDevice extends Omit<UserPatchDevice, "bypass"> {
  bypass?: boolean;
}

export interface PatchItem {
  key: string;
  name: string;
  /** In the order of the chain. One of them is an instrument. */
  devices: readonly PatchDevice[];
  /** Of a factory patch. */
  category?: string;
  /** Only of a user's own patches. */
  userId?: string;
}

type Plugins = readonly PluginDescriptorDto[];

export function chainOf(song: SongStateDto, trackId: EntityId): PluginInstanceDto[] {
  return Object.values(song.plugins)
    .filter((p) => !p.deleted && p.track_id === trackId)
    .sort((a, b) => compareByRankAndId({ rank: a.slot_rank, id: a.id }, { rank: b.slot_rank, id: b.id }));
}

/** Whether this version has every plugin of the patch, and it has an instrument. */
export function isPlayable(devices: readonly PatchDevice[], plugins: Plugins): boolean {
  const found = devices.map((d) => plugins.find((p) => p.uri === d.plugin_uri));
  return found.every(Boolean) && found.some((p) => p!.category === "instrument");
}

export type PatchTarget = { kind: "track"; trackId: EntityId } | { kind: "new_track" };

/** A patch replaces the chain of the selected instrument track, or gets a track of its own. */
export function patchTarget(song: SongStateDto, selectedTrackId: EntityId | null): PatchTarget {
  const track = selectedTrackId ? song.tracks[selectedTrackId] : undefined;
  return track && !track.deleted && track.kind === "midi"
    ? { kind: "track", trackId: track.id }
    : { kind: "new_track" };
}

/** The writes that put the patch in place of all that is on the track. */
export function patchWrites(
  song: SongStateDto,
  trackId: EntityId,
  devices: readonly PatchDevice[],
  plugins: Plugins,
): { writes: CellWriteDto[]; instrumentId: EntityId } {
  const writes = chainOf(song, trackId).map((p) =>
    cellWrite(TableId.Plugin, p.id, PluginField.Deleted, { type: "bool", value: true }),
  );
  const ranks = evenlySpacedRanks(devices.length);
  let instrumentId: EntityId | null = null;
  devices.forEach((device, i) => {
    const plugin = plugins.find((p) => p.uri === device.plugin_uri);
    if (!plugin) throw new Error(`no plugin ${device.plugin_uri}`);
    const id = generateUuidV7();
    if (plugin.category === "instrument") instrumentId ??= id;
    for (const [key, value] of newPluginWrites(id, { trackId, slotRank: ranks[i], uri: plugin.uri })) {
      const isBypass = key.field_id === PluginField.Bypass;
      writes.push([key, isBypass ? { type: "bool", value: device.bypass ?? false } : value]);
    }
    for (const { paramId, value } of presetValues(plugin, device.params)) {
      // Same rounding as the server's f32 cells.
      writes.push(cellWrite(TableId.PluginParam, id, paramId, { type: "finite_f32", value: Math.fround(value) }));
    }
  });
  if (!instrumentId) throw new Error("a patch without an instrument");
  return { writes, instrumentId };
}

/** Whether the track has exactly the patch now. */
export function isPatchLoaded(
  song: SongStateDto,
  trackId: EntityId,
  devices: readonly PatchDevice[],
  plugins: Plugins,
): boolean {
  const chain = chainOf(song, trackId);
  return (
    chain.length === devices.length &&
    chain.every((p, i) => {
      const plugin = plugins.find((d) => d.uri === p.plugin_uri);
      return (
        plugin !== undefined &&
        p.plugin_uri === devices[i].plugin_uri &&
        p.bypass === (devices[i].bypass ?? false) &&
        isPresetLoaded(song, p.id, plugin, devices[i].params)
      );
    })
  );
}

/**
 * The track's chain as a patch, or null if it has no instrument or a plugin that this version does not know.
 * Like a preset it holds parameters only: no samples on pads, and no sidechain source.
 */
export function patchOfTrack(song: SongStateDto, trackId: EntityId, plugins: Plugins): UserPatchDevice[] | null {
  const devices = chainOf(song, trackId).map((p) => ({
    plugin_uri: p.plugin_uri,
    params: Object.fromEntries(
      (plugins.find((d) => d.uri === p.plugin_uri)?.params ?? []).map((param) => [
        param.key,
        song.plugin_params[pluginParamKey(p.id, param.param_id)] ?? param.default,
      ]),
    ),
    bypass: p.bypass,
  }));
  return isPlayable(devices, plugins) ? devices : null;
}
