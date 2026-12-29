import React from "react";
import { SAMPLE_PACKS, type SamplePack } from "../../audio/shared/packs";
import { Bay, editorControls, useLiveChoice, type EditorProps } from "./editorKit";
import { MiniKeyboard } from "./MiniKeyboard";

/** The parameter that picks a pack, by its place in `SAMPLE_PACKS`. Without it, the first plays. */
export const PACK_PARAM_KEY = "pack";

/** `daw://builtin/sampler`. `packs` is only for tests. */
export const SamplerEditor: React.FC<EditorProps & { packs?: readonly SamplePack[] }> = ({
  packs = SAMPLE_PACKS,
  ...props
}) => {
  const { controller, trackId, pluginId, descriptor, valueOf, isEditor, packProgress, timeline } = props;
  const { knob } = editorControls(props);
  const packParam = descriptor.params.find((p) => p.key === PACK_PARAM_KEY);
  const live = useLiveChoice(controller, pluginId, packParam, packParam ? valueOf(packParam) : 0);
  const packIndex = packs[live] ? live : 0;
  const pack = packs[packIndex];
  const progress = packProgress?.packs?.[packIndex] ?? packProgress;
  return (
    <div className="daw-plugin__bay" data-testid={`sampler-editor-${pluginId}`}>
      <div className="daw-plugin__section" role="group" aria-label="Samples">
        <div className="daw-sampler__head">
          <select
            className="daw-select daw-sampler__pack"
            aria-label="Pack"
            disabled={!isEditor || !packParam || packs.length < 2}
            value={packIndex}
            onChange={(e) =>
              packParam && void controller.setPluginParam(pluginId, packParam.param_id, Number(e.target.value))
            }
          >
            {packs.map(({ key, name }, i) => (
              <option key={key} value={i}>
                {name}
              </option>
            ))}
          </select>
          <span className="daw-sampler__credit daw-ellipsis" data-tip={pack.credit}>
            {pack.credit}
          </span>
        </div>
        <MiniKeyboard
          controller={controller}
          trackId={trackId}
          pluginId={pluginId}
          lowestRoot={pack.zones[0].root}
          highestRoot={pack.zones[pack.zones.length - 1].root}
          timeline={timeline}
        >
          {progress && progress.loaded < progress.total && (
            <LoadProgress loaded={progress.loaded} total={progress.total} />
          )}
        </MiniKeyboard>
      </div>
      <Bay title="Voice">
        <div className="daw-plugin__knob-grid-2">
          {knob("tone_hz", "Tone", { size: "md" })}
          {knob("release_ms", "Release", { size: "md" })}
          {knob("dynamics_pct", "Dyn", { size: "md" })}
          {knob("width_pct", "Width", { size: "md" })}
        </div>
      </Bay>
      <Bay title="Out">
        <div className="daw-fx__knobs">{knob("level_db", "Level", { size: "lg" })}</div>
      </Bay>
    </div>
  );
};

const LoadProgress: React.FC<{ loaded: number; total: number }> = ({ loaded, total }) => {
  const percent = Math.floor((loaded / total) * 100);
  return (
    <div
      className="daw-sampler__progress"
      role="progressbar"
      aria-label="Loading samples"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
    >
      <span className="daw-sampler__bar">
        <span style={{ width: `${percent}%` }} />
      </span>
      <span className="daw-mono">{`Loading ${percent}%`}</span>
    </div>
  );
};
