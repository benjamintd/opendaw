import React, { useMemo } from "react";
import type { EntityId, PackProgress, ParamDescriptorDto, PluginDescriptorDto } from "../../contracts";
import type { DawController } from "../../state/dawStore";
import type { TimelineLink } from "../timelineLink";
import { COLORS, mixRgb24 } from "../tokens";
import { ArpEditor } from "./ArpEditor";
import { ARP_GRAPH } from "./arpGraph";
import { CHORD_GRAPH } from "./chordGraph";
import { ChordEditor } from "./ChordEditor";
import { COMP_GRAPH } from "./compGraph";
import { CompEditor } from "./CompEditor";
import { DELAY_GRAPH } from "./delayGraph";
import { DelayEditor } from "./DelayEditor";
import { DrumEditor } from "./DrumEditor";
import { EQ4_GRAPH } from "./eq4Graph";
import { Eq4Editor } from "./Eq4Editor";
import { DRIVE_GRAPH } from "./driveGraph";
import { DriveEditor } from "./DriveEditor";
import { KnobGrid, type EditorProps } from "./editorKit";
import { FILTER_GRAPH } from "./filterGraph";
import { FilterEditor } from "./FilterEditor";
import { GATE_GRAPH } from "./gateGraph";
import { GateEditor } from "./GateEditor";
import type { GraphSpec } from "./graphSpec";
import { KnobControl } from "./KnobControl";
import { LIMITER_GRAPH } from "./limiterGraph";
import { LimiterEditor } from "./LimiterEditor";
import { MOD_GRAPH } from "./modGraph";
import { ModEditor } from "./ModEditor";
import { NOTE_LENGTH_GRAPH } from "./noteLengthGraph";
import { NoteLengthEditor } from "./NoteLengthEditor";
import { PluginGraph } from "./PluginGraph";
import { REVERB_GRAPH } from "./reverbGraph";
import { SamplerEditor } from "./SamplerEditor";
import { SCALE_GRAPH } from "./scaleGraph";
import { ScaleEditor } from "./ScaleEditor";
import { SpectrumEditor } from "./SpectrumEditor";
import { SynthEditor } from "./SynthEditor";
import { TAPE_GRAPH } from "./tapeGraph";
import { TapeEditor } from "./TapeEditor";
import { UTILITY_GRAPH } from "./utilityGraph";
import { UtilityEditor } from "./UtilityEditor";
import { VELOCITY_GRAPH } from "./velocityGraph";
import { VelocityEditor } from "./VelocityEditor";
import "./plugins.css";
import "./fxEditors.css";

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
  "daw://builtin/filter": FILTER_GRAPH,
  "daw://builtin/tape": TAPE_GRAPH,
  "daw://builtin/arp": ARP_GRAPH,
  "daw://builtin/chord": CHORD_GRAPH,
  "daw://builtin/scale": SCALE_GRAPH,
  "daw://builtin/velocity": VELOCITY_GRAPH,
  "daw://builtin/note_length": NOTE_LENGTH_GRAPH,
};

/** Editors in files of their own. Those with a graph above also need its parameters. */
const EDITORS: Readonly<Record<string, React.FC<EditorProps>>> = {
  "daw://builtin/eq4": Eq4Editor,
  "daw://builtin/sampler": SamplerEditor,
  "daw://builtin/comp": CompEditor,
  "daw://builtin/delay": DelayEditor,
  "daw://builtin/limiter": LimiterEditor,
  "daw://builtin/gate": GateEditor,
  "daw://builtin/drive": DriveEditor,
  "daw://builtin/mod": ModEditor,
  "daw://builtin/utility": UtilityEditor,
  "daw://builtin/filter": FilterEditor,
  "daw://builtin/tape": TapeEditor,
  "daw://builtin/arp": ArpEditor,
  "daw://builtin/chord": ChordEditor,
  "daw://builtin/scale": ScaleEditor,
  "daw://builtin/velocity": VelocityEditor,
  "daw://builtin/note_length": NoteLengthEditor,
  "daw://builtin/spectrum": SpectrumEditor,
};

const INSTRUMENT_EDITORS = new Set(["daw://builtin/synth", "daw://builtin/drums", "daw://builtin/sampler"]);
const STANDALONE_EDITORS = new Set(["daw://builtin/spectrum"]);

/** `null` for a plugin without an effect graph, or one whose parameters it does not know. */
export function graphFor(descriptor: PluginDescriptorDto | null): GraphSpec<string> | null {
  const graph = descriptor && GRAPHS[descriptor.uri];
  return graph && graph.keys.every((key) => descriptor.params.some((p) => p.key === key)) ? graph : null;
}

/** True for the plugins with their own editor: every built-in one. */
export function hasStudioEditor(descriptor: PluginDescriptorDto | null): boolean {
  if (!descriptor) return false;
  if (graphFor(descriptor) !== null) return true;
  return INSTRUMENT_EDITORS.has(descriptor.uri) || STANDALONE_EDITORS.has(descriptor.uri);
}

export interface PluginEditorProps {
  controller: DawController;
  trackId: EntityId;
  pluginId: string;
  descriptor: PluginDescriptorDto;
  valueOf: (param: ParamDescriptorDto) => number;
  colorRgb: number;
  isEditor: boolean;
  packProgress?: Readonly<Record<number, PackProgress>>;
  timeline?: TimelineLink | null;
  /** The control of an on/off or multiple-choice parameter. */
  renderSwitch?: (param: ParamDescriptorDto) => React.ReactNode;
}

export const PluginEditor: React.FC<PluginEditorProps> = ({
  controller,
  trackId,
  pluginId,
  descriptor,
  valueOf,
  colorRgb,
  isEditor,
  packProgress = {},
  timeline = null,
  renderSwitch,
}) => {
  const accent = useMemo(() => mixRgb24(colorRgb, COLORS.surface.inkBright, 0.25), [colorRgb]);
  const graph = graphFor(descriptor);
  const Editor = EDITORS[descriptor.uri];

  return (
    <div
      className={`daw-plugin ${INSTRUMENT_EDITORS.has(descriptor.uri) ? "daw-instrument" : "daw-effect"}`}
      // The card can be dragged by its header. In here that would cut off the drag of a knob.
      draggable
      onDragStart={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {Editor ? (
        <Editor
          controller={controller}
          trackId={trackId}
          pluginId={pluginId}
          descriptor={descriptor}
          valueOf={valueOf}
          isEditor={isEditor}
          autoAccent={accent}
          packProgress={packProgress}
          timeline={timeline}
          renderSwitch={renderSwitch}
        />
      ) : descriptor.uri === "daw://builtin/synth" ? (
        <SynthEditor
          controller={controller}
          pluginId={pluginId}
          descriptor={descriptor}
          valueOf={valueOf}
          isEditor={isEditor}
          autoAccent={accent}
          timeline={timeline}
        />
      ) : descriptor.uri === "daw://builtin/drums" ? (
        <DrumEditor
          controller={controller}
          trackId={trackId}
          pluginId={pluginId}
          descriptor={descriptor}
          valueOf={valueOf}
          isEditor={isEditor}
          autoAccent={accent}
        />
      ) : (
        graph && (
          <>
            <PluginGraph
              controller={controller}
              pluginId={pluginId}
              descriptor={descriptor}
              spec={graph}
              values={Object.fromEntries(descriptor.params.map((p) => [p.key, valueOf(p)]))}
              disabled={!isEditor}
            />
            <EffectKnobs
              controller={controller}
              pluginId={pluginId}
              descriptor={descriptor}
              valueOf={valueOf}
              isEditor={isEditor}
              autoAccent={accent}
            />
          </>
        )
      )}
    </div>
  );
};

/** The knobs of reverb. */
const EffectKnobs: React.FC<{
  controller: DawController;
  pluginId: string;
  descriptor: PluginDescriptorDto;
  valueOf: (param: ParamDescriptorDto) => number;
  isEditor: boolean;
  autoAccent: string | null;
}> = ({ controller, pluginId, descriptor, valueOf, isEditor, autoAccent }) => {
  const byKey = useMemo(() => new Map(descriptor.params.map((p) => [p.key, p])), [descriptor.params]);

  const knob = (key: string, shortLabel: string) => {
    const param = byKey.get(key);
    if (!param) return null;
    const automatedColor =
      autoAccent && controller.isTargetAutomated({ kind: "plugin_param", pluginId, paramId: param.param_id })
        ? autoAccent
        : null;
    return (
      <KnobControl
        key={param.param_id}
        controller={controller}
        pluginId={pluginId}
        param={param}
        value={valueOf(param)}
        disabled={!isEditor}
        shortLabel={shortLabel}
        automatedColor={automatedColor}
      />
    );
  };

  return (
    <KnobGrid columns={2}>
      {knob("room_size_pct", "Size")}
      {knob("damping_hz", "Damping")}
      {knob("pre_delay_ms", "Pre-delay")}
      {knob("mix_pct", "Mix")}
    </KnobGrid>
  );
};
