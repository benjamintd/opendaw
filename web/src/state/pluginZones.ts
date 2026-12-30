/** The order of a MIDI track's chain: `[MIDI effects] | [Instruments] | [Audio effects]` (PRD 0019 §2.1). */

import type { PluginCategory } from "../contracts";

type Category = PluginCategory | undefined;

/** Plugins that work only on notes, so only on a MIDI track. */
export const needsMidiTrack = (category: Category): boolean => category === "instrument" || category === "midi_effect";

export const pluginZone = (category: Category): 0 | 1 | 2 =>
  category === "midi_effect" ? 0 : category === "instrument" ? 1 : 2;

/** The slot next to `targetIndex` where a new plugin of `category` keeps `chain` in order; without it, the zone's end. */
export function zoneSlot(chain: readonly Category[], category: Category, targetIndex = chain.length): number {
  const zones = chain.map(pluginZone);
  const zone = pluginZone(category);
  const after = zones.findIndex((z) => z > zone);
  const last = after < 0 ? chain.length : after;
  const before = zones.reduce<number>((slot, z, i) => (z < zone ? i + 1 : slot), 0);
  const first = Math.min(last, before);
  return Math.min(last, Math.max(first, targetIndex));
}
