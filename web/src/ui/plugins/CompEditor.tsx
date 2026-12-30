import React from "react";
import { COMP_GRAPH } from "./compGraph";
import { KnobGrid, editorControls, type EditorProps } from "./editorKit";
import { SidechainControl } from "./SidechainControl";

/** `daw://builtin/comp` */
export const CompEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph } = editorControls(props);
  return (
    <>
      {graph(COMP_GRAPH)}
      <KnobGrid columns={4}>
        {knob("threshold_db", "Threshold")}
        {knob("ratio", "Ratio")}
        {knob("attack_ms", "Attack")}
        {knob("release_ms", "Release")}
        {knob("knee_db", "Knee")}
        {knob("makeup_db", "Makeup")}
        {knob("mix_pct", "Mix")}
      </KnobGrid>
      <SidechainControl {...props} />
    </>
  );
};
