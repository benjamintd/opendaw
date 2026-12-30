/** What the plugin editors share: knobs by key, multiple-choice switches and on/off buttons. */

import React, { useEffect, useRef, useState } from "react";
import type { EntityId, PackProgress, ParamDescriptorDto, PluginDescriptorDto } from "../../contracts";
import type { DawController } from "../../state/dawStore";
import { useControlMenu } from "../controlMenu";
import type { TimelineLink } from "../timelineLink";
import { KnobControl, type KnobControlProps } from "./KnobControl";
import { PluginGraph } from "./PluginGraph";
import type { GraphSpec } from "./graphSpec";

export interface EditorProps {
  controller: DawController;
  trackId: EntityId;
  pluginId: string;
  descriptor: PluginDescriptorDto;
  valueOf: (param: ParamDescriptorDto) => number;
  isEditor: boolean;
  /** Color of the dot on automated parameters. */
  autoAccent: string;
  packProgress: Readonly<Record<number, PackProgress>>;
  timeline: TimelineLink | null;
}

type KnobOptions = Pick<KnobControlProps, "size" | "bipolar" | "formatValue"> & {
  /** Set while something else, such as the tempo, sets this: what it is then. */
  ruledBy?: string | null;
};

/** Builds the controls of an editor from parameter keys. Unknown keys render nothing. */
export function editorControls(props: EditorProps) {
  const { controller, pluginId, descriptor, valueOf, isEditor, autoAccent } = props;
  const byKey = new Map(descriptor.params.map((p) => [p.key, p]));
  const shared = (param: ParamDescriptorDto) => ({
    controller,
    pluginId,
    param,
    value: valueOf(param),
    disabled: !isEditor,
    automatedColor:
      controller.isTargetAutomated({ kind: "plugin_param", pluginId, paramId: param.param_id })
        ? autoAccent
        : null,
  });
  return {
    knob(key: string, shortLabel: string, { ruledBy, ...options }: KnobOptions = {}) {
      const param = byKey.get(key);
      const ruled = ruledBy != null && { disabled: true, formatValue: () => ruledBy };
      return param && <KnobControl key={key} {...shared(param)} shortLabel={shortLabel} {...options} {...ruled} />;
    },
    segments(key: string) {
      const param = byKey.get(key);
      return param && <SegmentedParam key={key} {...shared(param)} />;
    },
    toggle(key: string, label: string) {
      const param = byKey.get(key);
      return param && <ToggleParam key={key} {...shared(param)} label={label} />;
    },
    graph(spec: GraphSpec<string>, context: Record<string, number> = {}) {
      return (
        <PluginGraph
          controller={controller}
          pluginId={pluginId}
          descriptor={descriptor}
          spec={spec}
          values={{ ...Object.fromEntries(descriptor.params.map((p) => [p.key, valueOf(p)])), ...context }}
          disabled={!isEditor}
        />
      );
    },
  };
}

/** Knobs of an effect, in rows that line up. */
export const KnobGrid: React.FC<{ columns: number; children: React.ReactNode }> = ({ columns, children }) => (
  <div className="daw-knob-grid" style={{ gridTemplateColumns: `repeat(${columns}, auto)` }}>
    {children}
  </div>
);

/** A titled box of the instrument editors. */
export const Bay: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <div className="daw-plugin__section" role="group" aria-label={title}>
    <div className="daw-plugin__section-head" aria-hidden="true">
      <span>{title}</span>
    </div>
    {children}
  </div>
);

export interface SwitchProps {
  controller: DawController;
  pluginId: string;
  param: ParamDescriptorDto;
  value: number;
  disabled: boolean;
  automatedColor: string | null;
}

/** The whole-number value that sounds now: of the song, of someone's preview, or of automation. */
export function useLiveChoice(
  controller: DawController,
  pluginId: string,
  param: ParamDescriptorDto | undefined,
  value: number,
): number {
  const [live, setLive] = useState(() => Math.round(value));
  const paramId = param?.param_id;
  useEffect(() => setLive(Math.round(value)), [value]);
  useEffect(
    () =>
      paramId === undefined
        ? undefined
        : controller.subscribePreviewTarget({ kind: "plugin_param", pluginId, paramId }, (v) => setLive(Math.round(v))),
    [controller, pluginId, paramId],
  );
  return live;
}

const AutoDot: React.FC<{ color: string | null }> = ({ color }) =>
  color && <span className="daw-auto-dot" style={{ backgroundColor: color }} aria-hidden="true" />;

/** A multiple-choice parameter as a row of buttons. Arrow keys move between them. */
export const SegmentedParam: React.FC<SwitchProps> = ({
  controller,
  pluginId,
  param,
  value,
  disabled,
  automatedColor,
}) => {
  const labels = param.enum_labels ?? [];
  const live = useLiveChoice(controller, pluginId, param, value);
  const groupRef = useRef<HTMLDivElement | null>(null);
  const onContextMenu = useControlMenu(controller, { kind: "plugin_param", pluginId, paramId: param.param_id });

  const choose = (index: number) => {
    const from = controller.liveParamValue({ kind: "plugin_param", pluginId, paramId: param.param_id }) ?? value;
    if (index !== Math.round(from)) void controller.setPluginParam(pluginId, param.param_id, index);
  };
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (disabled || e.metaKey || e.ctrlKey || e.altKey) return;
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    // From the focus: the choice itself may still be on its way.
    const buttons = [...(groupRef.current?.querySelectorAll("button") ?? [])];
    const from = buttons.indexOf(e.target as HTMLButtonElement);
    const next = ((from < 0 ? live : from) + step + labels.length) % labels.length;
    buttons[next]?.focus();
    choose(next);
  };

  return (
    <div className="daw-seg-wrap" onContextMenu={onContextMenu}>
      <AutoDot color={automatedColor} />
      <div
        ref={groupRef}
        className="daw-seg"
        role="radiogroup"
        aria-label={param.name}
        aria-disabled={disabled}
        style={{ gridTemplateColumns: `repeat(${labels.length}, minmax(0, 1fr))` }}
        onKeyDown={handleKeyDown}
      >
        {labels.map((label, index) => (
          <button
            key={label}
            type="button"
            role="radio"
            aria-checked={live === index}
            tabIndex={live === index ? 0 : -1}
            className={`daw-seg__btn ${live === index ? "daw-seg__btn--active" : ""}`}
            disabled={disabled}
            onClick={() => choose(index)}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );
};

/** An on/off parameter as a labelled button. */
export const ToggleParam: React.FC<SwitchProps & { label: string }> = ({
  controller,
  pluginId,
  param,
  value,
  disabled,
  automatedColor,
  label,
}) => {
  const on = useLiveChoice(controller, pluginId, param, value) === 1;
  const target = { kind: "plugin_param" as const, pluginId, paramId: param.param_id };
  const onContextMenu = useControlMenu(controller, target);
  const flip = () => {
    const from = controller.liveParamValue(target) ?? value;
    void controller.setPluginParam(pluginId, param.param_id, from >= 0.5 ? 0 : 1);
  };
  return (
    <button
      type="button"
      className={`daw-led-toggle ${on ? "daw-led-toggle--on" : ""}`}
      aria-label={param.name}
      aria-pressed={on}
      data-tip={param.name}
      disabled={disabled}
      onClick={flip}
      onContextMenu={onContextMenu}
    >
      <span aria-hidden="true">{label}</span>
      <AutoDot color={automatedColor} />
    </button>
  );
};
