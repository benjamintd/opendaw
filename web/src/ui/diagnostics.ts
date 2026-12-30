/** Short names for graph compiler diagnostics. */

import { findBuiltinPlugin, type CompileDiagnosticDto, type CompileDiagnosticKind, type SongStateDto } from "../contracts";

export const DIAGNOSTIC_LABEL: Record<CompileDiagnosticKind, string> = {
  CycleSuppressed: "Routing loop",
  InvalidRouteTarget: "Invalid route",
  UnavailablePlugin: "Unknown plugin",
  DspPoolExhausted: "Too many of one plugin",
  PdcPoolExhausted: "Latency not compensated",
  LimitExceeded: "Limit exceeded",
  ClipOutOfAssetBounds: "Clip has no audio",
  ClipPastSongEnd: "Clip past song end",
  FadeClamped: "Fade shortened",
  UnusedInstrument: "Only the first instrument plays",
  UnusedMidiEffect: "Works only before an instrument",
  MissingInstrument: "No instrument",
  InvalidPadSample: "Pad sample missing",
};

/** What is wrong, in a few words. For a plugin, a bad route is its sidechain. */
export function diagnosticLabel(song: SongStateDto, { kind, entityId }: CompileDiagnosticDto): string {
  const plugin = entityId ? song.plugins[entityId] : undefined;
  if (plugin) {
    if (kind === "CycleSuppressed") return "Sidechain loop, listens to itself";
    if (kind === "InvalidRouteTarget") return "Sidechain source is gone, listens to itself";
    const name = findBuiltinPlugin(plugin.plugin_uri)?.name;
    if (kind === "DspPoolExhausted" && name) return `Too many ${name} plugins`;
  }
  return DIAGNOSTIC_LABEL[kind];
}

/** What the diagnostic is about, by the name the user knows it under. */
export function diagnosticSubject(song: SongStateDto, { entityId }: CompileDiagnosticDto): string {
  if (!entityId) return "";
  const route = song.routes[entityId];
  const plugin = song.plugins[entityId];
  const trackId = route?.src_track_id ?? plugin?.track_id ?? entityId;
  return song.clips[entityId]?.name ?? song.tracks[trackId]?.name ?? "";
}
