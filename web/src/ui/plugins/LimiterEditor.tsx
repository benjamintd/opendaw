import React from "react";
import { Bay, editorControls, type EditorProps } from "./editorKit";
import { LIMITER_GRAPH } from "./limiterGraph";

/** `daw://builtin/limiter` */
export const LimiterEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph } = editorControls(props);
  return (
    <>
      {graph(LIMITER_GRAPH)}
      <div className="daw-plugin__bay">
        <Bay title="Level">
          <div className="daw-fx__knobs">
            {knob("gain_db", "Gain", { size: "lg" })}
            {knob("ceiling_db", "Ceiling", { size: "lg" })}
          </div>
        </Bay>
        <Bay title="Recovery">
          <div className="daw-fx__knobs">{knob("release_ms", "Release", { size: "md" })}</div>
        </Bay>
      </div>
    </>
  );
};
