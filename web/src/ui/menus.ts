/** What each right-click menu offers. */

import type {
  AutomationCurve,
  ClipDto,
  EntityId,
  MarkerDto,
  PluginInstanceDto,
  PreviewTarget,
  TrackDto,
} from "../contracts";
import { saveClip, saveMidiFile } from "../audio/export/clipExport";
import type { AutomationLaneMeta } from "../state/automation";
import type { DawController, DawUiSnapshot } from "../state/dawStore";
import type { MidiMapTarget } from "../state/midiMap";
import { CURVES } from "../state/curves";
import { alternativesOf } from "../state/takes";
import { tempoChangeAt, tempoChanges, tempoMapOf } from "../state/tempoChanges";
import type { MenuItem } from "./ContextMenu";
import { isMarkerLaneOpen } from "./markerLane";
import { isTempoLaneOpen } from "./tempoLane";
import { TRACK_PALETTE } from "./tokens";

const SEPARATOR: MenuItem = { kind: "separator" };
const PALETTE = TRACK_PALETTE.map((c) => c.rgb24);

export function addTrackItems(controller: DawController, snapshot: DawUiSnapshot): MenuItem[] {
  const disabled = snapshot.role !== "editor";
  return [
    { label: "Add audio track", disabled, onSelect: () => void controller.addTrack("audio") },
    ...addInstrumentItems(controller, snapshot),
    { label: "Add bus", disabled, onSelect: () => void controller.addTrack("bus") },
  ];
}

export function addInstrumentItems(controller: DawController, snapshot: DawUiSnapshot): MenuItem[] {
  const disabled = snapshot.role !== "editor";
  return [
    { label: "Add synth", disabled, onSelect: () => void controller.addTrack("synth") },
    { label: "Add piano", disabled, onSelect: () => void controller.addTrack("piano") },
    { label: "Add drums", disabled, onSelect: () => void controller.addTrack("drums") },
  ];
}

export function noteMenuItems(controller: DawController, snapshot: DawUiSnapshot): MenuItem[] {
  const { noteEditor } = controller;
  const isEditor = snapshot.role === "editor";
  const disabled = !isEditor || noteEditor.targets().length === 0;
  return [
    { label: "Quantize", shortcut: "Q", disabled, onSelect: () => void noteEditor.quantize() },
    { label: "Octave up", shortcut: "⇧↑", disabled, onSelect: () => void noteEditor.transpose(12) },
    { label: "Octave down", shortcut: "⇧↓", disabled, onSelect: () => void noteEditor.transpose(-12) },
    SEPARATOR,
    { label: "Select all", shortcut: "⌘A", onSelect: () => noteEditor.selectAll() },
    {
      label: "Delete",
      shortcut: "⌫",
      disabled: !isEditor || snapshot.selectedNoteIds.size === 0,
      onSelect: () => void noteEditor.delete(),
    },
  ];
}

export function trackMenuItems(
  controller: DawController,
  snapshot: DawUiSnapshot,
  track: TrackDto,
  onRename: () => void,
): MenuItem[] {
  const disabled = snapshot.role !== "editor";
  const isArmed = snapshot.armedTrackId === track.id;
  const armLocked = disabled || snapshot.recordingPhase !== "idle";
  const items: MenuItem[] = [
    { label: "Rename", disabled, onSelect: onRename },
    SEPARATOR,
    { label: "Mute", shortcut: "M", checked: track.mute, disabled, onSelect: () => void controller.toggleTrackMute(track.id) },
  ];
  if (track.kind !== "master") {
    items.push({
      label: "Solo",
      shortcut: "S",
      checked: track.solo,
      disabled,
      onSelect: () => void controller.toggleTrackSolo(track.id),
    });
  }
  if (track.kind === "audio" || track.kind === "midi") {
    items.push({
      label: "Record arm",
      shortcut: "⇧R",
      checked: isArmed,
      disabled: armLocked,
      onSelect: () => void controller.toggleArmTrack(track.id),
    });
  }
  if (track.kind === "audio") {
    items.push({
      label: "Input monitor",
      checked: isArmed && snapshot.inputMonitorEnabled,
      disabled: armLocked,
      onSelect: () => void controller.toggleInputMonitor(track.id),
    });
  }
  if (!disabled) {
    items.push(SEPARATOR, {
      kind: "colors",
      colors: PALETTE,
      current: track.color_rgb,
      onPick: (color) => void controller.setTrackColor(track.id, color),
    });
  }
  if (track.kind === "midi") {
    items.push(SEPARATOR, {
      label: "Export MIDI…",
      onSelect: () => void saveMidiFile(controller, { type: "track", value: track.id }),
    });
  }
  if (track.kind !== "master") {
    items.push(SEPARATOR, {
      label: "Delete track",
      disabled: disabled || (isArmed && snapshot.recordingPhase !== "idle"),
      onSelect: () => void controller.deleteTrack(track.id),
    });
  }
  return items;
}

export function takeItems(controller: DawController, snapshot: DawUiSnapshot, clip: ClipDto): MenuItem[] {
  const group = controller.takesOf(clip.id);
  if (!group) return [];
  return [
    { kind: "heading", label: "Takes" },
    ...alternativesOf(group).map(({ lane, piece }): MenuItem => ({
      label: `${lane.number}  ${lane.name}`,
      checked: !piece.clip.mute,
      disabled: snapshot.role !== "editor",
      onSelect: () => void controller.chooseTake(piece.clip.id, clip.id),
    })),
    {
      label: "Take lanes",
      shortcut: "⇧T",
      checked: snapshot.takeLaneTrackIds.has(clip.track_id),
      onSelect: () => controller.toggleTakeLanes(clip.track_id),
    },
  ];
}

/** For the selected clips; `clip` is the one under the pointer. */
export function clipMenuItems(
  controller: DawController,
  snapshot: DawUiSnapshot,
  clip: ClipDto,
  /** `null` where there is no room for a text field. */
  onRename: (() => void) | null,
): MenuItem[] {
  const disabled = snapshot.role !== "editor";
  const takes = takeItems(controller, snapshot, clip);
  return [
    ...takes,
    ...(takes.length > 0 ? [SEPARATOR] : []),
    ...(clip.kind === "midi"
      ? [
          { label: "Edit notes", shortcut: "3", onSelect: () => controller.showDockTab("notes") },
          { label: "Quantize", shortcut: "Q", disabled, onSelect: () => void controller.noteEditor.quantize() },
          SEPARATOR,
        ]
      : [
          { label: "Edit clip", shortcut: "3", onSelect: () => controller.showDockTab("notes") },
          { label: "Quantize audio…", shortcut: "Q", disabled, onSelect: () => controller.audioQuantizer.open(clip.id) },
          SEPARATOR,
        ]),
    ...(onRename ? [{ label: "Rename", disabled, onSelect: onRename }] : []),
    {
      label: "Split at playhead",
      shortcut: "⌘E",
      disabled: !controller.canSplitSelectedClip(),
      onSelect: () => void controller.splitSelectedClipAtPlayhead(),
    },
    { label: "Duplicate", disabled, onSelect: () => void controller.duplicateSelectedClips() },
    { label: "Mute", checked: clip.mute, disabled, onSelect: () => void controller.toggleSelectedClipsMute() },
    { label: "Loop selection", onSelect: () => controller.loopSelectedClips() },
    {
      label: clip.kind === "midi" ? "Export MIDI…" : "Export audio…",
      onSelect: () => void saveClip(controller, clip),
    },
    SEPARATOR,
    { label: "Delete", shortcut: "⌫", disabled, onSelect: () => void controller.deleteSelectedClips() },
  ];
}

export function rulerMenuItems(controller: DawController, snapshot: DawUiSnapshot, sample: number): MenuItem[] {
  const { loopEnabled, loopStartSample, loopEndSample } = snapshot;
  const tick = controller.crdt.sampleToTick(sample);
  return [
    { label: "Loop", shortcut: "L", checked: loopEnabled, onSelect: () => controller.toggleLoop() },
    {
      label: "Loop start here",
      disabled: sample >= loopEndSample,
      onSelect: () => controller.setLoopRange(sample, loopEndSample, true),
    },
    {
      label: "Loop end here",
      disabled: sample <= loopStartSample,
      onSelect: () => controller.setLoopRange(loopStartSample, sample, true),
    },
    SEPARATOR,
    { label: "Move playhead here", onSelect: () => controller.seekToSample(sample) },
    {
      label: "Add marker here",
      shortcut: "⇧M",
      disabled: snapshot.role !== "editor",
      onSelect: () => void controller.addMarkerAtTick(tick),
    },
    SEPARATOR,
    markersLaneItem(controller, snapshot),
    tempoLaneItem(controller, snapshot),
  ];
}

const markersLaneItem = (controller: DawController, snapshot: DawUiSnapshot): MenuItem => ({
  label: "Markers lane",
  checked: isMarkerLaneOpen(snapshot),
  onSelect: () => controller.setMarkersLane(!isMarkerLaneOpen(snapshot)),
});

export function markerMenuItems(
  controller: DawController,
  snapshot: DawUiSnapshot,
  marker: MarkerDto | null,
  tick: number,
  onRename: (() => void) | null,
): MenuItem[] {
  const disabled = snapshot.role !== "editor";
  if (!marker) {
    return [
      {
        label: "Add marker here",
        shortcut: "⇧M",
        disabled,
        onSelect: () => void controller.addMarkerAtTick(tick),
      },
      SEPARATOR,
      markersLaneItem(controller, snapshot),
    ];
  }
  const items: MenuItem[] = [
    { label: "Jump to marker", onSelect: () => controller.jumpToMarker(marker.id) },
    { label: "Loop section", onSelect: () => controller.loopMarkerSection(marker.id) },
    SEPARATOR,
    ...(onRename ? [{ label: "Rename", disabled, onSelect: onRename }] : []),
  ];
  if (!disabled) {
    items.push({
      kind: "colors",
      colors: PALETTE,
      current: marker.color_rgb,
      onPick: (color) => void controller.recolorMarker(marker.id, color),
    });
  }
  items.push(
    SEPARATOR,
    {
      label: "Delete marker",
      disabled,
      onSelect: () => void controller.deleteMarker(marker.id),
    },
    SEPARATOR,
    markersLaneItem(controller, snapshot),
  );
  return items;
}

const tempoLaneItem = (controller: DawController, snapshot: DawUiSnapshot): MenuItem => ({
  label: "Tempo lane",
  checked: isTempoLaneOpen(snapshot),
  onSelect: () => controller.setTempoLane(!isTempoLaneOpen(snapshot)),
});

/** `tick` is that of the change under the pointer, or of the grid line next to it. */
export function tempoMenuItems(controller: DawController, snapshot: DawUiSnapshot, tick: number): MenuItem[] {
  const { tick: changeTick, curve } = tempoChangeAt(snapshot.song, tick);
  const locked = snapshot.role !== "editor" || snapshot.recordingPhase !== "idle";
  const exists = changeTick === tick;
  const isLast = tempoChanges(snapshot.song).at(-1)!.tick === changeTick;
  return [
    {
      label: "Add tempo change",
      disabled: locked || exists,
      onSelect: () => void controller.setTempoAt(tick, tempoMapOf(snapshot.song).getBpmMilliAtTick(tick)),
    },
    {
      label: "Delete tempo change",
      disabled: locked || !exists || tick === 0,
      onSelect: () => void controller.deleteTempoAt(tick),
    },
    SEPARATOR,
    // The shape of the stretch under the pointer; after the last change there is nothing to go to.
    ...CURVES.map((c): MenuItem => ({
      label: c.label,
      checked: !isLast && c.curve === curve,
      disabled: locked || isLast,
      onSelect: () => void controller.setTempoCurve(changeTick, c.curve),
    })),
    SEPARATOR,
    tempoLaneItem(controller, snapshot),
  ];
}

export function pluginMenuItems(
  controller: DawController,
  plugin: PluginInstanceDto,
  isEditor: boolean,
  /** Left out for a plugin that this version does not know. */
  onSavePreset?: () => void,
): MenuItem[] {
  const disabled = !isEditor;
  return [
    { label: "Bypass", checked: plugin.bypass, disabled, onSelect: () => void controller.togglePluginBypass(plugin.id) },
    ...(onSavePreset ? [{ label: "Save preset…", onSelect: onSavePreset }] : []),
    SEPARATOR,
    { label: "Remove plugin", disabled, onSelect: () => void controller.removePlugin(plugin.id) },
  ];
}

export function automationMenuItems(
  controller: DawController,
  snapshot: DawUiSnapshot,
  pointIds: readonly EntityId[],
  currentCurve: AutomationCurve,
  canDelete: boolean,
  onSetValue: (() => void) | null = null,
): MenuItem[] {
  const disabled = snapshot.role !== "editor" || pointIds.length === 0;
  return [
    ...CURVES.map((c) => ({
      label: c.label,
      checked: c.curve === currentCurve,
      disabled,
      onSelect: () => void controller.setAutomationCurve(pointIds, c.curve),
    })),
    ...(onSetValue ? [SEPARATOR, { label: "Set value…", disabled, onSelect: onSetValue }] : []),
    ...(canDelete
      ? [
          SEPARATOR,
          {
            label: "Delete",
            shortcut: "⌫",
            disabled,
            onSelect: () => void controller.deleteAutomationPoints(pointIds),
          },
        ]
      : []),
  ];
}

const clearAutomationItem = (controller: DawController, target: PreviewTarget): MenuItem => ({
  label: "Clear automation",
  disabled: controller.getSnapshot().role !== "editor" || !controller.isTargetAutomated(target),
  onSelect: () => void controller.clearAutomation(target),
});

export function automationLaneMenuItems(controller: DawController, lane: AutomationLaneMeta): MenuItem[] {
  return [
    clearAutomationItem(controller, lane.previewTarget),
    SEPARATOR,
    { label: "Hide lane", onSelect: () => controller.hideAutomationLane(lane.trackId, lane.key) },
  ];
}

/** Right-click MIDI Learn items for any mappable target (`editor` only). */
export function midiTargetMenuItems(controller: DawController, target: MidiMapTarget): MenuItem[] {
  if (controller.getSnapshot().role !== "editor") return [];
  const bound = controller.midiMapper.mappingsForTarget(target).length > 0;
  return [
    { label: "MIDI Learn", onSelect: () => controller.startMidiLearn(target) },
    ...(bound
      ? [{ label: "Clear MIDI Mapping", onSelect: () => controller.clearMidiMappingsForTarget(target) }]
      : []),
  ];
}

/** For any knob, fader or switch. Empty if there is nothing to offer. */
export function controlMenuItems(
  controller: DawController,
  target: PreviewTarget,
  onSetValue?: () => void,
): MenuItem[] {
  // One list per topic; what else a control can do goes in a list of its own.
  const sections: MenuItem[][] = [
    onSetValue ? [{ label: "Set value…", onSelect: onSetValue }] : [],
    controlAutomationItems(controller, target),
    midiTargetMenuItems(controller, target),
  ];
  return sections
    .filter((items) => items.length > 0)
    .flatMap((items, i) => (i === 0 ? items : [SEPARATOR, ...items]));
}

function controlAutomationItems(controller: DawController, target: PreviewTarget): MenuItem[] {
  const lane = controller.automationLaneOf(target);
  if (!lane) return [];
  return [
    {
      label: lane.hasPoints ? "Show automation" : "Add automation lane",
      onSelect: () => void controller.showAutomationLane(target),
    },
    ...(lane.hasPoints ? [clearAutomationItem(controller, target)] : []),
  ];
}
