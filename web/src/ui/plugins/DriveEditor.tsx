import React from "react";
import { DRIVE_GRAPH, DRIVE_TONE_GRAPH } from "./driveGraph";
import { KnobGrid, editorControls, type EditorProps } from "./editorKit";

/** `daw://builtin/drive` */
export const DriveEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph, segments, toggle } = editorControls(props);
  return (
    <>
      {graph(DRIVE_GRAPH)}
      <div className="daw-effect__column" role="group" aria-label="Amp">
        {segments("model")}
        {graph(DRIVE_TONE_GRAPH)}
        <KnobGrid columns={4}>
          {knob("drive_db", "Drive")}
          {knob("tone_hz", "Tone")}
          {knob("output_db", "Output")}
          {knob("mix_pct", "Mix")}
        </KnobGrid>
      </div>
      <div className="daw-effect__column">{toggle("cab_sim", "Cabinet")}</div>
    </>
  );
};
