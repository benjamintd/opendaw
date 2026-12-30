import React, { useState } from "react";
import { CANONICAL_SAMPLE_RATE_HZ } from "../contracts";
import type { DawController, DawUiSnapshot, SnapGrid } from "../state/dawStore";
import { MAX_KEYS_OCTAVE } from "../state/noteInput";
import { Icon, Popover } from "./controls";
import { diagnosticLabel, diagnosticSubject } from "./diagnostics";
import { Renamable } from "./InlineRename";
import { formatPercent } from "./meters";
import { TempoPicker, TimeSignaturePicker } from "./TempoControls";
import { peerColor } from "./timelineRenderer";

const SNAP_OPTIONS: ReadonlyArray<[SnapGrid, string]> = [
  ["off", "Off"],
  ["1bar", "1 bar"],
  ["1/4", "1/4"],
  ["1/8", "1/8"],
  ["1/16", "1/16"],
];
const STATUS_LABEL = { synced: "Synced", syncing: "Syncing", offline: "Offline" } as const;
const MAX_PEER_BADGES = 4;

export function rateMismatchText(sampleRateHz: number): string | null {
  if (sampleRateHz === CANONICAL_SAMPLE_RATE_HZ) return null;
  return `Device ${Number((sampleRateHz / 1000).toFixed(1))} kHz — switch to 48 kHz`;
}

export interface TransportBarProps {
  controller: DawController;
  snapshot: DawUiSnapshot;
  lcdTimeRef: React.RefObject<HTMLSpanElement | null>;
  audioLoadRef: React.RefObject<HTMLSpanElement | null>;
}

export const TransportBar: React.FC<TransportBarProps> = ({ controller, snapshot, lcdTimeRef, audioLoadRef }) => {
  const { song, isPlaying, recordingPhase } = snapshot;
  const isRecording = recordingPhase === "recording";
  const rateMismatch = rateMismatchText(snapshot.sampleRateHz);
  const [renaming, setRenaming] = useState(false);

  return (
    <header className="daw-transport" data-testid="transport-bar">
      <div className="daw-transport__left">
        <button
          type="button"
          className={`daw-btn daw-btn--icon ${snapshot.browserOpen ? "daw-btn--tab-active" : ""}`}
          data-tip="Presets (Cmd+Opt+B)"
          aria-label="Presets"
          aria-pressed={snapshot.browserOpen}
          onClick={() => controller.toggleBrowser()}
        >
          <Icon name="browser" />
        </button>
        <Renamable
          name={song.meta.title}
          ariaLabel="Song title"
          className="daw-title"
          editing={renaming}
          disabled={snapshot.role !== "editor"}
          onEditingChange={setRenaming}
          onCommit={(title) => void controller.renameSong(title)}
        />
        <button
          type="button"
          className="daw-btn daw-btn--icon"
          data-tip="Undo (Cmd+Z)"
          aria-label="Undo"
          disabled={!controller.sync.canUndo()}
          onClick={() => void controller.undo()}
        >
          <Icon name="undo" />
        </button>
        <button
          type="button"
          className="daw-btn daw-btn--icon"
          data-tip="Redo (Cmd+Shift+Z)"
          aria-label="Redo"
          disabled={!controller.sync.canRedo()}
          onClick={() => void controller.redo()}
        >
          <Icon name="redo" />
        </button>
      </div>

      <div className="daw-transport__center">
        <div className="daw-group">
          <button
            type="button"
            className="daw-btn daw-btn--icon"
            data-tip="Return to Start (Enter)"
            aria-label="Return to Start"
            onClick={() => controller.returnToStart()}
          >
            <Icon name="start" />
          </button>
          <button
            type="button"
            className="daw-btn daw-btn--icon"
            data-tip="Stop (Space)"
            aria-label="Stop"
            onClick={() => isPlaying && controller.togglePlayStop()}
          >
            <Icon name="stop" />
          </button>
          <button
            type="button"
            className={`daw-btn daw-btn--icon ${isPlaying ? "daw-btn--play-active" : ""}`}
            data-tip="Play (Space)"
            aria-label="Play"
            aria-pressed={isPlaying}
            onClick={() => controller.togglePlayStop()}
          >
            <Icon name="play" />
          </button>
          <button
            type="button"
            className={`daw-btn daw-btn--icon daw-btn--record ${isRecording ? "daw-btn--record-active" : ""}`}
            data-tip={rateMismatch ?? "Record (R)"}
            aria-label="Record"
            aria-pressed={isRecording}
            disabled={!controller.canRecord() || recordingPhase === "finalizing"}
            data-testid="transport-record-btn"
            onClick={() => void controller.toggleRecord()}
          >
            <Icon name="record" />
          </button>
          <button
            type="button"
            className={`daw-btn daw-btn--sm ${
              snapshot.automationWritingKeys.size > 0
                ? "daw-btn--record-active"
                : snapshot.automationArmed
                  ? "daw-btn--tab-active"
                  : ""
            }`}
            data-tip="Write Automation While Recording"
            aria-label="Automation Arm"
            aria-pressed={snapshot.automationArmed}
            disabled={snapshot.role !== "editor"}
            data-testid="transport-automation-arm-btn"
            onClick={() => controller.toggleAutomationArm()}
          >
            Auto
          </button>
        </div>

        <div className="daw-lcd" data-testid="transport-lcd">
          <span ref={lcdTimeRef} className="daw-lcd__time" data-testid="lcd-time">
            001.1.000
          </span>
          <TempoPicker controller={controller} snapshot={snapshot} />
          <TimeSignaturePicker controller={controller} snapshot={snapshot} />
        </div>

        <div className="daw-group">
          <button
            type="button"
            className={`daw-btn daw-btn--sm daw-mono ${snapshot.countInBars > 0 ? "daw-btn--tab-active" : ""}`}
            data-tip="Count-in bars"
            aria-label={`Count-in ${snapshot.countInBars} bars`}
            onClick={() => controller.cycleCountInBars()}
          >
            1234 {snapshot.countInBars}
          </button>
          <button
            type="button"
            className={`daw-btn daw-btn--icon ${snapshot.metronomeEnabled ? "daw-btn--tab-active" : ""}`}
            data-tip="Metronome (K)"
            aria-label="Metronome"
            aria-pressed={snapshot.metronomeEnabled}
            onClick={() => controller.toggleMetronome()}
          >
            <Icon name="metronome" />
          </button>
          <Popover label={<Icon name="chevron" />} tip="Metronome Gain" className="daw-btn daw-btn--chevron">
            <label className="daw-row">
              <input
                type="range"
                min={0}
                max={100}
                aria-label="Metronome Gain"
                value={Math.round(snapshot.metronomeGain * 100)}
                onChange={(e) => controller.setMetronomeGain(Number(e.target.value) / 100)}
              />
              <span className="daw-mono daw-readout-percent">{formatPercent(snapshot.metronomeGain * 100)}</span>
            </label>
          </Popover>
          <button
            type="button"
            className={`daw-btn daw-btn--icon ${snapshot.loopEnabled ? "daw-btn--loop-active" : ""}`}
            data-tip="Loop (L)"
            aria-label="Loop"
            aria-pressed={snapshot.loopEnabled}
            onClick={() => controller.toggleLoop()}
          >
            <Icon name="loop" />
          </button>
          <button
            type="button"
            className={`daw-btn daw-btn--sm ${snapshot.lowLatencyMode ? "daw-btn--monitor-active" : ""}`}
            data-tip="Low-Latency Record Mode"
            aria-label="Low-Latency Record Mode"
            aria-pressed={snapshot.lowLatencyMode}
            onClick={() => controller.toggleLowLatencyMode()}
          >
            LL
          </button>
          {controller.hasArmedAudioTrack() && (
            <button
              type="button"
              className={`daw-btn daw-btn--icon ${controller.isTunerShowing() ? "daw-btn--tab-active" : ""}`}
              data-tip="Tuner"
              aria-label="Tuner"
              aria-pressed={controller.isTunerShowing()}
              onClick={() => controller.toggleTuner()}
            >
              <Icon name="tuner" />
            </button>
          )}
          <KeysControl controller={controller} snapshot={snapshot} />
          <select
            className="daw-select daw-mono daw-snap-select"
            aria-label="Snap grid"
            data-tip="Snap Grid"
            value={snapshot.snapGrid}
            onChange={(e) => controller.setSnapGrid(e.target.value as SnapGrid)}
          >
            {SNAP_OPTIONS.map(([value, label]) => (
              <option key={value} value={value}>
                Snap: {label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="daw-transport__right">
        {snapshot.role === "viewer" && (
          <span className="daw-viewer-pill" data-tip="Read-only">
            View
          </span>
        )}
        <button
          type="button"
          className={`daw-btn daw-btn--icon ${snapshot.showPeerCursors ? "daw-btn--tab-active" : ""}`}
          data-tip={snapshot.showPeerCursors ? "Hide collaborator cursors" : "Show collaborator cursors"}
          aria-label="Show cursors"
          aria-pressed={snapshot.showPeerCursors}
          data-testid="toggle-peer-cursors"
          onClick={() => controller.toggleShowPeerCursors()}
        >
          <svg className="daw-icon" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2.5 1.5v8l2.3-2.2 1.8 3.2 1.3-.7-1.8-3.2h3.2z" />
          </svg>
        </button>
        <Peers controller={controller} snapshot={snapshot} />
        <HealthPill snapshot={snapshot} audioLoadRef={audioLoadRef} />
        <PanelToggles controller={controller} snapshot={snapshot} />
      </div>
    </header>
  );
};

/** The computer keyboard as an instrument. */
const KeysControl: React.FC<{ controller: DawController; snapshot: DawUiSnapshot }> = ({ controller, snapshot }) => {
  const { noteInput } = controller;
  const { keysEnabled, keysOctave, keysVelocity } = snapshot;
  return (
    <>
      <button
        type="button"
        className={`daw-btn daw-btn--sm ${keysEnabled ? "daw-btn--play-active" : ""}`}
        data-tip="Play with computer keys (Shift+K)"
        aria-label="Computer keys"
        aria-pressed={keysEnabled}
        onClick={() => noteInput.toggleKeys()}
      >
        Keys
      </button>
      <Popover label={<Icon name="chevron" />} tip="Keys Settings" className="daw-btn daw-btn--chevron">
        <label className="daw-row">
          <span>Octave (Z X)</span>
          <input
            type="range"
            min={0}
            max={MAX_KEYS_OCTAVE}
            aria-label="Keys octave"
            value={keysOctave}
            onChange={(e) => noteInput.setKeysOctave(Number(e.target.value))}
          />
          <span className="daw-mono daw-readout-percent">C{keysOctave}</span>
        </label>
        <label className="daw-row">
          <span>Velocity (C V)</span>
          <input
            type="range"
            min={1}
            max={127}
            aria-label="Keys velocity"
            value={keysVelocity}
            onChange={(e) => noteInput.setKeysVelocity(Number(e.target.value))}
          />
          <span className="daw-mono daw-readout-percent">{keysVelocity}</span>
        </label>
      </Popover>
    </>
  );
};

const Peers: React.FC<{ controller: DawController; snapshot: DawUiSnapshot }> = ({ controller, snapshot }) => {
  const others = snapshot.peers.filter((p) => p.actor_id !== snapshot.assignedActorId);
  const followers = snapshot.assignedActorId
    ? others.filter((p) => p.presence?.following_actor_id === snapshot.assignedActorId)
    : [];
  if (others.length === 0) return null;
  const hidden = others.slice(MAX_PEER_BADGES);
  return (
    <div className="daw-group" role="group" aria-label="Peers">
      {followers.length > 0 && (
        <span
          className="daw-follower-badge"
          data-testid="follower-count-badge"
          data-tip={`Followed by ${followers.map((p) => p.display_name).join(", ")}`}
          aria-label={`${followers.length} following you`}
        >
          {followers.length} following
        </span>
      )}
      {others.slice(0, MAX_PEER_BADGES).map((peer) => {
        const isFollowing = snapshot.followingActorId === peer.actor_id;
        const color = peerColor(peer);
        return (
          <button
            key={peer.actor_id}
            type="button"
            className={`daw-peer-badge daw-peer-badge--clickable ${peer.actor_kind === "agent" ? "daw-peer-badge--agent" : ""} ${isFollowing ? "daw-peer-badge--following" : ""}`}
            style={
              {
                ...(peer.actor_kind === "agent" ? {} : { borderColor: color }),
                "--peer-color": color,
              } as React.CSSProperties
            }
            data-testid={`peer-avatar-${peer.actor_id}`}
            aria-label={isFollowing ? `Unfollow ${peer.display_name}` : `Follow ${peer.display_name}`}
            aria-pressed={isFollowing}
            data-tip={
              isFollowing
                ? `Following ${peer.display_name} — click to unfollow`
                : `Follow ${peer.display_name} (${peer.role})`
            }
            onClick={() => controller.toggleFollowPeer(peer.actor_id)}
          >
            {peer.actor_kind === "agent" ? "[A]" : peer.display_name.slice(0, 2).toUpperCase()}
          </button>
        );
      })}
      {hidden.length > 0 && (
        <span className="daw-peer-badge" data-tip={hidden.map((p) => p.display_name).join(", ")}>
          +{hidden.length}
        </span>
      )}
    </div>
  );
};

/** Connection, audio load and faults at a glance; details on click (ADR 0007 §2.4.3). */
const HealthPill: React.FC<{ snapshot: DawUiSnapshot; audioLoadRef: React.RefObject<HTMLSpanElement | null> }> = ({
  snapshot,
  audioLoadRef,
}) => {
  const { connectionStatus, diagnostics, xrunCount, nanGuardFaults, song } = snapshot;
  const faults = diagnostics.length + (xrunCount > 0 ? 1 : 0) + (nanGuardFaults > 0 ? 1 : 0);
  return (
    <Popover
      tip="Health"
      className="daw-pill daw-mono"
      testId="diagnostics-pill"
      label={
        <>
          <span className={`daw-dot daw-dot--${connectionStatus}`} />
          <span className="daw-pill__status">{STATUS_LABEL[connectionStatus]}</span>
          <span ref={audioLoadRef} className="daw-pill__load" data-testid="audio-load-readout">
            {snapshot.hasPerfTimer ? "0.0ms" : "N/A"}
          </span>
          {faults > 0 && (
            <span className="daw-diag-badge" data-testid="diagnostics-count">
              !{faults}
            </span>
          )}
        </>
      }
    >
      <div className="daw-health" data-testid="health-details">
        <span>{STATUS_LABEL[connectionStatus]}</span>
        <span />
        <span>Dropouts</span>
        <span className="daw-mono">{xrunCount}</span>
        <span>NaN faults</span>
        <span className="daw-mono">{nanGuardFaults}</span>
        {diagnostics.map((d, i) => (
          <React.Fragment key={`${d.kind}:${d.entityId ?? i}`}>
            <span className="daw-health__diag">{diagnosticLabel(song, d)}</span>
            <span className="daw-ellipsis">{diagnosticSubject(song, d)}</span>
          </React.Fragment>
        ))}
      </div>
    </Popover>
  );
};

const PanelToggles: React.FC<{ controller: DawController; snapshot: DawUiSnapshot }> = ({ controller, snapshot }) => {
  const { dockOpen, dockTab, rightDrawerOpen, rightDrawerTab } = snapshot;
  const button = (label: React.ReactNode, tip: string, open: boolean, onClick: () => void) => (
    <button
      type="button"
      className={`daw-btn daw-btn--sm ${open ? "daw-btn--tab-active" : ""}`}
      data-tip={tip}
      aria-label={tip}
      aria-pressed={open}
      onClick={onClick}
    >
      {label}
    </button>
  );
  return (
    <div className="daw-group">
      {button("Mix", "Mixer (1)", dockOpen && dockTab === "mixer", () => controller.toggleDockTab("mixer"))}
      {button("FX", "FX Device Chain (2)", dockOpen && dockTab === "fx", () => controller.toggleDockTab("fx"))}
      {button("Notes", "Notes (3)", dockOpen && dockTab === "notes", () => controller.toggleDockTab("notes"))}
      {button("Act", "Activity", rightDrawerOpen && rightDrawerTab === "activity", () =>
        controller.toggleRightDrawerTab("activity"),
      )}
      {snapshot.role === "editor" &&
        button(<Icon name="export" />, "Export (Cmd+Shift+E)", rightDrawerOpen && rightDrawerTab === "export", () =>
          controller.toggleRightDrawerTab("export"),
        )}
      {button(<Icon name="gear" />, "Audio Setup", rightDrawerOpen && rightDrawerTab === "audio", () =>
        controller.toggleRightDrawerTab("audio"),
      )}
    </div>
  );
};
