import React from "react";
import { Bay, editorControls, type EditorProps } from "./editorKit";
import { FILTER_GRAPH } from "./filterGraph";

/** `formatHz` has no decimals, which hides what a slow rate is. */
const formatRate = (hz: number) => `${hz.toFixed(2)} Hz`;

/** `daw://builtin/filter` */
export const FilterEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph, segments } = editorControls(props);
  return (
    <>
      {graph(FILTER_GRAPH)}
      <div className="daw-plugin__bay">
        <Bay title="Filter">
          {segments("mode")}
          <div className="daw-fx__knobs">
            {knob("cutoff_hz", "Cutoff", { size: "lg" })}
            {knob("resonance_pct", "Reso", { size: "lg" })}
            {knob("mix_pct", "Mix", { size: "sm" })}
          </div>
        </Bay>
        <Bay title="Sweep">
          <div className="daw-plugin__knob-grid-2">
            {knob("lfo_rate_hz", "Rate", { size: "md", formatValue: formatRate })}
            {knob("lfo_depth_pct", "Depth", { size: "md" })}
            {knob("env_amount_pct", "Env", { size: "md" })}
          </div>
        </Bay>
      </div>
    </>
  );
};
