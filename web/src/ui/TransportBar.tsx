import React, { useState } from "react";
import { CANONICAL_SAMPLE_RATE_HZ } from "../contracts";
import type { CountInBars, DawController, DawUiSnapshot, SnapGrid } from "../state/dawStore";
import { DEFAULT_KEYS_OCTAVE, DEFAULT_KEYS_VELOCITY, MAX_KEYS_OCTAVE } from "../state/noteInput";
import type { MenuItem } from "./ContextMenu";
import { Button, IconButton } from "./controls/Button";
import { ButtonGroup } from "./controls/ButtonGroup";
import { MenuButton } from "./controls/MenuButton";
import { PopoverButton } from "./controls/PopoverButton";
import { SegmentedControl, type Segment } from "./controls/SegmentedControl";
import { Select, type SelectOption } from "./controls/Select";
import { Slider } from "./controls/Slider";
import { SplitButton } from "./controls/SplitButton";
import { diagnosticLabel, diagnosticSubject } from "./diagnostics";
import { GrooveAmount } from "./GrooveControls";
import { Renamable } from "./InlineRename";
import { formatPercent } from "./meters";
import { MidiBadge, useMidiMapControl, useMidiTargetMenu } from "./MidiMappable";
import { TempoPicker, TimeSignaturePicker } from "./TempoControls";
import { peerColor } from "./timelineRenderer";
import { TransportIcon } from "./TransportIcons";

const SNAP_OPTIONS: ReadonlyArray<SelectOption<SnapGrid>> = [
  { value: "off", label: "Off" },
  { value: "1bar", label: "1 bar" },
  { value: "1/4", label: "1/4" },
  { value: "1/8", label: "1/8" },
  { value: "1/16", label: "1/16" },
];
const COUNT_IN_SEGMENTS: ReadonlyArray<Segment<CountInBars>> = [
  { value: 0, label: "Off" },
  { value: 1, label: "1 bar" },
  { value: 2, label: "2 bars" },
];
const DEFAULT_METRONOME_PERCENT = 50;
const LOW_LATENCY_LABEL = "Low-Latency Record Mode";
const TARGET_PLAY_STOP = { kind: "transport_play_stop" } as const;
const TARGET_RECORD = { kind: "transport_record" } as const;
const TARGET_LOOP = { kind: "transport_loop" } as const;
const TARGET_AUTO_ARM = { kind: "automation_arm" } as const;
const octaveName = (octave: number) => `C${octave}`;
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
  const playMidi = useMidiMapControl(controller, TARGET_PLAY_STOP);
  const recordMidi = useMidiMapControl(controller, TARGET_RECORD);
  const loopMidi = useMidiMapControl(controller, TARGET_LOOP);
  const autoMidi = useMidiMapControl(controller, TARGET_AUTO_ARM);
  const onPlayMenu = useMidiTargetMenu(controller, TARGET_PLAY_STOP);
  const onRecordMenu = useMidiTargetMenu(controller, TARGET_RECORD);
  const onLoopMenu = useMidiTargetMenu(controller, TARGET_LOOP);
  const onAutoMenu = useMidiTargetMenu(controller, TARGET_AUTO_ARM);

  return (
    <header className="daw-transport" data-testid="transport-bar">
      <div className="daw-transport__left">
        <IconButton
          size="lg"
          quiet
          className="daw-transport__view"
          on={snapshot.browserOpen}
          label="Presets"
          tip="Presets (Cmd+Opt+B)"
          onClick={() => controller.toggleBrowser()}
        >
          <TransportIcon name="sounds" />
        </IconButton>
        <Renamable
          name={song.meta.title}
          ariaLabel="Song title"
          className="daw-title"
          editing={renaming}
          disabled={snapshot.role !== "editor"}
          onEditingChange={setRenaming}
          onCommit={(title) => void controller.renameSong(title)}
        />
        <IconButton
          size="lg"
          quiet
          label="Undo"
          tip="Undo (Cmd+Z)"
          disabled={!controller.sync.canUndo()}
          onClick={() => void controller.undo()}
        >
          <TransportIcon name="undo" />
        </IconButton>
        <IconButton
          size="lg"
          quiet
          label="Redo"
          tip="Redo (Cmd+Shift+Z)"
          disabled={!controller.sync.canRedo()}
          onClick={() => void controller.redo()}
        >
          <TransportIcon name="redo" />
        </IconButton>
      </div>

      <div className="daw-transport__center">
        <ButtonGroup label="Transport" size="lg">
          <IconButton
            size="lg"
            label="Return to Start"
            tip="Return to Start (Enter)"
            onClick={() => controller.returnToStart()}
          >
            <TransportIcon name="start" />
          </IconButton>
          <IconButton
            size="lg"
            label="Stop"
            tip="Stop (Space)"
            onClick={() => isPlaying && controller.togglePlayStop()}
          >
            <TransportIcon name="stop" />
          </IconButton>
          <IconButton
            size="lg"
            className={`daw-transport__play ${playMidi.className}`}
            on={isPlaying}
            label="Play"
            tip="Play (Space)"
            onClick={() => controller.togglePlayStop()}
            onContextMenu={onPlayMenu}
            {...playMidi.captureProps}
          >
            <TransportIcon name="play" />
            <MidiBadge state={playMidi} />
          </IconButton>
          <IconButton
            size="lg"
            tone="record"
            toned
            className={recordMidi.className}
            on={isRecording}
            label="Record"
            tip={rateMismatch ?? "Record (R)"}
            disabled={!recordMidi.mapMode && (!controller.canRecord() || recordingPhase === "finalizing")}
            testId="transport-record-btn"
            onClick={() => void controller.toggleRecord()}
            onContextMenu={onRecordMenu}
            {...recordMidi.captureProps}
          >
            <TransportIcon name="record" />
            <MidiBadge state={recordMidi} />
          </IconButton>
          <Button
            size="lg"
            className={`daw-transport__auto ${autoMidi.className}`}
            tone={snapshot.automationWritingKeys.size > 0 ? "record" : undefined}
            on={snapshot.automationArmed}
            aria-label="Automation Arm"
            tip="Write Automation While Recording"
            disabled={snapshot.role !== "editor"}
            testId="transport-automation-arm-btn"
            onClick={() => controller.toggleAutomationArm()}
            onContextMenu={onAutoMenu}
            {...autoMidi.captureProps}
          >
            Auto
            <MidiBadge state={autoMidi} />
          </Button>
        </ButtonGroup>

        <div className="daw-position" data-testid="transport-lcd">
          <span ref={lcdTimeRef} className="daw-position__time" data-testid="lcd-time">
            1.1.000
          </span>
          <TempoPicker controller={controller} snapshot={snapshot} />
          <TimeSignaturePicker controller={controller} snapshot={snapshot} />
          <GrooveAmount controller={controller} snapshot={snapshot} />
        </div>

        <SplitButton
          size="lg"
          className="ctl-btn--icon"
          on={snapshot.metronomeEnabled}
          aria-label="Metronome"
          tip="Metronome (K)"
          onClick={() => controller.toggleMetronome()}
          menuLabel="Metronome Settings"
          menu={
            <>
              <div className="daw-row daw-transport__setting">
                <span>Volume</span>
                <Slider
                  label="Metronome Gain"
                  value={Math.round(snapshot.metronomeGain * 100)}
                  min={0}
                  max={100}
                  step={1}
                  defaultValue={DEFAULT_METRONOME_PERCENT}
                  formatValue={formatPercent}
                  showValue
                  onChange={(percent) => controller.setMetronomeGain(percent / 100)}
                />
              </div>
              <div className="daw-row daw-transport__setting">
                <span>Count-in</span>
                <SegmentedControl<CountInBars>
                  label="Count-in"
                  segments={COUNT_IN_SEGMENTS}
                  value={snapshot.countInBars}
                  onChange={(bars) => controller.setCountInBars(bars)}
                />
              </div>
            </>
          }
        >
          <TransportIcon name="metronome" />
        </SplitButton>
        <IconButton
          size="lg"
          className={loopMidi.className}
          on={snapshot.loopEnabled}
          label="Loop"
          tip="Loop (L)"
          onClick={() => controller.toggleLoop()}
          onContextMenu={onLoopMenu}
          {...loopMidi.captureProps}
        >
          <TransportIcon name="loop" />
          <MidiBadge state={loopMidi} />
        </IconButton>
        <KeysControl controller={controller} snapshot={snapshot} />
        <Button
          size="lg"
          tone="agent"
          className="daw-transport__midi"
          on={snapshot.midiMapMode}
          disabled={snapshot.role !== "editor"}
          aria-label="MIDI Map Mode"
          tip="MIDI Map Mode (Cmd+M)"
          testId="transport-midi-map-btn"
          onClick={() => controller.toggleMidiMapMode()}
        >
          MIDI
        </Button>
        <IconButton
          size="lg"
          on={snapshot.drawMode}
          disabled={snapshot.role !== "editor"}
          label="Draw mode"
          tip="Draw Mode (B)"
          testId="transport-draw-mode-btn"
          onClick={() => controller.toggleDrawMode()}
        >
          <TransportIcon name="pencil" />
        </IconButton>
        <Select<SnapGrid>
          size="lg"
          label="Snap grid"
          tip="Snap Grid"
          icon={<TransportIcon name="grid" />}
          options={SNAP_OPTIONS}
          value={snapshot.snapGrid}
          onChange={(grid) => controller.setSnapGrid(grid)}
        />
      </div>

      <div className="daw-transport__right">
        {snapshot.role === "viewer" && (
          <span className="daw-viewer-pill" data-tip="Read-only">
            View
          </span>
        )}
        {snapshot.lowLatencyMode && (
          <Button
            size="lg"
            on
            tone="monitor"
            className="daw-transport__ll"
            aria-label={LOW_LATENCY_LABEL}
            tip="Low-Latency Record Mode is on. Click to turn it off."
            onClick={() => controller.toggleLowLatencyMode()}
          >
            LL
          </Button>
        )}
        {controller.hasArmedAudioTrack() && (
          <IconButton size="lg" on={controller.isTunerShowing()} label="Tuner" onClick={() => controller.toggleTuner()}>
            <TransportIcon name="tuner" />
          </IconButton>
        )}
        <Peers controller={controller} snapshot={snapshot} />
        <HealthPill snapshot={snapshot} audioLoadRef={audioLoadRef} />
        <span className="daw-transport__line" />
        <PanelToggles controller={controller} snapshot={snapshot} />
      </div>
    </header>
  );
};

/** The laptop's keyboard as an instrument: on shows the octave that the keys play. */
const KeysControl: React.FC<{ controller: DawController; snapshot: DawUiSnapshot }> = ({ controller, snapshot }) => {
  const { noteInput } = controller;
  const { keysEnabled, keysOctave, keysVelocity } = snapshot;
  return (
    <SplitButton
      size="lg"
      className="daw-transport__keys"
      on={keysEnabled}
      aria-label="Computer keys"
      tip="Play with laptop keys (Shift+K)"
      onClick={() => noteInput.toggleKeys()}
      menuLabel="Keys Settings"
      menu={
        <>
          <div className="daw-row daw-transport__setting">
            <span>
              Octave <kbd>Z X</kbd>
            </span>
            <Slider
              label="Keys octave"
              value={keysOctave}
              min={0}
              max={MAX_KEYS_OCTAVE}
              step={1}
              defaultValue={DEFAULT_KEYS_OCTAVE}
              formatValue={octaveName}
              showValue
              onChange={(octave) => noteInput.setKeysOctave(octave)}
            />
          </div>
          <div className="daw-row daw-transport__setting">
            <span>
              Velocity <kbd>C V</kbd>
            </span>
            <Slider
              label="Keys velocity"
              value={keysVelocity}
              min={1}
              max={127}
              step={1}
              defaultValue={DEFAULT_KEYS_VELOCITY}
              showValue
              onChange={(velocity) => noteInput.setKeysVelocity(velocity)}
            />
          </div>
        </>
      }
    >
      <TransportIcon name="keys" />
      <span className="daw-transport__keys-label">{keysEnabled ? octaveName(keysOctave) : "Keys"}</span>
    </SplitButton>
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
    <div className="daw-peers" role="group" aria-label="Peers">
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
        return (
          <button
            key={peer.actor_id}
            type="button"
            className={`daw-avatar ${isFollowing ? "daw-avatar--following" : ""}`}
            style={{ "--peer-color": peerColor(peer) } as React.CSSProperties}
            data-testid={`peer-avatar-${peer.actor_id}`}
            aria-label={isFollowing ? `Unfollow ${peer.display_name}` : `Follow ${peer.display_name}`}
            aria-pressed={isFollowing}
            data-tip={
              isFollowing
                ? `Following ${peer.display_name} — click to unfollow`
                : `Follow ${peer.display_name} (${peer.actor_kind === "agent" ? "agent, " : ""}${peer.role})`
            }
            onClick={() => controller.toggleFollowPeer(peer.actor_id)}
          >
            {[...peer.display_name][0]?.toUpperCase()}
          </button>
        );
      })}
      {hidden.length > 0 && (
        <span className="daw-avatar daw-avatar--more" data-tip={hidden.map((p) => p.display_name).join(", ")}>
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
    <PopoverButton
      size="lg"
      quiet
      align="end"
      label="Health"
      className="daw-status"
      testId="diagnostics-pill"
      display={
        <>
          <span className={`daw-dot daw-dot--${connectionStatus}`} />
          {/* All is well needs no word: only the other states are written out. */}
          <span className={connectionStatus === "synced" ? "daw-status__hidden" : undefined}>
            {STATUS_LABEL[connectionStatus]}
          </span>
          <span ref={audioLoadRef} className="daw-status__load" data-testid="audio-load-readout">
            {snapshot.hasPerfTimer ? "0.0 ms" : "N/A"}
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
    </PopoverButton>
  );
};

/** What is on screen, and the menu for what is seldom changed. */
const PanelToggles: React.FC<{ controller: DawController; snapshot: DawUiSnapshot }> = ({ controller, snapshot }) => {
  const { dockOpen, dockTab, rightDrawerOpen, rightDrawerTab } = snapshot;
  const isEditor = snapshot.role === "editor";
  const showsAudio = rightDrawerOpen && rightDrawerTab === "audio";
  const items = (): MenuItem[] => [
    {
      label: LOW_LATENCY_LABEL,
      checked: snapshot.lowLatencyMode,
      onSelect: () => controller.toggleLowLatencyMode(),
    },
    { label: "Show Cursors", checked: snapshot.showPeerCursors, onSelect: () => controller.toggleShowPeerCursors() },
    { kind: "separator" },
    { label: "Audio Setup", checked: showsAudio, onSelect: () => controller.toggleRightDrawerTab("audio") },
  ];
  return (
    <>
      <IconButton
        size="lg"
        quiet
        className="daw-transport__view"
        on={dockOpen}
        label="Bottom panel"
        tip="Mixer, Effects and Clip/Notes (1, 2, 3)"
        testId="toggle-bottom-panel"
        onClick={() => controller.toggleDockTab(dockTab)}
      >
        <TransportIcon name="bottomPanel" />
      </IconButton>
      <IconButton
        size="lg"
        quiet
        className="daw-transport__view"
        on={rightDrawerOpen}
        label="Right panel"
        tip={isEditor ? "Activity, Export and Audio" : "Activity and Audio"}
        testId="toggle-right-panel"
        // A viewer has no Export tab to come back to.
        onClick={() => controller.toggleRightDrawerTab(rightDrawerTab === "export" && !isEditor ? "activity" : rightDrawerTab)}
      >
        <TransportIcon name="rightPanel" />
      </IconButton>
      {isEditor && (
        <IconButton
          size="lg"
          quiet
          className="daw-transport__view"
          on={rightDrawerOpen && rightDrawerTab === "export"}
          label="Export (Cmd+Shift+E)"
          onClick={() => controller.toggleRightDrawerTab("export")}
        >
          <TransportIcon name="export" />
        </IconButton>
      )}
      <MenuButton size="lg" quiet className="ctl-btn--icon" aria-label="More" tip="More" items={items}>
        <TransportIcon name="more" />
      </MenuButton>
    </>
  );
};
