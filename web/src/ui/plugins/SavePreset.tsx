import React, { useRef, useState } from "react";
import type { DawController } from "../../state/dawStore";
import { sameName } from "../../state/presetStore";
import { Button } from "../controls/Button";
import { Popover } from "../controls/Popover";

interface SaveFormProps {
  what: "preset" | "patch";
  testId: string;
  anchorRef: React.RefObject<HTMLElement | null>;
  /** Whether saving under this name replaces one. */
  isTaken(name: string): boolean;
  save(name: string): Promise<boolean>;
  onClose(): void;
}

const SaveForm: React.FC<SaveFormProps> = ({ what, testId, anchorRef, isTaken, save, onClose }) => {
  const [name, setName] = useState("");
  const label = `${what === "preset" ? "Preset" : "Patch"} name`;
  return (
    <Popover anchorRef={anchorRef} onClose={onClose} label={`Save ${what}`} align="end" testId={testId}>
      <form
        className="daw-save-preset"
        onSubmit={(e) => {
          e.preventDefault();
          void save(name).then((saved) => saved && onClose());
        }}
      >
        <input
          className="daw-input"
          aria-label={label}
          placeholder={label}
          autoFocus
          maxLength={64}
          spellCheck={false}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Button type="submit" disabled={!name.trim()}>
          {isTaken(name) ? "Replace" : "Save"}
        </Button>
      </form>
    </Popover>
  );
};

export interface SavePresetProps {
  controller: DawController;
  pluginId: string;
  uri: string;
  anchorRef: React.RefObject<HTMLElement | null>;
  onClose(): void;
}

/** Saves the plugin's settings as a user preset. Open to viewers: it does not change the song. */
export const SavePreset: React.FC<SavePresetProps> = ({ controller, pluginId, uri, anchorRef, onClose }) => (
  <SaveForm
    what="preset"
    testId={`save-preset-${pluginId}`}
    anchorRef={anchorRef}
    isTaken={(name) => controller.presetStore.getAll().some((p) => p.plugin_uri === uri && sameName(p.name, name))}
    save={(name) => controller.savePluginPreset(pluginId, name)}
    onClose={onClose}
  />
);

/** Saves the track's instrument and effects as a user patch. Open to viewers, as with a preset. */
export const SavePatch: React.FC<{ controller: DawController; trackId: string }> = ({ controller, trackId }) => {
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const [saving, setSaving] = useState(false);
  return (
    <>
      <Button
        ref={anchorRef}
        quiet
        disabled={!controller.patches.canSave(trackId)}
        tip="Keep this instrument and its effects"
        onClick={() => setSaving(!saving)}
      >
        Save Patch…
      </Button>
      {saving && (
        <SaveForm
          key={trackId}
          what="patch"
          testId="save-patch"
          anchorRef={anchorRef}
          isTaken={(name) => controller.patches.store.getAll().some((p) => sameName(p.name, name))}
          save={(name) => controller.patches.save(trackId, name)}
          onClose={() => setSaving(false)}
        />
      )}
    </>
  );
};
