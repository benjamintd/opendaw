/** The `Mixer` tab: one strip per track, with the master at the right (ADR 0008 §2.2). */

import React, { useEffect, useMemo, useState } from "react";
import type { TrackDto } from "../contracts";
import type { DawController, DawUiSnapshot } from "../state/dawStore";
import {
  canDropOnTrack,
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
import { PanKnob } from "./controls/PanKnob";
import { FaderControl, ParamReadout } from "./FaderControl";
import { Renamable } from "./InlineRename";
import { trackMenuItems } from "./menus";
import type { MeterRegistry } from "./meterRegistry";
import { formatDb, parseDb } from "./meters";
import { COLORS, mixRgb24, rgb24ToHex } from "./tokens";
import { OutputSelect, SendsPopover, TRACK_FADER_TAPER, TrackToggles } from "./trackControls";
import "./mixer.css";

const PAN_KNOB_PX = 28;
/** Two bars of 5 px with 1 px between them. */
const METER_SIZE = { widthPx: 11, heightPx: 108 };

/** The unit is left out: everything in this row is in dB. */
const formatLevel = (db: number): string => formatDb(db).replace(" dB", "");

export interface MixerProps {
  controller: DawController;
  snapshot: DawUiSnapshot;
  meterRegistry: MeterRegistry;
}

function applyTrackPluginDrop(
  controller: DawController,
  snapshot: DawUiSnapshot,
  trackId: string,
  payload: DragPayload,
  altKey: boolean,
): void {
  const res = canDropOnTrack(snapshot.song, payload, trackId, altKey, snapshot.role);
  if (!res.ok) return;
  if (payload.kind === "patch") return void controller.patches.load(payload, trackId);
  if (payload.kind === "groove") return void controller.grooves.drop(payload, trackId);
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
}

export const Mixer: React.FC<MixerProps> = (props) => {
  const tracks = orderedTracks(props.snapshot.song);
  const movable = tracks.filter((t) => t.kind !== "master");
  const [dropSlot, setDropSlot] = useState<{ trackId: string; pos: "before" | "after" } | null>(null);
  const [pluginDrop, setPluginDrop] = useState<{
    trackId: string;
    valid: boolean;
    reason?: DropRejectReason;
  } | null>(null);

  useEffect(
    () =>
      subscribeDrag(() => {
        if (!getDragPayload()) {
          setDropSlot(null);
          setPluginDrop(null);
        }
      }),
    [],
  );

  const clearDrops = () => {
    setDropSlot(null);
    setPluginDrop(null);
  };

  const handleTrackDrop = (draggedTrackId: string, targetIdx: number) => {
    const fromIdx = movable.findIndex((t) => t.id === draggedTrackId);
    let nextIdx = targetIdx;
    if (fromIdx >= 0 && fromIdx < nextIdx) nextIdx -= 1;
    if (fromIdx >= 0 && nextIdx !== fromIdx) void props.controller.reorderTrack(draggedTrackId, nextIdx);
    clearDrops();
  };

  return (
    <div className="daw-mixer">
      <div className="daw-mixer-scroll" data-testid="mixer-strips">
        {movable.map((track, idx) => (
          <MixerStrip
            key={track.id}
            {...props}
            track={track}
            dropPos={dropSlot?.trackId === track.id ? dropSlot.pos : null}
            pluginDrop={pluginDrop?.trackId === track.id ? pluginDrop : null}
            onDragOverTrack={(pos) => {
              setPluginDrop(null);
              setDropSlot({ trackId: track.id, pos });
            }}
            onDropTrack={(draggedTrackId, pos) => handleTrackDrop(draggedTrackId, pos === "before" ? idx : idx + 1)}
            onPluginDropState={(state) => {
              setDropSlot(null);
              setPluginDrop(state ? { trackId: track.id, ...state } : null);
            }}
            onClearDrop={clearDrops}
          />
        ))}
      </div>
      {tracks
        .filter((t) => t.kind === "master")
        .map((track) => (
          <MixerStrip
            key={track.id}
            {...props}
            track={track}
            pluginDrop={pluginDrop?.trackId === track.id ? pluginDrop : null}
            onPluginDropState={(state) => {
              setDropSlot(null);
              setPluginDrop(state ? { trackId: track.id, ...state } : null);
            }}
            onClearDrop={clearDrops}
          />
        ))}
    </div>
  );
};

const MixerStrip: React.FC<
  MixerProps & {
    track: TrackDto;
    dropPos?: "before" | "after" | null;
    pluginDrop?: { valid: boolean; reason?: DropRejectReason } | null;
    onDragOverTrack?: (pos: "before" | "after") => void;
    onDropTrack?: (draggedTrackId: string, pos: "before" | "after") => void;
    onPluginDropState?: (state: { valid: boolean; reason?: DropRejectReason } | null) => void;
    onClearDrop?: () => void;
  }
> = ({
  controller,
  snapshot,
  meterRegistry,
  track,
  dropPos = null,
  pluginDrop = null,
  onDragOverTrack,
  onDropTrack,
  onPluginDropState,
  onClearDrop,
}) => {
  const isMaster = track.kind === "master";
  const isEditor = snapshot.role === "editor";
  const canDrag = isEditor && !isMaster;
  const dropClass =
    dropPos === "before"
      ? "daw-drop-left"
      : dropPos === "after"
        ? "daw-drop-right"
        : pluginDrop
          ? pluginDrop.valid
            ? "daw-drop-target"
            : "daw-drop-invalid"
          : "";
  const dimmed = trackAudibility(snapshot.song).soloDimmedByTrackId.get(track.id) ?? false;
  const gainTarget = useMemo(() => ({ kind: "track_gain" as const, trackId: track.id }), [track.id]);
  const panTarget = useMemo(() => ({ kind: "track_pan" as const, trackId: track.id }), [track.id]);
  const autoAccent = useMemo(() => mixRgb24(track.color_rgb, COLORS.surface.inkBright, 0.25), [track.color_rgb]);
  const gainAutoColor = controller.isTargetAutomated(gainTarget) ? autoAccent : null;
  const panAutoColor = controller.isTargetAutomated(panTarget) ? autoAccent : null;
  const controls = { controller, snapshot, track, labelPrefix: "Mixer " };
  const openMenu = useContextMenu();
  const [renaming, setRenaming] = useState(false);
  return (
    <div
      className={`daw-mixer-strip ${isMaster ? "daw-mixer-strip--master" : ""} ${snapshot.selectedTrackId === track.id ? "daw-mixer-strip--selected" : ""} ${dimmed ? "daw-dimmed" : ""} ${dropClass}`}
      data-testid={`mixer-strip-${track.id}`}
      data-track-kind={track.kind}
      draggable={canDrag}
      onDragStart={(e) => {
        if (!canDrag) return;
        const targetEl = e.target instanceof Element ? e.target : (e.target as Node | null)?.parentElement ?? null;
        if (targetEl?.closest('[role="slider"], button, input, .daw-fader-group, .daw-fader__readout')) {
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
          onDragOverTrack?.(e.clientX - rect.left < rect.width / 2 ? "before" : "after");
          return;
        }
        e.stopPropagation();
        const res = canDropOnTrack(snapshot.song, payload, track.id, e.altKey, snapshot.role);
        if (!res.ok) {
          if (res.reason === "read_only") return;
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
          onPluginDropState?.(res.reason === "same_track" ? null : { valid: false, reason: res.reason });
          return;
        }
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = res.action === "move" ? "move" : "copy";
        onPluginDropState?.({ valid: true });
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onClearDrop?.();
      }}
      onDrop={(e) => {
        const payload = readDragPayload(e.dataTransfer);
        if (!payload) return;
        if (payload.kind === "track") {
          if (!canDrag) return;
          e.preventDefault();
          const rect = e.currentTarget.getBoundingClientRect();
          onDropTrack?.(payload.trackId, e.clientX - rect.left < rect.width / 2 ? "before" : "after");
          endDrag();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        onClearDrop?.();
        endDrag();
        applyTrackPluginDrop(controller, snapshot, track.id, payload, e.altKey);
      }}
      onDragEnd={() => {
        endDrag();
        onClearDrop?.();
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
        <span className="daw-drop-cue" data-testid={`mixer-drop-cue-${track.id}`}>
          8/8 slots full
        </span>
      )}
      {!isMaster && (
        <div className="daw-mixer-strip__routing" onClick={(e) => e.stopPropagation()}>
          <SendsPopover {...controls} />
          <OutputSelect {...controls} size="md" />
        </div>
      )}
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
            automatedColor={gainAutoColor}
          />
          <canvas
            className="daw-mixer-meter"
            data-tip="Clear clip"
            ref={(el) =>
              meterRegistry.register(`mixer:${track.id}`, el, { kind: "mixer", trackId: track.id, ...METER_SIZE })
            }
            onClick={(e) => {
              e.stopPropagation();
              meterRegistry.clearClip(track.id);
            }}
          />
        </div>
        <div className="daw-mixer-strip__side">
          <div className="daw-mixer-strip__pan daw-dimmable">
            <PanKnob
              controller={controller}
              target={panTarget}
              value={track.pan}
              label={`Mixer ${track.name} Pan`}
              sizePx={PAN_KNOB_PX}
              disabled={!isEditor}
              testId={`mixer-pan-${track.id}`}
              automatedColor={panAutoColor}
            />
          </div>
          <div className="daw-mixer-toggles">
            <TrackToggles {...controls} />
          </div>
        </div>
      </div>
      <div className="daw-mixer-strip__name">
        <span
          className="daw-mixer-strip__color"
          style={{ backgroundColor: rgb24ToHex(track.color_rgb) }}
          aria-hidden="true"
        />
        <Renamable
          name={track.name}
          ariaLabel={`Mixer rename ${track.name}`}
          className="daw-mixer-strip__label"
          editing={renaming}
          disabled={!isEditor}
          onEditingChange={setRenaming}
          onCommit={(name) => void controller.renameTrack(track.id, name)}
        />
        <div className="daw-mixer-strip__level daw-dimmable">
          <ParamReadout
            controller={controller}
            target={gainTarget}
            value={track.gain_db}
            formatValue={formatLevel}
            parseValue={(text) => parseDb(text, TRACK_FADER_TAPER.min)}
            min={TRACK_FADER_TAPER.min}
            max={TRACK_FADER_TAPER.max}
            disabled={!isEditor}
            ariaLabel={`Mixer ${track.name} Gain value`}
            testId={`mixer-gain-${track.id}-readout`}
          />
        </div>
      </div>
    </div>
  );
};
