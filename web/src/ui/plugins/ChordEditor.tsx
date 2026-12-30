import React from "react";
import { CHORD_GRAPH, SHIFT_KEYS } from "./chordGraph";
import { KnobGrid, editorControls, type EditorProps } from "./editorKit";
import { signed } from "./graphSpec";

const formatShift = (st: number) => (Math.round(st) === 0 ? "Off" : `${signed(Math.round(st), 0)} st`);

/** `daw://builtin/chord` */
export const ChordEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph } = editorControls(props);
  return (
    <>
      {graph(CHORD_GRAPH)}
      <KnobGrid columns={4}>
        {SHIFT_KEYS.map((key, i) => knob(key, `Voice ${i + 1}`, { bipolar: true, formatValue: formatShift }))}
        {knob("vel_scale_pct", "Velocity")}
        {knob("strum_ms", "Strum")}
      </KnobGrid>
    </>
  );
};
