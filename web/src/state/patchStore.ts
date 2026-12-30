/** Patches that the user saved, beside the presets and in the same way (PRD 0024 §3). */

import { MAX_PLUGINS_PER_TRACK } from "../contracts";
import { LocalSoundStore, isParams, type SoundStore } from "./presetStore";

export interface UserPatchDevice {
  plugin_uri: string;
  /** Every parameter by key, so that a later default does not change the sound. */
  params: Readonly<Record<string, number>>;
  bypass: boolean;
}

export interface UserPatch {
  id: string;
  name: string;
  /** In the order of the track's chain. */
  devices: readonly UserPatchDevice[];
}

export type PatchStore = SoundStore<UserPatch>;

export const PATCHES_STORAGE_KEY = "garageblood:patches:v1";

function isUserPatch(value: unknown): value is UserPatch {
  const p = value as Partial<UserPatch> | null;
  return (
    typeof p?.id === "string" &&
    typeof p.name === "string" &&
    Array.isArray(p.devices) &&
    p.devices.length > 0 &&
    p.devices.length <= MAX_PLUGINS_PER_TRACK &&
    p.devices.every(
      (d: Partial<UserPatchDevice> | null) =>
        typeof d?.plugin_uri === "string" && typeof d.bypass === "boolean" && isParams(d.params),
    )
  );
}

export class LocalPatchStore extends LocalSoundStore<UserPatch> {
  constructor(storage: Pick<Storage, "getItem" | "setItem"> | null) {
    super(storage, PATCHES_STORAGE_KEY, isUserPatch, () => true);
  }
}
