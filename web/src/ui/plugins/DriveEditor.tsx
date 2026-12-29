import React from "react";
import { DRIVE_GRAPH, DRIVE_TONE_GRAPH } from "./driveGraph";
import { Bay, editorControls, type EditorProps } from "./editorKit";

/** `daw://builtin/drive` */
export const DriveEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph, segments, toggle } = editorControls(props);
  return (
    <>
      {graph(DRIVE_GRAPH)}
      <div className="daw-plugin__bay">
        <div className="daw-plugin__section" role="group" aria-label="Amp">
          {segments("model")}
          {graph(DRIVE_TONE_GRAPH)}
          <div className="daw-plugin__knob-row">
            {knob("drive_db", "Drive", { size: "lg" })}
            {knob("tone_hz", "Tone", { size: "lg" })}
            {toggle("cab_sim", "Cab")}
          </div>
        </div>
        <Bay title="Out">
          {knob("output_db", "Output", { size: "md" })}
          {knob("mix_pct", "Mix", { size: "md" })}
        </Bay>
      </div>
    </>
  );
};
