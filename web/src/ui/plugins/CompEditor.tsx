import React from "react";
import { COMP_GRAPH } from "./compGraph";
import { Bay, editorControls, type EditorProps } from "./editorKit";
import { SidechainControl } from "./SidechainControl";

/** `daw://builtin/comp` */
export const CompEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph } = editorControls(props);
  return (
    <>
      {graph(COMP_GRAPH)}
      <div className="daw-plugin__bay">
        <Bay title="Detector">
          <div className="daw-plugin__knob-row">
            {knob("threshold_db", "Thresh", { size: "lg" })}
            {knob("ratio", "Ratio", { size: "lg" })}
          </div>
          <div className="daw-plugin__knob-row">
            {knob("knee_db", "Knee", { size: "sm" })}
            {knob("mix_pct", "Mix", { size: "sm" })}
          </div>
        </Bay>
        <SidechainControl {...props} />
        <Bay title="Envelope">
          <div className="daw-plugin__knob-grid-2">
            {knob("attack_ms", "Attack", { size: "sm" })}
            {knob("release_ms", "Release", { size: "sm" })}
            {knob("makeup_db", "Makeup", { size: "md" })}
          </div>
        </Bay>
      </div>
    </>
  );
};
