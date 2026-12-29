/** The selected pad of the drum machine: its settings, and the user's own sample on it. */

import React, { useRef } from "react";
import { CANONICAL_SAMPLE_RATE_HZ, type EntityId, type ParamDescriptorDto } from "../../contracts";
import { DRUM_PADS } from "../../audio/shared/drumPads";
import type { DawController } from "../../state/dawStore";
import { padSampleKey } from "../../state/padSamples";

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
    <div className="daw-plugin__section daw-drum-pad-panel" role="group" aria-label={`${name} pad`}>
      <div className="daw-plugin__section-head">
        <span>{name} pad</span>
      </div>
      <div className="daw-plugin__knob-row">{children}</div>
      <label className="daw-drum-pad-panel__row">
        <span data-tip="A hit stops the other pads of its group">Choke</span>
        <select
          className="daw-select daw-enum-select"
          aria-label={`${name} choke group`}
          disabled={!isEditor}
          value={Math.round(choke)}
          onChange={(e) => void controller.setPluginParam(pluginId, chokeParam.param_id, Number(e.target.value))}
        >
          {(chokeParam.enum_labels ?? []).map((label, i) => (
            <option key={label} value={i}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <div className="daw-drum-pad-panel__row">
        <button
          type="button"
          className="daw-btn daw-btn--xs daw-drum-pad-panel__file"
          data-tip={hash ? "Replace sample" : "Load a sound of up to 4 s, or drop it on the pad"}
          disabled={!isEditor}
          onClick={() => fileInput.current?.click()}
        >
          {hash ? `Sample ${length}` : "Load sample"}
        </button>
        {hash && (
          <button
            type="button"
            className="daw-btn daw-btn--xs"
            data-tip="Clear sample"
            aria-label={`Clear ${name} sample`}
            disabled={!isEditor}
            onClick={() => void controller.clearPadSample(pluginId, pad)}
          >
            ×
          </button>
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
    </div>
  );
};
