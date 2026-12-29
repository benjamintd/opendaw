import React, { useMemo } from "react";
import type { EntityId, PackProgress, ParamDescriptorDto, PluginDescriptorDto } from "../../contracts";
import type { DawController } from "../../state/dawStore";
import type { TimelineLink } from "../timelineLink";
import { COLORS, mixRgb24 } from "../tokens";
import { COMP_GRAPH } from "./compGraph";
import { DELAY_GRAPH } from "./delayGraph";
import { DrumEditor } from "./DrumEditor";
import { EQ4_GRAPH } from "./eq4Graph";
import { DRIVE_GRAPH } from "./driveGraph";
import { DriveEditor } from "./DriveEditor";
import type { EditorProps } from "./editorKit";
import { GATE_GRAPH } from "./gateGraph";
import { GateEditor } from "./GateEditor";
import type { GraphSpec } from "./graphSpec";
import { KnobControl } from "./KnobControl";
import { LIMITER_GRAPH } from "./limiterGraph";
import { LimiterEditor } from "./LimiterEditor";
import { MOD_GRAPH } from "./modGraph";
import { ModEditor } from "./ModEditor";
import { PluginGraph } from "./PluginGraph";
import { REVERB_GRAPH } from "./reverbGraph";
import { SamplerEditor } from "./SamplerEditor";
import { SynthEditor } from "./SynthEditor";
import { UTILITY_GRAPH } from "./utilityGraph";
import { UtilityEditor } from "./UtilityEditor";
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
};

/** Editors in files of their own. Those with a graph above also need its parameters. */
const EDITORS: Readonly<Record<string, React.FC<EditorProps>>> = {
  "daw://builtin/sampler": SamplerEditor,
  "daw://builtin/limiter": LimiterEditor,
  "daw://builtin/gate": GateEditor,
  "daw://builtin/drive": DriveEditor,
  "daw://builtin/mod": ModEditor,
  "daw://builtin/utility": UtilityEditor,
};

const INSTRUMENT_EDITORS = new Set(["daw://builtin/synth", "daw://builtin/drums", "daw://builtin/sampler"]);

/** `null` for a plugin without an effect graph, or one whose parameters it does not know. */
export function graphFor(descriptor: PluginDescriptorDto | null): GraphSpec<string> | null {
  const graph = descriptor && GRAPHS[descriptor.uri];
  return graph && graph.keys.every((key) => descriptor.params.some((p) => p.key === key)) ? graph : null;
}

/** True for the plugins with their own editor: every built-in one. */
export function hasStudioEditor(descriptor: PluginDescriptorDto | null): boolean {
  if (!descriptor) return false;
  if (graphFor(descriptor) !== null) return true;
  return INSTRUMENT_EDITORS.has(descriptor.uri);
}

export interface PluginEditorProps {
  controller: DawController;
  trackId: EntityId;
  pluginId: string;
  descriptor: PluginDescriptorDto;
  valueOf: (param: ParamDescriptorDto) => number;
  colorRgb: number;
  isEditor: boolean;
  showAutoDots: boolean;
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
  showAutoDots,
  packProgress = {},
  timeline = null,
  renderSwitch,
}) => {
  const accent = useMemo(() => mixRgb24(colorRgb, COLORS.surface.inkBright, 0.25), [colorRgb]);
  const autoAccent = showAutoDots ? accent : null;
  const graph = graphFor(descriptor);
  const Editor = EDITORS[descriptor.uri];

  return (
    <div
      className="daw-plugin"
      style={{ "--plugin-color": accent } as React.CSSProperties}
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
          autoAccent={autoAccent}
          packProgress={packProgress}
          timeline={timeline}
        />
      ) : descriptor.uri === "daw://builtin/synth" ? (
        <SynthEditor
          controller={controller}
          pluginId={pluginId}
          descriptor={descriptor}
          valueOf={valueOf}
          isEditor={isEditor}
          autoAccent={autoAccent}
        />
      ) : descriptor.uri === "daw://builtin/drums" ? (
        <DrumEditor
          controller={controller}
          trackId={trackId}
          pluginId={pluginId}
          descriptor={descriptor}
          valueOf={valueOf}
          isEditor={isEditor}
          autoAccent={autoAccent}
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
            <EffectKnobBay
              controller={controller}
              pluginId={pluginId}
              descriptor={descriptor}
              valueOf={valueOf}
              isEditor={isEditor}
              autoAccent={autoAccent}
              renderSwitch={renderSwitch}
            />
          </>
        )
      )}
    </div>
  );
};

/** Rotary knobs, laid out by hand for EQ, compressor, delay and reverb. */
const EffectKnobBay: React.FC<{
  controller: DawController;
  pluginId: string;
  descriptor: PluginDescriptorDto;
  valueOf: (param: ParamDescriptorDto) => number;
  isEditor: boolean;
  autoAccent: string | null;
  renderSwitch?: (param: ParamDescriptorDto) => React.ReactNode;
}> = ({ controller, pluginId, descriptor, valueOf, isEditor, autoAccent, renderSwitch }) => {
  const byKey = useMemo(() => new Map(descriptor.params.map((p) => [p.key, p])), [descriptor.params]);

  const knob = (
    key: string,
    shortLabel: string,
    size: "sm" | "md" | "lg" = "sm",
    inlineToggle?: React.ReactNode,
  ) => {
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
        size={size}
        automatedColor={automatedColor}
        inlineToggle={inlineToggle}
      />
    );
  };

  if (descriptor.uri === "daw://builtin/eq4") {
    const hpfToggle = byKey.get("hpf_enabled");
    return (
      <div className="daw-plugin__bay">
        <div className="daw-plugin__section">
          <div className="daw-plugin__section-head">
            <span>HPF · Low</span>
          </div>
          <div className="daw-plugin__knob-grid-2">
            {knob("hpf_hz", "HPF", "sm", hpfToggle && renderSwitch?.(hpfToggle))}
            {knob("low_freq_hz", "L Freq")}
            {knob("low_gain_db", "L Gain")}
          </div>
        </div>
        <div className="daw-plugin__section">
          <div className="daw-plugin__section-head">
            <span>Mid · High</span>
          </div>
          <div className="daw-plugin__knob-grid-3">
            {knob("mid_freq_hz", "M Freq")}
            {knob("mid_gain_db", "M Gain")}
            {knob("mid_q", "Mid Q")}
            {knob("high_freq_hz", "H Freq")}
            {knob("high_gain_db", "H Gain")}
          </div>
        </div>
      </div>
    );
  }

  if (descriptor.uri === "daw://builtin/comp") {
    return (
      <div className="daw-plugin__bay">
        <div className="daw-plugin__section">
          <div className="daw-plugin__section-head">
            <span>Detector</span>
          </div>
          <div className="daw-plugin__knob-row">
            {knob("threshold_db", "Thresh", "lg")}
            {knob("ratio", "Ratio", "lg")}
          </div>
          <div className="daw-plugin__knob-row">
            {knob("knee_db", "Knee", "sm")}
            {knob("mix_pct", "Mix", "sm")}
          </div>
        </div>
        <div className="daw-plugin__section">
          <div className="daw-plugin__section-head">
            <span>Envelope</span>
          </div>
          <div className="daw-plugin__knob-grid-2">
            {knob("attack_ms", "Attack", "sm")}
            {knob("release_ms", "Release", "sm")}
            {knob("makeup_db", "Makeup", "md")}
          </div>
        </div>
      </div>
    );
  }

  if (descriptor.uri === "daw://builtin/delay") {
    return (
      <div className="daw-plugin__bay">
        <div className="daw-plugin__section">
          <div className="daw-plugin__section-head">
            <span>Stereo Echo</span>
          </div>
          <div className="daw-plugin__knob-row">
            {knob("time_l_ms", "Time L", "lg")}
            {knob("time_r_ms", "Time R", "lg")}
          </div>
          <div className="daw-plugin__knob-row">
            {knob("feedback_pct", "Fdbk", "sm")}
            {knob("high_cut_hz", "Hi Cut", "sm")}
            {knob("mix_pct", "Mix", "sm")}
          </div>
        </div>
      </div>
    );
  }

  // FDN Reverb (Valhalla-inspired hero Room Size dial + compact companion knobs)
  return (
    <div className="daw-plugin__bay">
      <div className="daw-plugin__section">
        <div className="daw-plugin__section-head">
          <span>Space</span>
        </div>
        <div className="daw-plugin__knob-row">
          {knob("room_size_pct", "Size", "lg")}
          {knob("mix_pct", "Mix", "lg")}
        </div>
        <div className="daw-plugin__knob-row">
          {knob("damping_hz", "Damp", "sm")}
          {knob("pre_delay_ms", "Pre-Dly", "sm")}
        </div>
      </div>
    </div>
  );
};
