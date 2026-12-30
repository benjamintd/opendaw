import React from "react";
import { KnobGrid, editorControls, useLiveChoice, type EditorProps } from "./editorKit";
import { VELOCITY_GRAPH } from "./velocityGraph";

const whole = (v: number) => String(Math.round(v));

/** `daw://builtin/velocity` */
export const VelocityEditor: React.FC<EditorProps> = (props) => {
  const { knob, graph, toggle } = editorControls(props);
  const param = props.descriptor.params.find((p) => p.key === "fixed_mode");
  const isFixed = useLiveChoice(props.controller, props.pluginId, param, param ? props.valueOf(param) : 0) === 1;
  const ruledBy = isFixed ? "–" : null;
  return (
    <>
      {graph(VELOCITY_GRAPH)}
      <div className="daw-effect__column">
        <KnobGrid columns={2}>
          {knob("out_low", "Low", { formatValue: whole, ruledBy })}
          {knob("out_high", isFixed ? "Velocity" : "High", { formatValue: whole })}
          {knob("drive", "Drive", { bipolar: true, ruledBy })}
          {knob("random", "Random", { formatValue: (v) => `±${whole(v)}` })}
        </KnobGrid>
        <div className="daw-fx-row">{toggle("fixed_mode", "Fixed")}</div>
      </div>
    </>
  );
};
