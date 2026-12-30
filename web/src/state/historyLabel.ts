/**
 * What the history says about a parameter edit: `Bass · High-Pass Freq 80 → 120 Hz`
 * (PRD 0017 §3.5).
 */

import type { ParamDescriptorDto, PreviewTarget, SongStateDto } from "../contracts";
import { formatDb, formatPan, formatParamValue } from "../ui/meters";
import { truncateUtf8 } from "./id";

/** The limit of the server for the label of a batch. */
const MAX_LABEL_BYTES = 128;

export interface ParamEdit {
  target: PreviewTarget;
  /** `null` if unknown. */
  from: number | null;
  to: number;
  /** Of a plugin parameter. */
  param?: ParamDescriptorDto;
}

/** `80 → 120 Hz`. The unit is said once if both have it, and an unchanged text is not repeated. */
function change(from: string | null, to: string): string {
  if (from === null || from === to) return to;
  const unit = / \S+$/.exec(to)?.[0];
  const start = unit !== undefined && from.endsWith(unit) ? from.slice(0, -unit.length) : from;
  return `${start} → ${to}`;
}

function describe(song: SongStateDto, { target, from, to, param }: ParamEdit): { track: string; text: string } {
  const values = (format: (value: number) => string) => change(from === null ? null : format(from), format(to));
  const nameOf = (trackId: string | undefined) => song.tracks[trackId ?? ""]?.name ?? "";
  switch (target.kind) {
    case "track_gain":
      return { track: nameOf(target.trackId), text: `Gain ${values(formatDb)}` };
    case "track_pan":
      return { track: nameOf(target.trackId), text: `Pan ${values(formatPan)}` };
    case "route_gain": {
      const route = song.routes[target.routeId];
      const send = `Send ${nameOf(route?.dst_track_id)}`.trimEnd();
      return { track: nameOf(route?.src_track_id), text: `${send} ${values(formatDb)}` };
    }
    case "plugin_param": {
      const track = nameOf(song.plugins[target.pluginId]?.track_id);
      if (!param) return { track, text: "Param" };
      const format = (value: number) => formatParamValue(param.unit, value, param.enum_labels);
      return { track, text: `${param.name} ${values(format)}` };
    }
  }
}

/** One label for a gesture. Names the track once, and shortens its name before any value. */
export function historyLabel(song: SongStateDto, edits: readonly ParamEdit[]): string {
  const parts = edits.map((edit) => describe(song, edit));
  const track = parts[0]?.track ?? "";
  const oneTrack = parts.every((part) => part.track === track);
  const prefixed = (name: string, text: string) => (name ? `${name} · ${text}` : text);
  if (!oneTrack) return parts.map((part) => prefixed(part.track, part.text)).join(", ");
  const text = parts.map((part) => part.text).join(", ");
  const label = prefixed(track, text);
  const bytes = (s: string) => new TextEncoder().encode(s).length;
  if (bytes(label) <= MAX_LABEL_BYTES) return label;
  const room = MAX_LABEL_BYTES - bytes(prefixed("…", text));
  return room > 0 ? prefixed(`${truncateUtf8(track, room)}…`, text) : text;
}
