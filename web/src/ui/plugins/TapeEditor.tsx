import React from "react";
import { KnobGrid, editorControls, type EditorProps } from "./editorKit";
import { TAPE_GRAPH, TAPE_TONE_GRAPH, TAPE_WOBBLE_GRAPH } from "./tapeGraph";

/** `daw://builtin/tape` */
export const TapeEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph } = editorControls(props);
  return (
    <>
      {graph(TAPE_GRAPH)}
      <KnobGrid columns={1}>
        {knob("drive_db", "Drive")}
        {knob("mix_pct", "Mix")}
      </KnobGrid>
      <div className="daw-effect__column">
        {graph(TAPE_WOBBLE_GRAPH)}
        <KnobGrid columns={2}>
          {knob("wow_pct", "Wow")}
          {knob("flutter_pct", "Flutter")}
        </KnobGrid>
      </div>
      <div className="daw-effect__column">
        {graph(TAPE_TONE_GRAPH)}
        <KnobGrid columns={2}>
          {knob("tone_hz", "Tone")}
          {knob("noise_pct", "Hiss")}
        </KnobGrid>
      </div>
    </>
  );
};
