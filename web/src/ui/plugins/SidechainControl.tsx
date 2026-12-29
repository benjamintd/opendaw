import React from "react";
import { sidechainSources } from "../../state/tracks";
import { formatHz } from "../meters";
import { Bay, editorControls, type EditorProps } from "./editorKit";

const formatLowCut = (hz: number) => (hz <= 20 ? "Off" : formatHz(hz));
const formatHighCut = (hz: number) => (hz >= 20_000 ? "Off" : formatHz(hz));

/** What the detector of a compressor or gate listens to: the source, where it is tapped, and two filters. */
export const SidechainControl: React.FC<EditorProps> = (props) => {
  const { controller, trackId, pluginId, isEditor } = props;
  const { knob } = editorControls(props);
  const { song } = controller.getSnapshot();
  const plugin = song.plugins[pluginId];
  const source = plugin?.sidechain_track_id ?? null;
  const preFader = plugin?.sidechain_pre_fader ?? false;
  const sources = sidechainSources(song, trackId, pluginId);
  const track = source === null ? undefined : song.tracks[source];
  return (
    <Bay title="Sidechain">
      <div className="daw-sidechain__source">
        <select
          className="daw-select"
          aria-label="Sidechain Source"
          data-tip="What the detector listens to"
          disabled={!isEditor}
          value={source ?? ""}
          onChange={(e) => void controller.setPluginSidechain(pluginId, e.target.value || null)}
        >
          <option value="">Int</option>
          {sources.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
          {/* It is still set, though it does nothing: the card says why. */}
          {source !== null && !sources.some((t) => t.id === source) && (
            <option value={source}>{track && !track.deleted ? track.name : "Deleted track"}</option>
          )}
        </select>
        <button
          type="button"
          className={`daw-led-toggle ${preFader ? "daw-led-toggle--on" : ""}`}
          aria-label="Sidechain Pre-fader"
          aria-pressed={preFader}
          data-tip="Pre-fader: a muted source still counts"
          disabled={!isEditor || source === null}
          onClick={() => void controller.togglePluginSidechainTap(pluginId)}
        >
          <span className="daw-led-toggle__led" aria-hidden="true" />
          <span aria-hidden="true">Pre</span>
        </button>
      </div>
      <div className="daw-fx__knobs">
        {knob("sc_hpf_hz", "Lo Cut", { size: "md", formatValue: formatLowCut })}
        {knob("sc_lpf_hz", "Hi Cut", { size: "md", formatValue: formatHighCut })}
      </div>
    </Bay>
  );
};
