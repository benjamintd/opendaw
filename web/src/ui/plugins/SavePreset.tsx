import React, { useState } from "react";
import type { DawController } from "../../state/dawStore";
import { sameName } from "../../state/presetStore";
import { Button } from "../controls/Button";
import { Popover } from "../controls/Popover";

export interface SavePresetProps {
  controller: DawController;
  pluginId: string;
  uri: string;
  anchorRef: React.RefObject<HTMLElement | null>;
  onClose(): void;
}

/** Saves the plugin's settings as a user preset. Open to viewers: it does not change the song. */
export const SavePreset: React.FC<SavePresetProps> = ({ controller, pluginId, uri, anchorRef, onClose }) => {
  const [name, setName] = useState("");
  const replaces = controller.presetStore.getAll().some((p) => p.plugin_uri === uri && sameName(p.name, name));
  return (
    <Popover anchorRef={anchorRef} onClose={onClose} label="Save preset" align="end" testId={`save-preset-${pluginId}`}>
      <form
        className="daw-save-preset"
        onSubmit={(e) => {
          e.preventDefault();
          void controller.savePluginPreset(pluginId, name).then((saved) => saved && onClose());
        }}
      >
        <input
          className="daw-input"
          aria-label="Preset name"
          placeholder="Preset name"
          autoFocus
          maxLength={64}
          spellCheck={false}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Button type="submit" disabled={!name.trim()}>
          {replaces ? "Replace" : "Save"}
        </Button>
      </form>
    </Popover>
  );
};
