import React from "react";
import { formatParamValue } from "../meters";
import { DELAY_GRAPH } from "./delayGraph";
import { KnobGrid, editorControls, type EditorProps } from "./editorKit";
import { syncedDelayMs } from "./fxDsp";
import { useTempoSync } from "./useTempoSync";

/** `daw://builtin/delay` */
export const DelayEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph, segments } = editorControls(props);
  const { bpm, sync } = useTempoSync(props);
  const ms = syncedDelayMs(sync, bpm);
  const ruledBy = ms === null ? null : formatParamValue("ms", ms);
  return (
    <>
      {graph(DELAY_GRAPH, { bpm })}
      <div className="daw-effect__column">
        {segments("sync")}
        <KnobGrid columns={3}>
          {knob("time_l_ms", "Left time", { ruledBy })}
          {knob("time_r_ms", "Right time", { ruledBy })}
          {knob("feedback_pct", "Feedback")}
          {knob("high_cut_hz", "High cut")}
          {knob("mix_pct", "Mix")}
        </KnobGrid>
      </div>
    </>
  );
};
