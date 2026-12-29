/** Short names for graph compiler diagnostics. */

import type { CompileDiagnosticDto, CompileDiagnosticKind, SongStateDto } from "../contracts";

export const DIAGNOSTIC_LABEL: Record<CompileDiagnosticKind, string> = {
  CycleSuppressed: "Routing loop",
  InvalidRouteTarget: "Invalid route",
  UnavailablePlugin: "Unknown plugin",
  DspPoolExhausted: "Too many delays/reverbs",
  PdcPoolExhausted: "Latency not compensated",
  LimitExceeded: "Limit exceeded",
  ClipOutOfAssetBounds: "Clip has no audio",
  ClipPastSongEnd: "Clip past song end",
  FadeClamped: "Fade shortened",
  UnusedInstrument: "Only the first instrument plays",
  MissingInstrument: "No instrument",
  InvalidPadSample: "Pad sample missing",
};

/** What the diagnostic is about, by the name the user knows it under. */
export function diagnosticSubject(song: SongStateDto, { entityId }: CompileDiagnosticDto): string {
  if (!entityId) return "";
  const route = song.routes[entityId];
  const plugin = song.plugins[entityId];
  const trackId = route?.src_track_id ?? plugin?.track_id ?? entityId;
  return song.clips[entityId]?.name ?? song.tracks[trackId]?.name ?? "";
}
