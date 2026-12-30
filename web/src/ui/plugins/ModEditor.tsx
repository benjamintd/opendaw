import React from "react";
import { KnobGrid, editorControls, type EditorProps } from "./editorKit";
import { syncedRateHz } from "./fxDsp";
import { MOD_GRAPH } from "./modGraph";
import { useTempoSync } from "./useTempoSync";

/** `formatHz` has no decimals, which hides what a slow rate is. */
const formatRate = (hz: number) => `${hz.toFixed(2)} Hz`;

/** `daw://builtin/mod` */
export const ModEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph, segments } = editorControls(props);
  const { bpm, sync } = useTempoSync(props);
  const rateHz = syncedRateHz(sync, bpm);
  return (
    <>
      {graph(MOD_GRAPH, { bpm })}
      <div className="daw-effect__column" role="group" aria-label="Modulation">
        {segments("mode")}
        <KnobGrid columns={3}>
          {knob("rate_hz", "Rate", {
            formatValue: formatRate,
            ruledBy: rateHz === null ? null : formatRate(rateHz),
          })}
          {knob("depth_pct", "Depth")}
          {knob("mix_pct", "Mix")}
        </KnobGrid>
        {segments("sync")}
      </div>
    </>
  );
};
