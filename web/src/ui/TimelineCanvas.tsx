/**
 * The timeline canvas, its pointer interactions, and the app's only `requestAnimationFrame`
 * loop, which also drives the LCD, the audio-load readout and every meter (ADR 0007 §2.1).
 */

import React, { useEffect, useRef, useState } from "react";
import {
  MAX_SONG_SAMPLES,
  MAX_SONG_TICKS,
  createTelemetryView,
  type ActorId,
  type AssetHash,
  type EntityId,
  type MarkerDto,
  type TimelinePosDto,
} from "../contracts";
import { clampAutomationTick, sanitizeAutomationValue, type AutomationLaneMeta } from "../state/automation";
import type { ClipMove, DawController, DawUiSnapshot } from "../state/dawStore";
import { MIN_SWIPE_SAMPLES } from "../state/comp";
import { movesWith, type TakePiece } from "../state/takes";
import { orderedTracks } from "../state/tracks";
import {
  hitTestAutomation,
  laneVerticalSpan,
  laneYToValue,
  valueToLaneY,
  visibleAutomationLanes,
  type AutomationDraft,
  type AutomationHit,
  type AutomationLaneLayout,
  type AutomationPointDraft,
} from "./automationLane";
import { useContextMenu } from "./ContextMenu";
import { saveMidiFile } from "../audio/export/clipExport";
import { IMPORT_ACCEPT } from "../state/midiFiles";
import { RenameInput } from "./InlineRename";
import { LiveWaveform } from "./liveWaveform";
import { addTrackItems, automationLaneMenuItems, automationMenuItems, clipMenuItems, markerMenuItems, rulerMenuItems, tempoMenuItems } from "./menus";
import type { MarkerBox } from "./markerLane";
import type { MeterRegistry } from "./meterRegistry";
import { takesInRow, type TakeRow } from "./rowLayout";
import { formatAudioLoad, formatPosition } from "./meters";
import { clampTempoTick, tempoChangeAt, tempoMapOf } from "../state/tempoChanges";
import {
  PENCIL_CURSOR,
  buildFreehandAutomationStroke,
  buildSteppedAutomationStroke,
  insertFreehandSample,
  type FreehandSample,
} from "./drawMode";
import { isMacContextClick, isSnapBypassed, resolveDragTick } from "./snapBypass";
import { stepDragNorm } from "./tapers";
import { draggedBpmMilli } from "./tempoLane";
import { applyFollowScrollX, wheelTimeline, type TimelineLink } from "./timelineLink";
import { drawTimeline, type SmoothedCursor } from "./timelineRenderer";
import {
  CLIP_GAIN_TAPER,
  EMPTY_DRAFT,
  createView,
  hitTest,
  layoutClips,
  maxAudioTrimLength,
  sampleToX,
  trackAtY,
  xToSample,
  xToTick,
  type ClipBox,
  type TimelineDraft,
  type TimelineHit,
  type TimelineView,
} from "./timelineView";

const DRAG_THRESHOLD_PX = 3;
const VALUE_INPUT_WIDTH_PX = 72;

export interface TimelineCanvasProps {
  controller: DawController;
  snapshot: DawUiSnapshot;
  meterRegistry: MeterRegistry;
  trackHeadersScrollRef: React.RefObject<HTMLDivElement | null>;
  lcdTimeRef: React.RefObject<HTMLSpanElement | null>;
  audioLoadRef: React.RefObject<HTMLSpanElement | null>;
  timeline: TimelineLink;
}

type CanvasHit = Exclude<TimelineHit, { kind: "automation-lane" }> | AutomationHit;

interface TimelineDragMods {
  shiftKey: boolean;
  bypassSnap: boolean;
}

interface Drag {
  pointerId: number;
  startX: number;
  startY: number;
  moved: boolean;
  /** Previews the drag; runs only once the pointer has moved past the threshold. */
  move(x: number, y: number, mods: TimelineDragMods): void;
  /** Commits it. `moved` is false for a plain click. */
  end(moved: boolean): void;
}

export const TimelineCanvas: React.FC<TimelineCanvasProps> = ({
  controller,
  snapshot,
  meterRegistry,
  trackHeadersScrollRef,
  lcdTimeRef,
  audioLoadRef,
  timeline,
}) => {
  const openMenu = useContextMenu();
  const [renaming, setRenaming] = useState<{ clipId: EntityId; style: React.CSSProperties } | null>(null);
  const [renamingMarker, setRenamingMarker] = useState<{ markerId: EntityId; style: React.CSSProperties } | null>(null);
  /** Points of one lane that get a typed value. */
  const [valueEdit, setValueEdit] = useState<{
    meta: AutomationLaneMeta;
    ids: readonly EntityId[];
    value: number;
    style: React.CSSProperties;
  } | null>(null);
  const importAtRef = useRef<{ trackId: EntityId | null; sample: number } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  const peaksRef = useRef(new Map<AssetHash, Int16Array>());
  const liveRef = useRef(new LiveWaveform());
  const dragRef = useRef<Drag | null>(null);
  const draftRef = useRef<TimelineDraft>(EMPTY_DRAFT);
  const hoveredClipIdRef = useRef<EntityId | null>(null);
  const hoveredMarkerIdRef = useRef<EntityId | null>(null);
  const hoveredTempoTickRef = useRef<number | null>(null);
  const hoveredAutoPointIdRef = useRef<EntityId | null>(null);
  const lastPointerRef = useRef<[number, number] | null>(null);
  const peerCursorStatesRef = useRef(new Map<ActorId, SmoothedCursor>());
  const lastReportedScrollXRef = useRef<number | null>(null);
  const lastReportedZoomRef = useRef<number | null>(null);

  const currentView = (): TimelineView => {
    const canvas = canvasRef.current;
    return createView(
      { widthPx: canvas?.clientWidth || 800, heightPx: canvas?.clientHeight || 400 },
      { x: timeline.scrollX, y: trackHeadersScrollRef.current?.scrollTop ?? 0 },
      snapshotRef.current,
      controller.crdt,
    );
  };

  // Before boot the engine does not know the assets. A failed fetch is tried again when an
  // asset arrives, which is when hydration changes.
  useEffect(() => {
    if (!snapshot.booted) return;
    let cancelled = false;
    for (const { peaks_hash } of Object.values(snapshot.song.audio_assets)) {
      if (peaksRef.current.has(peaks_hash)) continue;
      controller.audio.getAssetPeaks(peaks_hash).then(
        (peaks) => {
          if (!cancelled && peaks) peaksRef.current.set(peaks_hash, peaks);
        },
        () => undefined,
      );
    }
    return () => {
      cancelled = true;
    };
  }, [controller, snapshot.booted, snapshot.song.audio_assets, snapshot.unhydratedAssets]);

  useEffect(() => controller.subscribeLivePeaks((pkt) => liveRef.current.append(pkt)), [controller]);

  // The take stays on screen until its clip replaces it.
  useEffect(() => {
    if (!snapshot.liveTakeTrackId) liveRef.current.clear();
  }, [snapshot.liveTakeTrackId]);

  useEffect(
    () =>
      controller.subscribeFollowViewport((req) => {
        const view = currentView();
        const absX = sampleToX({ ...view, scrollX: 0 }, req.sample);
        applyFollowScrollX(timeline, absX, view.widthPx, req.mode);
        lastReportedScrollXRef.current = timeline.scrollX;
      }),
    [controller, timeline],
  );

  useEffect(() => {
    const telemetry = createTelemetryView();
    let rafId = 0;
    let lastFrameMs = performance.now();
    let lastSample = 0;
    let lastZoom = snapshotRef.current.zoomPxPerBeat;

    const frame = (nowMs: number) => {
      rafId = requestAnimationFrame(frame);
      const dtSec = Math.max(0, (nowMs - lastFrameMs) / 1000);
      lastFrameMs = nowMs;
      controller.audio.readTelemetry(telemetry);
      controller.onTelemetrySample(telemetry);
      controller.tickAutomationReadback(telemetry.transportSample);
      const snap = snapshotRef.current;

      if (lcdTimeRef.current) {
        const tick = controller.crdt.sampleToTick(telemetry.transportSample);
        // Count in to the punch-in point, wherever in the song that is.
        const origin = telemetry.captureState === 1 ? controller.crdt.sampleToTick(snap.punchInSample) : 0;
        const { time_sig_num, time_sig_den } = snap.song.meta;
        lcdTimeRef.current.textContent = formatPosition(tick - origin, time_sig_num, time_sig_den);
      }
      if (audioLoadRef.current) {
        audioLoadRef.current.textContent = formatAudioLoad(snap.hasPerfTimer ? telemetry.quantumUsMax : -1);
      }
      meterRegistry.tickAndRender(telemetry, snap.trackSlotById, dtSec);

      const canvas = canvasRef.current;
      const ctx = canvas?.getContext("2d");
      if (!canvas || !ctx) return;

      let view = currentView();
      if (snap.zoomPxPerBeat !== lastZoom) {
        // Keep whatever is under the cursor, else the playhead, where it is.
        const scale = snap.zoomPxPerBeat / lastZoom;
        const oldView = { ...view, pxPerTick: view.pxPerTick / scale };
        const playheadX = sampleToX(oldView, telemetry.transportSample);
        const playheadVisible = playheadX >= 0 && playheadX <= view.widthPx;
        const anchorX = timeline.zoomAnchorX ?? (playheadVisible ? playheadX : view.widthPx / 2);
        timeline.scrollX = Math.max(0, (timeline.scrollX + anchorX) * scale - anchorX);
        lastZoom = snap.zoomPxPerBeat;
        timeline.zoomAnchorX = null;
        view = currentView();
      }
      // Turn the page when the playhead leaves the view, not when the user scrolls away from it.
      const wasX = sampleToX(view, lastSample);
      const isX = sampleToX(view, Math.max(0, telemetry.transportSample));
      lastSample = Math.max(0, telemetry.transportSample);
      if (!dragRef.current && wasX >= 0 && wasX <= view.widthPx && (isX < 0 || isX > view.widthPx)) {
        timeline.scrollX += isX;
        view = currentView();
      }

      if (
        lastReportedScrollXRef.current !== timeline.scrollX ||
        lastReportedZoomRef.current !== snap.zoomPxPerBeat
      ) {
        lastReportedScrollXRef.current = timeline.scrollX;
        lastReportedZoomRef.current = snap.zoomPxPerBeat;
        controller.setLocalViewport(xToSample(view, 0), view.pxPerTick);
      }

      const dpr = Math.max(1, globalThis.devicePixelRatio || 1);
      const pxW = Math.round(view.widthPx * dpr);
      const pxH = Math.round(view.heightPx * dpr);
      if (canvas.width !== pxW || canvas.height !== pxH) {
        canvas.width = pxW;
        canvas.height = pxH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawTimeline(ctx, {
        snap,
        view,
        draft: draftRef.current,
        telemetry,
        peaksByHash: peaksRef.current,
        live: liveRef.current,
        liveNotes: controller.noteInput.liveNotes(),
        peerPresence: controller.getPeerPresence(),
        hoveredClipId: hoveredClipIdRef.current,
        hoveredMarkerId: hoveredMarkerIdRef.current,
        hoveredTempoTick: hoveredTempoTickRef.current,
        hoveredAutomationPointId: hoveredAutoPointIdRef.current,
        automationIndex: controller.getAutomationIndex(),
        automationRides: controller.getAutomationRides(),
        nowMs: performance.now(),
        dtSec,
        cursorStates: peerCursorStatesRef.current,
      });
      for (const listener of timeline.frameListeners) listener(telemetry);
    };
    rafId = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(rafId);
  }, [controller, meterRegistry, trackHeadersScrollRef, lcdTimeRef, audioLoadRef, timeline]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const pt = lastPointerRef.current;
    if (!canvas || !pt || dragRef.current) return;
    const [x, y] = pt;
    const editor = snapshot.role === "editor";
    canvas.style.cursor = cursorFor(hitAt(currentView(), x, y), editor, snapshot.drawMode && editor);
  }, [snapshot.drawMode, snapshot.role]);

  // React's wheel listeners are passive, and this one must stop the browser's own zoom.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      setRenaming(null);
      setRenamingMarker(null);
      const dy = wheelTimeline(e, timeline, controller, e.clientX - canvas.getBoundingClientRect().left);
      if (trackHeadersScrollRef.current) trackHeadersScrollRef.current.scrollTop += dy;
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [controller, trackHeadersScrollRef, timeline]);

  const hitAt = (view: TimelineView, x: number, y: number): CanvasHit => {
    const { song, loopStartSample, loopEndSample } = snapshotRef.current;
    const hit = hitTest(view, song, { startSample: loopStartSample, endSample: loopEndSample }, x, y);
    return hit.kind === "automation-lane" ? hitTestAutomation(view, hit.row, controller.getAutomationIndex(), x, y) : hit;
  };

  const setDraft = (partial: Partial<TimelineDraft>) => {
    draftRef.current = { ...EMPTY_DRAFT, ...partial };
  };

  const sampleAt = (x: number, bypassSnap = false): number => {
    const tick = Math.min(
      MAX_SONG_TICKS,
      Math.max(0, resolveDragTick(controller, xToTick(currentView(), x), bypassSnap)),
    );
    return Math.min(MAX_SONG_SAMPLES, Math.max(0, controller.crdt.tickToSample(tick)));
  };

  const beginLoopDrag = (part: "start" | "end" | "body" | "none", startX: number, bypassAtDown: boolean) => {
    const { loopStartSample, loopEndSample } = snapshotRef.current;
    const { crdt } = controller;
    const startTick = crdt.sampleToTick(loopStartSample);
    const lengthTicks = crdt.sampleToTick(loopEndSample) - startTick;
    const grabTick = xToTick(currentView(), startX);
    const pressedSample = sampleAt(startX, bypassAtDown);
    let range = { startSample: loopStartSample, endSample: loopEndSample };
    const move = (x: number, _y: number, mods: TimelineDragMods) => {
      if (part === "body") {
        const tick = Math.min(
          MAX_SONG_TICKS,
          Math.max(0, resolveDragTick(controller, startTick + xToTick(currentView(), x) - grabTick, mods.bypassSnap)),
        );
        range = {
          startSample: Math.min(MAX_SONG_SAMPLES, crdt.tickToSample(tick)),
          endSample: Math.min(MAX_SONG_SAMPLES, crdt.tickToSample(Math.min(MAX_SONG_TICKS, tick + lengthTicks))),
        };
      } else {
        // Dragging one edge past the other swaps them.
        const fixed = part === "start" ? loopEndSample : part === "end" ? loopStartSample : pressedSample;
        const dragged = sampleAt(x, mods.bypassSnap);
        range = { startSample: Math.min(fixed, dragged), endSample: Math.max(fixed, dragged) };
      }
      setDraft({ loop: range });
    };
    const end = (moved: boolean) => {
      if (!moved) controller.toggleLoop();
      else if (range.endSample > range.startSample) {
        // Drawing a new range is asking for a loop; adjusting one is not.
        const enabled = part === "none" || snapshotRef.current.loopEnabled;
        controller.setLoopRange(range.startSample, range.endSample, enabled);
      }
    };
    return { move, end };
  };

  /** Click jumps to the marker; dragging moves it (editor only). */
  const beginMarkerDrag = (marker: MarkerDto | null, startX: number, bypassAtDown: boolean) => {
    if (!marker) {
      controller.seekToSample(sampleAt(startX, bypassAtDown));
      return {
        move: (px: number, _py: number, mods: TimelineDragMods) => controller.seekToSample(sampleAt(px, mods.bypassSnap)),
        end: () => undefined,
      };
    }
    const snap = snapshotRef.current;
    const grabTick = xToTick(currentView(), startX);
    let nextTick = marker.tick;
    const move = (x: number, _y: number, mods: TimelineDragMods) => {
      if (snap.role !== "editor") return;
      const raw = Math.min(MAX_SONG_TICKS, Math.max(0, marker.tick + (xToTick(currentView(), x) - grabTick)));
      nextTick = Math.min(MAX_SONG_TICKS, Math.max(0, resolveDragTick(controller, raw, mods.bypassSnap)));
      setDraft({ marker: { markerId: marker.id, tick: nextTick } });
    };
    const end = (moved: boolean) => {
      if (!moved) {
        controller.jumpToMarker(marker.id);
      } else if (snap.role === "editor" && nextTick !== marker.tick) {
        void controller.moveMarker(marker.id, nextTick);
      }
    };
    return { move, end };
  };

  /** Drags the change under the pointer, or a new one where there is none. */
  const beginTempoDrag = (hitTick: number | null, startX: number, startY: number, bypassAtDown: boolean) => {
    const snap = snapshotRef.current;
    if (snap.role !== "editor" || snap.recordingPhase !== "idle") return { move: () => {}, end: () => {} };
    let tick = hitTick ?? clampTempoTick(resolveDragTick(controller, xToTick(currentView(), startX), bypassAtDown));
    let from = tempoChangeAt(snap.song, tick);
    // In the middle of a ramp the drag starts from the tempo there.
    const start = from.tick === tick ? from.bpmMilli : tempoMapOf(snap.song).getBpmMilliAtTick(tick);
    let bpmMilli = start;
    setDraft({ tempo: { tick, bpmMilli, curve: from.curve } });
    const move = (x: number, y: number, mods: TimelineDragMods) => {
      if (hitTick === null) {
        tick = clampTempoTick(resolveDragTick(controller, xToTick(currentView(), x), mods.bypassSnap));
        from = tempoChangeAt(snap.song, tick);
      }
      bpmMilli = draggedBpmMilli(start, y - startY);
      setDraft({ tempo: { tick, bpmMilli, curve: from.curve } });
    };
    const end = () => {
      if (from.tick !== tick || bpmMilli !== from.bpmMilli) void controller.setTempoAt(tick, bpmMilli);
    };
    return { move, end };
  };

  const beginFadeDrag = ({ clip, startSample }: ClipBox, edge: "in" | "out") => {
    let samples: number | null = null;
    if (clip.kind !== "audio") return { move: () => {}, end: () => {} };
    const other = edge === "in" ? clip.fade_out_samples : clip.fade_in_samples;
    const move = (x: number) => {
      const at = xToSample(currentView(), x) - startSample;
      const raw = edge === "in" ? at : clip.length_samples - at;
      samples = Math.round(Math.min(Math.max(0, clip.length_samples - other), Math.max(0, raw)));
      setDraft({ fade: { clipId: clip.id, edge, samples } });
    };
    const end = () => {
      if (samples !== null) void controller.setClipFade(clip.id, edge, samples);
    };
    return { move, end };
  };

  const beginClipEndDrag = ({ clip, startSample }: ClipBox) => {
    const startTick = controller.crdt.sampleToTick(startSample);
    let lengthTicks: number | null = null;
    const move = (x: number, _y: number, mods: TimelineDragMods) => {
      const endTick = Math.min(MAX_SONG_TICKS, resolveDragTick(controller, xToTick(currentView(), x), mods.bypassSnap));
      lengthTicks = Math.max(1, Math.round(endTick - startTick));
      setDraft({ clipEnd: { clipId: clip.id, endSample: controller.crdt.tickToSample(startTick + lengthTicks) } });
    };
    const end = () => {
      if (lengthTicks !== null) void controller.resizeMidiClip(clip.id, lengthTicks);
      else controller.selectClip(clip.id);
    };
    return { move, end };
  };

  const beginAudioTrimDrag = (box: ClipBox, edge: "left" | "right") => {
    const { clip } = box;
    if (clip.kind !== "audio") return { move: () => {}, end: () => {} };
    const asset = snapshotRef.current.song.audio_assets[clip.asset_hash];
    if (!asset) return { move: () => {}, end: () => {} };
    const origStart = box.startSample;
    const origOffset = clip.asset_offset_samples;
    const origLen = clip.length_samples;
    const origEnd = origStart + origLen;
    let commitTarget: { start?: TimelinePosDto; deltaSamples?: number; lengthSamples?: number } | null = null;

    const move = (x: number, _y: number, mods: TimelineDragMods) => {
      const view = currentView();
      const snappedTick = resolveDragTick(controller, xToTick(view, x), mods.bypassSnap);
      const targetSample = Math.round(controller.crdt.tickToSample(snappedTick));

      if (edge === "left") {
        const minD = Math.max(-origStart, -origOffset);
        const maxD = origLen - 1;
        let actualD: number;
        let startPos: TimelinePosDto;
        if (clip.start.type === "ticks") {
          const candTick = Math.max(0, snappedTick);
          const rawD = Math.round(controller.crdt.tickToSample(candTick)) - origStart;
          actualD = Math.min(maxD, Math.max(minD, rawD));
          startPos =
            rawD === actualD
              ? { type: "ticks", value: candTick }
              : { type: "samples", value: origStart + actualD };
        } else {
          actualD = Math.min(maxD, Math.max(minD, targetSample - origStart));
          startPos = { type: "samples", value: origStart + actualD };
        }
        const newLen = origLen - actualD;
        const newFadeIn = Math.min(clip.fade_in_samples, Math.max(0, newLen - clip.fade_out_samples));
        const newFadeOut = Math.min(clip.fade_out_samples, Math.max(0, newLen - newFadeIn));
        commitTarget = { start: startPos, deltaSamples: actualD };
        setDraft({
          audioTrim: {
            clipId: clip.id,
            startSample: origStart + actualD,
            endSample: origEnd,
            assetOffsetSamples: origOffset + actualD,
            fadeInSamples: newFadeIn,
            fadeOutSamples: newFadeOut,
          },
        });
      } else {
        const maxLen = maxAudioTrimLength(asset.total_samples, origOffset, origStart);
        const newLen = Math.min(maxLen, Math.max(1, targetSample - origStart));
        const newFadeOut = Math.min(clip.fade_out_samples, Math.max(0, newLen - clip.fade_in_samples));
        const newFadeIn = Math.min(clip.fade_in_samples, Math.max(0, newLen - newFadeOut));
        commitTarget = { lengthSamples: newLen };
        setDraft({
          audioTrim: {
            clipId: clip.id,
            startSample: origStart,
            endSample: origStart + newLen,
            assetOffsetSamples: origOffset,
            fadeInSamples: newFadeIn,
            fadeOutSamples: newFadeOut,
          },
        });
      }
    };

    const end = (moved: boolean) => {
      if (moved && commitTarget) void controller.trimAudioClip(clip.id, edge, commitTarget);
      else controller.selectClip(clip.id);
    };
    return { move, end };
  };

  const beginSlipDrag = (box: ClipBox, startX: number) => {
    const { clip } = box;
    if (clip.kind !== "audio") return { move: () => {}, end: () => {} };
    const asset = snapshotRef.current.song.audio_assets[clip.asset_hash];
    if (!asset) return { move: () => {}, end: () => {} };
    const maxOffset = Math.max(0, asset.total_samples - clip.length_samples);
    const grabSample = xToSample(currentView(), startX);
    let nextOffset: number | null = null;
    const move = (x: number) => {
      const deltaSamples = xToSample(currentView(), x) - grabSample;
      nextOffset = Math.min(maxOffset, Math.max(0, Math.round(clip.asset_offset_samples - deltaSamples)));
      setDraft({ clipSlip: { clipId: clip.id, assetOffsetSamples: nextOffset } });
    };
    const end = (moved: boolean) => {
      if (moved && nextOffset !== null) void controller.slipAudioClip(clip.id, nextOffset);
    };
    return { move, end };
  };

  const beginClipGainDrag = (box: ClipBox, startY: number) => {
    const { clip } = box;
    if (clip.kind !== "audio") return { move: () => {}, end: () => {} };
    const span = Math.max(12, box.bodyH - 8);
    let u = CLIP_GAIN_TAPER.valueToU(clip.gain_db);
    let lastY = startY;
    let latestDb: number | null = null;
    const move = (_x: number, y: number, mods: TimelineDragMods) => {
      const dy = lastY - y;
      lastY = y;
      u = stepDragNorm(u, dy, span, mods.shiftKey);
      latestDb = Math.fround(CLIP_GAIN_TAPER.uToValue(u));
      controller.previewClipGain(clip.id, latestDb);
      setDraft({ clipGain: { clipId: clip.id, gainDb: latestDb } });
    };
    const end = (moved: boolean) => {
      if (moved && latestDb !== null) void controller.setClipGain(clip.id, latestDb);
      else controller.clearClipGainPreview(clip.id);
    };
    return { move, end };
  };

  const beginClipDrag = (box: ClipBox, startX: number, shiftKey: boolean) => {
    const wasSelected = snapshotRef.current.selectedClipIds.has(box.clip.id);
    if (!wasSelected || shiftKey) controller.selectClip(box.clip.id, shiftKey);
    const { song, selectedClipIds, role } = controller.getSnapshot();
    // Muted takes lie underneath the audible one and go where it goes.
    const movedIds = new Set(selectedClipIds);
    for (const id of selectedClipIds) {
      if (song.clips[id]?.mute) continue;
      const takes = controller.takesOf(id);
      if (takes) for (const clip of movesWith(takes)) movedIds.add(clip.id);
    }
    const clips = [...movedIds].map((id) => song.clips[id]).filter((c) => c && !c.deleted);
    const lanes = orderedTracks(song);
    const { crdt } = controller;
    const originTick = crdt.sampleToTick(box.startSample);
    const grabTick = xToTick(currentView(), startX);
    const origins = clips.map((clip) => ({
      clip,
      tick: crdt.sampleToTick(controller.clipStartSample(clip)),
      lane: lanes.findIndex((t) => t.id === clip.track_id),
    }));
    const firstTick = Math.min(...origins.map((o) => o.tick));
    const lastTick = Math.max(...origins.map((o) => o.tick));
    const originLane = lanes.findIndex((t) => t.id === box.clip.track_id);
    let moves: ClipMove[] = [];
    const move = (x: number, y: number, mods: TimelineDragMods) => {
      if (role !== "editor" || origins.length === 0) return;
      const view = currentView();
      const targetTick = resolveDragTick(controller, originTick + xToTick(view, x) - grabTick, mods.bypassSnap);
      const sideways = Math.abs(x - startX) < DRAG_THRESHOLD_PX;
      const deltaTicks = Math.min(MAX_SONG_TICKS - lastTick, Math.max(-firstTick, sideways ? 0 : targetTick - originTick));
      const target = trackAtY(view, y);
      const laneDelta = target ? lanes.indexOf(target) - originLane : 0;
      // Audio stays on audio tracks and notes on MIDI tracks.
      const allFit = origins.every((o) => lanes[o.lane + laneDelta]?.kind === o.clip.kind);
      moves = origins.map(({ clip, tick, lane }) => {
        const newTick = tick + deltaTicks;
        const start: TimelinePosDto =
          clip.start.type === "ticks"
            ? { type: "ticks", value: Math.min(MAX_SONG_TICKS, Math.max(0, Math.round(newTick))) }
            : {
                type: "samples",
                value:
                  deltaTicks === 0
                    ? clip.start.value
                    : Math.min(MAX_SONG_SAMPLES, Math.max(0, Math.round(crdt.tickToSample(newTick)))),
              };
        return { clipId: clip.id, start, trackId: allFit ? lanes[lane + laneDelta].id : clip.track_id };
      });
      setDraft({
        clips: new Map(
          moves.map(({ clipId, start, trackId }) => [
            clipId,
            { startSample: start.type === "samples" ? start.value : crdt.tickToSample(start.value), trackId },
          ]),
        ),
      });
    };
    const end = (moved: boolean) => {
      if (moved && moves.length > 0) void controller.moveClips(moves);
      else if (wasSelected && !shiftKey) controller.selectClip(box.clip.id);
    };
    return { move, end };
  };

  const beginMarquee = (startX: number, startY: number, additive: boolean) => {
    const before = additive ? [...snapshotRef.current.selectedClipIds] : [];
    if (!additive) controller.selectClip(null);
    const move = (x: number, y: number) => {
      const marquee = { x1: startX, y1: startY, x2: x, y2: y };
      setDraft({ marquee });
      const [left, right] = [Math.min(startX, x), Math.max(startX, x)];
      const [top, bottom] = [Math.min(startY, y), Math.max(startY, y)];
      const inside = layoutClips(currentView(), snapshotRef.current.song, EMPTY_DRAFT)
        .filter((b) => b.x < right && b.x + b.w > left && b.y < bottom && b.y + b.h > top)
        .map((b) => b.clip.id);
      const next = new Set([...before, ...inside]);
      const { selectedClipIds } = snapshotRef.current;
      if (next.size !== selectedClipIds.size || [...next].some((id) => !selectedClipIds.has(id))) {
        controller.selectClips(next);
      }
    };
    return { move, end: () => undefined };
  };

  /** Pressing the badge shows or hides the takes; dragging it drags the clip. */
  const beginTakesPress = (box: ClipBox, x: number, shiftKey: boolean) => {
    const drag = beginClipDrag(box, x, shiftKey);
    const end = (moved: boolean) => {
      if (moved) return drag.end(true);
      controller.toggleTakeLanes(box.clip.track_id);
    };
    return { move: drag.move, end };
  };

  /** Chooses the part of a take that the pointer goes over. A click only selects. */
  const beginSwipe = (row: TakeRow, piece: TakePiece | null, startX: number, bypassAtDown: boolean) => {
    controller.selectTrack(row.track.id);
    const { role } = snapshotRef.current;
    let range: { startSample: number; endSample: number } | null = null;
    const move = (x: number, _y: number, mods: TimelineDragMods) => {
      if (role !== "editor") return;
      const from = sampleAt(startX, bypassAtDown || mods.bypassSnap);
      const to = sampleAt(x, mods.bypassSnap);
      // Within one grid step the swipe is not empty, but that step.
      range = { startSample: Math.min(from, to), endSample: Math.max(from, to) };
      if (from === to && !mods.bypassSnap) {
        const at = xToSample(currentView(), x);
        const [before, after] = controller.gridStepAt(at);
        range = { startSample: before, endSample: Math.max(after, before + MIN_SWIPE_SAMPLES) };
      }
      setDraft({ swipe: { row, ...range } });
    };
    const end = (moved: boolean) => {
      if (!moved) {
        controller.selectClip(piece?.clip.id ?? null);
        return;
      }
      if (!range) return;
      const { startSample, endSample } = range;
      // Parts of the song further along have their takes in the same rows.
      const takes = takesInRow(controller.getSnapshot().song, controller.crdt, row);
      void controller.swipeTakes(takes.map(({ lane }) => lane.pieces[0].clip.id), startSample, endSample);
    };
    return { move, end };
  };

  const focusLane = ({ track, meta }: AutomationLaneLayout) => {
    controller.selectTrack(track.id);
    controller.focusAutomationLane(meta.key);
  };

  const beginAutoPointDrag = (
    lane: AutomationLaneLayout,
    point: { id: EntityId; tick: number; value: number },
    startX: number,
    startY: number,
    shiftKey: boolean,
  ) => {
    const wasSelected = snapshotRef.current.selectedAutomationIds.has(point.id);
    if (!wasSelected || shiftKey) controller.selectAutomationPoint(point.id, shiftKey);
    const { role, selectedAutomationIds } = controller.getSnapshot();
    const movedPoints = lane.points.filter((p) => selectedAutomationIds.has(p.id) || p.id === point.id);
    const { span } = laneVerticalSpan(lane.topPx, lane.heightPx);
    const grabTick = xToTick(currentView(), startX);
    const origins = movedPoints.map((p) => ({
      id: p.id,
      tick: p.tick,
      u: lane.meta.taper.valueToU(p.value),
    }));
    const minOriginTick = Math.min(...origins.map((o) => o.tick));
    let lastY = startY;
    let deltaU = 0;
    let latest: AutomationPointDraft[] = [];

    const move = (x: number, y: number, mods: TimelineDragMods) => {
      if (role !== "editor") return;
      const view = currentView();
      const rawTargetTick = point.tick + (xToTick(view, x) - grabTick);
      const targetTick = resolveDragTick(controller, rawTargetTick, mods.bypassSnap);
      const deltaTick = Math.max(-minOriginTick, targetTick - point.tick);

      const dy = lastY - y;
      lastY = y;
      // Incremental normalized delta guarantees zero mid-drag jump when toggling Shift.
      const stepU = stepDragNorm(0.5, dy, span, mods.shiftKey) - 0.5;
      deltaU += stepU;

      const map = new Map<EntityId, AutomationPointDraft>();
      latest = origins.map((o) => {
        const nextTick = clampAutomationTick(o.tick + deltaTick);
        const nextU = Math.min(1, Math.max(0, o.u + deltaU));
        const nextVal = sanitizeAutomationValue(lane.meta.taper.uToValue(nextU), {
          min: lane.meta.taper.min,
          max: lane.meta.taper.max,
          step: lane.meta.step,
          isBool: lane.meta.taper.kind === "bool",
        });
        const draftPt: AutomationPointDraft = { id: o.id, tick: nextTick, value: nextVal };
        map.set(o.id, draftPt);
        return draftPt;
      });
      const draft: AutomationDraft = {
        trackId: lane.track.id,
        targetKey: lane.meta.key,
        points: map,
        activePointId: point.id,
      };
      setDraft({ automation: draft });
    };

    const end = (moved: boolean) => {
      if (moved && latest.length > 0) void controller.moveAutomationPoints(lane.meta.target, latest);
      else if (wasSelected && !shiftKey) controller.selectAutomationPoint(point.id);
    };
    return { move, end };
  };

  const beginAutoSegmentDrag = (
    lane: AutomationLaneLayout,
    left: { id: EntityId; tick: number; value: number },
    right: { id: EntityId; tick: number; value: number },
    startX: number,
    startY: number,
    bypassAtDown: boolean,
  ) => {
    const { role } = controller.getSnapshot();
    const { span } = laneVerticalSpan(lane.topPx, lane.heightPx);
    const uLeft0 = lane.meta.taper.valueToU(left.value);
    const uRight0 = lane.meta.taper.valueToU(right.value);
    let lastY = startY;
    let deltaU = 0;
    let latest: AutomationPointDraft[] = [];

    const move = (_x: number, y: number, mods: TimelineDragMods) => {
      if (role !== "editor") return;
      const dy = lastY - y;
      lastY = y;
      deltaU += stepDragNorm(0.5, dy, span, mods.shiftKey) - 0.5;
      const map = new Map<EntityId, AutomationPointDraft>();
      const make = (pt: { id: EntityId; tick: number }, baseU: number): AutomationPointDraft => {
        const nextU = Math.min(1, Math.max(0, baseU + deltaU));
        const val = sanitizeAutomationValue(lane.meta.taper.uToValue(nextU), {
          min: lane.meta.taper.min,
          max: lane.meta.taper.max,
          step: lane.meta.step,
          isBool: lane.meta.taper.kind === "bool",
        });
        return { id: pt.id, tick: pt.tick, value: val };
      };
      const dLeft = make(left, uLeft0);
      const dRight = make(right, uRight0);
      map.set(dLeft.id, dLeft);
      map.set(dRight.id, dRight);
      latest = [dLeft, dRight];
      setDraft({
        automation: {
          trackId: lane.track.id,
          targetKey: lane.meta.key,
          points: map,
          activePointId: dLeft.id,
        },
      });
    };

    const end = (moved: boolean) => {
      if (role !== "editor") return;
      if (moved && latest.length > 0) {
        void controller.moveAutomationPoints(lane.meta.target, latest);
      } else {
        // Plain click on segment inserts a new breakpoint at the clicked position.
        const view = currentView();
        const tick = resolveDragTick(controller, xToTick(view, startX), bypassAtDown);
        const val = laneYToValue(lane.topPx, lane.heightPx, lane.meta.taper, startY, lane.meta.step);
        void controller.addAutomationPoint(lane.meta.target, tick, val, {
          curve: lane.meta.defaultCurve,
          anchorValue: lane.meta.defaultValue,
        });
      }
    };
    return { move, end };
  };

  const beginAutoBaselineClick = (lane: AutomationLaneLayout, startX: number, startY: number, bypassAtDown: boolean) => {
    const { role } = controller.getSnapshot();
    const end = (moved: boolean) => {
      if (moved || role !== "editor") return;
      const view = currentView();
      const tick = resolveDragTick(controller, xToTick(view, startX), bypassAtDown);
      const val = laneYToValue(lane.topPx, lane.heightPx, lane.meta.taper, startY, lane.meta.step);
      void controller.addAutomationPoint(lane.meta.target, tick, val, {
        curve: lane.meta.defaultCurve,
        anchorValue: lane.meta.defaultValue,
      });
    };
    return { move: () => undefined, end };
  };

  /**
   * Draw-mode automation stroke (BEN-90):
   * - Snap ON (and Cmd/Ctrl not held): one flat `step` per grid step.
   * - Snap OFF or Cmd/Ctrl held: freehand curve thinned via perceptual-space RDP on commit.
   * Replaces only the tick range covered by the stroke in ONE undo step.
   */
  const beginAutoDraw = (lane: AutomationLaneLayout, startX: number, startY: number, bypassAtDown: boolean) => {
    controller.markDrawModeUsed();
    const gridTicks = controller.gridTicks();
    const isDiscrete = lane.meta.defaultCurve === "step";
    let freehand = gridTicks === null || bypassAtDown;
    const stepsByIndex = new Map<number, number>();
    const samples: FreehandSample[] = [];
    const valueAtY = (py: number) => laneYToValue(lane.topPx, lane.heightPx, lane.meta.taper, py, lane.meta.step);
    const tickAtX = (px: number) => clampAutomationTick(xToTick(currentView(), px));

    const startTick0 = tickAtX(startX);
    const startVal0 = valueAtY(startY);
    let prevStep = gridTicks !== null ? Math.floor(startTick0 / gridTicks) : 0;
    let prevTick = startTick0;
    let prevY = startY;

    const currentPlan = () =>
      freehand
        ? buildFreehandAutomationStroke(samples, isDiscrete)
        : buildSteppedAutomationStroke(stepsByIndex, gridTicks!);

    const syncDraft = (px: number, py: number, val: number) => {
      const plan = currentPlan();
      if (!plan) return;
      setDraft({
        automation: {
          trackId: lane.track.id,
          targetKey: lane.meta.key,
          points: new Map(),
          activePointId: null,
          stroke: {
            startTick: plan.startTick,
            endTick: plan.endTick,
            points: plan.points,
            pointerX: px,
            pointerY: py,
            value: val,
            staticValue: lane.meta.defaultValue,
          },
        },
      });
    };

    if (freehand) {
      samples.push({ tick: startTick0, value: startVal0 });
    } else {
      stepsByIndex.set(prevStep, startVal0);
    }
    syncDraft(startX, startY, startVal0);

    const move = (x: number, y: number, mods: TimelineDragMods) => {
      const tick = tickAtX(x);
      const val = valueAtY(y);
      if (!freehand && mods.bypassSnap) {
        // The steps drawn so far stay flat, and the curve goes on from the pointer.
        freehand = true;
        const sorted = [...stepsByIndex.entries()].sort((a, b) => a[0] - b[0]);
        for (const [stepIdx, v] of sorted) {
          samples.push({ tick: clampAutomationTick(stepIdx * gridTicks!), value: v });
          const last = clampAutomationTick((stepIdx + 1) * gridTicks! - 1);
          if (last > samples[samples.length - 1].tick) samples.push({ tick: last, value: v });
        }
      }

      if (freehand) {
        insertFreehandSample(samples, prevTick, tick, val);
      } else {
        const targetStep = Math.floor(tick / gridTicks!);
        if (targetStep === prevStep) {
          stepsByIndex.set(targetStep, val);
        } else {
          const dir = targetStep > prevStep ? 1 : -1;
          const total = Math.abs(targetStep - prevStep);
          for (let i = 1; i <= total; i += 1) {
            const step = prevStep + dir * i;
            const interpY = prevY + ((y - prevY) * i) / total;
            stepsByIndex.set(step, valueAtY(interpY));
          }
          prevStep = targetStep;
        }
      }
      prevTick = tick;
      prevY = y;
      syncDraft(x, y, val);
    };

    const end = (moved: boolean) => {
      // One freehand sample would be a spike one tick wide.
      if (freehand && !moved) return;
      const plan = currentPlan();
      if (plan && plan.points.length > 0) {
        void controller.drawAutomationStroke(lane.meta.target, plan);
      }
    };

    return { move, end };
  };

  const beginAutoMarquee = (startX: number, startY: number, additive: boolean) => {
    const before = additive ? [...snapshotRef.current.selectedAutomationIds] : [];
    if (!additive) controller.selectAutomationPoint(null);
    const move = (x: number, y: number) => {
      const marquee = { x1: startX, y1: startY, x2: x, y2: y };
      setDraft({ marquee });
      const [left, right] = [Math.min(startX, x), Math.max(startX, x)];
      const [top, bottom] = [Math.min(startY, y), Math.max(startY, y)];
      const view = currentView();
      const lanes = visibleAutomationLanes(view, controller.getAutomationIndex(), null);
      const inside: EntityId[] = [];
      for (const lane of lanes) {
        for (const pt of lane.points) {
          const px = pt.tick * view.pxPerTick - view.scrollX;
          const py = valueToLaneY(lane.topPx, lane.heightPx, lane.meta.taper, pt.value);
          if (px >= left && px <= right && py >= top && py <= bottom) inside.push(pt.id);
        }
      }
      const next = new Set([...before, ...inside]);
      const { selectedAutomationIds } = snapshotRef.current;
      if (next.size !== selectedAutomationIds.size || [...next].some((id) => !selectedAutomationIds.has(id))) {
        controller.selectAutomationPoints(next);
      }
    };
    return { move, end: () => undefined };
  };

  const renameClip = (box: ClipBox) => {
    if (snapshotRef.current.role !== "editor") return;
    const left = Math.max(0, box.x);
    setRenaming({ clipId: box.clip.id, style: { left, top: box.y, width: Math.max(96, Math.min(240, box.x + box.w - left)) } });
  };

  const renameMarker = (box: MarkerBox) => {
    if (snapshotRef.current.role !== "editor") return;
    const left = Math.max(0, Math.min(box.x, currentView().widthPx - 120));
    setRenamingMarker({
      markerId: box.marker.id,
      style: { left, top: box.y, width: Math.max(96, Math.min(180, box.w + 32)) },
    });
  };

  const commitValueEdit = (text: string) => {
    const value = valueEdit?.meta.parseValue?.(text.trim());
    if (!valueEdit || value == null || !Number.isFinite(value)) return;
    const { automation_points: points } = controller.getSnapshot().song;
    const moves = valueEdit.ids.flatMap((id) => (points[id] ? [{ id, tick: points[id].tick, value }] : []));
    void controller.moveAutomationPoints(valueEdit.meta.target, moves);
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    if (dragRef.current) return;
    const [x, y] = localPoint(e);
    const hit = hitAt(currentView(), x, y);
    const at = sampleAt(x, false);
    if (hit.kind === "loop" || hit.kind === "ruler") {
      openMenu(e, rulerMenuItems(controller, snapshotRef.current, at));
      return;
    }
    if (hit.kind === "marker") {
      const tick = hit.marker?.tick ?? controller.snapTick(xToTick(currentView(), x));
      openMenu(
        e,
        markerMenuItems(
          controller,
          snapshotRef.current,
          hit.marker,
          tick,
          hit.box ? () => renameMarker(hit.box!) : null,
        ),
      );
      return;
    }
    if (hit.kind === "tempo") {
      const tick = hit.tick ?? resolveDragTick(controller, xToTick(currentView(), x), false);
      openMenu(e, tempoMenuItems(controller, snapshotRef.current, tick));
      return;
    }
    if (hit.kind === "auto-point") {
      const snap = snapshotRef.current;
      const ids = snap.selectedAutomationIds.has(hit.point.id)
        ? [...snap.selectedAutomationIds]
        : [hit.point.id];
      if (!snap.selectedAutomationIds.has(hit.point.id)) controller.selectAutomationPoint(hit.point.id);
      const { lane, point } = hit;
      const editValue = () =>
        setValueEdit({
          meta: lane.meta,
          ids: lane.points.filter((p) => ids.includes(p.id)).map((p) => p.id),
          value: point.value,
          style: { left: Math.max(0, Math.min(x, currentView().widthPx - VALUE_INPUT_WIDTH_PX)), top: lane.topPx, width: VALUE_INPUT_WIDTH_PX },
        });
      const onSetValue = lane.meta.parseValue ? editValue : null;
      openMenu(e, automationMenuItems(controller, controller.getSnapshot(), ids, point.curve, true, onSetValue));
      return;
    }
    if (hit.kind === "auto-segment") {
      openMenu(e, automationMenuItems(controller, snapshotRef.current, [hit.left.id], hit.left.curve, false));
      return;
    }
    if (hit.kind === "auto-baseline" || hit.kind === "auto-lane") {
      focusLane(hit.lane);
      openMenu(e, automationLaneMenuItems(controller, hit.lane.meta));
      return;
    }
    if (hit.kind === "take-lane") {
      controller.selectTrack(hit.row.track.id);
      if (!hit.piece) return;
      const { clip } = hit.piece;
      if (!snapshotRef.current.selectedClipIds.has(clip.id)) controller.selectClip(clip.id);
      openMenu(e, clipMenuItems(controller, controller.getSnapshot(), clip, null));
      return;
    }
    if (hit.kind === "lane") {
      const { track } = hit;
      if (track) controller.selectTrack(track.id);
      const snap = controller.getSnapshot();
      openMenu(e, [
        ...(track?.kind === "midi"
          ? [
              {
                label: "Add clip",
                disabled: snap.role !== "editor",
                onSelect: () => void controller.noteEditor.addClip(track.id, xToTick(currentView(), x)),
              },
            ]
          : []),
        {
          label: "Import audio or MIDI…",
          disabled: snap.role !== "editor",
          onSelect: () => {
            importAtRef.current = { trackId: track?.id ?? null, sample: at };
            fileInputRef.current?.click();
          },
        },
        { label: "Export song as MIDI…", onSelect: () => void saveMidiFile(controller, { type: "song" }) },
        { kind: "separator" },
        ...addTrackItems(controller, snap),
      ]);
      return;
    }
    const { box } = hit;
    if (!snapshotRef.current.selectedClipIds.has(box.clip.id)) controller.selectClip(box.clip.id);
    controller.selectTrack(box.clip.track_id);
    openMenu(e, clipMenuItems(controller, controller.getSnapshot(), box.clip, () => renameClip(box)));
  };

  const beginDrag = (
    hit: CanvasHit,
    x: number,
    y: number,
    shiftKey: boolean,
    bypassSnap: boolean,
    altKey: boolean,
  ): { move(x: number, y: number, mods: TimelineDragMods): void; end(moved: boolean): void } => {
    if ("lane" in hit) focusLane(hit.lane);
    switch (hit.kind) {
      case "loop":
        return beginLoopDrag(hit.part, x, bypassSnap);
      case "ruler":
        controller.seekToSample(sampleAt(x, bypassSnap));
        return {
          move: (px, _py, mods) => controller.seekToSample(sampleAt(px, mods.bypassSnap)),
          end: () => undefined,
        };
      case "marker":
        return beginMarkerDrag(hit.marker, x, bypassSnap);
      case "tempo":
        return beginTempoDrag(hit.tick, x, y, bypassSnap);
      case "auto-point":
        if (snapshotRef.current.drawMode && snapshotRef.current.role === "editor") {
          return beginAutoDraw(hit.lane, x, y, bypassSnap);
        }
        return beginAutoPointDrag(hit.lane, hit.point, x, y, shiftKey);
      case "auto-segment":
        if (snapshotRef.current.drawMode && snapshotRef.current.role === "editor") {
          return beginAutoDraw(hit.lane, x, y, bypassSnap);
        }
        return beginAutoSegmentDrag(hit.lane, hit.left, hit.right, x, y, bypassSnap);
      case "auto-baseline":
        if (snapshotRef.current.drawMode && snapshotRef.current.role === "editor") {
          return beginAutoDraw(hit.lane, x, y, bypassSnap);
        }
        return beginAutoBaselineClick(hit.lane, x, y, bypassSnap);
      case "auto-lane":
        if (snapshotRef.current.drawMode && snapshotRef.current.role === "editor") {
          return beginAutoDraw(hit.lane, x, y, bypassSnap);
        }
        return beginAutoMarquee(x, y, shiftKey);
      case "fade":
        if (snapshotRef.current.role === "editor") return beginFadeDrag(hit.box, hit.edge);
        return beginClipDrag(hit.box, x, shiftKey);
      case "clip-trim":
        if (snapshotRef.current.role === "editor") return beginAudioTrimDrag(hit.box, hit.edge);
        return beginClipDrag(hit.box, x, shiftKey);
      case "clip-gain":
        if (snapshotRef.current.role === "editor") return beginClipGainDrag(hit.box, y);
        return beginClipDrag(hit.box, x, shiftKey);
      case "clip-end":
        if (snapshotRef.current.role === "editor") return beginClipEndDrag(hit.box);
        return beginClipDrag(hit.box, x, shiftKey);
      case "take-lane":
        return beginSwipe(hit.row, hit.piece, x, bypassSnap);
      case "takes":
        return beginTakesPress(hit.box, x, shiftKey);
      case "clip":
        if (altKey && shiftKey && hit.box.clip.kind === "audio" && snapshotRef.current.role === "editor") {
          return beginSlipDrag(hit.box, x);
        }
        return beginClipDrag(hit.box, x, shiftKey);
      case "lane":
        if (hit.track) controller.selectTrack(hit.track.id);
        return beginMarquee(x, y, shiftKey);
    }
  };

  const localPoint = (e: { clientX: number; clientY: number }): [number, number] => {
    const rect = canvasRef.current!.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0 || isMacContextClick(e) || dragRef.current) return;
    const [x, y] = localPoint(e);
    const hit = hitAt(currentView(), x, y);
    dragRef.current = {
      pointerId: e.pointerId,
      startX: x,
      startY: y,
      moved: false,
      ...beginDrag(hit, x, y, e.shiftKey, isSnapBypassed(e), e.altKey),
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // The pointer is already gone; its `lostpointercapture` will not come, `pointerup` will.
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const [x, y] = localPoint(e);
    lastPointerRef.current = [x, y];
    const view = currentView();
    const pointerTrack = trackAtY(view, y);
    controller.setLocalCursor({
      track_id: pointerTrack?.id ?? null,
      sample: Math.max(0, Math.round(xToSample(view, x))),
      surface: "timeline",
    });
    const drag = dragRef.current;
    if (!drag) {
      const hit = hitAt(view, x, y);
      hoveredClipIdRef.current = "box" in hit && hit.kind !== "marker" ? hit.box.clip.id : null;
      hoveredMarkerIdRef.current = hit.kind === "marker" ? (hit.marker?.id ?? null) : null;
      hoveredTempoTickRef.current = hit.kind === "tempo" ? hit.tick : null;
      hoveredAutoPointIdRef.current = hit.kind === "auto-point" ? hit.point.id : null;
      const isEditor = snapshotRef.current.role === "editor";
      e.currentTarget.style.cursor = cursorFor(hit, isEditor, snapshotRef.current.drawMode && isEditor);
      return;
    }
    if (e.pointerId !== drag.pointerId) return;
    drag.moved ||= Math.hypot(x - drag.startX, y - drag.startY) >= DRAG_THRESHOLD_PX;
    if (drag.moved) drag.move(x, y, { shiftKey: e.shiftKey, bypassSnap: isSnapBypassed(e) });
  };

  const finishDrag = (e: React.PointerEvent<HTMLCanvasElement>, commit: boolean) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    dragRef.current = null;
    if (!commit && draftRef.current.clipGain) {
      controller.clearClipGainPreview(draftRef.current.clipGain.clipId);
    }
    if (commit) drag.end(drag.moved);
    draftRef.current = EMPTY_DRAFT;
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const files = [...e.dataTransfer.files];
    if (files.length === 0) return;
    const [x, y] = localPoint(e);
    const track = trackAtY(currentView(), y);
    void controller.importFiles(files, track?.id ?? null, sampleAt(x, isSnapBypassed(e)));
  };

  const renamedClip = renaming ? snapshot.song.clips[renaming.clipId] : undefined;
  const renamedMarker = renamingMarker ? snapshot.song.markers[renamingMarker.markerId] : undefined;
  return (
    <div
      className="daw-timeline-column"
      data-testid="timeline-container"
      onDragOver={(e) => e.preventDefault()}
      onDrop={handleDrop}
    >
      <canvas
        ref={canvasRef}
        className="daw-timeline-canvas"
        data-testid="timeline-canvas"
        role="img"
        aria-label="Timeline"
        onContextMenu={handleContextMenu}
        onDoubleClick={(e) => {
          const [x, y] = localPoint(e);
          const hit = hitAt(currentView(), x, y);
          if (hit.kind === "auto-point" && snapshot.role === "editor" && !snapshot.drawMode) {
            void controller.deleteAutomationPoints([hit.point.id]);
          } else if (hit.kind === "clip-gain" && snapshot.role === "editor") {
            void controller.setClipGain(hit.box.clip.id, 0);
          } else if (hit.kind === "clip" && y < hit.box.bodyY) renameClip(hit.box);
          else if (hit.kind === "clip" && hit.box.clip.kind === "midi") controller.showDockTab("notes");
          else if (hit.kind === "clip" && hit.box.clip.kind === "audio") {
            if (!snapshot.selectedClipIds.has(hit.box.clip.id)) controller.selectClip(hit.box.clip.id);
            controller.showDockTab("notes");
          } else if (hit.kind === "marker") {
            if (hit.marker) controller.loopMarkerSection(hit.marker.id);
            else if (snapshot.role === "editor") {
              void controller.addMarkerAtTick(controller.snapTick(xToTick(currentView(), x)));
            }
          } else if (hit.kind === "tempo" && hit.tick !== null) void controller.deleteTempoAt(hit.tick);
          else if (hit.kind === "lane" && hit.track?.kind === "midi" && snapshot.role === "editor") {
            void controller.noteEditor.addClip(hit.track.id, xToTick(currentView(), x));
            controller.showDockTab("notes");
          }
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(e) => finishDrag(e, true)}
        onPointerCancel={(e) => finishDrag(e, false)}
        onLostPointerCapture={(e) => finishDrag(e, false)}
        onPointerLeave={() => {
          lastPointerRef.current = null;
          hoveredClipIdRef.current = null;
          hoveredMarkerIdRef.current = null;
          hoveredTempoTickRef.current = null;
          hoveredAutoPointIdRef.current = null;
          controller.clearLocalCursor("timeline");
        }}
      />
      {renamedClip && !renamedClip.deleted && (
        <RenameInput
          key={renamedClip.id}
          value={renamedClip.name}
          ariaLabel="Clip name"
          className="daw-clip-rename"
          style={renaming!.style}
          onCommit={(name) => void controller.renameClip(renamedClip.id, name)}
          onClose={() => setRenaming(null)}
        />
      )}
      {renamedMarker && !renamedMarker.deleted && (
        <RenameInput
          key={renamedMarker.id}
          value={renamedMarker.name}
          ariaLabel="Marker name"
          className="daw-clip-rename"
          style={renamingMarker!.style}
          onCommit={(name) => void controller.renameMarker(renamedMarker.id, name)}
          onClose={() => setRenamingMarker(null)}
        />
      )}
      {valueEdit && (
        <RenameInput
          value={valueEdit.meta.formatValue(valueEdit.value)}
          ariaLabel={`${valueEdit.meta.label} value`}
          className="daw-clip-rename"
          style={valueEdit.style}
          onCommit={commitValueEdit}
          onClose={() => setValueEdit(null)}
        />
      )}
      <input
        ref={fileInputRef}
        type="file"
        accept={IMPORT_ACCEPT}
        multiple
        hidden
        aria-label="Audio or MIDI files"
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          const at = importAtRef.current;
          e.target.value = "";
          if (files.length > 0 && at) void controller.importFiles(files, at.trackId, at.sample);
        }}
      />
    </div>
  );
};

function cursorFor(hit: CanvasHit, isEditor: boolean, drawMode: boolean): string {
  if (hit.kind === "loop") return hit.part === "start" || hit.part === "end" ? "ew-resize" : "pointer";
  if (hit.kind === "marker") return hit.marker ? (isEditor ? "grab" : "pointer") : "default";
  if (hit.kind === "takes") return "pointer";
  if (hit.kind === "take-lane") return isEditor ? "crosshair" : "default";
  if (hit.kind === "tempo" && isEditor) return hit.tick === null ? "copy" : "ns-resize";
  if (
    drawMode &&
    (hit.kind === "auto-point" ||
      hit.kind === "auto-segment" ||
      hit.kind === "auto-baseline" ||
      hit.kind === "auto-lane")
  ) {
    return PENCIL_CURSOR;
  }
  if (hit.kind === "auto-point" && isEditor) return "grab";
  if (hit.kind === "auto-segment" && isEditor) return "ns-resize";
  if (hit.kind === "auto-baseline" && isEditor) return "copy";
  if ((hit.kind === "fade" || hit.kind === "clip-end" || hit.kind === "clip-trim") && isEditor) return "ew-resize";
  if (hit.kind === "clip-gain" && isEditor) return "ns-resize";
  if (hit.kind === "clip" && isEditor) return "grab";
  return "default";
}
