/** What each right-click menu offers. */

import type { ClipDto, PluginInstanceDto, TrackDto } from "../contracts";
import type { DawController, DawUiSnapshot } from "../state/dawStore";
import type { MenuItem } from "./ContextMenu";
import { TRACK_PALETTE } from "./tokens";

const SEPARATOR: MenuItem = { kind: "separator" };
const PALETTE = TRACK_PALETTE.map((c) => c.rgb24);

export function addTrackItems(controller: DawController, snapshot: DawUiSnapshot): MenuItem[] {
  const disabled = snapshot.role !== "editor";
  return [
    { label: "Add audio track", disabled, onSelect: () => void controller.addTrack("audio") },
    { label: "Add bus", disabled, onSelect: () => void controller.addTrack("bus") },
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
  if (track.kind === "audio") {
    items.push(
      {
        label: "Record arm",
        shortcut: "⇧R",
        checked: isArmed,
        disabled: armLocked,
        onSelect: () => void controller.toggleArmTrack(track.id),
      },
      {
        label: "Input monitor",
        checked: isArmed && snapshot.inputMonitorEnabled,
        disabled: armLocked,
        onSelect: () => void controller.toggleInputMonitor(track.id),
      },
    );
  }
  if (!disabled) {
    items.push(SEPARATOR, {
      kind: "colors",
      colors: PALETTE,
      current: track.color_rgb,
      onPick: (color) => void controller.setTrackColor(track.id, color),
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
    ...group.takes.map((take, i): MenuItem => ({
      label: `${i + 1}  ${take.name}`,
      checked: !take.mute,
      disabled: snapshot.role !== "editor",
      onSelect: () => void controller.chooseTake(take.id),
    })),
  ];
}

/** For the selected clips; `clip` is the one under the pointer. */
export function clipMenuItems(
  controller: DawController,
  snapshot: DawUiSnapshot,
  clip: ClipDto,
  onRename: () => void,
): MenuItem[] {
  const disabled = snapshot.role !== "editor";
  const takes = takeItems(controller, snapshot, clip);
  return [
    ...takes,
    ...(takes.length > 0 ? [SEPARATOR] : []),
    { label: "Rename", disabled, onSelect: onRename },
    {
      label: "Split at playhead",
      shortcut: "⌘E",
      disabled: !controller.canSplitSelectedClip(),
      onSelect: () => void controller.splitSelectedClipAtPlayhead(),
    },
    { label: "Duplicate", disabled, onSelect: () => void controller.duplicateSelectedClips() },
    { label: "Mute", checked: clip.mute, disabled, onSelect: () => void controller.toggleSelectedClipsMute() },
    { label: "Loop selection", onSelect: () => controller.loopSelectedClips() },
    SEPARATOR,
    { label: "Delete", shortcut: "⌫", disabled, onSelect: () => void controller.deleteSelectedClips() },
  ];
}

export function rulerMenuItems(controller: DawController, snapshot: DawUiSnapshot, sample: number): MenuItem[] {
  const { loopEnabled, loopStartSample, loopEndSample } = snapshot;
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
  ];
}

export function pluginMenuItems(
  controller: DawController,
  plugin: PluginInstanceDto,
  isEditor: boolean,
): MenuItem[] {
  const disabled = !isEditor;
  return [
    { label: "Bypass", checked: plugin.bypass, disabled, onSelect: () => void controller.togglePluginBypass(plugin.id) },
    SEPARATOR,
    { label: "Remove plugin", disabled, onSelect: () => void controller.removePlugin(plugin.id) },
  ];
}
