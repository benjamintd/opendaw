/** Per-track controls that the track headers and the mixer have in common. */

import React, { useMemo } from "react";
import type { EntityId, InputChannelMode, RouteDto, TrackDto } from "../contracts";
import type { AutomationMode } from "../state/automationRecorder";
import type { DawController, DawUiSnapshot } from "../state/dawStore";
import { ALL_MIDI_INPUTS } from "../state/noteInput";
import { routeTargets } from "../state/tracks";
import { Icon } from "./controls";
import { Button, IconButton, type ControlSize } from "./controls/Button";
import { PopoverButton } from "./controls/PopoverButton";
import { SegmentedControl, type Segment } from "./controls/SegmentedControl";
import { Select, type SelectOption } from "./controls/Select";
import { FaderControl } from "./FaderControl";
import { MidiBadge, useMidiMapControl, useMidiTargetMenu } from "./MidiMappable";
import { formatDb } from "./meters";
import { createFaderTaper } from "./tapers";
import { COLORS, mixRgb24 } from "./tokens";
import { TransportIcon } from "./TransportIcons";

export const TRACK_FADER_TAPER = createFaderTaper("track");
export const ROUTE_FADER_TAPER = createFaderTaper("route");

const NO_OUTPUT = "";
const SEND_TAPS: readonly Segment<"pre" | "post">[] = [
  { value: "pre", label: "Pre", tip: "Before the fader" },
  { value: "post", label: "Post", tip: "After the fader" },
];

export interface TrackControlProps {
  controller: DawController;
  snapshot: DawUiSnapshot;
  track: TrackDto;
  /** Distinguishes the accessible names of the mixer's copy, e.g. `Mixer `. */
  labelPrefix?: string;
}

export const INPUT_MODE_LABEL: Record<InputChannelMode, string> = {
  mono_ch0: "Ch1",
  mono_ch1: "Ch2",
  stereo: "St",
};

/** Mute, solo, record arm and input monitor, minus what the track kind does not have. */
export const TrackToggles: React.FC<TrackControlProps> = ({ controller, snapshot, track, labelPrefix = "" }) => {
  const isEditor = snapshot.role === "editor";
  const isArmed = snapshot.armedTrackId === track.id;
  const armLocked = !isEditor || snapshot.recordingPhase !== "idle";
  const muteTarget = useMemo(() => ({ kind: "track_mute" as const, trackId: track.id }), [track.id]);
  const soloTarget = useMemo(() => ({ kind: "track_solo" as const, trackId: track.id }), [track.id]);
  const armTarget = useMemo(() => ({ kind: "track_arm" as const, trackId: track.id }), [track.id]);
  const muteMidi = useMidiMapControl(controller, muteTarget);
  const soloMidi = useMidiMapControl(controller, soloTarget);
  const armMidi = useMidiMapControl(controller, armTarget);
  const onMuteMenu = useMidiTargetMenu(controller, muteTarget);
  const onSoloMenu = useMidiTargetMenu(controller, soloTarget);
  const onArmMenu = useMidiTargetMenu(controller, armTarget);
  const shared = (action: string, onToggle: () => void, extraClass = "") => ({
    size: "sm" as const,
    quiet: true,
    className: `daw-track-toggle ${extraClass}`,
    label: `${labelPrefix}${action} ${track.name}`,
    onClick: (e: React.MouseEvent) => {
      e.stopPropagation(); // The track under it must not be selected.
      onToggle();
    },
  });
  return (
    <>
      <IconButton
        {...shared("Mute", () => void controller.toggleTrackMute(track.id), muteMidi.className)}
        tip="Mute (M)"
        on={track.mute}
        disabled={!isEditor}
        onContextMenu={onMuteMenu}
        {...muteMidi.captureProps}
      >
        M
        <MidiBadge state={muteMidi} />
      </IconButton>
      {track.kind !== "master" && (
        <IconButton
          {...shared("Solo", () => void controller.toggleTrackSolo(track.id), soloMidi.className)}
          tip="Solo (S)"
          tone="solo"
          on={track.solo}
          disabled={!isEditor}
          onContextMenu={onSoloMenu}
          {...soloMidi.captureProps}
        >
          S
          <MidiBadge state={soloMidi} />
        </IconButton>
      )}
      {(track.kind === "audio" || track.kind === "midi") && (
        <IconButton
          {...shared("Record Arm", () => void controller.toggleArmTrack(track.id), armMidi.className)}
          tip={
            isArmed && track.kind === "audio"
              ? `Record Arm (Shift+R), input ${INPUT_MODE_LABEL[snapshot.inputChannelMode]}`
              : "Record Arm (Shift+R)"
          }
          tone="record"
          on={isArmed}
          disabled={!armMidi.mapMode && armLocked}
          onContextMenu={onArmMenu}
          {...armMidi.captureProps}
        >
          <TransportIcon name="record" sizePx={12} />
          <MidiBadge state={armMidi} />
        </IconButton>
      )}
      {track.kind === "audio" && (
        <IconButton
          {...shared("Input Monitor", () => void controller.toggleInputMonitor(track.id))}
          tip="Input Monitor"
          tone="monitor"
          on={isArmed && snapshot.inputMonitorEnabled}
          disabled={!isEditor || (snapshot.recordingPhase !== "idle" && !isArmed)}
        >
          <TransportIcon name="microphone" sizePx={12} />
        </IconButton>
      )}
    </>
  );
};

const AUTOMATION_MODES: readonly SelectOption<AutomationMode>[] = [
  { value: "read", label: "Read", hint: "Plays the curve" },
  { value: "touch", label: "Touch", hint: "Writes while held" },
  { value: "latch", label: "Latch", hint: "Writes until stop" },
];

/** Whether moving this track's controls during playback writes automation, joined with the arrow for its lanes. */
export const AutomationModeSelect: React.FC<TrackControlProps> = ({ controller, snapshot, track }) => {
  const mode = snapshot.automationModeByTrack[track.id] ?? "read";
  const writing = controller.isTrackWritingAutomation(track.id);
  const lanesOpen = snapshot.automationLanes.has(track.id);
  return (
    <div className="ctl-group ctl--sm daw-auto-mode" data-state={writing ? "writing" : mode === "read" ? "read" : "on"}>
      <Select
        size="sm"
        arrow={false}
        label={`${track.name} automation mode`}
        tip={writing ? "Writing Automation" : "Automation Mode"}
        testId={`auto-mode-${track.id}`}
        disabled={snapshot.role !== "editor"}
        options={AUTOMATION_MODES}
        value={mode}
        onChange={(next) => controller.setAutomationMode(track.id, next)}
      />
      <Button
        size="sm"
        className="daw-auto-mode__arrow"
        tip={lanesOpen ? "Hide Automation" : "Show Automation"}
        aria-label={`${track.name} automation lanes`}
        aria-expanded={lanesOpen}
        testId={`toggle-auto-lanes-${track.id}`}
        onClick={(e) => {
          e.stopPropagation();
          controller.toggleAutomationLanes(track.id);
        }}
      >
        <Icon name="chevron" />
      </Button>
    </div>
  );
};

const MIDI_CHANNELS: readonly SelectOption<number>[] = Array.from({ length: 17 }, (_, channel) => ({
  value: channel,
  label: channel === 0 ? "All channels" : `Channel ${channel}`,
}));

/** `In` popover of the armed instrument track: which MIDI device and channel, and overdub. */
export const NoteInputPopover: React.FC<{ controller: DawController; snapshot: DawUiSnapshot }> = ({
  controller,
  snapshot,
}) => {
  const { noteInput } = controller;
  const { midiStatus, midiInputs, midiInputId, midiChannel, overdub } = snapshot;
  // The chosen device may be unplugged.
  const chosen = midiInputs.some((i) => i.id === midiInputId) ? midiInputId : ALL_MIDI_INPUTS;
  return (
    <PopoverButton size="sm" quiet className="ctl-btn--icon" label="Note Input" display="In" testId="note-input">
      {midiStatus === "ready" ? (
        <>
          <div className="daw-row">
            <span>Input</span>
            <Select
              label="MIDI input"
              value={chosen}
              options={[
                { value: ALL_MIDI_INPUTS, label: midiInputs.length > 0 ? "All inputs" : "No MIDI devices" },
                ...midiInputs.map(({ id, name }) => ({ value: id, label: name })),
              ]}
              onChange={(id) => noteInput.setMidiInput(id)}
            />
          </div>
          <div className="daw-row">
            <span>Channel</span>
            <Select
              label="MIDI channel"
              value={midiChannel}
              options={MIDI_CHANNELS}
              onChange={(channel) => noteInput.setMidiChannel(channel)}
            />
          </div>
        </>
      ) : (
        <Button disabled={midiStatus === "unsupported"} onClick={() => void noteInput.connectMidi()}>
          {midiStatus === "unsupported" ? "No MIDI in this browser" : "Connect MIDI"}
        </Button>
      )}
      <label className="daw-row">
        <span>Overdub into clip</span>
        <input type="checkbox" checked={overdub} onChange={() => controller.toggleOverdub()} />
      </label>
    </PopoverButton>
  );
};

export const OutputSelect: React.FC<TrackControlProps & { size?: ControlSize }> = ({
  controller,
  snapshot,
  track,
  labelPrefix = "",
  size = "sm",
}) => (
  <Select
    className="daw-output-select"
    size={size}
    label={`${labelPrefix}${track.name} Output`}
    tip="Output"
    disabled={snapshot.role !== "editor"}
    value={track.output_track_id ?? NO_OUTPUT}
    options={[
      { value: NO_OUTPUT, label: "None" },
      ...routeTargets(snapshot.song, track.id).map(({ id, name }) => ({ value: id, label: name })),
    ]}
    onChange={(id) => void controller.setTrackOutput(track.id, id || null)}
  />
);

/** The sends of a track: level, pre or post fader, mute and remove for each, and a way to add one. */
export const SendsPopover: React.FC<TrackControlProps> = ({ controller, snapshot, track, labelPrefix = "" }) => {
  const { routes, tracks } = snapshot.song;
  const isEditor = snapshot.role === "editor";
  const sends = useMemo(
    () =>
      Object.values(routes)
        .filter((r) => !r.deleted && r.src_track_id === track.id)
        .sort((a, b) => (a.id < b.id ? -1 : 1)),
    [routes, track.id],
  );
  const targets = routeTargets(snapshot.song, track.id).filter((t) => !sends.some((r) => r.dst_track_id === t.id));
  const autoAccent = useMemo(
    () => mixRgb24(track.color_rgb, COLORS.surface.inkBright, 0.25),
    [track.color_rgb],
  );
  return (
    <PopoverButton
      size="sm"
      // Above, so that the strips of the mixer stay in view.
      above
      label={`${labelPrefix}${track.name} Sends`}
      className={`daw-sends-btn daw-dimmable ${sends.length > 0 ? "daw-sends-btn--used" : ""}`}
      testId={`${labelPrefix ? "mixer" : "header"}-sends-${track.id}`}
      display={
        <>
          <span>Sends</span>
          {sends.length > 0 ? <span>{sends.length}</span> : <Icon name="plus" />}
        </>
      }
    >
      {sends.map((route) => (
        <SendRow
          key={route.id}
          controller={controller}
          route={route}
          name={tracks[route.dst_track_id]?.name ?? "—"}
          isEditor={isEditor}
          autoAccent={autoAccent}
        />
      ))}
      <Select
        className="daw-send-add"
        size="lg"
        quiet
        arrow={false}
        icon={<Icon name="plus" />}
        label={`${labelPrefix}${track.name} Add Send`}
        placeholder="Add send"
        disabled={!isEditor || targets.length === 0}
        value={null}
        options={targets.map(({ id, name }) => ({ value: id, label: name }))}
        onChange={(id) => void controller.addRoute(track.id, id)}
      />
    </PopoverButton>
  );
};

const SendRow: React.FC<{
  controller: DawController;
  route: RouteDto;
  name: string;
  isEditor: boolean;
  autoAccent: string;
}> = ({ controller, route, name, isEditor, autoAccent }) => {
  const target = useMemo(() => ({ kind: "route_gain" as const, routeId: route.id as EntityId }), [route.id]);
  const automatedColor = controller.isTargetAutomated(target) ? autoAccent : null;
  const tap = route.pre_fader ? "pre" : "post";
  return (
    <div className="daw-send-row" data-testid={`send-${route.id}`}>
      <span className="daw-ellipsis daw-send-row__name">{name}</span>
      <FaderControl
        controller={controller}
        target={target}
        taper={ROUTE_FADER_TAPER}
        value={route.gain_db}
        defaultValue={0}
        formatValue={formatDb}
        ariaLabel={`${name} Send Gain`}
        disabled={!isEditor}
        automatedColor={automatedColor}
      />
      <SegmentedControl
        size="sm"
        label={`${name} Send Tap`}
        segments={SEND_TAPS}
        value={tap}
        disabled={!isEditor}
        onChange={(next) => next !== tap && void controller.editRoute(route.id, "pre_fader")}
      />
      <Button
        size="sm"
        quiet
        className="ctl-btn--icon"
        tip="Mute"
        aria-label={`${name} Send Mute`}
        on={route.mute}
        disabled={!isEditor}
        onClick={() => void controller.editRoute(route.id, "mute")}
      >
        M
      </Button>
      <IconButton
        size="sm"
        quiet
        tip="Remove send"
        label={`Remove ${name} Send`}
        disabled={!isEditor}
        onClick={() => void controller.editRoute(route.id, "delete")}
      >
        <Icon name="close" />
      </IconButton>
    </div>
  );
};
