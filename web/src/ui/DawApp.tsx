import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { DawController } from "../state/dawStore";
import { canDropToSpawnTrack, endDrag, readDragPayload } from "../state/dragSession";
import type { SessionConfig } from "../state/session";
import { BottomDock } from "./BottomDock";
import { ContextMenuProvider, keepsNativeMenu } from "./ContextMenu";
import { TooltipLayer } from "./controls";
import { Button } from "./controls/Button";
import { LeftPane } from "./LeftPane";
import { MeterRegistry } from "./meterRegistry";
import { MidiMapInspector } from "./MidiMapInspector";
import { MidiMapProvider } from "./MidiMappable";
import { RightDrawer } from "./RightDrawer";
import { dispatchDawShortcut, isTextInputTarget, type ShortcutHandlers } from "./shortcuts";
import { createTimelineLink } from "./timelineLink";
import { peerColor } from "./timelineRenderer";
import { TimelineCanvas } from "./TimelineCanvas";
import { TrackHeaders } from "./TrackHeaders";
import { TransportBar, rateMismatchText } from "./TransportBar";
import "./tokens.css";
import "./styles.css";
import "./controls/controls.css";
import "./transportBar.css";
import "./trackHeaders.css";
import "./midiMap.css";

export interface DawAppProps {
  controller: DawController;
  session: SessionConfig;
}

export const DawApp: React.FC<DawAppProps> = ({ controller, session }) => {
  const snapshot = useSyncExternalStore(
    (cb) => controller.subscribe(cb),
    () => controller.getSnapshot(),
  );
  const [meterRegistry] = useState(() => new MeterRegistry());
  const [timeline] = useState(createTimelineLink);
  const trackHeadersScrollRef = useRef<HTMLDivElement | null>(null);
  const lcdTimeRef = useRef<HTMLSpanElement | null>(null);
  const audioLoadRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    void controller.boot(session);
    return () => controller.dispose();
  }, [controller, session]);

  useEffect(() => {
    const onSelectedTrack = (action: (trackId: string) => Promise<unknown>) => () => {
      const { selectedTrackId } = controller.getSnapshot();
      if (selectedTrackId) void action(selectedTrackId);
    };
    const handlers: ShortcutHandlers = {
      togglePlayStop: () => controller.togglePlayStop(),
      toggleRecord: () => void controller.toggleRecord(),
      toggleRecordArm: onSelectedTrack((id) => controller.toggleArmTrack(id)),
      returnToStart: () => controller.returnToStart(),
      toggleLoop: () => controller.toggleLoop(),
      toggleMetronome: () => controller.toggleMetronome(),
      toggleMute: onSelectedTrack((id) => controller.toggleTrackMute(id)),
      toggleSolo: onSelectedTrack((id) => controller.toggleTrackSolo(id)),
      addMarker: () => void controller.addMarkerAtPlayhead(),
      toggleAutomation: () => controller.toggleAllAutomationLanes(),
      undo: () => void controller.undo(),
      redo: () => void controller.redo(),
      copySelection: () => void controller.copySelection(),
      cutSelection: () => void controller.cutSelection(),
      pasteAtPlayhead: () => void controller.pasteAtPlayhead(),
      toggleExport: () => controller.toggleRightDrawerTab("export"),
      splitClip: () => void controller.splitSelectedClipAtPlayhead(),
      cycleTake: () => void controller.cycleTake(),
      toggleTakeLanes: onSelectedTrack(async (id) => controller.toggleTakeLanes(id)),
      deleteSelection: () => {
        const snap = controller.getSnapshot();
        if (snap.selectedAutomationIds.size > 0) void controller.deleteAutomationPoints();
        else if (snap.selectedNoteIds.size > 0) void controller.noteEditor.delete();
        else void controller.deleteSelectedClips();
      },
      quantize: () => controller.quantize(),
      transpose: (semitones) => void controller.noteEditor.transpose(semitones),
      nudge: (direction) => void controller.noteEditor.nudge(direction),
      selectAllNotes: () => controller.noteEditor.selectAll(),
      toggleKeys: () => controller.noteInput.toggleKeys(),
      toggleDrawMode: () => controller.drawModeKeyDown(),
      toggleMidiMapMode: () => controller.toggleMidiMapMode(),
      zoomIn: () => controller.zoomIn(),
      zoomOut: () => controller.zoomOut(),
      toggleBrowser: () => controller.toggleBrowser(),
      toggleDockTab: (tab) => controller.toggleDockTab(tab),
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.defaultPrevented && !isTextInputTarget(e.target)) {
        const snap = controller.getSnapshot();
        if (e.key === "Escape") {
          if (snap.midiLearnTarget !== null) {
            e.preventDefault();
            controller.cancelMidiLearn();
            return;
          }
          if (snap.midiMapMode) {
            e.preventDefault();
            controller.setMidiMapMode(false);
            return;
          }
          if (snap.followingActorId !== null) {
            e.preventDefault();
            controller.unfollowPeer();
            return;
          }
        }
        if (
          (e.key === "Backspace" || e.key === "Delete") &&
          !e.metaKey &&
          !e.ctrlKey &&
          !e.altKey &&
          !e.shiftKey &&
          snap.midiMapMode &&
          snap.midiSelectedTargetKey !== null &&
          controller.deleteSelectedMidiMapping()
        ) {
          e.preventDefault();
          return;
        }
      }
      if (!isTextInputTarget(e.target) && controller.noteInput.keyDown(e)) {
        e.preventDefault();
        return;
      }
      const {
        role,
        sampleRateHz,
        selectedTrackId,
        song,
        selectedClipIds,
        selectedNoteIds,
        selectedAutomationIds,
        dockOpen,
        dockTab,
      } = controller.getSnapshot();
      const selectedTrackKind = (selectedTrackId && song.tracks[selectedTrackId]?.kind) || null;
      dispatchDawShortcut(
        e,
        {
          role,
          sampleRateHz,
          selectedTrackKind,
          hasSelectedClip: selectedClipIds.size > 0,
          hasSelectedNotes: selectedNoteIds.size > 0,
          hasSelectedAutomation: selectedAutomationIds.size > 0,
          notesOpen: dockOpen && dockTab === "notes" && selectedTrackKind === "midi",
        },
        handlers,
      );
    };
    const onKeyUp = (e: KeyboardEvent) => {
      // macOS sends no keyup for a letter released while Cmd is down, so Cmd ends a hold as well.
      if (e.key.toLowerCase() === "b" || e.code === "KeyB" || e.key === "Meta") controller.drawModeKeyUp();
      controller.noteInput.keyUp(e);
    };
    // Key releases go to whichever window has the focus.
    const onBlur = () => {
      controller.drawModeKeyBlur();
      controller.noteInput.releaseAll();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [controller]);

  if (snapshot.isolationBlocked) {
    return (
      <div className="daw-blocking-overlay" role="alert" data-testid="isolation-blocking-banner">
        Cross-origin isolation required — reload
      </div>
    );
  }

  const common = { controller, snapshot, meterRegistry };
  const followedLeader = snapshot.followingActorId
    ? snapshot.peers.find((p) => p.actor_id === snapshot.followingActorId) ?? null
    : null;
  return (
    <div
      className={`daw-shell ${followedLeader ? "daw-following-frame" : ""}`}
      style={followedLeader ? ({ "--follow-color": peerColor(followedLeader) } as React.CSSProperties) : undefined}
      data-testid="daw-shell"
      // A clicked button must not keep the focus, or Space would press it again instead of playing.
      onMouseDown={(e) => {
        if (!(e.target as Element).closest("button")) return;
        e.preventDefault();
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      }}
      onContextMenu={(e) => {
        if (!keepsNativeMenu(e.target)) e.preventDefault();
      }}
      onChange={(e) => {
        if (e.target instanceof HTMLSelectElement && !e.target.matches(":focus-visible")) e.target.blur();
      }}
    >
      <ContextMenuProvider>
        <MidiMapProvider snapshot={snapshot}>
          <TransportBar controller={controller} snapshot={snapshot} lcdTimeRef={lcdTimeRef} audioLoadRef={audioLoadRef} />
          <div className="daw-body">
            <LeftPane controller={controller} snapshot={snapshot} />
            <div className="daw-body__main">
              <main className="daw-workspace">
                <TrackHeaders {...common} scrollContainerRef={trackHeadersScrollRef} />
                <div
                  className="daw-timeline-area"
                  onDragOver={(e) => {
                    const payload = readDragPayload(e.dataTransfer);
                    if (!canDropToSpawnTrack(snapshot.song, payload, snapshot.role)) return;
                    e.preventDefault();
                    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
                  }}
                  onDrop={(e) => {
                    const payload = readDragPayload(e.dataTransfer);
                    if (
                      !payload ||
                      payload.kind !== "browser_item" ||
                      !canDropToSpawnTrack(snapshot.song, payload, snapshot.role)
                    ) {
                      return;
                    }
                    e.preventDefault();
                    endDrag();
                    void controller.createMidiTrackWithPlugin(
                      payload.pluginUri,
                      payload.presetParams,
                      payload.presetName,
                    );
                  }}
                >
                  <TimelineCanvas
                    {...common}
                    trackHeadersScrollRef={trackHeadersScrollRef}
                    lcdTimeRef={lcdTimeRef}
                    audioLoadRef={audioLoadRef}
                    timeline={timeline}
                  />
                  <Banners controller={controller} />
                </div>
                <MidiMapInspector controller={controller} snapshot={snapshot} />
                <RightDrawer {...common} />
              </main>
              <BottomDock {...common} timeline={timeline} />
            </div>
          </div>
        </MidiMapProvider>
      </ContextMenuProvider>
      <TooltipLayer />
    </div>
  );
};

/** Faults and safety warnings, floating so that they never move the layout. */
const Banners: React.FC<{ controller: DawController }> = ({ controller }) => {
  const { inputMonitorEnabled, lastTakeOverrun, notice, sampleRateHz, followingActorId, peers } =
    controller.getSnapshot();
  const mismatch = rateMismatchText(sampleRateHz);
  const followedLeader = followingActorId ? peers.find((p) => p.actor_id === followingActorId) ?? null : null;
  return (
    <div className="daw-banners" role="status">
      {followedLeader && (
        <div
          className="daw-follow-banner"
          style={{ "--follow-color": peerColor(followedLeader) } as React.CSSProperties}
          data-testid="follow-banner"
        >
          <span className="daw-follow-banner__dot" aria-hidden="true" />
          <span>Following {followedLeader.display_name}</span>
          <Button
            size="sm"
            testId="unfollow-btn"
            onClick={() => controller.unfollowPeer()}
          >
            Unfollow (Esc)
          </Button>
        </div>
      )}
      {mismatch && (
        <span className="daw-banner daw-banner--caution" data-testid="rate-mismatch-banner">
          {mismatch}
        </span>
      )}
      {inputMonitorEnabled && (
        <span className="daw-banner daw-banner--warn" data-testid="monitor-feedback-warning">
          Use headphones to avoid feedback
        </span>
      )}
      {lastTakeOverrun && (
        <button
          type="button"
          className="daw-banner daw-banner--error"
          data-testid="overrun-warning-badge"
          onClick={() => controller.dismissOverrun()}
        >
          Capture overrun — samples dropped
        </button>
      )}
      {notice && (
        <button
          type="button"
          className={`daw-banner ${notice.level === "error" ? "daw-banner--error" : ""}`}
          data-testid="notice"
          onClick={() => controller.dismissNotice()}
        >
          {notice.text}
        </button>
      )}
    </div>
  );
};
