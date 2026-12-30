import React from "react";
import { ARP_GRAPH } from "./arpGraph";
import { KnobGrid, editorControls, useLiveChoice, type EditorProps } from "./editorKit";

const VELOCITY_FIXED = 1;
const whole = (v: number) => String(Math.round(v));

/** `daw://builtin/arp` */
export const ArpEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph, segments, toggle } = editorControls(props);
  const param = props.descriptor.params.find((p) => p.key === "velocity_mode");
  const velocityMode = useLiveChoice(props.controller, props.pluginId, param, param ? props.valueOf(param) : 0);
  return (
    <>
      {graph(ARP_GRAPH)}
      <div className="daw-effect__column" role="group" aria-label="Pattern">
        {segments("style")}
        {segments("rate")}
        <KnobGrid columns={4}>
          {knob("gate_pct", "Gate")}
          {knob("octaves", "Octaves", { formatValue: whole })}
          {knob("swing_pct", "Swing")}
          {knob("fixed_vel", "Velocity", { formatValue: whole, ruledBy: velocityMode === VELOCITY_FIXED ? null : "–" })}
        </KnobGrid>
        <div className="daw-arp-row">
          {toggle("latch", "Latch")}
          {segments("retrigger")}
          {segments("velocity_mode")}
        </div>
      </div>
    </>
  );
};
