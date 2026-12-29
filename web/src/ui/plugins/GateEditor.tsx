import React from "react";
import { Bay, editorControls, type EditorProps } from "./editorKit";
import { GATE_GRAPH } from "./gateGraph";

/** `daw://builtin/gate` */
export const GateEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph } = editorControls(props);
  return (
    <>
      {graph(GATE_GRAPH)}
      <div className="daw-plugin__bay">
        {/* A second row fits under the knobs, for what the detector listens to. */}
        <Bay title="Detector">
          <div className="daw-fx__knobs">
            {knob("threshold_db", "Thresh", { size: "lg" })}
            {knob("range_db", "Range", { size: "lg" })}
          </div>
        </Bay>
        <Bay title="Envelope">
          <div className="daw-plugin__knob-grid-2">
            {knob("attack_ms", "Attack", { size: "sm" })}
            {knob("hold_ms", "Hold", { size: "sm" })}
            {knob("release_ms", "Release", { size: "md" })}
          </div>
        </Bay>
      </div>
    </>
  );
};
