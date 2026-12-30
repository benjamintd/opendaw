/** The `Clip` tab: zoomable waveform editor, clip gain/fade/name/mute controls, and embedded audio quantize. */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  CANONICAL_SAMPLE_RATE_HZ,
  MAX_SONG_SAMPLES,
  MAX_SONG_TICKS,
  type AssetHash,
  type AudioClipDto,
  type EntityId,
  type TelemetryView,
  type TimelinePosDto,
} from "../contracts";
import {
  QUANTIZE_DEFAULTS,
  QUANTIZE_LIMITS,
  type AudioQuantizePreview,
  type AudioQuantizer,
  type AudioQuantizeSettings,
} from "../state/audioQuantize";
import { clipStartSample } from "../state/clips";
import type { DawController, DawUiSnapshot, SnapGrid } from "../state/dawStore";
import { drawAudioClipEditor } from "./audioClipEditorRenderer";
import {
  EMPTY_CLIP_EDITOR_DRAFT,
  activeClipGeometry,
  clampClipScrollTick,
  clipXToSample,
  clipXToTick,
  createClipEditorView,
  fitClipsToViewport,
  hitTestClipEditor,
  zoomClipViewport,
  type ClipEditorDraft,
  type ClipEditorHit,
  type ClipEditorView,
  type ClipEditorViewport,
} from "./audioClipEditorView";
import { Button, IconButton } from "./controls/Button";
import { Select, type SelectOption } from "./controls/Select";
import { Slider } from "./controls/Slider";
import { EditableReadout } from "./FaderControl";
import { Renamable } from "./InlineRename";
import { formatDb, formatMs, formatPercent, parseDb, parseParamValue } from "./meters";
import { isTextInputTarget } from "./shortcuts";
import { isMacContextClick, isSnapBypassed, resolveDragTick } from "./snapBypass";
import { createParamTaper } from "./tapers";
import type { TimelineLink } from "./timelineLink";
import { CLIP_GAIN_TAPER, maxAudioTrimLength } from "./timelineView";
import { DRAG_GUARD, useDragValue, type DragSink } from "./useDragValue";
import "./audioClipEditor.css";

const SAMPLES_PER_MS = CANONICAL_SAMPLE_RATE_HZ / 1000;
const DRAG_THRESHOLD_PX = 3;
const WHEEL_ZOOM_PER_PX = 0.005;
const WHEEL_LINE_PX = 16;
const BUTTON_ZOOM_FACTOR = 1.4;

type QuantizeGridChoice = Exclude<SnapGrid, "off">;

const QUANTIZE_GRID_OPTIONS: ReadonlyArray<SelectOption<QuantizeGridChoice>> = [
  { value: "1bar", label: "1 bar" },
  { value: "1/4", label: "1/4" },
  { value: "1/8", label: "1/8" },
  { value: "1/16", label: "1/16" },
];

const QUANTIZE_SLIDERS: ReadonlyArray<{
  key: keyof AudioQuantizeSettings;
  label: string;
  format(value: number): string;
}> = [
  { key: "thresholdPct", label: "Threshold", format: formatPercent },
  { key: "strengthPct", label: "Strength", format: formatPercent },
  { key: "swingPct", label: "Swing", format: formatPercent },
  { key: "crossfadeMs", label: "Crossfade", format: (ms) => `${ms} ms` },
];

interface ClipDragMods {
  readonly bypassSnap: boolean;
}

interface ClipCanvasDrag {
  pointerId: number;
  kind: ClipEditorHit["kind"];
  startX: number;
  startY: number;
  moved: boolean;
  move(x: number, y: number, mods: ClipDragMods): void;
  end(moved: boolean): void;
}

export interface AudioClipEditorProps {
  controller: DawController;
  snapshot: DawUiSnapshot;
  /** Non-empty list of selected audio clips in selection order; last entry is the active clip. */
  clips: readonly AudioClipDto[];
  timeline: TimelineLink;
}

export const AudioClipEditor: React.FC<AudioClipEditorProps> = ({
  controller,
  snapshot,
  clips,
  timeline,
}) => {
  const activeClip = clips[clips.length - 1];
  const selectedIds = useMemo(() => clips.map((c) => c.id), [clips]);
  const selectionKey = selectedIds.join(",");
  const isEditor = snapshot.role === "editor";
  const track =
    snapshot.song.tracks[activeClip.track_id] ??
    Object.values(snapshot.song.tracks).find((t) => !t.deleted)!;
  const asset = snapshot.song.audio_assets[activeClip.asset_hash];
  const allMuted = clips.every((c) => c.mute);
  const quantizePreview =
    snapshot.audioQuantize && snapshot.audioQuantize.clipId === activeClip.id
      ? snapshot.audioQuantize
      : null;

  const [renaming, setRenaming] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const peaksRef = useRef(new Map<AssetHash, Int16Array>());
  /** `null` to frame the clips again. */
  const viewportRef = useRef<ClipEditorViewport | null>(null);
  /** The width that the clips were framed for, until the user zooms or scrolls. */
  const fittedWidthRef = useRef<number | null>(null);
  const draftRef = useRef<ClipEditorDraft>(EMPTY_CLIP_EDITOR_DRAFT);
  const dragRef = useRef<ClipCanvasDrag | null>(null);
  const hoveredHitRef = useRef<ClipEditorHit | null>(null);
  const lastTransportSampleRef = useRef(0);
  const paintedRef = useRef<readonly unknown[]>([]);
  const shownStartRef = useRef<{ clipId: EntityId; startSample: number } | null>(null);

  const latestRef = useRef({ snapshot, clips, activeClip, track, isEditor, quantizePreview });
  latestRef.current = { snapshot, clips, activeClip, track, isEditor, quantizePreview };

  // Reset rename and auto-fit viewport whenever the clip selection changes (including after quantize slicing).
  useLayoutEffect(() => {
    setRenaming(false);
    viewportRef.current = null;
    draftRef.current = EMPTY_CLIP_EDITOR_DRAFT;
    dragRef.current = null;
  }, [selectionKey]);

  // Load waveform peaks for every asset in the song (retried when hydration changes).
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

  const currentView = useCallback((): ClipEditorView => {
    const canvas = canvasRef.current;
    const widthPx = canvas?.clientWidth || 800;
    const heightPx = canvas?.clientHeight || 240;
    // Also when the quantize settings take or give back some width.
    if (!viewportRef.current || (fittedWidthRef.current !== null && fittedWidthRef.current !== widthPx)) {
      fittedWidthRef.current = widthPx;
      viewportRef.current = fitClipsToViewport(latestRef.current.clips, controller.crdt, widthPx);
    }
    return createClipEditorView({ widthPx, heightPx }, viewportRef.current, controller.crdt);
  }, [controller]);

  const paintCanvas = useCallback(
    (transportSample: number) => {
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext("2d");
      if (!canvas || !ctx) return;
      const {
        snapshot: snap,
        clips: curClips,
        activeClip: curActive,
        track: curTrack,
        isEditor: curEditor,
        quantizePreview: curQuantize,
      } = latestRef.current;
      const view = currentView();
      const dpr = Math.max(1, globalThis.devicePixelRatio || 1);
      // Every frame of the app comes here; most change nothing.
      const inputs = [
        snap,
        curClips,
        view.scrollTick,
        view.pxPerTick,
        view.widthPx,
        view.heightPx,
        dpr,
        draftRef.current,
        hoveredHitRef.current,
        peaksRef.current.size,
        transportSample,
      ];
      const painted = paintedRef.current;
      if (inputs.length === painted.length && inputs.every((value, i) => value === painted[i])) return;
      paintedRef.current = inputs;
      const pxW = Math.round(view.widthPx * dpr);
      const pxH = Math.round(view.heightPx * dpr);
      if (canvas.width !== pxW || canvas.height !== pxH) {
        canvas.width = pxW;
        canvas.height = pxH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawAudioClipEditor(ctx, {
        view,
        song: snap.song,
        clips: curClips,
        activeClip: curActive,
        track: curTrack,
        peaksByHash: peaksRef.current,
        unhydratedAssets: snap.unhydratedAssets,
        draft: draftRef.current,
        quantizePreview: curQuantize,
        transportSample,
        isEditor: curEditor,
        hoveredHit: hoveredHitRef.current,
      });
    },
    [currentView],
  );

  // Sync to the app's single 60 Hz rAF loop for smooth playhead, scrolling, zooming, and live drags.
  useEffect(() => {
    const onFrame = (telemetry: TelemetryView) => {
      lastTransportSampleRef.current = telemetry.transportSample;
      paintCanvas(telemetry.transportSample);
    };
    timeline.frameListeners.add(onFrame);
    return () => void timeline.frameListeners.delete(onFrame);
  }, [timeline, paintCanvas]);

  // Paint immediately on React updates (e.g. quantize preview or clip changes).
  useLayoutEffect(() => {
    // A clip that was moved out of sight, on the timeline or by someone else, is framed again.
    const startSample = clipStartSample(activeClip, controller.crdt);
    const shown = shownStartRef.current;
    shownStartRef.current = { clipId: activeClip.id, startSample };
    if (shown?.clipId === activeClip.id && shown.startSample !== startSample && !dragRef.current) {
      const view = currentView();
      const { leftX, rightX } = activeClipGeometry(view, activeClip, asset, EMPTY_CLIP_EDITOR_DRAFT);
      if (rightX < 0 || leftX > view.widthPx) viewportRef.current = null;
    }
    paintCanvas(lastTransportSampleRef.current);
  }, [snapshot, clips, activeClip, asset, controller, currentView, paintCanvas]);

  // Non-passive wheel listener for smooth horizontal scrolling & Cmd/Ctrl-wheel zooming around cursor.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const view = currentView();
      const unit = e.deltaMode === 1 ? WHEEL_LINE_PX : 1;
      const dx = e.deltaX * unit;
      const dy = e.deltaY * unit;
      const rect = canvas.getBoundingClientRect();
      const anchorX = e.clientX - rect.left;
      const { clips: curClips, activeClip: curActive, snapshot: curSnap } = latestRef.current;
      const curAsset = curSnap.song.audio_assets[curActive.asset_hash];

      let next: ClipEditorViewport;
      if (e.metaKey || e.ctrlKey) {
        next = zoomClipViewport(view, Math.exp(-dy * WHEEL_ZOOM_PER_PX), anchorX);
      } else {
        const scrollPx = Math.abs(dx) > Math.abs(dy) ? dx : dy;
        next = {
          pxPerTick: view.pxPerTick,
          scrollTick: view.scrollTick + scrollPx / view.pxPerTick,
        };
      }
      fittedWidthRef.current = null;
      viewportRef.current = clampClipScrollTick(
        next,
        curClips,
        curAsset,
        curActive,
        controller.crdt,
        view.widthPx,
      );
      paintCanvas(lastTransportSampleRef.current);
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [controller, currentView, paintCanvas]);

  const zoomBy = (factor: number) => {
    const view = currentView();
    const next = zoomClipViewport(view, factor, view.widthPx / 2);
    fittedWidthRef.current = null;
    viewportRef.current = clampClipScrollTick(next, clips, asset, activeClip, controller.crdt, view.widthPx);
    paintCanvas(lastTransportSampleRef.current);
  };

  const fitView = () => {
    viewportRef.current = null;
    paintCanvas(lastTransportSampleRef.current);
  };

  const setDraft = useCallback(
    (partial: Partial<ClipEditorDraft>) => {
      draftRef.current = { ...EMPTY_CLIP_EDITOR_DRAFT, ...partial };
      paintCanvas(lastTransportSampleRef.current);
    },
    [paintCanvas],
  );

  const clearDraft = useCallback(() => {
    draftRef.current = EMPTY_CLIP_EDITOR_DRAFT;
    paintCanvas(lastTransportSampleRef.current);
  }, [paintCanvas]);

  const localPoint = (e: { clientX: number; clientY: number }): [number, number] => {
    const rect = canvasRef.current!.getBoundingClientRect();
    return [e.clientX - rect.left, e.clientY - rect.top];
  };

  const seekAtX = (x: number, bypassSnap: boolean) => {
    const rawTick = clipXToTick(currentView(), x);
    const tick = Math.min(MAX_SONG_TICKS, Math.max(0, resolveDragTick(controller, rawTick, bypassSnap)));
    const sample = Math.min(MAX_SONG_SAMPLES, Math.max(0, controller.crdt.tickToSample(tick)));
    controller.seekToSample(sample);
  };

  const beginTrimDrag = (clip: AudioClipDto, edge: "left" | "right") => {
    const curAsset = latestRef.current.snapshot.song.audio_assets[clip.asset_hash];
    if (!curAsset) return { move: () => undefined, end: () => undefined };
    const origStart = clipStartSample(clip, controller.crdt);
    const origOffset = clip.asset_offset_samples;
    const origLen = clip.length_samples;
    const origEnd = origStart + origLen;
    let commitTarget: { start?: TimelinePosDto; deltaSamples?: number; lengthSamples?: number } | null = null;

    const move = (x: number, _y: number, mods: ClipDragMods) => {
      const view = currentView();
      const snappedTick = Math.max(0, resolveDragTick(controller, clipXToTick(view, x), mods.bypassSnap));
      const targetSample = Math.round(controller.crdt.tickToSample(snappedTick));

      if (edge === "left") {
        const minD = Math.max(-origStart, -origOffset);
        const maxD = origLen - 1;
        let actualD: number;
        let startPos: TimelinePosDto;
        if (clip.start.type === "ticks") {
          const rawD = targetSample - origStart;
          actualD = Math.min(maxD, Math.max(minD, rawD));
          startPos =
            rawD === actualD
              ? { type: "ticks", value: snappedTick }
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
          trim: {
            clipId: clip.id,
            startSample: origStart + actualD,
            endSample: origEnd,
            assetOffsetSamples: origOffset + actualD,
            fadeInSamples: newFadeIn,
            fadeOutSamples: newFadeOut,
          },
        });
      } else {
        const maxLen = maxAudioTrimLength(curAsset.total_samples, origOffset, origStart);
        const newLen = Math.min(maxLen, Math.max(1, targetSample - origStart));
        const newFadeOut = Math.min(clip.fade_out_samples, Math.max(0, newLen - clip.fade_in_samples));
        const newFadeIn = Math.min(clip.fade_in_samples, Math.max(0, newLen - newFadeOut));
        commitTarget = { lengthSamples: newLen };
        setDraft({
          trim: {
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
    };
    return { move, end };
  };

  const beginFadeDrag = (clip: AudioClipDto, edge: "in" | "out") => {
    const startSample = clipStartSample(clip, controller.crdt);
    const other = edge === "in" ? clip.fade_out_samples : clip.fade_in_samples;
    let nextSamples: number | null = null;
    const move = (x: number, _y: number, mods: ClipDragMods) => {
      const tick = Math.max(0, resolveDragTick(controller, clipXToTick(currentView(), x), mods.bypassSnap));
      const at = Math.round(controller.crdt.tickToSample(tick)) - startSample;
      const raw = edge === "in" ? at : clip.length_samples - at;
      nextSamples = Math.round(Math.min(Math.max(0, clip.length_samples - other), Math.max(0, raw)));
      setDraft({ fade: { clipId: clip.id, edge, samples: nextSamples } });
    };
    const end = (moved: boolean) => {
      if (moved && nextSamples !== null) void controller.setClipFade(clip.id, edge, nextSamples);
    };
    return { move, end };
  };

  const beginSlipDrag = (clip: AudioClipDto, startX: number) => {
    const curAsset = latestRef.current.snapshot.song.audio_assets[clip.asset_hash];
    if (!curAsset) return { move: () => undefined, end: () => undefined };
    const maxOffset = Math.max(0, curAsset.total_samples - clip.length_samples);
    const grabSample = clipXToSample(currentView(), startX);
    let nextOffset: number | null = null;
    const move = (x: number) => {
      const deltaSamples = clipXToSample(currentView(), x) - grabSample;
      nextOffset = Math.min(maxOffset, Math.max(0, Math.round(clip.asset_offset_samples - deltaSamples)));
      setDraft({ slip: { clipId: clip.id, assetOffsetSamples: nextOffset } });
    };
    const end = (moved: boolean) => {
      if (moved && nextOffset !== null) void controller.slipAudioClip(clip.id, nextOffset);
    };
    return { move, end };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0 || isMacContextClick(e) || dragRef.current) return;
    const [x, y] = localPoint(e);
    const view = currentView();
    const { activeClip: curActive, snapshot: curSnap, isEditor: curEditor } = latestRef.current;
    const curAsset = curSnap.song.audio_assets[curActive.asset_hash];
    const hit = hitTestClipEditor(view, curActive, curAsset, draftRef.current, x, y);

    if (hit.kind === "ruler") {
      seekAtX(x, isSnapBypassed(e));
      dragRef.current = {
        pointerId: e.pointerId,
        kind: "ruler",
        startX: x,
        startY: y,
        moved: false,
        move: (px, _py, mods) => seekAtX(px, mods.bypassSnap),
        end: () => undefined,
      };
    } else if (!curEditor) {
      return;
    } else if (hit.kind === "trim") {
      dragRef.current = {
        pointerId: e.pointerId,
        kind: "trim",
        startX: x,
        startY: y,
        moved: false,
        ...beginTrimDrag(curActive, hit.edge),
      };
    } else if (hit.kind === "fade") {
      dragRef.current = {
        pointerId: e.pointerId,
        kind: "fade",
        startX: x,
        startY: y,
        moved: false,
        ...beginFadeDrag(curActive, hit.edge),
      };
    } else if (hit.kind === "body") {
      dragRef.current = {
        pointerId: e.pointerId,
        kind: "body",
        startX: x,
        startY: y,
        moved: false,
        ...beginSlipDrag(curActive, x),
      };
    } else {
      return;
    }

    if (dragRef.current.kind === "body") {
      e.currentTarget.style.cursor = "grabbing";
    }
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Pointer capture may not be supported in synthetic test environments.
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const [x, y] = localPoint(e);
    const drag = dragRef.current;
    if (!drag) {
      const view = currentView();
      const { activeClip: curActive, snapshot: curSnap, isEditor: curEditor } = latestRef.current;
      const curAsset = curSnap.song.audio_assets[curActive.asset_hash];
      const hit = hitTestClipEditor(view, curActive, curAsset, draftRef.current, x, y);
      hoveredHitRef.current = hit;
      e.currentTarget.style.cursor = cursorForClipHit(hit, curEditor);
      return;
    }
    if (e.pointerId !== drag.pointerId) return;
    drag.moved ||= Math.hypot(x - drag.startX, y - drag.startY) >= DRAG_THRESHOLD_PX;
    if (drag.moved) drag.move(x, y, { bypassSnap: isSnapBypassed(e) });
  };

  const finishDrag = (e: React.PointerEvent<HTMLCanvasElement>, commit: boolean) => {
    const drag = dragRef.current;
    if (!drag || e.pointerId !== drag.pointerId) return;
    dragRef.current = null;
    if (commit) drag.end(drag.moved);
    clearDraft();
    e.currentTarget.style.cursor = cursorForClipHit(hoveredHitRef.current, latestRef.current.isEditor);
  };

  const maxFadeInSamples = Math.max(0, activeClip.length_samples - activeClip.fade_out_samples);
  const maxFadeOutSamples = Math.max(0, activeClip.length_samples - activeClip.fade_in_samples);

  return (
    <div className="daw-clip-editor" data-testid="audio-clip-editor">
      <div className="daw-clip-editor__toolbar">
        <div className="daw-clip-editor__identity">
          <Renamable
            name={activeClip.name}
            ariaLabel="Clip name"
            className="daw-clip-editor__name"
            editing={renaming}
            disabled={!isEditor}
            onEditingChange={setRenaming}
            onCommit={(name) => void controller.renameClip(activeClip.id, name)}
          />
          {clips.length > 1 && (
            <span className="daw-clip-editor__count" data-testid="clip-editor-selection-count">
              {`${clips.length} clips`}
            </span>
          )}
          <Button
            size="sm"
            on={allMuted}
            disabled={!isEditor}
            aria-label="Mute clip"
            tip={allMuted ? "Unmute clip" : "Mute clip"}
            testId="clip-mute-btn"
            onClick={() => void controller.toggleClipsMute(selectedIds)}
          >
            Mute
          </Button>
        </div>

        <div className="daw-clip-editor__controls">
          <ClipGainControl
            controller={controller}
            clipId={activeClip.id}
            targetClipIds={selectedIds}
            gainDb={activeClip.gain_db}
            disabled={!isEditor}
            onDraftChange={(db) =>
              db === null ? clearDraft() : setDraft({ gain: { clipId: activeClip.id, gainDb: db } })
            }
          />
          <ClipFadeControl
            label="Fade In"
            edge="in"
            samples={activeClip.fade_in_samples}
            maxSamples={maxFadeInSamples}
            disabled={!isEditor}
            testId="clip-fade-in"
            onDraftChange={(samples) =>
              samples === null
                ? clearDraft()
                : setDraft({ fade: { clipId: activeClip.id, edge: "in", samples } })
            }
            onCommit={(samples) => void controller.setClipFade(activeClip.id, "in", samples)}
          />
          <ClipFadeControl
            label="Fade Out"
            edge="out"
            samples={activeClip.fade_out_samples}
            maxSamples={maxFadeOutSamples}
            disabled={!isEditor}
            testId="clip-fade-out"
            onDraftChange={(samples) =>
              samples === null
                ? clearDraft()
                : setDraft({ fade: { clipId: activeClip.id, edge: "out", samples } })
            }
            onCommit={(samples) => void controller.setClipFade(activeClip.id, "out", samples)}
          />
        </div>

        <div className="daw-clip-editor__actions">
          <IconButton size="sm" quiet label="Zoom out waveform" tip="Zoom out" onClick={() => zoomBy(1 / BUTTON_ZOOM_FACTOR)}>
            −
          </IconButton>
          <Button size="sm" quiet tip="Fit clip in view" onClick={fitView}>
            Fit
          </Button>
          <IconButton size="sm" quiet label="Zoom in waveform" tip="Zoom in" onClick={() => zoomBy(BUTTON_ZOOM_FACTOR)}>
            +
          </IconButton>
          <Button
            size="sm"
            className="daw-clip-editor__quantize-btn"
            on={Boolean(quantizePreview)}
            disabled={!isEditor}
            tip="Quantize audio (Q)"
            testId="clip-quantize-toggle"
            onClick={() => {
              if (quantizePreview) controller.audioQuantizer.close();
              else controller.audioQuantizer.open(activeClip.id);
            }}
          >
            Quantize <kbd>Q</kbd>
          </Button>
        </div>
      </div>

      <div className="daw-clip-editor__body">
        <div className="daw-clip-editor__waveform-wrap">
          <canvas
            ref={canvasRef}
            className="daw-clip-editor__canvas"
            data-testid="audio-clip-waveform"
            role="img"
            aria-label="Audio clip waveform"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={(e) => finishDrag(e, true)}
            onPointerCancel={(e) => finishDrag(e, false)}
            onLostPointerCapture={(e) => finishDrag(e, false)}
            onPointerLeave={() => {
              hoveredHitRef.current = null;
            }}
          />
        </div>
        {quantizePreview && (
          <ClipQuantizeSection
            controller={controller}
            quantizer={controller.audioQuantizer}
            preview={quantizePreview}
            snapGrid={snapshot.snapGrid}
            disabled={!isEditor}
          />
        )}
      </div>
    </div>
  );
};

interface ClipGainControlProps {
  controller: DawController;
  clipId: EntityId;
  targetClipIds: readonly EntityId[];
  gainDb: number;
  disabled: boolean;
  onDraftChange(gainDb: number | null): void;
}

const ClipGainControl: React.FC<ClipGainControlProps> = ({
  controller,
  clipId,
  targetClipIds,
  gainDb,
  disabled,
  onDraftChange,
}) => {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const readoutRef = useRef<HTMLSpanElement | null>(null);
  const latest = useRef({ controller, clipId, targetClipIds, gainDb, disabled, onDraftChange });
  latest.current = { controller, clipId, targetClipIds, gainDb, disabled, onDraftChange };

  const sink = useMemo((): DragSink => {
    let activeIds: readonly EntityId[] = [];
    let last = 0;
    let dirty = false;
    return {
      begin() {
        if (latest.current.disabled) return false;
        activeIds = [...latest.current.targetClipIds];
        last = latest.current.gainDb;
        dirty = false;
        return activeIds.length > 0;
      },
      update(next) {
        const db = Math.fround(next);
        last = db;
        dirty = true;
        latest.current.controller.previewClipsGain(activeIds, db);
        latest.current.onDraftChange(db);
      },
      end() {
        latest.current.onDraftChange(null);
        if (dirty) {
          void latest.current.controller.setClipsGain(activeIds, last);
        } else if (activeIds.length > 0) {
          latest.current.controller.clearClipsGainPreview(activeIds);
        }
        activeIds = [];
        dirty = false;
      },
    };
  }, []);

  const paint = useCallback((u: number, text: string) => {
    trackRef.current?.style.setProperty("--fader-pos", `${(u * 100).toFixed(2)}%`);
    if (readoutRef.current) readoutRef.current.textContent = text;
  }, []);

  const { sliderRef, latestValueRef, sliderProps, set } = useDragValue({
    taper: CLIP_GAIN_TAPER,
    value: gainDb,
    defaultValue: 0,
    formatValue: formatDb,
    disabled,
    axis: "x",
    range: trackRef,
    jumpToPress: true,
    sink,
    paint,
  });

  const parseGain = useCallback((text: string) => parseDb(text, CLIP_GAIN_TAPER.min), []);

  return (
    <div className="daw-clip-editor__control" {...DRAG_GUARD}>
      <span className="daw-clip-editor__label">Gain</span>
      <div className="daw-clip-editor__slider-wrap">
        <div
          ref={sliderRef}
          {...sliderProps}
          aria-label="Clip Gain"
          aria-orientation="horizontal"
          data-testid="clip-gain-slider"
          className={`daw-fader daw-fader--horizontal ${disabled ? "daw-fader--disabled" : ""}`}
        >
          <div ref={trackRef} className="daw-fader__track">
            <div className="daw-fader__fill" />
            <div className="daw-fader__thumb" />
          </div>
        </div>
        <EditableReadout
          spanRef={readoutRef}
          valueRef={latestValueRef}
          formatValue={formatDb}
          parseValue={parseGain}
          min={CLIP_GAIN_TAPER.min}
          max={CLIP_GAIN_TAPER.max}
          disabled={disabled}
          ariaLabel="Clip Gain value"
          className="daw-fader__readout"
          editableClassName="daw-fader__readout--editable"
          inputClassName="daw-readout-input"
          testId="clip-gain-readout"
          onCommit={set}
        />
      </div>
    </div>
  );
};

interface ClipFadeControlProps {
  label: string;
  edge: "in" | "out";
  samples: number;
  maxSamples: number;
  disabled: boolean;
  testId: string;
  onDraftChange(samples: number | null): void;
  onCommit(samples: number): void;
}

const ClipFadeControl: React.FC<ClipFadeControlProps> = ({
  label,
  edge,
  samples,
  maxSamples,
  disabled,
  testId,
  onDraftChange,
  onCommit,
}) => {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const readoutRef = useRef<HTMLSpanElement | null>(null);
  const maxMs = Math.max(0, maxSamples / SAMPLES_PER_MS);
  const valueMs = Math.min(maxMs, Math.max(0, samples / SAMPLES_PER_MS));
  const effectiveDisabled = disabled || maxSamples <= 0;

  const taper = useMemo(
    () =>
      createParamTaper({
        param_id: 0,
        key: `fade_${edge}`,
        name: label,
        unit: "ms",
        min: 0,
        max: Math.max(1, maxMs),
        default: 0,
        step: null,
      }),
    [edge, label, maxMs],
  );

  const latest = useRef({ effectiveDisabled, maxSamples, samples, onDraftChange, onCommit });
  latest.current = { effectiveDisabled, maxSamples, samples, onDraftChange, onCommit };

  const sink = useMemo((): DragSink => {
    let lastSamples = 0;
    let dirty = false;
    return {
      begin() {
        if (latest.current.effectiveDisabled) return false;
        lastSamples = latest.current.samples;
        dirty = false;
        return true;
      },
      update(ms) {
        lastSamples = Math.min(latest.current.maxSamples, Math.max(0, Math.round(ms * SAMPLES_PER_MS)));
        dirty = true;
        latest.current.onDraftChange(lastSamples);
      },
      end() {
        latest.current.onDraftChange(null);
        if (dirty && lastSamples !== latest.current.samples) {
          latest.current.onCommit(lastSamples);
        }
        dirty = false;
      },
    };
  }, []);

  const paint = useCallback((u: number, text: string) => {
    trackRef.current?.style.setProperty("--fader-pos", `${(u * 100).toFixed(2)}%`);
    if (readoutRef.current) readoutRef.current.textContent = text;
  }, []);

  const { sliderRef, latestValueRef, sliderProps, set } = useDragValue({
    taper,
    value: valueMs,
    defaultValue: 0,
    formatValue: formatMs,
    disabled: effectiveDisabled,
    axis: "x",
    range: trackRef,
    jumpToPress: true,
    sink,
    paint,
  });

  const parseFade = useCallback((text: string) => parseParamValue("ms", text, 0), []);

  return (
    <div className="daw-clip-editor__control" {...DRAG_GUARD}>
      <span className="daw-clip-editor__label">{label}</span>
      <div className="daw-clip-editor__slider-wrap daw-clip-editor__slider-wrap--fade">
        <div
          ref={sliderRef}
          {...sliderProps}
          aria-label={label}
          aria-orientation="horizontal"
          data-testid={`${testId}-slider`}
          className={`daw-fader daw-fader--horizontal ${effectiveDisabled ? "daw-fader--disabled" : ""}`}
        >
          <div ref={trackRef} className="daw-fader__track">
            <div className="daw-fader__fill" />
            <div className="daw-fader__thumb" />
          </div>
        </div>
        <EditableReadout
          spanRef={readoutRef}
          valueRef={latestValueRef}
          formatValue={formatMs}
          parseValue={parseFade}
          min={0}
          max={maxMs}
          disabled={effectiveDisabled}
          ariaLabel={`${label} value`}
          className="daw-fader__readout"
          editableClassName="daw-fader__readout--editable"
          inputClassName="daw-readout-input"
          testId={`${testId}-readout`}
          onCommit={set}
        />
      </div>
    </div>
  );
};

interface ClipQuantizeSectionProps {
  controller: DawController;
  quantizer: AudioQuantizer;
  preview: AudioQuantizePreview;
  snapGrid: SnapGrid;
  disabled: boolean;
}

const ClipQuantizeSection: React.FC<ClipQuantizeSectionProps> = ({
  controller,
  quantizer,
  preview,
  snapGrid,
  disabled,
}) => {
  // Capture-phase shortcuts while Quantize is active: Escape closes, Enter applies.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (isTextInputTarget(target) || target?.closest('[role="menu"]') || target?.closest('[role="listbox"]')) return;
      if (e.key === "Escape") quantizer.close();
      else if (e.key === "Enter" && !target?.closest("button")) void quantizer.apply();
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [quantizer]);

  const { onsets, cuts, problem, failed, percent } = preview;
  const effectiveGrid: QuantizeGridChoice = snapGrid === "off" ? "1/16" : snapGrid;

  return (
    <div
      className="daw-clip-editor__quantize"
      role="region"
      aria-label="Quantize Audio"
      data-testid="audio-quantize"
    >
      <div className="daw-clip-editor__quantize-header">
        <span>Quantize</span>
      </div>
      <div className="daw-clip-editor__quantize-row">
        <span className="daw-clip-editor__quantize-label">Grid</span>
        <Select<QuantizeGridChoice>
          size="sm"
          className="daw-clip-editor__quantize-grid"
          label="Quantize grid"
          disabled={disabled}
          value={effectiveGrid}
          options={QUANTIZE_GRID_OPTIONS}
          onChange={(grid) => controller.setSnapGrid(grid)}
        />
      </div>
      {QUANTIZE_SLIDERS.map(({ key, label, format }) => (
        <div key={key} className="daw-clip-editor__quantize-row">
          <span className="daw-clip-editor__quantize-label">{label}</span>
          <Slider
            label={label}
            {...QUANTIZE_LIMITS[key]}
            step={1}
            defaultValue={QUANTIZE_DEFAULTS[key]}
            value={preview[key]}
            disabled={disabled}
            onChange={(value) => quantizer.set({ [key]: value })}
            formatValue={format}
            showValue
          />
        </div>
      ))}
      {problem ? (
        <div className="daw-clip-editor__quantize-problem" role="alert">
          {problem}
        </div>
      ) : (
        <div className="daw-clip-editor__quantize-status" data-testid="audio-quantize-status">
          {onsets ? `${cuts.size} ${cuts.size === 1 ? "slice" : "slices"}` : `Analyzing ${formatPercent(percent)}`}
        </div>
      )}
      <div className="daw-clip-editor__quantize-actions">
        <Button size="sm" quiet onClick={() => quantizer.close()}>
          Cancel
        </Button>
        {failed ? (
          <Button size="sm" disabled={disabled} onClick={() => quantizer.retry()}>
            Retry
          </Button>
        ) : (
          <Button size="sm" disabled={disabled || !onsets || problem !== null} onClick={() => void quantizer.apply()}>
            Apply
          </Button>
        )}
      </div>
    </div>
  );
};

function cursorForClipHit(hit: ClipEditorHit | null, isEditor: boolean): string {
  if (!hit) return "default";
  if (hit.kind === "ruler") return "pointer";
  if (!isEditor) return "default";
  if (hit.kind === "trim" || hit.kind === "fade") return "ew-resize";
  if (hit.kind === "body") return "grab";
  return "default";
}
