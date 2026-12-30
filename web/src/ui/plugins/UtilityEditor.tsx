import React from "react";
import { formatHz } from "../meters";
import { KnobGrid, editorControls, type EditorProps } from "./editorKit";
import { MIN_MONO_BELOW_HZ } from "./fxDsp";
import { UTILITY_GRAPH } from "./utilityGraph";

const formatMonoBelow = (hz: number) => (hz < MIN_MONO_BELOW_HZ ? "Off" : formatHz(hz));

/** `daw://builtin/utility` */
export const UtilityEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph, toggle } = editorControls(props);
  return (
    <>
      {graph(UTILITY_GRAPH)}
      <div className="daw-effect__column">
        <KnobGrid columns={3}>
          {knob("width_pct", "Width")}
          {knob("mono_below_hz", "Mono below", { formatValue: formatMonoBelow })}
          {knob("gain_db", "Gain")}
        </KnobGrid>
        <div className="daw-effect__row">
          {toggle("invert_l", "Invert left")}
          {toggle("invert_r", "Invert right")}
        </div>
      </div>
    </>
  );
};
