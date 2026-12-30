/** Per-track controls that the track headers and the mixer have in common. */

import React, { useMemo } from "react";
import type { EntityId, InputChannelMode, RouteDto, TrackDto } from "../contracts";
import type { AutomationMode } from "../state/automationRecorder";
import type { DawController, DawUiSnapshot } from "../state/dawStore";
import { ALL_MIDI_INPUTS } from "../state/noteInput";
import { routeTargets } from "../state/tracks";
import { Icon, Popover, Toggle } from "./controls";
import { Button, IconButton } from "./controls/Button";
import { PopoverButton } from "./controls/PopoverButton";
import { Select, type SelectOption } from "./controls/Select";
import { FaderControl } from "./FaderControl";
import { formatDb } from "./meters";
import { createFaderTaper, createPanTaper } from "./tapers";
import { COLORS, mixRgb24 } from "./tokens";
import { TransportIcon } from "./TransportIcons";

export const TRACK_FADER_TAPER = createFaderTaper("track");
export const ROUTE_FADER_TAPER = createFaderTaper("route");
export const PAN_TAPER = createPanTaper();

export function trackLabel(track: TrackDto): string {
  return track.kind === "master" ? "Mst" : track.name;
}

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
  const shared = (action: string, onToggle: () => void) => ({
    size: "sm" as const,
    quiet: true,
    className: "daw-track-toggle",
    label: `${labelPrefix}${action} ${track.name}`,
    onClick: (e: React.MouseEvent) => {
      e.stopPropagation(); // The track under it must not be selected.
      onToggle();
    },
  });
  return (
    <>
      <IconButton
        {...shared("Mute", () => void controller.toggleTrackMute(track.id))}
        tip="Mute (M)"
        on={track.mute}
        disabled={!isEditor}
      >
        M
      </IconButton>
      {track.kind !== "master" && (
        <IconButton
          {...shared("Solo", () => void controller.toggleTrackSolo(track.id))}
          tip="Solo (S)"
          tone="solo"
          on={track.solo}
          disabled={!isEditor}
        >
          S
        </IconButton>
      )}
      {(track.kind === "audio" || track.kind === "midi") && (
        <IconButton
          {...shared("Record Arm", () => void controller.toggleArmTrack(track.id))}
          tip={
            isArmed && track.kind === "audio"
              ? `Record Arm (Shift+R), input ${INPUT_MODE_LABEL[snapshot.inputChannelMode]}`
              : "Record Arm (Shift+R)"
          }
          tone="record"
          on={isArmed}
          disabled={armLocked}
        >
          <TransportIcon name="record" sizePx={12} />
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

export const OutputSelect: React.FC<TrackControlProps> = ({ controller, snapshot, track, labelPrefix = "" }) => (
  <select
    className="daw-select daw-output-select"
    aria-label={`${labelPrefix}${track.name} Output`}
    data-tip="Output"
    disabled={snapshot.role !== "editor"}
    value={track.output_track_id ?? ""}
    onClick={(e) => e.stopPropagation()}
    onChange={(e) => void controller.setTrackOutput(track.id, e.target.value || null)}
  >
    <option value="">None</option>
    {routeTargets(snapshot.song, track.id).map((target) => (
      <option key={target.id} value={target.id}>
        {trackLabel(target)}
      </option>
    ))}
  </select>
);

/** `Snd` popover: gain, pre/post, mute and remove for every send, and a way to add one. */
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
  const autoAccent = useMemo(
    () => mixRgb24(track.color_rgb, COLORS.surface.inkBright, 0.25),
    [track.color_rgb],
  );
  return (
    <Popover
      label={sends.length > 0 ? `Snd ${sends.length}` : "Snd"}
      tip={`${labelPrefix}${track.name} Sends`}
      testId={`${labelPrefix ? "mixer" : "header"}-sends-${track.id}`}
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
      <select
        className="daw-select"
        aria-label={`${labelPrefix}${track.name} Add Send`}
        disabled={!isEditor}
        value=""
        onChange={(e) => e.target.value && void controller.addRoute(track.id, e.target.value)}
      >
        <option value="">+ Send</option>
        {routeTargets(snapshot.song, track.id)
          .filter((t) => !sends.some((r) => r.dst_track_id === t.id))
          .map((t) => (
            <option key={t.id} value={t.id}>
              {trackLabel(t)}
            </option>
          ))}
      </select>
    </Popover>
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
      <Toggle
        label="Pre"
        tip="Pre-fader"
        ariaLabel={`${name} Send Pre-fader`}
        tone="neutral"
        active={route.pre_fader}
        disabled={!isEditor}
        onToggle={() => void controller.editRoute(route.id, "pre_fader")}
      />
      <Toggle
        label="M"
        tip="Mute"
        ariaLabel={`${name} Send Mute`}
        tone="mute"
        active={route.mute}
        disabled={!isEditor}
        onToggle={() => void controller.editRoute(route.id, "mute")}
      />
      <button
        type="button"
        className="daw-btn daw-btn--xs"
        data-tip="Remove send"
        aria-label={`Remove ${name} Send`}
        disabled={!isEditor}
        onClick={() => void controller.editRoute(route.id, "delete")}
      >
        ×
      </button>
    </div>
  );
};
