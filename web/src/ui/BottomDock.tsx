import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ACOUSTIC, KIT_PARAM } from "../audio/shared/drumPads";
import { ACOUSTIC_KIT, ALL_PACKS, SAMPLE_PACKS } from "../audio/shared/packs";
import {
  pluginParamKey,
  type CompileDiagnosticDto,
  type PackProgress,
  type ParamDescriptorDto,
  type PeerStateDto,
  type PluginDescriptorDto,
  type PluginInstanceDto,
  type TrackDto,
} from "../contracts";
import type { DawController, DawUiSnapshot, DockTab } from "../state/dawStore";
import {
  canDropInChain,
  canDropOnTrack,
  endDrag,
  getDragPayload,
  readDragPayload,
  startDrag,
  subscribeDrag,
  type DragPayload,
  type DropRejectReason,
} from "../state/dragSession";
import { compareByRankAndId } from "../state/id";
import { DRUMS_URI, SAMPLER_URI } from "../state/notes";
import { isPresetLoaded } from "../state/presets";
import { isOnLowLatencyPath, orderedTracks, trackAudibility } from "../state/tracks";
import { keepsNativeMenu, useContextMenu } from "./ContextMenu";
import { useControlMenu } from "./controlMenu";
import { Icon } from "./controls";
import { IconButton } from "./controls/Button";
import { MenuButton } from "./controls/MenuButton";
import { SegmentedControl, type Segment } from "./controls/SegmentedControl";
import { Select } from "./controls/Select";
import { diagnosticLabel } from "./diagnostics";
import { FaderControl, ParamReadout } from "./FaderControl";
import { Renamable } from "./InlineRename";
import { pluginMenuItems, trackMenuItems } from "./menus";
import type { MeterRegistry } from "./meterRegistry";
import { formatDb, formatPan, formatParamValue, parseDb, parseParamValue } from "./meters";
import { PianoRoll } from "./PianoRoll";
import { useLiveChoice } from "./plugins/editorKit";
import { PluginEditor, hasStudioEditor } from "./plugins/PluginEditor";
import { PresetSelect } from "./plugins/PresetSelect";
import { SavePreset } from "./plugins/SavePreset";
import type { TimelineLink } from "./timelineLink";
import { peerColor } from "./timelineRenderer";
import { createParamTaper } from "./tapers";
import { COLORS, mixRgb24, rgb24ToHex } from "./tokens";
import { OutputSelect, PAN_TAPER, SendsPopover, TRACK_FADER_TAPER, TrackToggles } from "./trackControls";
import "./deviceCards.css";

export interface BottomDockProps {
  controller: DawController;
  snapshot: DawUiSnapshot;
  meterRegistry: MeterRegistry;
  timeline: TimelineLink;
}

const TABS: readonly Segment<DockTab>[] = [
  { value: "mixer", label: "Mixer" },
  { value: "fx", label: "Effects" },
  { value: "notes", label: "Notes" },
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
      <div className="daw-dock__tabs">
        <SegmentedControl
          label="Lower panel"
          segments={TABS}
          value={snapshot.dockTab}
          onChange={(tab) => controller.showDockTab(tab)}
        />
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

function applyTrackPluginDrop(
  controller: DawController,
  snapshot: DawUiSnapshot,
  trackId: string,
  payload: DragPayload,
  altKey: boolean,
): void {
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
}

const Mixer: React.FC<BottomDockProps> = (props) => {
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
    <>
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
    </>
  );
};

const MixerStrip: React.FC<
  BottomDockProps & {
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
          testId={`mixer-pan-${track.id}`}
          automatedColor={panAutoColor}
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
            automatedColor={gainAutoColor}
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
        <ParamReadout
          controller={controller}
          target={gainTarget}
          value={track.gain_db}
          formatValue={formatDb}
          parseValue={(text) => parseDb(text, TRACK_FADER_TAPER.min)}
          min={TRACK_FADER_TAPER.min}
          max={TRACK_FADER_TAPER.max}
          disabled={!isEditor}
          ariaLabel={`Mixer ${track.name} Gain value`}
          testId={`mixer-gain-${track.id}-readout`}
        />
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

const DeviceChain: React.FC<BottomDockProps & { track: TrackDto }> = ({ controller, snapshot, track, timeline }) => {
  const isEditor = snapshot.role === "editor";
  const descriptors = controller.crdt.getBuiltinPlugins();
  const isInstrument = (uri: string) => descriptors.find((d) => d.uri === uri)?.category === "instrument";
  const addable = descriptors.map(({ uri, name }) => ({ value: uri, label: name }));
  const effects = addable.filter((d) => !isInstrument(d.value));
  const chain = Object.values(snapshot.song.plugins)
    .filter((p) => !p.deleted && p.track_id === track.id)
    .sort((a, b) => compareByRankAndId({ rank: a.slot_rank, id: a.id }, { rank: b.slot_rank, id: b.id }));
  const lowLatency = isOnLowLatencyPath(snapshot.song, snapshot, track.id);
  const [dropSlot, setDropSlot] = useState<{ pluginId: string; pos: "before" | "after" } | null>(null);
  const [chainDrop, setChainDrop] = useState<{ valid: boolean; reason?: DropRejectReason } | null>(null);
  const firstEffectIdx =
    track.kind === "midi" ? chain.findIndex((p) => !isInstrument(p.plugin_uri)) : -1;
  const instCount = track.kind === "midi" ? chain.filter((p) => isInstrument(p.plugin_uri)).length : 0;
  const hasInstruments = instCount > 0;

  useEffect(
    () =>
      subscribeDrag(() => {
        if (!getDragPayload()) {
          setDropSlot(null);
          setChainDrop(null);
        }
      }),
    [],
  );

  const clearDrops = () => {
    setDropSlot(null);
    setChainDrop(null);
  };

  const clampSlotIndex = (rawIdx: number, payload: DragPayload): number => {
    if (track.kind === "midi") {
      const payloadIsInst =
        (payload.kind === "browser_item" || payload.kind === "plugin") && payload.category === "instrument";
      return payloadIsInst
        ? Math.max(0, Math.min(instCount, rawIdx))
        : Math.max(instCount, Math.min(chain.length, rawIdx));
    }
    return Math.max(0, Math.min(chain.length, rawIdx));
  };

  const visualSlotFor = (
    clampedIdx: number,
    hoveredIdx?: number,
    hoveredPos?: "before" | "after",
  ): { pluginId: string; pos: "before" | "after" } | null => {
    if (chain.length === 0) return null;
    if (hoveredIdx !== undefined && hoveredPos !== undefined) {
      if (
        (hoveredPos === "before" && clampedIdx === hoveredIdx) ||
        (hoveredPos === "after" && clampedIdx === hoveredIdx + 1)
      ) {
        return { pluginId: chain[hoveredIdx].id, pos: hoveredPos };
      }
    }
    if (clampedIdx < chain.length) return { pluginId: chain[clampedIdx].id, pos: "before" };
    return { pluginId: chain[chain.length - 1].id, pos: "after" };
  };

  const commitChainDrop = (payload: DragPayload, clampedIdx: number, altKey: boolean) => {
    const res = canDropInChain(snapshot.song, payload, track.id, altKey, snapshot.role);
    if (!res.ok) return;
    if (payload.kind === "browser_item") {
      const desc = descriptors.find((d) => d.uri === payload.pluginUri);
      const label = payload.presetName ? `Add ${desc?.name ?? payload.pluginUri} · ${payload.presetName}` : undefined;
      void controller.insertPluginAt(track.id, payload.pluginUri, clampedIdx, payload.presetParams, label);
      return;
    }
    if (payload.kind === "plugin") {
      if (altKey) {
        void controller.copyPlugin(payload.pluginId, track.id, clampedIdx);
      } else if (payload.sourceTrackId === track.id) {
        const fromIdx = chain.findIndex((p) => p.id === payload.pluginId);
        let targetIdx = clampedIdx;
        if (fromIdx >= 0 && fromIdx < targetIdx) targetIdx -= 1;
        if (fromIdx >= 0 && targetIdx !== fromIdx) void controller.reorderPlugin(payload.pluginId, targetIdx);
      } else {
        void controller.movePluginToTrack(payload.pluginId, track.id, clampedIdx);
      }
    }
  };

  const chainDropClass = chainDrop ? (chainDrop.valid ? "daw-drop-target" : "daw-drop-invalid") : "";

  return (
    <div
      className={`daw-fx-chain ${chainDropClass}`}
      data-testid="fx-device-chain"
      onDragOver={(e) => {
        const payload = readDragPayload(e.dataTransfer);
        if (!payload || payload.kind === "track") return;
        const res = canDropInChain(snapshot.song, payload, track.id, e.altKey, snapshot.role);
        if (!res.ok) {
          if (res.reason === "read_only") return;
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
          setDropSlot(null);
          setChainDrop({ valid: false, reason: res.reason });
          return;
        }
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = res.action === "move" ? "move" : "copy";
        if (chain.length === 0) {
          setDropSlot(null);
          setChainDrop({ valid: true });
        } else {
          const clampedIdx = clampSlotIndex(chain.length, payload);
          setChainDrop(null);
          setDropSlot(visualSlotFor(clampedIdx));
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) clearDrops();
      }}
      onDrop={(e) => {
        const payload = readDragPayload(e.dataTransfer);
        if (!payload || payload.kind === "track") return;
        e.preventDefault();
        clearDrops();
        endDrag();
        const clampedIdx = clampSlotIndex(chain.length, payload);
        commitChainDrop(payload, clampedIdx, e.altKey);
      }}
    >
      {chainDrop && !chainDrop.valid && chainDrop.reason === "track_full" && (
        <span className="daw-drop-cue" data-testid="fx-chain-drop-cue">
          8/8 slots full
        </span>
      )}
      {chain.map((plugin, idx) => (
        <React.Fragment key={plugin.id}>
          {hasInstruments && idx === firstEffectIdx && (
            <div className="daw-fx-zone-sep" aria-hidden="true" data-testid="fx-instrument-separator" />
          )}
          <DeviceCard
            controller={controller}
            trackId={track.id}
            plugin={plugin}
            descriptor={descriptors.find((d) => d.uri === plugin.plugin_uri) ?? null}
            diagnostic={snapshot.diagnostics.find((d) => d.entityId === plugin.id) ?? null}
            params={snapshot.song.plugin_params}
            colorRgb={track.color_rgb}
            packProgress={snapshot.packProgress}
            timeline={timeline}
            isEditor={isEditor}
            focused={snapshot.browserOpen && snapshot.focusedPluginId === plugin.id}
            peerFocus={snapshot.peers.filter(
              (p) => p.actor_id !== snapshot.assignedActorId && p.presence?.focused_plugin_id === plugin.id,
            )}
            lowLatency={lowLatency}
            dropPos={dropSlot?.pluginId === plugin.id ? dropSlot.pos : null}
            onDragOverCard={(e, pos) => {
              const payload = readDragPayload(e.dataTransfer);
              if (!payload || payload.kind === "track") return;
              e.stopPropagation();
              const res = canDropInChain(snapshot.song, payload, track.id, e.altKey, snapshot.role);
              if (!res.ok) {
                if (res.reason === "read_only") return;
                e.preventDefault();
                if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
                setDropSlot(null);
                setChainDrop({ valid: false, reason: res.reason });
                return;
              }
              e.preventDefault();
              if (e.dataTransfer) e.dataTransfer.dropEffect = res.action === "move" ? "move" : "copy";
              const rawIdx = pos === "before" ? idx : idx + 1;
              const clampedIdx = clampSlotIndex(rawIdx, payload);
              if (payload.kind === "plugin" && payload.sourceTrackId === track.id && !e.altKey) {
                const fromIdx = chain.findIndex((p) => p.id === payload.pluginId);
                let targetIdx = clampedIdx;
                if (fromIdx >= 0 && fromIdx < targetIdx) targetIdx -= 1;
                if (targetIdx === fromIdx) {
                  clearDrops();
                  return;
                }
              }
              setChainDrop(null);
              setDropSlot(visualSlotFor(clampedIdx, idx, pos));
            }}
            onDropCard={(e, pos) => {
              const payload = readDragPayload(e.dataTransfer);
              if (!payload || payload.kind === "track") return;
              e.preventDefault();
              e.stopPropagation();
              clearDrops();
              endDrag();
              const rawIdx = pos === "before" ? idx : idx + 1;
              const clampedIdx = clampSlotIndex(rawIdx, payload);
              commitChainDrop(payload, clampedIdx, e.altKey);
            }}
            onDragEndCard={clearDrops}
          />
        </React.Fragment>
      ))}
      <Select
        className="daw-add-device"
        label="Add Plugin"
        icon={<Icon name="plus" />}
        display={track.kind === "midi" ? "Add device" : "Add effect"}
        arrow={false}
        disabled={!isEditor}
        value={null}
        onChange={(uri) => void controller.addPlugin(track.id, uri)}
        options={
          track.kind === "midi"
            ? [
                { label: "Instruments", options: addable.filter((d) => isInstrument(d.value)) },
                { label: "Effects", options: effects },
              ]
            : effects
        }
      />
    </div>
  );
};

/** The sample pack that a plugin plays, as an index in `ALL_PACKS`. */
function packOf(uri: string, kit: number | undefined): number | null {
  return uri === DRUMS_URI && kit === ACOUSTIC ? ACOUSTIC_KIT : null;
}

const DeviceCard: React.FC<{
  controller: DawController;
  trackId: string;
  plugin: PluginInstanceDto;
  descriptor: PluginDescriptorDto | null;
  diagnostic: CompileDiagnosticDto | null;
  params: Record<string, number>;
  colorRgb: number;
  packProgress: Readonly<Record<number, PackProgress>>;
  timeline: TimelineLink;
  isEditor: boolean;
  /** Presets of the browser go here. */
  focused: boolean;
  peerFocus: readonly PeerStateDto[];
  lowLatency: boolean;
  dropPos?: "before" | "after" | null;
  onDragOverCard?: (e: React.DragEvent<HTMLElement>, pos: "before" | "after") => void;
  onDropCard?: (e: React.DragEvent<HTMLElement>, pos: "before" | "after") => void;
  onDragEndCard?: () => void;
}> = ({
  controller,
  trackId,
  plugin,
  descriptor,
  diagnostic,
  params,
  colorRgb,
  packProgress,
  timeline,
  isEditor,
  focused,
  peerFocus,
  lowLatency,
  dropPos = null,
  onDragOverCard,
  onDropCard,
  onDragEndCard,
}) => {
  const openMenu = useContextMenu();
  const autoAccent = useMemo(() => mixRgb24(colorRgb, COLORS.surface.inkBright, 0.25), [colorRgb]);
  const valueOf = (param: ParamDescriptorDto) =>
    params[pluginParamKey(plugin.id, param.param_id)] ?? param.default;
  const packParam = plugin.plugin_uri === SAMPLER_URI && descriptor?.params.find((p) => p.key === "pack");
  const packIndex = packParam ? Math.round(valueOf(packParam)) : -1;
  const name = SAMPLE_PACKS[packIndex]?.name ?? descriptor?.name ?? plugin.plugin_uri;
  const all = descriptor?.params ?? [];
  const studio = hasStudioEditor(descriptor);
  // Generic fallback for unknown plugins keeps the classic 2-column slider grid.
  const sliders = !studio
    ? all.map((param) => (
        <DeviceParam
          key={param.param_id}
          controller={controller}
          pluginId={plugin.id}
          param={param}
          value={valueOf(param)}
          isEditor={isEditor}
          autoAccent={autoAccent}
          inlineToggle={null}
        />
      ))
    : null;
  const dropClass = dropPos === "before" ? "daw-drop-left" : dropPos === "after" ? "daw-drop-right" : "";
  const pack = packOf(plugin.plugin_uri, params[pluginParamKey(plugin.id, KIT_PARAM)]);
  const loading = pack === null ? undefined : packProgress[pack];
  const moreRef = useRef<HTMLSpanElement | null>(null);
  const [saving, setSaving] = useState(false);
  const menuItems = () =>
    pluginMenuItems(controller, plugin, isEditor, descriptor ? () => setSaving(true) : undefined);
  return (
    <article
      className={`daw-device-card ${studio ? "daw-device-card--visual" : ""} ${diagnostic ? "daw-device-card--diag" : ""} ${plugin.bypass ? "daw-device-card--bypassed" : ""} ${focused ? "daw-device-card--focused" : ""} ${peerFocus.length > 0 ? "daw-device-card--peer-focused" : ""} ${dropClass}`}
      style={
        peerFocus.length > 0
          ? ({ "--peer-focus-color": peerColor(peerFocus[0]) } as React.CSSProperties)
          : undefined
      }
      data-testid={`device-card-${plugin.id}`}
      onClickCapture={() => controller.focusPlugin(plugin.id)}
      draggable={isEditor}
      onDragStart={(e) => {
        if (!isEditor) return;
        const targetEl = e.target instanceof Element ? e.target : (e.target as Node | null)?.parentElement ?? null;
        if (
          targetEl?.closest(
            '[role="slider"], button, input, select, .daw-fader-group, .daw-fader__readout, .daw-plugin, .daw-device-card__params',
          )
        ) {
          e.preventDefault();
          return;
        }
        if (e.dataTransfer) e.dataTransfer.effectAllowed = "copyMove";
        startDrag(
          {
            kind: "plugin",
            pluginId: plugin.id,
            sourceTrackId: trackId,
            pluginUri: plugin.plugin_uri,
            category: descriptor?.category ?? "utility",
          },
          e.dataTransfer,
        );
      }}
      onDragOver={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        onDragOverCard?.(e, e.clientX - rect.left < rect.width / 2 ? "before" : "after");
      }}
      onDrop={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        onDropCard?.(e, e.clientX - rect.left < rect.width / 2 ? "before" : "after");
      }}
      onDragEnd={() => {
        endDrag();
        onDragEndCard?.();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        openMenu(e, menuItems());
      }}
    >
      <header className="daw-device-card__header">
        <IconButton
          size="sm"
          quiet
          className="daw-device-card__power"
          label={`Bypass ${name}`}
          tip={plugin.bypass ? "Enable plugin" : "Bypass plugin"}
          on={plugin.bypass}
          disabled={!isEditor}
          onClick={() => void controller.togglePluginBypass(plugin.id)}
        >
          <Icon name="power" />
        </IconButton>
        <span
          className="daw-device-card__title daw-ellipsis"
          data-tip={pack === null ? undefined : ALL_PACKS[pack].credit}
        >
          {name}
        </span>
        {peerFocus.length > 0 && (
          <span className="daw-peer-focus-dots" aria-label={`Focused by ${peerFocus.map((p) => p.display_name).join(", ")}`}>
            {peerFocus.map((peer) => (
              <span
                key={peer.actor_id}
                className="daw-peer-focus-dot"
                style={{ backgroundColor: peerColor(peer) }}
                data-tip={`${peer.display_name} editing`}
                data-testid={`plugin-peer-focus-${plugin.id}-${peer.actor_id}`}
              />
            ))}
          </span>
        )}
        {loading && loading.loaded < loading.total && (
          <span className="daw-device-card__loading" role="status">
            {`Loading ${Math.floor((loading.loaded / loading.total) * 100)}%`}
          </span>
        )}
        {diagnostic && (
          <span
            className="daw-diag-badge"
            data-tip={diagnosticLabel(controller.getSnapshot().song, diagnostic)}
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
        <span ref={moreRef} className="daw-device-card__more">
          <MenuButton size="md" quiet className="ctl-btn--icon" aria-label={`${name} menu`} tip="More" items={menuItems}>
            <Icon name="more" />
          </MenuButton>
          {saving && (
            <SavePreset
              controller={controller}
              pluginId={plugin.id}
              uri={plugin.plugin_uri}
              anchorRef={moreRef}
              onClose={() => setSaving(false)}
            />
          )}
        </span>
      </header>
      {descriptor && studio ? (
        <PluginEditor
          controller={controller}
          trackId={trackId}
          pluginId={plugin.id}
          descriptor={descriptor}
          valueOf={valueOf}
          colorRgb={colorRgb}
          isEditor={isEditor}
          packProgress={packProgress}
          timeline={timeline}
          renderSwitch={(param) => {
            const Switch = param.unit === "enum" ? EnumSelect : BoolLed;
            return (
              <Switch
                controller={controller}
                pluginId={plugin.id}
                param={param}
                value={valueOf(param)}
                isEditor={isEditor}
                autoAccent={autoAccent}
              />
            );
          }}
        />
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
  autoAccent: string;
}

const BoolLed: React.FC<ParamProps> = ({ controller, pluginId, param, value, isEditor, autoAccent }) => {
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const target = useMemo(
    () => ({ kind: "plugin_param" as const, pluginId, paramId: param.param_id }),
    [pluginId, param.param_id],
  );
  const on = value >= 0.5;

  useLayoutEffect(() => {
    const el = btnRef.current;
    if (!el) return;
    el.classList.toggle("daw-led-btn--on", on);
    el.setAttribute("aria-pressed", String(on));
  }, [on]);

  useEffect(
    () =>
      controller.subscribePreviewTarget(target, (previewed) => {
        const el = btnRef.current;
        if (!el) return;
        const nextOn = previewed >= 0.5;
        el.classList.toggle("daw-led-btn--on", nextOn);
        el.setAttribute("aria-pressed", String(nextOn));
      }),
    [controller, target],
  );

  const automated = controller.isTargetAutomated(target) ? autoAccent : null;
  const onContextMenu = useControlMenu(controller, target);
  return (
    <span className="daw-led-wrap" onContextMenu={onContextMenu}>
      {automated && <span className="daw-auto-dot" style={{ backgroundColor: automated }} aria-hidden="true" />}
      <button
        ref={btnRef}
        type="button"
        className={`daw-led-btn ${on ? "daw-led-btn--on" : ""}`}
        data-tip={param.name}
        aria-label={param.name}
        aria-pressed={on}
        disabled={!isEditor}
        data-testid={`param-led-${pluginId}-${param.key}`}
        onClick={() => void controller.setPluginParam(pluginId, param.param_id, (controller.liveParamValue(target) ?? value) >= 0.5 ? 0 : 1)}
      />
    </span>
  );
};

const EnumSelect: React.FC<ParamProps> = ({ controller, pluginId, param, value, isEditor }) => {
  const live = useLiveChoice(controller, pluginId, param, value);
  const onContextMenu = useControlMenu(controller, { kind: "plugin_param", pluginId, paramId: param.param_id });
  return (
    <Select
      className="daw-enum-select"
      size="sm"
      label={param.name}
      disabled={!isEditor}
      onContextMenu={onContextMenu}
      value={live}
      onChange={(index) => void controller.setPluginParam(pluginId, param.param_id, index)}
      options={(param.enum_labels ?? []).map((label, i) => ({ value: i, label }))}
    />
  );
};

const DeviceParam: React.FC<ParamProps & { inlineToggle: React.ReactNode }> = ({ inlineToggle, ...props }) => {
  const { controller, pluginId, param, value, isEditor, autoAccent } = props;
  const taper = useMemo(() => createParamTaper(param), [param]);
  const format = useMemo(() => (v: number) => formatParamValue(param.unit, v, param.enum_labels), [param]);
  const target = useMemo(
    () => ({ kind: "plugin_param" as const, pluginId, paramId: param.param_id }),
    [pluginId, param.param_id],
  );
  const automatedColor = controller.isTargetAutomated(target) ? autoAccent : null;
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
          parseValue={(text) => parseParamValue(param.unit, text, param.min)}
          step={param.step}
          ariaLabel={param.name}
          disabled={!isEditor}
          automatedColor={automatedColor}
        />
      )}
    </div>
  );
};
