import React from "react";
import { editorControls, type EditorProps } from "./editorKit";
import { MOD_GRAPH } from "./modGraph";

/** `formatHz` has no decimals, which hides what a slow rate is. */
const formatRate = (hz: number) => `${hz.toFixed(2)} Hz`;

/** `daw://builtin/mod` */
export const ModEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph, segments } = editorControls(props);
  return (
    <>
      {graph(MOD_GRAPH)}
      <div className="daw-plugin__bay">
        {/* Another row of segments fits under the knobs, for a tempo sync. */}
        <div className="daw-plugin__section" role="group" aria-label="Modulation">
          {segments("mode")}
          <div className="daw-fx__knobs">
            {knob("rate_hz", "Rate", { size: "lg", formatValue: formatRate })}
            {knob("depth_pct", "Depth", { size: "lg" })}
            {knob("mix_pct", "Mix", { size: "lg" })}
          </div>
        </div>
      </div>
    </>
  );
};
