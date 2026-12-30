import React, { useMemo, useSyncExternalStore } from "react";
import type { DawController } from "../../state/dawStore";
import { presetsOf } from "../../state/presets";
import { Select, type SelectGroup, type SelectOption } from "../controls/Select";

/** The preset of a plugin, and the others to load. */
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
  const loaded = useSyncExternalStore(
    (cb) => controller.subscribe(cb),
    () => controller.loadedPreset(pluginId),
  );
  const presets = useMemo(() => presetsOf(uri, user), [uri, user]);
  const options = useMemo(() => {
    const groups = new Map<string, SelectOption<string>[]>();
    for (const { category, key, name } of presets) {
      groups.set(category, [...(groups.get(category) ?? []), { value: key, label: name }]);
    }
    return [...groups].flatMap<SelectOption<string> | SelectGroup<string>>(([label, options]) =>
      label ? [{ label, options }] : options,
    );
  }, [presets]);
  if (presets.length === 0) return null;
  return (
    <Select
      className="daw-preset-select"
      quiet
      label="Preset"
      tip={loaded ? `${loaded.name}${loaded.edited ? " (edited)" : ""}` : undefined}
      // Not the option's own label, which would keep room for the longest name.
      display={
        loaded ? (
          <span className="daw-preset-select__loaded">
            <span className="daw-ellipsis">{loaded.name}</span>
            {loaded.edited && <span className="daw-preset-select__edited">edited</span>}
          </span>
        ) : (
          "Preset"
        )
      }
      disabled={disabled}
      value={loaded?.key ?? null}
      canRepeat={loaded?.edited}
      onChange={(key) => {
        const preset = presets.find((p) => p.key === key);
        if (preset) void controller.applyPluginPreset(pluginId, preset.name, preset.params, key);
      }}
      options={options}
    />
  );
};
