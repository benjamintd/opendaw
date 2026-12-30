import { describe, expect, it } from "vitest";

import type { SongStateDto } from "../contracts";
import { historyLabel, type ParamEdit } from "./historyLabel";

const song = (name = "Bass") =>
  ({
    tracks: { t1: { name }, t2: { name: "Space" } },
    routes: { r1: { src_track_id: "t1", dst_track_id: "t2" } },
    plugins: { p1: { track_id: "t1" } },
  }) as unknown as SongStateDto;

const param = (name: string, unit: string, from: number | null, to: number, enum_labels: string[] = []): ParamEdit => ({
  target: { kind: "plugin_param", pluginId: "p1", paramId: 1 },
  from,
  to,
  param: { name, unit, enum_labels } as unknown as ParamEdit["param"],
});
const gain = (from: number, to: number, trackId = "t1"): ParamEdit => ({
  target: { kind: "track_gain", trackId },
  from,
  to,
});

describe("history labels", () => {
  it("name the track, the parameter and both values", () => {
    const label = (edit: ParamEdit) => historyLabel(song(), [edit]);
    expect(label(param("High-Pass Freq", "hz", 80, 120))).toBe("Bass · High-Pass Freq 80 → 120 Hz");
    expect(label(param("High-Pass Freq", "hz", 80, 1200))).toBe("Bass · High-Pass Freq 80 Hz → 1.20 kHz");
    expect(label(param("Engine", "enum", 0, 1, ["Analog", "FM"]))).toBe("Bass · Engine Analog → FM");
    expect(label(param("Cutoff", "hz", null, 120))).toBe("Bass · Cutoff 120 Hz");
    expect(label(param("Cutoff", "hz", 120.1, 120.2))).toBe("Bass · Cutoff 120 Hz");
    expect(label(gain(-3, -6))).toBe("Bass · Gain -3.0 → -6.0 dB");
    expect(label({ target: { kind: "track_pan", trackId: "t1" }, from: 0, to: -0.25 })).toBe("Bass · Pan C → L25");
    expect(label({ target: { kind: "route_gain", routeId: "r1" }, from: 0, to: -6 })).toBe(
      "Bass · Send Space 0.0 → -6.0 dB",
    );
  });

  it("name a track once for all its edits", () => {
    const mid = [param("Mid Freq", "hz", 900, 950), param("Mid Gain", "db", 0, 3)];
    expect(historyLabel(song(), mid)).toBe("Bass · Mid Freq 900 → 950 Hz, Mid Gain 0.0 → +3.0 dB");
    expect(historyLabel(song(), [gain(0, 1), gain(0, 2, "t2")])).toBe(
      "Bass · Gain 0.0 → +1.0 dB, Space · Gain 0.0 → +2.0 dB",
    );
  });

  it("shorten a long track name, by whole characters, and keep the values", () => {
    const bytes = (s: string) => new TextEncoder().encode(s).length;
    const edits = [param("Mid Freq", "hz", 900, 950), param("Mid Gain", "db", 0, 3), param("Mid Q", "linear", 1, 2)];
    const label = historyLabel(song("太".repeat(21)), edits);
    expect(bytes(label)).toBeLessThanOrEqual(128);
    expect(label).toMatch(/^太+… · Mid Freq 900 → 950 Hz, .*Mid Q 1\.00 → 2\.00$/);
    expect(label).not.toContain("\ufffd");
  });
});
