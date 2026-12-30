/** The selected pad of the drum machine: its settings, and the user's own sample on it. */

import React, { useRef } from "react";
import { CANONICAL_SAMPLE_RATE_HZ, type EntityId, type ParamDescriptorDto } from "../../contracts";
import { DRUM_PADS } from "../../audio/shared/drumPads";
import type { DawController } from "../../state/dawStore";
import { padSampleKey } from "../../state/padSamples";
import { Button } from "../controls/Button";
import { Select } from "../controls/Select";
import { KnobGrid, Section } from "./editorKit";

const PANEL_W = 194;

export const DrumPadPanel: React.FC<{
  controller: DawController;
  pluginId: EntityId;
  pad: number;
  isEditor: boolean;
  chokeParam: ParamDescriptorDto;
  choke: number;
  /** The knobs. */
  children: React.ReactNode;
}> = ({ controller, pluginId, pad, isEditor, chokeParam, choke, children }) => {
  const fileInput = useRef<HTMLInputElement | null>(null);
  const { song } = controller.getSnapshot();
  const hash = song.pad_samples[padSampleKey(pluginId, pad)];
  const asset = hash ? song.audio_assets[hash] : undefined;
  const { name } = DRUM_PADS[pad];
  const length = asset ? `${(asset.total_samples / CANONICAL_SAMPLE_RATE_HZ).toFixed(2)} s` : "Missing";
  return (
    <Section title={`${name} pad`} width={PANEL_W}>
      <KnobGrid columns={3}>{children}</KnobGrid>
      <label className="daw-drum-pad-panel__row">
        <span data-tip="A hit stops the other pads of its group">Choke</span>
        <Select
          className="daw-enum-select"
          size="sm"
          label={`${name} choke group`}
          disabled={!isEditor}
          value={Math.round(choke)}
          onChange={(group) => void controller.setPluginParam(pluginId, chokeParam.param_id, group)}
          options={(chokeParam.enum_labels ?? []).map((label, i) => ({ value: i, label }))}
        />
      </label>
      <div className="daw-drum-pad-panel__row">
        <Button
          size="sm"
          className="daw-drum-pad-panel__file"
          tip={hash ? "Replace sample" : "Load a sound of up to 4 s, or drop it on the pad"}
          disabled={!isEditor}
          onClick={() => fileInput.current?.click()}
        >
          {hash ? `Sample ${length}` : "Load sample"}
        </Button>
        {hash && (
          <Button
            size="sm"
            tip="Clear sample"
            aria-label={`Clear ${name} sample`}
            disabled={!isEditor}
            onClick={() => void controller.clearPadSample(pluginId, pad)}
          >
            Clear
          </Button>
        )}
        <input
          ref={fileInput}
          type="file"
          accept="audio/*"
          hidden
          aria-label={`${name} sample`}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void controller.importPadSample(pluginId, pad, file);
          }}
        />
      </div>
    </Section>
  );
};
