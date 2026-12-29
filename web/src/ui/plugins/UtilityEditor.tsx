import React from "react";
import { formatHz } from "../meters";
import { Bay, editorControls, type EditorProps } from "./editorKit";
import { MIN_MONO_BELOW_HZ } from "./fxDsp";
import { UTILITY_GRAPH } from "./utilityGraph";

const formatMonoBelow = (hz: number) => (hz < MIN_MONO_BELOW_HZ ? "Off" : formatHz(hz));

/** `daw://builtin/utility` */
export const UtilityEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph, toggle } = editorControls(props);
  return (
    <>
      {graph(UTILITY_GRAPH)}
      <div className="daw-plugin__bay">
        <Bay title="Stereo">
          <div className="daw-fx__knobs">
            {knob("width_pct", "Width", { size: "lg" })}
            {knob("mono_below_hz", "Mono <", { size: "md", formatValue: formatMonoBelow })}
          </div>
        </Bay>
        <Bay title="Level">
          <div className="daw-fx__knobs">{knob("gain_db", "Gain", { size: "lg" })}</div>
          <div className="daw-plugin__knob-row">
            {toggle("invert_l", "L Ø")}
            {toggle("invert_r", "R Ø")}
          </div>
        </Bay>
      </div>
    </>
  );
};
