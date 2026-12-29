import React, { useState } from "react";
import type { DawController } from "../../state/dawStore";
import { sameName } from "../../state/presetStore";
import { Icon, Popover } from "../controls";

/** Saves the plugin's settings as a user preset. Open to viewers: it does not change the song. */
export const SavePreset: React.FC<{ controller: DawController; pluginId: string; uri: string }> = (props) => (
  <Popover label={<Icon name="save" />} tip="Save preset" testId={`save-preset-${props.pluginId}`}>
    {(close) => <SaveForm {...props} close={close} />}
  </Popover>
);

const SaveForm: React.FC<{ controller: DawController; pluginId: string; uri: string; close(): void }> = ({
  controller,
  pluginId,
  uri,
  close,
}) => {
  const [name, setName] = useState("");
  const replaces = controller.presetStore.getAll().some((p) => p.plugin_uri === uri && sameName(p.name, name));
  return (
    <form
      className="daw-save-preset"
      // The card around it is draggable, which would take over selecting text.
      draggable
      onDragStart={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onSubmit={(e) => {
        e.preventDefault();
        void controller.savePluginPreset(pluginId, name).then((saved) => saved && close());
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
      <button type="submit" className="daw-btn" disabled={!name.trim()}>
        {replaces ? "Replace" : "Save"}
      </button>
    </form>
  );
};
