import React, { useEffect, useMemo, useState } from "react";
import type { InputChannelMode, PeerStateDto, TrackDto } from "../contracts";
import { resolveTrackAutomationLane, trackAutomationTargets } from "../state/automation";
import type { DawController, DawUiSnapshot } from "../state/dawStore";
import {
  canDropOnTrack,
  canDropToSpawnTrack,
  endDrag,
  getDragPayload,
  readDragPayload,
  startDrag,
  subscribeDrag,
  type DragPayload,
  type DropRejectReason,
} from "../state/dragSession";
import { isPresetLoaded } from "../state/presets";
import { orderedTracks, trackAudibility } from "../state/tracks";
import { keepsNativeMenu, useContextMenu } from "./ContextMenu";
import { FaderControl, ParamReadout } from "./FaderControl";
import { Renamable } from "./InlineRename";
import { addInstrumentItems, addTrackItems, trackMenuItems } from "./menus";
import type { MeterRegistry } from "./meterRegistry";
import { formatDb, formatPan, parseDb, parsePan, parseParamValue } from "./meters";
import { peerColor } from "./timelineRenderer";
import { layoutRows, takesInRow, type SubRow } from "./rowLayout";
import { LANE_HEIGHT_PX } from "./timelineView";
import { isTempoLaneOpen } from "./tempoLane";
import { COLORS, LAYOUT, mixRgb24, rgb24ToHex } from "./tokens";
import { NoteInputPopover, OutputSelect, PAN_TAPER, SendsPopover, TRACK_FADER_TAPER, TrackToggles } from "./trackControls";

export const INPUT_MODE_LABEL: Record<InputChannelMode, string> = {
  mono_ch0: "Ch1",
  mono_ch1: "Ch2",
  stereo: "St",
};

const LANE_MODES = [
  ["compact", "S"],
  ["default", "M"],
  ["expanded", "L"],
] as const;

export interface TrackHeadersProps {
  controller: DawController;
  snapshot: DawUiSnapshot;
  meterRegistry: MeterRegistry;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
}

export const TrackHeaders: React.FC<TrackHeadersProps> = ({
  controller,
  snapshot,
  meterRegistry,
  scrollContainerRef,
}) => {
  const isEditor = snapshot.role === "editor";
  const openMenu = useContextMenu();
  const [dropSlot, setDropSlot] = useState<{ trackId: string; position: "before" | "after" } | null>(null);
  const [pluginDrop, setPluginDrop] = useState<{
    trackId: string;
    valid: boolean;
    reason?: DropRejectReason;
  } | null>(null);
  const [spawnDrop, setSpawnDrop] = useState(false);

  useEffect(
    () =>
      subscribeDrag(() => {
        if (!getDragPayload()) {
          setDropSlot(null);
          setPluginDrop(null);
          setSpawnDrop(false);
        }
      }),
    [],
  );

  const clearDrops = () => {
    setDropSlot(null);
    setPluginDrop(null);
    setSpawnDrop(false);
  };

  const applyTrackPluginDrop = (trackId: string, payload: DragPayload, altKey: boolean) => {
    const res = canDropOnTrack(snapshot.song, payload, trackId, altKey, snapshot.role);
    if (!res.ok) return;
    if (payload.kind === "browser_item") {
      const desc = controller.crdt.getBuiltinPlugins().find((d) => d.uri === payload.pluginUri);
      if (res.action === "apply_preset" && res.existingPluginId && payload.presetParams) {
        controller.selectTrack(trackId);
        controller.showDockTab("fx");
        if (desc && !isPresetLoaded(snapshot.song, res.existingPluginId, desc, payload.presetParams)) {
          void controller.applyPluginPreset(res.existingPluginId, payload.presetName ?? desc.name, payload.presetParams);
        } else {
          controller.focusPlugin(res.existingPluginId);
        }
        return;
      }
      const label = payload.presetName ? `Add ${desc?.name ?? payload.pluginUri} · ${payload.presetName}` : undefined;
      void controller.insertPluginAt(trackId, payload.pluginUri, undefined, payload.presetParams, label);
      return;
    }
    if (payload.kind === "plugin") {
      if (res.action === "copy") {
        void controller.copyPlugin(payload.pluginId, trackId);
      } else if (res.action === "move") {
        void controller.movePluginToTrack(payload.pluginId, trackId);
      }
    }
  };

  const tracks = orderedTracks(snapshot.song);
  const { laneHeightMode, takeLaneTrackIds } = snapshot;
  const rows = layoutRows(snapshot.song, controller.crdt, { laneHeightPx: LANE_HEIGHT_PX[laneHeightMode], takeLaneTrackIds });
  const movableTracks = tracks.filter((t) => t.kind !== "master");
  return (
    <aside
      className="daw-tracks-column"
      style={{ width: snapshot.headerWidthPx }}
      data-testid="track-headers"
      onContextMenu={(e) => !e.defaultPrevented && !keepsNativeMenu(e.target) && openMenu(e, addTrackItems(controller, snapshot))}
    >
      <div className="daw-header-spacer">
        <div className="daw-group">
          <button
            type="button"
            className="daw-btn daw-btn--xs"
            data-tip="Add Audio Track"
            disabled={!isEditor}
            onClick={() => void controller.addTrack("audio")}
          >
            + Track
          </button>
          <button
            type="button"
            className="daw-btn daw-btn--xs"
            data-tip="Add Instrument"
            aria-haspopup="menu"
            disabled={!isEditor}
            onClick={(e) => {
              const { left, bottom } = e.currentTarget.getBoundingClientRect();
              openMenu({ clientX: left, clientY: bottom }, addInstrumentItems(controller, snapshot));
            }}
          >
            + Inst
          </button>
          <button
            type="button"
            className="daw-btn daw-btn--xs"
            data-tip="Add Bus"
            disabled={!isEditor}
            onClick={() => void controller.addTrack("bus")}
          >
            + Bus
          </button>
        </div>
        <div className="daw-group" role="group" aria-label="Lane height">
          <button
            type="button"
            className={`daw-btn daw-btn--xs daw-auto-toggle ${snapshot.automationViewOpen ? "daw-btn--tab-active" : ""}`}
            data-tip="Automation (A)"
            aria-label="Toggle Automation"
            aria-pressed={snapshot.automationViewOpen}
            data-testid="toggle-automation"
            onClick={() => controller.toggleAutomationView()}
          >
            A
          </button>
          {LANE_MODES.map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              className={`daw-btn daw-btn--xs ${snapshot.laneHeightMode === mode ? "daw-btn--tab-active" : ""}`}
              data-tip={`Lane height ${LANE_HEIGHT_PX[mode]} px`}
              aria-label={`Lane height ${label}`}
              aria-pressed={snapshot.laneHeightMode === mode}
              onClick={() => controller.setLaneHeightMode(mode)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {isTempoLaneOpen(snapshot) && (
        <div className="daw-tempo-header" data-testid="tempo-lane-header">
          <span>Tempo</span>
          <button
            type="button"
            className="daw-btn daw-btn--xs"
            data-tip="Hide Tempo Lane"
            aria-label="Hide tempo lane"
            onClick={() => controller.setTempoLane(false)}
          >
            ×
          </button>
        </div>
      )}
      <div
        ref={scrollContainerRef}
        className="daw-track-headers-scroll"
        data-testid="track-headers-scroll"
        onDragOver={(e) => {
          const payload = readDragPayload(e.dataTransfer);
          if (!canDropToSpawnTrack(snapshot.song, payload, snapshot.role)) return;
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
          setDropSlot(null);
          setPluginDrop(null);
          setSpawnDrop(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setSpawnDrop(false);
        }}
        onDrop={(e) => {
          const payload = readDragPayload(e.dataTransfer);
          if (!payload || payload.kind !== "browser_item" || !canDropToSpawnTrack(snapshot.song, payload, snapshot.role)) {
            return;
          }
          e.preventDefault();
          clearDrops();
          endDrag();
          void controller.createMidiTrackWithPlugin(payload.pluginUri, payload.presetParams, payload.presetName);
        }}
      >
        {rows.tracks.map(({ track, heightPx, subRows }) => {
          const movableIdx = movableTracks.findIndex((t) => t.id === track.id);
          const dropPos = dropSlot?.trackId === track.id ? dropSlot.position : null;
          return (
            <React.Fragment key={track.id}>
              <TrackHeaderRow
                laneHeightPx={heightPx}
                controller={controller}
                snapshot={snapshot}
                track={track}
                meterRegistry={meterRegistry}
                dropPos={dropPos}
                pluginDrop={pluginDrop?.trackId === track.id ? pluginDrop : null}
                onDragOverTrack={(pos) => {
                  setPluginDrop(null);
                  setSpawnDrop(false);
                  setDropSlot({ trackId: track.id, position: pos });
                }}
                onDropTrack={(draggedTrackId, pos) => {
                  if (draggedTrackId !== track.id && movableIdx >= 0) {
                    const fromIdx = movableTracks.findIndex((t) => t.id === draggedTrackId);
                    let targetIdx = pos === "before" ? movableIdx : movableIdx + 1;
                    if (fromIdx >= 0 && fromIdx < targetIdx) targetIdx -= 1;
                    if (fromIdx >= 0 && targetIdx !== fromIdx) void controller.reorderTrack(draggedTrackId, targetIdx);
                  }
                  clearDrops();
                }}
                onPluginDropState={(state) => {
                  setDropSlot(null);
                  setSpawnDrop(false);
                  setPluginDrop(state ? { trackId: track.id, ...state } : null);
                }}
                onDropPlugin={(payload, altKey) => {
                  clearDrops();
                  applyTrackPluginDrop(track.id, payload, altKey);
                }}
                onClearDrop={clearDrops}
              />
              {subRows.map((row) => (
                <TakeLaneHeader key={row.key} controller={controller} snapshot={snapshot} row={row} />
              ))}
            </React.Fragment>
          );
        })}
        {spawnDrop && (
          <div className="daw-drop-spawn" data-testid="track-drop-spawn">
            Drop to create instrument track
          </div>
        )}
      </div>
      <ColumnResizer controller={controller} widthPx={snapshot.headerWidthPx} />
    </aside>
  );
};

const ColumnResizer: React.FC<{ controller: DawController; widthPx: number }> = ({ controller, widthPx }) => (
  <div
    className="daw-column-resizer"
    role="separator"
    aria-orientation="vertical"
    aria-label="Track header width"
    aria-valuemin={LAYOUT.headerWidthMin}
    aria-valuemax={LAYOUT.headerWidthMax}
    aria-valuenow={widthPx}
    tabIndex={0}
    onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
    onPointerMove={(e) => {
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
      controller.setHeaderWidthPx(e.clientX - e.currentTarget.parentElement!.getBoundingClientRect().left);
    }}
    onDoubleClick={() => controller.setHeaderWidthPx(LAYOUT.headerWidthDefault)}
    onKeyDown={(e) => {
      if (e.key === "ArrowLeft") controller.setHeaderWidthPx(widthPx - 8);
      if (e.key === "ArrowRight") controller.setHeaderWidthPx(widthPx + 8);
    }}
  />
);

const TakeLaneHeader: React.FC<{ controller: DawController; snapshot: DawUiSnapshot; row: SubRow }> = ({
  controller,
  snapshot,
  row,
}) => {
  const { track, takeNumber, heightPx } = row;
  const names = new Set(takesInRow(snapshot.song, controller.crdt, row).map(({ lane }) => lane.name));
  return (
    <div
      className="daw-take-header"
      style={{ height: heightPx }}
      data-testid={`take-header-${track.id}-${takeNumber}`}
      onClick={() => controller.selectTrack(track.id)}
    >
      <div className="daw-track-header__color" style={{ backgroundColor: rgb24ToHex(track.color_rgb) }} />
      <span className="daw-take-header__number">{takeNumber}</span>
      <span className="daw-take-header__name">{[...names].join(", ")}</span>
      {takeNumber === 1 && (
        <button
          type="button"
          className="daw-btn daw-btn--xs"
          data-tip="Hide Take Lanes (⇧T)"
          aria-label={`Hide ${track.name} take lanes`}
          onClick={() => controller.toggleTakeLanes(track.id)}
        >
          ×
        </button>
      )}
    </div>
  );
};

const TrackHeaderRow: React.FC<{
  laneHeightPx: number;
  controller: DawController;
  snapshot: DawUiSnapshot;
  track: TrackDto;
  meterRegistry: MeterRegistry;
  dropPos: "before" | "after" | null;
  pluginDrop: { valid: boolean; reason?: DropRejectReason } | null;
  onDragOverTrack: (pos: "before" | "after") => void;
  onDropTrack: (draggedTrackId: string, pos: "before" | "after") => void;
  onPluginDropState: (state: { valid: boolean; reason?: DropRejectReason } | null) => void;
  onDropPlugin: (payload: DragPayload, altKey: boolean) => void;
  onClearDrop: () => void;
}> = ({
  laneHeightPx,
  controller,
  snapshot,
  track,
  meterRegistry,
  dropPos,
  pluginDrop,
  onDragOverTrack,
  onDropTrack,
  onPluginDropState,
  onDropPlugin,
  onClearDrop,
}) => {
  const isEditor = snapshot.role === "editor";
  const dimmed = trackAudibility(snapshot.song).soloDimmedByTrackId.get(track.id) ?? false;
  const armedBy = snapshot.peers.filter(
    (p) => p.actor_id !== snapshot.assignedActorId && p.presence?.armed_track_id === track.id,
  );
  const focusedBy = snapshot.peers.filter(
    (p) => p.actor_id !== snapshot.assignedActorId && p.presence?.selected_track_id === track.id,
  );
  const gainTarget = useMemo(() => ({ kind: "track_gain" as const, trackId: track.id }), [track.id]);
  const panTarget = useMemo(() => ({ kind: "track_pan" as const, trackId: track.id }), [track.id]);
  const controls = { controller, snapshot, track };
  const openMenu = useContextMenu();
  const [renaming, setRenaming] = useState(false);
  const autoAccent = useMemo(
    () => mixRgb24(track.color_rgb, COLORS.surface.inkBright, 0.25),
    [track.color_rgb],
  );
  const autoIndex = controller.getAutomationIndex();
  const builtinPlugins = snapshot.automationViewOpen ? controller.crdt.getBuiltinPlugins() : [];
  const autoTargets = snapshot.automationViewOpen
    ? trackAutomationTargets(snapshot.song, track.id, builtinPlugins, autoIndex.automatedKeys)
    : [];
  const activeAutoLane = snapshot.automationViewOpen
    ? resolveTrackAutomationLane(
        snapshot.song,
        track.id,
        snapshot.automationLaneByTrack[track.id],
        builtinPlugins,
        autoIndex.automatedKeys,
      )
    : null;
  const activeAutoParser = useMemo(() => {
    if (!activeAutoLane) return undefined;
    switch (activeAutoLane.target.type) {
      case "track_gain":
      case "route_gain":
        return (text: string) => parseDb(text, activeAutoLane.taper.min);
      case "track_pan":
        return parsePan;
      case "plugin_param": {
        const { plugin_id, param_id } = activeAutoLane.target.value;
        const plugin = snapshot.song.plugins[plugin_id];
        const param = plugin
          ? builtinPlugins
              .find((d) => d.uri === plugin.plugin_uri)
              ?.params.find((p) => p.param_id === param_id)
          : undefined;
        if (!param || param.unit === "bool" || param.unit === "enum") return undefined;
        return (text: string) => parseParamValue(param.unit, text, param.min);
      }
    }
  }, [activeAutoLane, snapshot.song.plugins, builtinPlugins]);
  const gainAutoColor = !snapshot.automationViewOpen && controller.isTargetAutomated(gainTarget) ? autoAccent : null;
  const panAutoColor = !snapshot.automationViewOpen && controller.isTargetAutomated(panTarget) ? autoAccent : null;

  const canDrag = isEditor && track.kind !== "master";
  const dropClass =
    dropPos === "before"
      ? "daw-drop-top"
      : dropPos === "after"
        ? "daw-drop-bottom"
        : pluginDrop
          ? pluginDrop.valid
            ? "daw-drop-target"
            : "daw-drop-invalid"
          : "";
  return (
    <div
      className={`daw-track-header ${snapshot.selectedTrackId === track.id ? "daw-track-header--selected" : ""} ${focusedBy.length > 0 ? "daw-track-header--peer-focused" : ""} ${dimmed ? "daw-dimmed" : ""} ${dropClass}`}
      style={
        {
          height: laneHeightPx,
          ...(focusedBy.length > 0 ? { "--peer-focus-color": peerColor(focusedBy[0]) } : {}),
        } as React.CSSProperties
      }
      data-testid={`track-header-${track.id}`}
      data-track-kind={track.kind}
      draggable={canDrag}
      onDragStart={(e) => {
        if (!canDrag) return;
        const targetEl = e.target instanceof Element ? e.target : (e.target as Node | null)?.parentElement ?? null;
        if (targetEl?.closest('[role="slider"], button, input, select, .daw-fader-group, .daw-fader__readout')) {
          e.preventDefault();
          return;
        }
        if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
        startDrag({ kind: "track", trackId: track.id }, e.dataTransfer);
      }}
      onDragOver={(e) => {
        const payload = readDragPayload(e.dataTransfer);
        if (!payload) return;
        if (payload.kind === "track") {
          if (!canDrag || payload.trackId === track.id) return;
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
          const rect = e.currentTarget.getBoundingClientRect();
          onDragOverTrack(e.clientY - rect.top < rect.height / 2 ? "before" : "after");
          return;
        }
        e.stopPropagation();
        const res = canDropOnTrack(snapshot.song, payload, track.id, e.altKey, snapshot.role);
        if (!res.ok) {
          if (res.reason === "read_only") return;
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
          onPluginDropState(res.reason === "same_track" ? null : { valid: false, reason: res.reason });
          return;
        }
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = res.action === "move" ? "move" : "copy";
        onPluginDropState({ valid: true });
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onClearDrop();
      }}
      onDrop={(e) => {
        const payload = readDragPayload(e.dataTransfer);
        if (!payload) return;
        if (payload.kind === "track") {
          if (!canDrag) return;
          e.preventDefault();
          const rect = e.currentTarget.getBoundingClientRect();
          onDropTrack(payload.trackId, e.clientY - rect.top < rect.height / 2 ? "before" : "after");
          endDrag();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        endDrag();
        onDropPlugin(payload, e.altKey);
      }}
      onDragEnd={() => {
        endDrag();
        onClearDrop();
      }}
      onClick={() => controller.selectTrack(track.id)}
      onContextMenu={(e) => {
        if (keepsNativeMenu(e.target)) return;
        e.preventDefault();
        controller.selectTrack(track.id);
        openMenu(e, trackMenuItems(controller, snapshot, track, () => setRenaming(true)));
      }}
    >
      {pluginDrop && !pluginDrop.valid && pluginDrop.reason === "track_full" && (
        <span className="daw-drop-cue" data-testid={`track-drop-cue-${track.id}`}>
          8/8 slots full
        </span>
      )}
      <div className="daw-track-header__color" style={{ backgroundColor: rgb24ToHex(track.color_rgb) }} />
      <div className="daw-track-header__body">
        <div className="daw-track-header__row">
          <Renamable
            name={track.name}
            ariaLabel={`Rename ${track.name}`}
            className="daw-track-header__name daw-dimmable"
            editing={renaming}
            disabled={!isEditor}
            onEditingChange={setRenaming}
            onCommit={(name) => void controller.renameTrack(track.id, name)}
          />
          {snapshot.automationViewOpen && snapshot.laneHeightMode === "compact" && activeAutoLane && (
            <select
              className="daw-select daw-auto-select daw-auto-select--compact"
              aria-label={`${track.name} Automation Lane`}
              data-testid={`auto-lane-select-${track.id}`}
              value={activeAutoLane.key}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => controller.setTrackAutomationLane(track.id, e.target.value)}
            >
              {autoTargets.map((item) => (
                <option key={item.key} value={item.key}>
                  {item.hasPoints ? `• ${item.label}` : item.label}
                </option>
              ))}
            </select>
          )}
          {focusedBy.length > 0 && (
            <span className="daw-peer-focus-dots" aria-label={`Viewed by ${focusedBy.map((p) => p.display_name).join(", ")}`}>
              {focusedBy.map((peer) => (
                <span
                  key={peer.actor_id}
                  className="daw-peer-focus-dot"
                  style={{ backgroundColor: peerColor(peer) }}
                  data-tip={`${peer.display_name} viewing`}
                  data-testid={`track-peer-focus-${track.id}-${peer.actor_id}`}
                />
              ))}
            </span>
          )}
          {armedBy.map((peer) => (
            <PeerArmed key={peer.actor_id} peer={peer} />
          ))}
          <div className="daw-track-header__toggles">
            <TrackToggles {...controls} />
          </div>
        </div>

        {snapshot.laneHeightMode !== "compact" &&
          (snapshot.automationViewOpen && activeAutoLane ? (
            <div className="daw-track-header__row daw-dimmable">
              <select
                className="daw-select daw-auto-select"
                aria-label={`${track.name} Automation Lane`}
                data-testid={`auto-lane-select-${track.id}`}
                value={activeAutoLane.key}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => controller.setTrackAutomationLane(track.id, e.target.value)}
              >
                {autoTargets.map((item) => (
                  <option key={item.key} value={item.key}>
                    {item.hasPoints ? `• ${item.label}` : item.label}
                  </option>
                ))}
              </select>
              <ParamReadout
                controller={controller}
                target={activeAutoLane.previewTarget}
                value={activeAutoLane.defaultValue}
                formatValue={activeAutoLane.formatValue}
                parseValue={activeAutoParser}
                min={activeAutoLane.taper.min}
                max={activeAutoLane.taper.max}
                step={activeAutoLane.step}
                disabled={!isEditor || !activeAutoParser}
                ariaLabel={`${track.name} ${activeAutoLane.label} value`}
                testId={`auto-lane-readout-${track.id}`}
              />
            </div>
          ) : (
            <div className="daw-track-header__row daw-dimmable">
              <FaderControl
                controller={controller}
                target={gainTarget}
                taper={TRACK_FADER_TAPER}
                value={track.gain_db}
                defaultValue={0}
                formatValue={formatDb}
                ariaLabel={`${track.name} Gain`}
                disabled={!isEditor}
                testId={`header-gain-${track.id}`}
                automatedColor={gainAutoColor}
              />
              <div className="daw-header-pan">
                <FaderControl
                  controller={controller}
                  target={panTarget}
                  taper={PAN_TAPER}
                  value={track.pan}
                  defaultValue={0}
                  formatValue={formatPan}
                  ariaLabel={`${track.name} Pan`}
                  disabled={!isEditor}
                  testId={`header-pan-${track.id}`}
                  automatedColor={panAutoColor}
                />
              </div>
              {snapshot.armedTrackId === track.id && track.kind === "midi" && (
                <NoteInputPopover controller={controller} snapshot={snapshot} />
              )}
              {snapshot.armedTrackId === track.id && track.kind === "audio" && (
                <span className="daw-ch-badge" data-tip="Input channel">
                  {INPUT_MODE_LABEL[snapshot.inputChannelMode]}
                </span>
              )}
            </div>
          ))}

        {snapshot.laneHeightMode === "expanded" && track.kind !== "master" && (
          <div className="daw-track-header__row daw-dimmable">
            <OutputSelect {...controls} />
            <SendsPopover {...controls} />
            <button
              type="button"
              className="daw-btn daw-btn--xs"
              data-tip="Delete Track"
              aria-label={`Delete ${track.name}`}
              disabled={!isEditor}
              onClick={(e) => {
                e.stopPropagation();
                void controller.deleteTrack(track.id);
              }}
            >
              ×
            </button>
          </div>
        )}
      </div>
      <canvas
        className="daw-mini-meter"
        data-tip="Clear clip"
        ref={(el) =>
          meterRegistry.register(`mini:${track.id}`, el, {
            kind: "mini",
            trackId: track.id,
            widthPx: LAYOUT.miniMeterChannelWidth * 2 + 1,
            heightPx: laneHeightPx - 9,
          })
        }
        onClick={(e) => {
          e.stopPropagation();
          meterRegistry.clearClip(track.id);
        }}
      />
    </div>
  );
};

const PeerArmed: React.FC<{ peer: PeerStateDto }> = ({ peer }) => (
  <span
    className="daw-peer-armed"
    style={{ borderColor: peerColor(peer) }}
    data-tip={`Armed: ${peer.display_name}`}
    aria-label={`Armed by ${peer.display_name}`}
  >
    R
  </span>
);
