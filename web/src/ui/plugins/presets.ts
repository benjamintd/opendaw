export interface PluginPreset {
  name: string;
  /** By parameter key. What is missing goes to its default. */
  params: Readonly<Record<string, number>>;
}

export const PRESETS: Readonly<Record<string, readonly PluginPreset[]>> = {
  "daw://builtin/limiter": [
    { name: "Safety", params: {} },
    { name: "Loud Master", params: { gain_db: 6, release_ms: 80 } },
    { name: "Drum Smash", params: { gain_db: 12, ceiling_db: -3, release_ms: 20 } },
  ],
  "daw://builtin/gate": [
    { name: "Guitar Hum", params: { threshold_db: -50, range_db: -40, hold_ms: 80, release_ms: 250 } },
    { name: "Tight Drums", params: { threshold_db: -30, attack_ms: 0.1, hold_ms: 30, release_ms: 60 } },
    { name: "Vocal Bleed", params: { threshold_db: -42, range_db: -15, attack_ms: 3, hold_ms: 150, release_ms: 300 } },
  ],
  "daw://builtin/drive": [
    { name: "Edge of Breakup", params: { model: 0, drive_db: 14, tone_hz: 7000, cab_sim: 1 } },
    { name: "Garage Crunch", params: { model: 1, drive_db: 22, tone_hz: 6000, cab_sim: 1, output_db: 2 } },
    { name: "Tube Warmth", params: { model: 2, drive_db: 8, tone_hz: 12000, mix_pct: 60 } },
    { name: "Fuzz Face", params: { model: 3, drive_db: 28, tone_hz: 5000, cab_sim: 1, output_db: 3 } },
    { name: "Bass Grit", params: { model: 2, drive_db: 20, tone_hz: 3000, mix_pct: 40 } },
  ],
  "daw://builtin/mod": [
    { name: "Wide Chorus", params: { mode: 0, rate_hz: 0.6, depth_pct: 45, mix_pct: 50 } },
    { name: "Jet Flanger", params: { mode: 1, rate_hz: 0.15, depth_pct: 90, mix_pct: 50 } },
    { name: "Surf Tremolo", params: { mode: 2, rate_hz: 6, depth_pct: 60, mix_pct: 100 } },
  ],
  "daw://builtin/utility": [
    { name: "Mono", params: { width_pct: 0 } },
    { name: "Wider", params: { width_pct: 140, mono_below_hz: 150 } },
    { name: "Mono Bass", params: { mono_below_hz: 120 } },
  ],
};
