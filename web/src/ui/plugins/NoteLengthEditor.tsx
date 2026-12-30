import React from "react";
import { formatParamValue } from "../meters";
import { KnobGrid, editorControls, type EditorProps } from "./editorKit";
import { NOTE_LENGTH_GRAPH, syncedLengthMs } from "./noteLengthGraph";
import { useTempoSync } from "./useTempoSync";

/** `daw://builtin/note_length` */
export const NoteLengthEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph, segments, toggle } = editorControls(props);
  const { bpm, sync } = useTempoSync(props);
  const choice = props.descriptor.params.find((p) => p.key === "length_sync");
  const ruledBy = sync === 1 && choice ? formatParamValue("ms", syncedLengthMs(props.valueOf(choice), bpm)) : null;
  return (
    <>
      {graph(NOTE_LENGTH_GRAPH, { bpm })}
      <div className="daw-effect__column">
        {segments("length_sync")}
        <KnobGrid columns={2}>
          {knob("length_ms", "Length", { ruledBy })}
          {knob("gate_pct", "Gate")}
        </KnobGrid>
        <div className="daw-fx-row">
          {toggle("sync", "Sync")}
          {segments("trigger")}
        </div>
      </div>
    </>
  );
};
