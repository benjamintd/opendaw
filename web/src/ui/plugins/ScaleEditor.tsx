import React from "react";
import { KnobGrid, editorControls, type EditorProps } from "./editorKit";
import { signed } from "./graphSpec";
import { SCALE_GRAPH } from "./scaleGraph";

const formatSemitones = (st: number) => `${signed(Math.round(st), 0)} st`;

/** `daw://builtin/scale` */
export const ScaleEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph, segments } = editorControls(props);
  return (
    <>
      {graph(SCALE_GRAPH)}
      <div className="daw-effect__column" role="group" aria-label="Scale settings">
        {segments("root", { columns: 12 })}
        {segments("scale", { columns: 5 })}
        {segments("mode")}
        <KnobGrid columns={1}>{knob("transpose_st", "Transpose", { bipolar: true, formatValue: formatSemitones })}</KnobGrid>
      </div>
    </>
  );
};
