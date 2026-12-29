import React from "react";
import { formatParamValue } from "../meters";
import { DELAY_GRAPH } from "./delayGraph";
import { Bay, editorControls, type EditorProps } from "./editorKit";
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
      <div className="daw-plugin__bay">
        <Bay title="Stereo Echo">
          {segments("sync")}
          <div className="daw-plugin__knob-row">
            {knob("time_l_ms", "Time L", { size: "sm", ruledBy })}
            {knob("time_r_ms", "Time R", { size: "sm", ruledBy })}
          </div>
          <div className="daw-plugin__knob-row">
            {knob("feedback_pct", "Fdbk", { size: "sm" })}
            {knob("high_cut_hz", "Hi Cut", { size: "sm" })}
            {knob("mix_pct", "Mix", { size: "sm" })}
          </div>
        </Bay>
      </div>
    </>
  );
};
