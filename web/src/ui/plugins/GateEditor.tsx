import React from "react";
import { KnobGrid, editorControls, type EditorProps } from "./editorKit";
import { GATE_GRAPH } from "./gateGraph";
import { SidechainControl } from "./SidechainControl";

/** `daw://builtin/gate` */
export const GateEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph } = editorControls(props);
  return (
    <>
      {graph(GATE_GRAPH)}
      <KnobGrid columns={3}>
        {knob("threshold_db", "Threshold")}
        {knob("range_db", "Range")}
        {knob("attack_ms", "Attack")}
        {knob("hold_ms", "Hold")}
        {knob("release_ms", "Release")}
      </KnobGrid>
      <SidechainControl {...props} />
    </>
  );
};
