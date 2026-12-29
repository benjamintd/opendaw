import React from "react";
import { editorControls, type EditorProps } from "./editorKit";
import { syncedRateHz } from "./fxDsp";
import { MOD_GRAPH } from "./modGraph";
import { useTempoSync } from "./useTempoSync";

/** `formatHz` has no decimals, which hides what a slow rate is. */
const formatRate = (hz: number) => `${hz.toFixed(2)} Hz`;

/** `daw://builtin/mod` */
export const ModEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph, segments } = editorControls(props);
  const { bpm, sync } = useTempoSync(props);
  const rateHz = syncedRateHz(sync, bpm);
  return (
    <>
      {graph(MOD_GRAPH, { bpm })}
      <div className="daw-plugin__bay">
        <div className="daw-plugin__section" role="group" aria-label="Modulation">
          {segments("mode")}
          <div className="daw-fx__knobs">
            {knob("rate_hz", "Rate", {
              size: "lg",
              formatValue: formatRate,
              ruledBy: rateHz === null ? null : formatRate(rateHz),
            })}
            {knob("depth_pct", "Depth", { size: "lg" })}
            {knob("mix_pct", "Mix", { size: "lg" })}
          </div>
          {segments("sync")}
        </div>
      </div>
    </>
  );
};
