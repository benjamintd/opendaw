import React from "react";
import { KnobGrid, editorControls, type EditorProps } from "./editorKit";
import { LIMITER_GRAPH } from "./limiterGraph";

/** `daw://builtin/limiter` */
export const LimiterEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph } = editorControls(props);
  return (
    <>
      {graph(LIMITER_GRAPH)}
      <KnobGrid columns={3}>
        {knob("gain_db", "Gain")}
        {knob("ceiling_db", "Ceiling")}
        {knob("release_ms", "Release")}
      </KnobGrid>
    </>
  );
};
