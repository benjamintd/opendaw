/**
 * The timeline canvas, its pointer interactions, and the app's only `requestAnimationFrame`
 * loop, which also drives the LCD, the audio-load readout and every meter (ADR 0007 §2.1).
 */

import React, { useEffect, useRef } from "react";
import { createTelemetryView, type AssetHash, type EntityId, type TimelinePosDto } from "../contracts";
import type { ClipMove, DawController, DawUiSnapshot } from "../state/dawStore";
import { orderedTracks } from "../state/tracks";
import { LiveWaveform } from "./liveWaveform";
import type { MeterRegistry } from "./meterRegistry";
import { formatAudioLoad, formatLcdTime } from "./meters";
import { drawTimeline } from "./timelineRenderer";
import {
  EMPTY_DRAFT,
  createView,
  hitTest,
  layoutClips,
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
const WHEEL_ZOOM_PER_PX = 0.005;
const WHEEL_LINE_PX = 16;

export interface TimelineCanvasProps {
  controller: DawController;
  snapshot: DawUiSnapshot;
  meterRegistry: MeterRegistry;
  trackHeadersScrollRef: React.RefObject<HTMLDivElement | null>;
  lcdTimeRef: React.RefObject<HTMLSpanElement | null>;
  audioLoadRef: React.RefObject<HTMLSpanElement | null>;
}

interface Drag {
  pointerId: number;
  startX: number;
  startY: number;
  moved: boolean;
  /** Previews the drag; runs only once the pointer has moved past the threshold. */
  move(x: number, y: number): void;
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
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  const scrollXRef = useRef(0);
  const zoomAnchorXRef = useRef<number | null>(null);
  const peaksRef = useRef(new Map<AssetHash, Int16Array>());
  const liveRef = useRef(new LiveWaveform());
  const dragRef = useRef<Drag | null>(null);
  const draftRef = useRef<TimelineDraft>(EMPTY_DRAFT);
  const hoveredClipIdRef = useRef<EntityId | null>(null);

  const currentView = (): TimelineView => {
    const canvas = canvasRef.current;
    return createView(
      { widthPx: canvas?.clientWidth || 800, heightPx: canvas?.clientHeight || 400 },
      { x: scrollXRef.current, y: trackHeadersScrollRef.current?.scrollTop ?? 0 },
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
      const snap = snapshotRef.current;

      if (lcdTimeRef.current) {
        const tick = controller.crdt.sampleToTick(telemetry.transportSample);
        // Count in to the punch-in point, wherever in the song that is.
        const origin = telemetry.captureState === 1 ? controller.crdt.sampleToTick(snap.punchInSample) : 0;
        const { time_sig_num, time_sig_den } = snap.song.meta;
        lcdTimeRef.current.textContent = formatLcdTime(tick - origin, time_sig_num, time_sig_den);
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
        const anchorX = zoomAnchorXRef.current ?? (playheadVisible ? playheadX : view.widthPx / 2);
        scrollXRef.current = Math.max(0, (scrollXRef.current + anchorX) * scale - anchorX);
        lastZoom = snap.zoomPxPerBeat;
        zoomAnchorXRef.current = null;
        view = currentView();
      }
      // Turn the page when the playhead leaves the view, not when the user scrolls away from it.
      const wasX = sampleToX(view, lastSample);
      const isX = sampleToX(view, Math.max(0, telemetry.transportSample));
      lastSample = Math.max(0, telemetry.transportSample);
      if (!dragRef.current && wasX >= 0 && wasX <= view.widthPx && (isX < 0 || isX > view.widthPx)) {
        scrollXRef.current += isX;
        view = currentView();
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
        peerPresence: controller.getPeerPresence(),
        hoveredClipId: hoveredClipIdRef.current,
        nowMs: performance.now(),
      });
    };
    rafId = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(rafId);
  }, [controller, meterRegistry, trackHeadersScrollRef, lcdTimeRef, audioLoadRef]);

  // React's wheel listeners are passive, and this one must stop the browser's own zoom.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const unit = e.deltaMode === 1 ? WHEEL_LINE_PX : 1;
      let dx = e.deltaX * unit;
      let dy = e.deltaY * unit;
      if (e.metaKey || e.ctrlKey) {
        zoomAnchorXRef.current = e.clientX - canvas.getBoundingClientRect().left;
        controller.setZoomPxPerBeat(controller.getSnapshot().zoomPxPerBeat * Math.exp(-dy * WHEEL_ZOOM_PER_PX));
        return;
      }
      if (e.shiftKey && dx === 0) [dx, dy] = [dy, 0];
      scrollXRef.current = Math.max(0, scrollXRef.current + dx);
      if (trackHeadersScrollRef.current) trackHeadersScrollRef.current.scrollTop += dy;
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [controller, trackHeadersScrollRef]);

  const hitAt = (view: TimelineView, x: number, y: number): TimelineHit => {
    const { song, loopStartSample, loopEndSample } = snapshotRef.current;
    return hitTest(view, song, { startSample: loopStartSample, endSample: loopEndSample }, x, y);
  };

  const setDraft = (partial: Partial<TimelineDraft>) => {
    draftRef.current = { ...EMPTY_DRAFT, ...partial };
  };

  const snapSample = (x: number): number =>
    controller.crdt.tickToSample(controller.snapTick(xToTick(currentView(), x)));

  const beginLoopDrag = (part: "start" | "end" | "body" | "none", startX: number) => {
    const { loopStartSample, loopEndSample } = snapshotRef.current;
    const { crdt } = controller;
    const startTick = crdt.sampleToTick(loopStartSample);
    const lengthTicks = crdt.sampleToTick(loopEndSample) - startTick;
    const grabTick = xToTick(currentView(), startX);
    const pressedSample = snapSample(startX);
    let range = { startSample: loopStartSample, endSample: loopEndSample };
    const move = (x: number) => {
      if (part === "body") {
        const tick = Math.max(0, controller.snapTick(startTick + xToTick(currentView(), x) - grabTick));
        range = { startSample: crdt.tickToSample(tick), endSample: crdt.tickToSample(tick + lengthTicks) };
      } else {
        // Dragging one edge past the other swaps them.
        const fixed = part === "start" ? loopEndSample : part === "end" ? loopStartSample : pressedSample;
        const dragged = snapSample(x);
        range = { startSample: Math.min(fixed, dragged), endSample: Math.max(fixed, dragged) };
      }
      setDraft({ loop: range });
    };
    const end = (moved: boolean) => {
      if (moved && range.endSample > range.startSample) controller.setLoopRange(range.startSample, range.endSample);
    };
    return { move, end };
  };

  const beginFadeDrag = ({ clip, startSample }: ClipBox, edge: "in" | "out") => {
    let samples: number | null = null;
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

  const beginClipDrag = (box: ClipBox, startX: number, shiftKey: boolean) => {
    const wasSelected = snapshotRef.current.selectedClipIds.has(box.clip.id);
    if (!wasSelected || shiftKey) controller.selectClip(box.clip.id, shiftKey);
    const { song, selectedClipIds, role } = controller.getSnapshot();
    const clips = [...selectedClipIds].map((id) => song.clips[id]).filter((c) => c && !c.deleted);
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
    const originLane = lanes.findIndex((t) => t.id === box.clip.track_id);
    let moves: ClipMove[] = [];
    const move = (x: number, y: number) => {
      if (role !== "editor" || origins.length === 0) return;
      const view = currentView();
      const snapped = controller.snapTick(originTick + xToTick(view, x) - grabTick);
      const deltaTicks = Math.max(-firstTick, snapped - originTick);
      const target = trackAtY(view, song, y);
      const laneDelta = target ? lanes.indexOf(target) - originLane : 0;
      const allOnAudio = origins.every((o) => lanes[o.lane + laneDelta]?.kind === "audio");
      moves = origins.map(({ clip, tick, lane }) => {
        const newTick = tick + deltaTicks;
        const start: TimelinePosDto =
          clip.start.type === "ticks"
            ? { type: "ticks", value: Math.round(newTick) }
            : { type: "samples", value: deltaTicks === 0 ? clip.start.value : Math.round(crdt.tickToSample(newTick)) };
        return { clipId: clip.id, start, trackId: allOnAudio ? lanes[lane + laneDelta].id : clip.track_id };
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

  const beginDrag = (
    hit: TimelineHit,
    x: number,
    y: number,
    shiftKey: boolean,
  ): { move(x: number, y: number): void; end(moved: boolean): void } => {
    switch (hit.kind) {
      case "loop":
        return beginLoopDrag(hit.part, x);
      case "ruler":
        controller.seekToSample(snapSample(x));
        return { move: (px) => controller.seekToSample(snapSample(px)), end: () => undefined };
      case "fade":
        if (snapshotRef.current.role === "editor") return beginFadeDrag(hit.box, hit.edge);
        return beginClipDrag(hit.box, x, shiftKey);
      case "clip":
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
    if (e.button !== 0 || dragRef.current) return;
    const [x, y] = localPoint(e);
    const hit = hitAt(currentView(), x, y);
    dragRef.current = {
      pointerId: e.pointerId,
      startX: x,
      startY: y,
      moved: false,
      ...beginDrag(hit, x, y, e.shiftKey),
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // The pointer is already gone; its `lostpointercapture` will not come, `pointerup` will.
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const [x, y] = localPoint(e);
    const drag = dragRef.current;
    if (!drag) {
      const hit = hitAt(currentView(), x, y);
      hoveredClipIdRef.current = hit.kind === "clip" || hit.kind === "fade" ? hit.box.clip.id : null;
      e.currentTarget.style.cursor = cursorFor(hit, snapshotRef.current.role === "editor");
      return;
    }
    if (e.pointerId !== drag.pointerId) return;
    drag.moved ||= Math.hypot(x - drag.startX, y - drag.startY) >= DRAG_THRESHOLD_PX;
    if (drag.moved) drag.move(x, y);
  };

  const finishDrag = (e: React.PointerEvent<HTMLCanvasElement>, commit: boolean) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    dragRef.current = null;
    if (commit) drag.end(drag.moved);
    draftRef.current = EMPTY_DRAFT;
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const file = e.dataTransfer.files[0];
    if (!file) return;
    const [x, y] = localPoint(e);
    const track = trackAtY(currentView(), snapshotRef.current.song, y);
    void controller.importAudioFile(file, track?.id ?? null, snapSample(x));
  };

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
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(e) => finishDrag(e, true)}
        onPointerCancel={(e) => finishDrag(e, false)}
        onLostPointerCapture={(e) => finishDrag(e, false)}
        onPointerLeave={() => {
          hoveredClipIdRef.current = null;
        }}
      />
    </div>
  );
};

function cursorFor(hit: TimelineHit, isEditor: boolean): string {
  if (hit.kind === "loop") return hit.part === "start" || hit.part === "end" ? "ew-resize" : "pointer";
  if (hit.kind === "fade" && isEditor) return "ew-resize";
  if (hit.kind === "clip" && isEditor) return "grab";
  return "default";
}
