import React from "react";
import { Bay, editorControls, type EditorProps } from "./editorKit";
import { TAPE_GRAPH, TAPE_TONE_GRAPH, TAPE_WOBBLE_GRAPH } from "./tapeGraph";

/** `daw://builtin/tape` */
export const TapeEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph } = editorControls(props);
  return (
    <>
      {graph(TAPE_GRAPH)}
      <div className="daw-plugin__bay">
        <Bay title="Drive">
          {knob("drive_db", "Drive", { size: "lg" })}
          {knob("mix_pct", "Mix", { size: "md" })}
        </Bay>
        <Bay title="Warble">
          {graph(TAPE_WOBBLE_GRAPH)}
          <div className="daw-fx__knobs">
            {knob("wow_pct", "Wow", { size: "lg" })}
            {knob("flutter_pct", "Flutter", { size: "lg" })}
          </div>
        </Bay>
        <Bay title="Tone">
          {graph(TAPE_TONE_GRAPH)}
          <div className="daw-fx__knobs">
            {knob("tone_hz", "Tone", { size: "lg" })}
            {knob("noise_pct", "Hiss", { size: "lg" })}
          </div>
        </Bay>
      </div>
    </>
  );
};
