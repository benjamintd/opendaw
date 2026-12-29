import React from "react";
import type { PluginDescriptorDto } from "../../contracts";
import type { DawController } from "../../state/dawStore";
import { COLORS, mixRgb24 } from "../tokens";
import { COMP_GRAPH } from "./compGraph";
import { DELAY_GRAPH } from "./delayGraph";
import { EQ4_GRAPH } from "./eq4Graph";
import { DRIVE_GRAPH } from "./driveGraph";
import { GATE_GRAPH } from "./gateGraph";
import type { GraphSpec } from "./graphSpec";
import { LIMITER_GRAPH } from "./limiterGraph";
import { MOD_GRAPH } from "./modGraph";
import { PluginGraph } from "./PluginGraph";
import { REVERB_GRAPH } from "./reverbGraph";
import { UTILITY_GRAPH } from "./utilityGraph";
import "./plugins.css";

const GRAPHS: Readonly<Record<string, GraphSpec<string>>> = {
  "daw://builtin/eq4": EQ4_GRAPH,
  "daw://builtin/comp": COMP_GRAPH,
  "daw://builtin/delay": DELAY_GRAPH,
  "daw://builtin/reverb": REVERB_GRAPH,
  "daw://builtin/limiter": LIMITER_GRAPH,
  "daw://builtin/gate": GATE_GRAPH,
  "daw://builtin/drive": DRIVE_GRAPH,
  "daw://builtin/mod": MOD_GRAPH,
  "daw://builtin/utility": UTILITY_GRAPH,
};

/** `null` for a plugin without a visual editor, or one whose parameters it does not know. */
export function graphFor(descriptor: PluginDescriptorDto | null): GraphSpec<string> | null {
  const graph = descriptor && GRAPHS[descriptor.uri];
  return graph && graph.keys.every((key) => descriptor.params.some((p) => p.key === key)) ? graph : null;
}

/** The graph, with the generic parameter sliders (`children`) next to it. */
export const PluginEditor: React.FC<{
  controller: DawController;
  pluginId: string;
  descriptor: PluginDescriptorDto;
  graph: GraphSpec<string>;
  valueOf: (param: PluginDescriptorDto["params"][number]) => number;
  colorRgb: number;
  isEditor: boolean;
  children: React.ReactNode;
}> = ({ controller, pluginId, descriptor, graph, valueOf, colorRgb, isEditor, children }) => (
  <div
    className="daw-plugin"
    style={{ "--plugin-color": mixRgb24(colorRgb, COLORS.surface.inkBright, 0.25) } as React.CSSProperties}
  >
    <PluginGraph
      controller={controller}
      pluginId={pluginId}
      descriptor={descriptor}
      spec={graph}
      values={Object.fromEntries(descriptor.params.map((p) => [p.key, valueOf(p)]))}
      disabled={!isEditor}
    />
    <div className="daw-plugin__params">{children}</div>
  </div>
);
