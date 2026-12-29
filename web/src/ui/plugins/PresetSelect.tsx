import React, { useMemo, useSyncExternalStore } from "react";
import { FACTORY_PRESETS } from "../../contracts";
import type { DawController } from "../../state/dawStore";

interface Choice {
  value: string;
  name: string;
  params: Readonly<Record<string, number>>;
}

/** Presets of a plugin. Shows none as current, as its parameters go their own way after. */
export const PresetSelect: React.FC<{
  controller: DawController;
  pluginId: string;
  uri: string;
  disabled: boolean;
}> = ({ controller, pluginId, uri, disabled }) => {
  const { presetStore } = controller;
  const user = useSyncExternalStore(
    (cb) => presetStore.subscribe(cb),
    () => presetStore.getAll(),
  );
  const groups = useMemo(() => {
    const groups = new Map<string, Choice[]>();
    const add = (group: string, choice: Choice) => groups.set(group, [...(groups.get(group) ?? []), choice]);
    for (const { plugin_uri, category, name, params } of FACTORY_PRESETS) {
      if (plugin_uri === uri) add(category, { value: name, name, params });
    }
    for (const { id, plugin_uri, name, params } of user) {
      if (plugin_uri === uri) add("User Presets", { value: `user#${id}`, name, params });
    }
    return [...groups];
  }, [uri, user]);
  if (groups.length === 0) return null;
  return (
    <select
      className="daw-select daw-preset-select"
      aria-label="Preset"
      disabled={disabled}
      value=""
      onChange={(e) => {
        const preset = groups.flatMap(([, choices]) => choices).find((p) => p.value === e.target.value);
        if (preset) void controller.applyPluginPreset(pluginId, preset.name, preset.params);
      }}
    >
      <option value="">Preset</option>
      {groups.map(([label, choices]) => {
        const options = choices.map(({ value, name }) => (
          <option key={value} value={value}>
            {name}
          </option>
        ));
        return label ? (
          <optgroup key={label} label={label}>
            {options}
          </optgroup>
        ) : (
          <React.Fragment key={label}>{options}</React.Fragment>
        );
      })}
    </select>
  );
};
