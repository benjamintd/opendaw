import React from "react";
import type { DawController } from "../../state/dawStore";
import { PRESETS } from "./presets";

/** Factory presets of a plugin. Shows none as current, as its parameters go their own way after. */
export const PresetSelect: React.FC<{
  controller: DawController;
  pluginId: string;
  uri: string;
  disabled: boolean;
}> = ({ controller, pluginId, uri, disabled }) => {
  const presets = PRESETS[uri];
  if (!presets) return null;
  return (
    <select
      className="daw-select daw-preset-select"
      aria-label="Preset"
      disabled={disabled}
      value=""
      onChange={(e) => {
        const preset = presets.find((p) => p.name === e.target.value);
        if (preset) void controller.applyPluginPreset(pluginId, preset.name, preset.params);
      }}
    >
      <option value="">Preset</option>
      {presets.map(({ name }) => (
        <option key={name} value={name}>
          {name}
        </option>
      ))}
    </select>
  );
};
