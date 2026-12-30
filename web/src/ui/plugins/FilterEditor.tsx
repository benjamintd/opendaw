import React from "react";
import { KnobGrid, editorControls, type EditorProps } from "./editorKit";
import { FILTER_GRAPH } from "./filterGraph";

/** `formatHz` has no decimals, which hides what a slow rate is. */
const formatRate = (hz: number) => `${hz.toFixed(2)} Hz`;

/** `daw://builtin/filter` */
export const FilterEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph, segments } = editorControls(props);
  return (
    <>
      {graph(FILTER_GRAPH)}
      <div className="daw-effect__column">
        {segments("mode")}
        <KnobGrid columns={3}>
          {knob("cutoff_hz", "Cutoff")}
          {knob("resonance_pct", "Resonance")}
          {knob("mix_pct", "Mix")}
          {knob("lfo_rate_hz", "LFO rate", { formatValue: formatRate })}
          {knob("lfo_depth_pct", "LFO depth")}
          {knob("env_amount_pct", "Envelope")}
        </KnobGrid>
      </div>
    </>
  );
};
