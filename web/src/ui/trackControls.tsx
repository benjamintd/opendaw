/** Per-track controls that the track headers and the mixer have in common. */

import React, { useMemo } from "react";
import type { EntityId, RouteDto, TrackDto } from "../contracts";
import type { AutomationMode } from "../state/automationRecorder";
import type { DawController, DawUiSnapshot } from "../state/dawStore";
import { ALL_MIDI_INPUTS } from "../state/noteInput";
import { routeTargets } from "../state/tracks";
import { Popover, Toggle } from "./controls";
import { FaderControl } from "./FaderControl";
import { formatDb } from "./meters";
import { createFaderTaper, createPanTaper } from "./tapers";
import { COLORS, mixRgb24 } from "./tokens";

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

/** `M S R I`, minus what the track kind does not have. */
export const TrackToggles: React.FC<TrackControlProps> = ({ controller, snapshot, track, labelPrefix = "" }) => {
  const isEditor = snapshot.role === "editor";
  const isArmed = snapshot.armedTrackId === track.id;
  const armLocked = !isEditor || snapshot.recordingPhase !== "idle";
  const name = (action: string) => `${labelPrefix}${action} ${track.name}`;
  return (
    <>
      <Toggle
        label="M"
        tip="Mute (M)"
        ariaLabel={name("Mute")}
        tone="mute"
        active={track.mute}
        disabled={!isEditor}
        onToggle={() => void controller.toggleTrackMute(track.id)}
      />
      {track.kind !== "master" && (
        <Toggle
          label="S"
          tip="Solo (S)"
          ariaLabel={name("Solo")}
          tone="solo"
          active={track.solo}
          disabled={!isEditor}
          onToggle={() => void controller.toggleTrackSolo(track.id)}
        />
      )}
      {(track.kind === "audio" || track.kind === "midi") && (
        <Toggle
          label="R"
          tip="Record Arm (Shift+R)"
          ariaLabel={name("Record Arm")}
          tone="record"
          active={isArmed}
          disabled={armLocked}
          onToggle={() => void controller.toggleArmTrack(track.id)}
        />
      )}
      {track.kind === "audio" && (
        <Toggle
          label="I"
          tip="Input Monitor"
          ariaLabel={name("Input Monitor")}
          tone="monitor"
          active={isArmed && snapshot.inputMonitorEnabled}
          disabled={!isEditor || (snapshot.recordingPhase !== "idle" && !isArmed)}
          onToggle={() => void controller.toggleInputMonitor(track.id)}
        />
      )}
    </>
  );
};

const AUTOMATION_MODES: readonly (readonly [AutomationMode, string])[] = [
  ["read", "Read"],
  ["touch", "Touch"],
  ["latch", "Latch"],
];

/** Whether moving this track's controls during playback writes automation. Red while it does. */
export const AutomationModeSelect: React.FC<TrackControlProps> = ({ controller, snapshot, track }) => {
  const mode = snapshot.automationModeByTrack[track.id] ?? "read";
  const writing = controller.isTrackWritingAutomation(track.id);
  const look = writing ? "daw-auto-mode--writing" : mode === "read" ? "" : "daw-auto-mode--on";
  return (
    <select
      className={`daw-select daw-auto-mode ${look}`}
      aria-label={`${track.name} automation mode`}
      data-tip={writing ? "Writing Automation" : "Automation Mode"}
      data-testid={`auto-mode-${track.id}`}
      disabled={snapshot.role !== "editor"}
      value={mode}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => {
        controller.setAutomationMode(track.id, e.target.value as AutomationMode);
        e.target.blur(); // The next thing is to press Space, which would open the menu again.
      }}
    >
      {AUTOMATION_MODES.map(([value, label]) => (
        <option key={value} value={value}>
          {label}
        </option>
      ))}
    </select>
  );
};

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
    <Popover label="In" tip="Note Input" testId="note-input">
      {midiStatus === "ready" ? (
        <>
          <select
            className="daw-select"
            aria-label="MIDI input"
            value={chosen}
            onChange={(e) => noteInput.setMidiInput(e.target.value)}
          >
            <option value={ALL_MIDI_INPUTS}>{midiInputs.length > 0 ? "All inputs" : "No MIDI devices"}</option>
            {midiInputs.map((input) => (
              <option key={input.id} value={input.id}>
                {input.name}
              </option>
            ))}
          </select>
          <select
            className="daw-select"
            aria-label="MIDI channel"
            value={midiChannel}
            onChange={(e) => noteInput.setMidiChannel(Number(e.target.value))}
          >
            {Array.from({ length: 17 }, (_, channel) => (
              <option key={channel} value={channel}>
                {channel === 0 ? "All channels" : `Channel ${channel}`}
              </option>
            ))}
          </select>
        </>
      ) : (
        <button
          type="button"
          className="daw-btn"
          disabled={midiStatus === "unsupported"}
          onClick={() => void noteInput.connectMidi()}
        >
          {midiStatus === "unsupported" ? "No MIDI in this browser" : "Connect MIDI"}
        </button>
      )}
      <label className="daw-row">
        <span>Overdub into clip</span>
        <input type="checkbox" checked={overdub} onChange={() => controller.toggleOverdub()} />
      </label>
    </Popover>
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
