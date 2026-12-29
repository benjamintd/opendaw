import React, { useMemo, useState } from "react";
import { SAMPLE_PACKS } from "../audio/shared/packs";
import {
  pluginParamKey,
  type CompileDiagnosticDto,
  type PackProgress,
  type ParamDescriptorDto,
  type PluginDescriptorDto,
  type PluginInstanceDto,
  type TrackDto,
} from "../contracts";
import type { DawController, DawUiSnapshot, DockTab } from "../state/dawStore";
import { compareByRankAndId } from "../state/id";
import { SAMPLER_URI } from "../state/notes";
import { isOnLowLatencyPath, orderedTracks, trackAudibility } from "../state/tracks";
import { keepsNativeMenu, useContextMenu } from "./ContextMenu";
import { DIAGNOSTIC_LABEL } from "./diagnostics";
import { FaderControl, ParamReadout } from "./FaderControl";
import { Renamable } from "./InlineRename";
import { pluginMenuItems, trackMenuItems } from "./menus";
import type { MeterRegistry } from "./meterRegistry";
import { formatDb, formatPan, formatParamValue } from "./meters";
import { PianoRoll } from "./PianoRoll";
import { PluginEditor, graphFor } from "./plugins/PluginEditor";
import { PresetSelect } from "./plugins/PresetSelect";
import type { TimelineLink } from "./timelineLink";
import { createParamTaper } from "./tapers";
import { rgb24ToHex } from "./tokens";
import { OutputSelect, PAN_TAPER, SendsPopover, TRACK_FADER_TAPER, TrackToggles } from "./trackControls";

export interface BottomDockProps {
  controller: DawController;
  snapshot: DawUiSnapshot;
  meterRegistry: MeterRegistry;
  timeline: TimelineLink;
}

const TABS: ReadonlyArray<[DockTab, string]> = [
  ["mixer", "Mixer"],
  ["fx", "FX"],
  ["notes", "Notes"],
];

export const BottomDock: React.FC<BottomDockProps> = (props) => {
  const { controller, snapshot } = props;
  if (!snapshot.dockOpen) return null;
  const selected = snapshot.selectedTrackId ? snapshot.song.tracks[snapshot.selectedTrackId] : undefined;
  const track = selected && !selected.deleted ? selected : null;
  return (
    <section
      className={`daw-dock ${snapshot.dockTab === "notes" ? "daw-dock--notes" : ""}`}
      data-testid="bottom-dock"
    >
      <div className="daw-dock__tabs" role="tablist">
        {TABS.map(([tab, label]) => (
          <button
            key={tab}
            type="button"
            role="tab"
            aria-selected={snapshot.dockTab === tab}
            className={`daw-btn daw-btn--xs ${snapshot.dockTab === tab ? "daw-btn--tab-active" : ""}`}
            onClick={() => controller.showDockTab(tab)}
          >
            {label}
          </button>
        ))}
        {snapshot.dockTab !== "mixer" && track && <span className="daw-dock__context daw-ellipsis">{track.name}</span>}
      </div>
      <div className="daw-dock__content">
        {snapshot.dockTab === "mixer" && <Mixer {...props} />}
        {snapshot.dockTab === "fx" && track && <DeviceChain {...props} track={track} />}
        {snapshot.dockTab === "notes" &&
          (track?.kind === "midi" ? (
            <PianoRoll {...props} track={track} />
          ) : (
            <span className="daw-notes__empty">Select an instrument track</span>
          ))}
      </div>
    </section>
  );
};

const Mixer: React.FC<BottomDockProps> = (props) => {
  const tracks = orderedTracks(props.snapshot.song);
  return (
    <>
      <div className="daw-mixer-scroll" data-testid="mixer-strips">
        {tracks
          .filter((t) => t.kind !== "master")
          .map((track) => (
            <MixerStrip key={track.id} {...props} track={track} />
          ))}
      </div>
      {tracks
        .filter((t) => t.kind === "master")
        .map((track) => (
          <MixerStrip key={track.id} {...props} track={track} />
        ))}
    </>
  );
};

const MixerStrip: React.FC<BottomDockProps & { track: TrackDto }> = ({
  controller,
  snapshot,
  meterRegistry,
  track,
}) => {
  const isMaster = track.kind === "master";
  const isEditor = snapshot.role === "editor";
  const dimmed = trackAudibility(snapshot.song).soloDimmedByTrackId.get(track.id) ?? false;
  const gainTarget = useMemo(() => ({ kind: "track_gain" as const, trackId: track.id }), [track.id]);
  const panTarget = useMemo(() => ({ kind: "track_pan" as const, trackId: track.id }), [track.id]);
  const controls = { controller, snapshot, track, labelPrefix: "Mixer " };
  const openMenu = useContextMenu();
  const [renaming, setRenaming] = useState(false);
  return (
    <div
      className={`daw-mixer-strip ${isMaster ? "daw-mixer-strip--master" : ""} ${snapshot.selectedTrackId === track.id ? "daw-mixer-strip--selected" : ""} ${dimmed ? "daw-dimmed" : ""}`}
      data-testid={`mixer-strip-${track.id}`}
      data-track-kind={track.kind}
      onClick={() => controller.selectTrack(track.id)}
      onContextMenu={(e) => {
        if (keepsNativeMenu(e.target)) return;
        e.preventDefault();
        controller.selectTrack(track.id);
        openMenu(e, trackMenuItems(controller, snapshot, track, () => setRenaming(true)));
      }}
    >
      <div className="daw-mixer-strip__routing daw-dimmable">
        {!isMaster && (
          <>
            <OutputSelect {...controls} />
            <SendsPopover {...controls} />
          </>
        )}
      </div>
      <div className="daw-mixer-strip__pan daw-dimmable">
        <FaderControl
          controller={controller}
          target={panTarget}
          taper={PAN_TAPER}
          value={track.pan}
          defaultValue={0}
          formatValue={formatPan}
          ariaLabel={`Mixer ${track.name} Pan`}
          disabled={!isEditor}
        />
      </div>
      <div className="daw-mixer-strip__main">
        <div className="daw-mixer-strip__fader daw-dimmable">
          <FaderControl
            controller={controller}
            target={gainTarget}
            taper={TRACK_FADER_TAPER}
            value={track.gain_db}
            defaultValue={0}
            formatValue={formatDb}
            orientation="vertical"
            ariaLabel={`Mixer ${track.name} Gain`}
            disabled={!isEditor}
            showReadout={false}
            testId={`mixer-gain-${track.id}`}
          />
          <canvas
            className="daw-mixer-meter"
            data-tip="Clear clip"
            ref={(el) =>
              meterRegistry.register(`mixer:${track.id}`, el, {
                kind: "mixer",
                trackId: track.id,
                widthPx: 11,
                heightPx: 108,
              })
            }
            onClick={(e) => {
              e.stopPropagation();
              meterRegistry.clearClip(track.id);
            }}
          />
        </div>
        <div className="daw-mixer-toggles">
          <TrackToggles {...controls} />
        </div>
      </div>
      <div className="daw-dimmable">
        <ParamReadout controller={controller} target={gainTarget} value={track.gain_db} formatValue={formatDb} />
      </div>
      <div
        className="daw-mixer-strip__name"
        style={{ borderTopColor: rgb24ToHex(track.color_rgb) }}
      >
        <Renamable
          name={track.name}
          ariaLabel={`Mixer rename ${track.name}`}
          className="daw-mixer-strip__label"
          editing={renaming}
          disabled={!isEditor}
          onEditingChange={setRenaming}
          onCommit={(name) => void controller.renameTrack(track.id, name)}
        />
      </div>
    </div>
  );
};

const DeviceChain: React.FC<BottomDockProps & { track: TrackDto }> = ({ controller, snapshot, track }) => {
  const isEditor = snapshot.role === "editor";
  const descriptors = controller.crdt.getBuiltinPlugins();
  const chain = Object.values(snapshot.song.plugins)
    .filter((p) => !p.deleted && p.track_id === track.id)
    .sort((a, b) => compareByRankAndId({ rank: a.slot_rank, id: a.id }, { rank: b.slot_rank, id: b.id }));
  const lowLatency = isOnLowLatencyPath(snapshot.song, snapshot, track.id);
  return (
    <div className="daw-fx-chain" data-testid="fx-device-chain">
      {chain.map((plugin) => (
        <DeviceCard
          key={plugin.id}
          controller={controller}
          plugin={plugin}
          descriptor={descriptors.find((d) => d.uri === plugin.plugin_uri) ?? null}
          diagnostic={snapshot.diagnostics.find((d) => d.entityId === plugin.id) ?? null}
          params={snapshot.song.plugin_params}
          colorRgb={track.color_rgb}
          packProgress={snapshot.packProgress}
          isEditor={isEditor}
          lowLatency={lowLatency}
        />
      ))}
      <select
        className="daw-select daw-add-plugin"
        aria-label="Add Plugin"
        disabled={!isEditor}
        value=""
        onChange={(e) => e.target.value && void controller.addPlugin(track.id, e.target.value)}
      >
        <option value="">+ Plugin</option>
        {descriptors.filter((d) => d.category !== "instrument" || track.kind === "midi").map((d) => (
          <option key={d.uri} value={d.uri}>
            {d.name}
          </option>
        ))}
      </select>
    </div>
  );
};

const DeviceCard: React.FC<{
  controller: DawController;
  plugin: PluginInstanceDto;
  descriptor: PluginDescriptorDto | null;
  diagnostic: CompileDiagnosticDto | null;
  params: Record<string, number>;
  colorRgb: number;
  packProgress: PackProgress | null;
  isEditor: boolean;
  lowLatency: boolean;
}> = ({ controller, plugin, descriptor, diagnostic, params, colorRgb, packProgress, isEditor, lowLatency }) => {
  const openMenu = useContextMenu();
  const name = descriptor?.name ?? plugin.plugin_uri;
  const valueOf = (param: ParamDescriptorDto) =>
    params[pluginParamKey(plugin.id, param.param_id)] ?? param.default;
  const all = descriptor?.params ?? [];
  // `hpf_enabled` sits next to `hpf_hz`, so that the 9 eq4 parameters fit in 4 rows.
  const hpfToggle = all.find((p) => p.key === "hpf_enabled") ?? null;
  const graph = graphFor(descriptor);
  const sliders = all
    .filter((p) => p !== hpfToggle)
    .map((param) => (
      <DeviceParam
        key={param.param_id}
        controller={controller}
        pluginId={plugin.id}
        param={param}
        value={valueOf(param)}
        isEditor={isEditor}
        inlineToggle={
          hpfToggle && param.key === "hpf_hz" ? (
            <BoolLed
              controller={controller}
              pluginId={plugin.id}
              param={hpfToggle}
              value={valueOf(hpfToggle)}
              isEditor={isEditor}
            />
          ) : null
        }
      />
    ));
  return (
    <article
      className={`daw-device-card ${graph ? "daw-device-card--visual" : ""} ${diagnostic ? "daw-device-card--diag" : ""} ${plugin.bypass ? "daw-device-card--bypassed" : ""}`}
      data-testid={`device-card-${plugin.id}`}
      onContextMenu={(e) => {
        e.preventDefault();
        openMenu(e, pluginMenuItems(controller, plugin, isEditor));
      }}
    >
      <header className="daw-device-card__header">
        <button
          type="button"
          className={`daw-led-btn ${plugin.bypass ? "" : "daw-led-btn--on"}`}
          data-tip={plugin.bypass ? "Enable plugin" : "Bypass plugin"}
          aria-label={`Bypass ${name}`}
          aria-pressed={plugin.bypass}
          disabled={!isEditor}
          onClick={() => void controller.togglePluginBypass(plugin.id)}
        />
        <span
          className="daw-device-card__title daw-ellipsis"
          data-tip={plugin.plugin_uri === SAMPLER_URI ? SAMPLE_PACKS[0].credit : undefined}
        >
          {name}
        </span>
        {plugin.plugin_uri === SAMPLER_URI && packProgress && packProgress.loaded < packProgress.total && (
          <span className="daw-device-card__loading" role="status">
            {`Loading ${Math.floor((packProgress.loaded / packProgress.total) * 100)}%`}
          </span>
        )}
        {diagnostic && (
          <span
            className="daw-diag-badge"
            data-tip={DIAGNOSTIC_LABEL[diagnostic.kind]}
            data-testid={`plugin-diag-${plugin.id}`}
          >
            !
          </span>
        )}
        {lowLatency && !plugin.bypass && (descriptor?.latency_samples ?? 0) > 0 && (
          <span className="daw-ll-badge" data-tip="Off in low latency mode" data-testid={`plugin-ll-${plugin.id}`}>
            LL
          </span>
        )}
        <PresetSelect
          controller={controller}
          pluginId={plugin.id}
          uri={plugin.plugin_uri}
          disabled={!isEditor}
        />
        <button
          type="button"
          className="daw-btn daw-btn--xs"
          data-tip="Remove plugin"
          aria-label={`Remove ${name}`}
          disabled={!isEditor}
          onClick={() => void controller.removePlugin(plugin.id)}
        >
          ×
        </button>
      </header>
      {descriptor && graph ? (
        <PluginEditor
          controller={controller}
          pluginId={plugin.id}
          descriptor={descriptor}
          graph={graph}
          valueOf={valueOf}
          colorRgb={colorRgb}
          isEditor={isEditor}
        >
          {sliders}
        </PluginEditor>
      ) : (
        <div className="daw-device-card__params">{sliders}</div>
      )}
    </article>
  );
};

interface ParamProps {
  controller: DawController;
  pluginId: string;
  param: ParamDescriptorDto;
  value: number;
  isEditor: boolean;
}

const BoolLed: React.FC<ParamProps> = ({ controller, pluginId, param, value, isEditor }) => {
  const on = value >= 0.5;
  return (
    <button
      type="button"
      className={`daw-led-btn ${on ? "daw-led-btn--on" : ""}`}
      data-tip={param.name}
      aria-label={param.name}
      aria-pressed={on}
      disabled={!isEditor}
      data-testid={`param-led-${pluginId}-${param.key}`}
      onClick={() => void controller.setPluginParam(pluginId, param.param_id, on ? 0 : 1)}
    />
  );
};

const EnumSelect: React.FC<ParamProps> = ({ controller, pluginId, param, value, isEditor }) => (
  <select
    className="daw-select daw-enum-select"
    aria-label={param.name}
    disabled={!isEditor}
    value={Math.round(value)}
    onChange={(e) => void controller.setPluginParam(pluginId, param.param_id, Number(e.target.value))}
  >
    {(param.enum_labels ?? []).map((label, i) => (
      <option key={label} value={i}>
        {label}
      </option>
    ))}
  </select>
);

const DeviceParam: React.FC<ParamProps & { inlineToggle: React.ReactNode }> = ({ inlineToggle, ...props }) => {
  const { controller, pluginId, param, value, isEditor } = props;
  const taper = useMemo(() => createParamTaper(param), [param]);
  const format = useMemo(() => (v: number) => formatParamValue(param.unit, v, param.enum_labels), [param]);
  const target = useMemo(
    () => ({ kind: "plugin_param" as const, pluginId, paramId: param.param_id }),
    [pluginId, param.param_id],
  );
  return (
    <div className="daw-param-cell">
      <div className="daw-param-cell__label-row">
        <span className="daw-ellipsis" data-tip={param.name}>
          {param.name}
        </span>
        {param.unit === "bool" ? <BoolLed {...props} /> : inlineToggle}
      </div>
      {param.unit === "enum" && <EnumSelect {...props} />}
      {param.unit !== "bool" && param.unit !== "enum" && (
        <FaderControl
          controller={controller}
          target={target}
          taper={taper}
          value={value}
          defaultValue={param.default}
          formatValue={format}
          ariaLabel={param.name}
          disabled={!isEditor}
        />
      )}
    </div>
  );
};
