/** What the plugin editors share: knobs by key, multiple-choice switches and on/off buttons. */

import React, { useEffect, useRef, useState } from "react";
import type { EntityId, PackProgress, ParamDescriptorDto, PluginDescriptorDto } from "../../contracts";
import type { DawController } from "../../state/dawStore";
import { useControlMenu } from "../controlMenu";
import { MidiBadge, useMidiMapControl } from "../MidiMappable";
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
  /** Optional renderer for inline on/off or multiple-choice parameter switches. */
  renderSwitch?: (param: ParamDescriptorDto) => React.ReactNode;
}

type KnobOptions = Pick<KnobControlProps, "bipolar" | "formatValue"> & {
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
    segments(key: string, options: { columns?: number; choices?: readonly string[] } = {}) {
      const param = byKey.get(key);
      return param && <SegmentedParam key={key} {...shared(param)} {...options} />;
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

/** Knobs under something as wide as the section: equal columns, so that no value moves its neighbors. */
export const KnobRow: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="daw-knob-row">{children}</div>
);

/** A titled part of an instrument editor. */
export const Section: React.FC<{
  title: string;
  /** Px. Without it, as wide as what is inside. */
  width?: number;
  /** What was hit last is in here. */
  active?: boolean;
  children: React.ReactNode;
}> = ({ title, width, active = false, children }) => (
  <div className="daw-section" role="group" aria-label={title} style={{ width }}>
    <div className={`daw-section__title ${active ? "daw-section__title--active" : ""}`} aria-hidden="true">
      {title}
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
export const SegmentedParam: React.FC<
  SwitchProps & {
    /** The accessible name, if not that of the parameter. */
    label?: string;
    /** Shorter names of the choices. */
    choices?: readonly string[];
    /** Buttons in a row. Without it, all of them. */
    columns?: number;
    /** Test id of a choice. */
    testIdOf?: (index: number) => string;
  }
> = ({
  controller,
  pluginId,
  param,
  value,
  disabled,
  automatedColor,
  label = param.name,
  choices,
  columns,
  testIdOf,
}) => {
  const labels = param.enum_labels?.map((full, i) => choices?.[i] ?? full) ?? [];
  const live = useLiveChoice(controller, pluginId, param, value);
  const groupRef = useRef<HTMLDivElement | null>(null);
  const target = { kind: "plugin_param" as const, pluginId, paramId: param.param_id };
  const onContextMenu = useControlMenu(controller, target);
  const midi = useMidiMapControl(controller, target);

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
    <div className={`daw-seg-wrap ${midi.className}`} onContextMenu={onContextMenu} {...midi.captureProps}>
      <MidiBadge state={midi} />
      <AutoDot color={automatedColor} />
      <div
        ref={groupRef}
        className="daw-seg"
        role="radiogroup"
        aria-label={label}
        aria-disabled={disabled}
        style={{ gridTemplateColumns: `repeat(${columns ?? labels.length}, minmax(0, 1fr))` }}
        onKeyDown={handleKeyDown}
      >
        {labels.map((choice, index) => (
          <button
            key={choice}
            type="button"
            role="radio"
            aria-checked={live === index}
            tabIndex={live === index ? 0 : -1}
            className={`daw-seg__btn ${live === index ? "daw-seg__btn--active" : ""}`}
            disabled={disabled}
            data-testid={testIdOf?.(index)}
            onClick={() => choose(index)}
          >
            {choice}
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
  const midi = useMidiMapControl(controller, target);
  const flip = () => {
    const from = controller.liveParamValue(target) ?? value;
    void controller.setPluginParam(pluginId, param.param_id, from >= 0.5 ? 0 : 1);
  };
  return (
    <button
      type="button"
      className={`daw-led-toggle ${on ? "daw-led-toggle--on" : ""} ${midi.className}`}
      aria-label={param.name}
      aria-pressed={on}
      data-tip={param.name}
      disabled={disabled}
      onClick={flip}
      onContextMenu={onContextMenu}
      {...midi.captureProps}
    >
      <span aria-hidden="true">{label}</span>
      <AutoDot color={automatedColor} />
      <MidiBadge state={midi} />
    </button>
  );
};
