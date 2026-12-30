/** Pure Canvas 2D renderer for the Audio Clip Editor (ADR 0008 tokens, 60 Hz zero-alloc hot path). */

import {
  CANONICAL_SAMPLE_RATE_HZ,
  PPQ,
  type AssetHash,
  type AudioClipDto,
  type SongStateDto,
  type TrackDto,
} from "../contracts";
import type { AudioQuantizePreview } from "../state/audioQuantize";
import { ticksPerBar, ticksPerBeat } from "../state/dawStore";
import {
  CLIP_EDITOR_FADE_HANDLE_PX,
  activeClipGeometry,
  clipSampleToX,
  clipTickToX,
  clipXToSample,
  resolveClipEditorState,
  type ClipEditorDraft,
  type ClipEditorHit,
  type ClipEditorView,
} from "./audioClipEditorView";
import { formatDb, formatMs } from "./meters";
import {
  ALPHAS,
  COLORS,
  TYPOGRAPHY,
  hexWithAlpha,
  mixRgb24WithAlpha,
  rgb24WithAlpha,
  type LegalAlpha,
} from "./tokens";

const SAMPLES_PER_BIN = 256;
const SAMPLES_PER_MS = CANONICAL_SAMPLE_RATE_HZ / 1000;
const MIN_GRID_SPACING_PX = 8;
const MIN_BAR_LABEL_SPACING_PX = 36;
const HATCH_SPACING_PX = 10;
const QUANTIZE_HEAD_PX = 4;
const TRIM_PILL_W_PX = 4;
const TRIM_PILL_H_PX = 28;
const FONT_RULER = `${TYPOGRAPHY.textXs.sizePx}px ${TYPOGRAPHY.fontMono}`;
const FONT_BADGE = `500 ${TYPOGRAPHY.caption.sizePx}px ${TYPOGRAPHY.fontMono}`;

export interface ClipEditorScene {
  view: ClipEditorView;
  song: SongStateDto;
  /** All selected audio clips in selection order; the last entry is the active edited clip. */
  clips: readonly AudioClipDto[];
  activeClip: AudioClipDto;
  track: TrackDto;
  peaksByHash: ReadonlyMap<AssetHash, Int16Array>;
  unhydratedAssets: ReadonlySet<AssetHash>;
  draft: ClipEditorDraft;
  quantizePreview: AudioQuantizePreview | null;
  transportSample: number;
  isEditor: boolean;
  hoveredHit: ClipEditorHit | null;
}

export function drawAudioClipEditor(ctx: CanvasRenderingContext2D, scene: ClipEditorScene): void {
  const { view, song, clips, activeClip, track, peaksByHash, unhydratedAssets, draft, isEditor, hoveredHit } = scene;
  const { widthPx: w, heightPx: h, bodyTopPx, bodyHeightPx } = view;

  // 1. Canvas & waveform body background
  ctx.fillStyle = COLORS.surface.canvas;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = COLORS.surface.lane;
  ctx.fillRect(0, bodyTopPx, w, bodyHeightPx);

  // 2. Bar / beat / sub-beat grid in waveform body
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, bodyTopPx, w, bodyHeightPx);
  ctx.clip();

  drawClipGrid(ctx, song, view, bodyTopPx, h);

  // Center zero-crossing reference line
  const centerY = Math.floor(bodyTopPx + bodyHeightPx / 2) + 0.5;
  ctx.strokeStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.hairline);
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, centerY);
  ctx.lineTo(w, centerY);
  ctx.stroke();

  const samplesAtPx = buildSampleColumns(view);
  const activeAsset = song.audio_assets[activeClip.asset_hash];
  const activePeaks = activeAsset ? peaksByHash.get(activeAsset.peaks_hash) : undefined;
  const geom = activeClipGeometry(view, activeClip, activeAsset, draft);
  const activeGainLin = gainDbToLinear(geom.state.gainDb);

  // 3. Dimmed underlying recording across the full asset span (visible outside active clip boundaries)
  if (activeAsset) {
    const assetLeftX = clipSampleToX(view, geom.assetOriginSample);
    const assetRightX = clipSampleToX(view, geom.assetEndSample);
    const clampedLeft = Math.max(0, assetLeftX);
    const clampedRight = Math.min(w, assetRightX);
    if (clampedRight > clampedLeft) {
      ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.hairline);
      ctx.fillRect(clampedLeft, bodyTopPx, clampedRight - clampedLeft, bodyHeightPx);
      if (activePeaks) {
        ctx.fillStyle = mixRgb24WithAlpha(track.color_rgb, COLORS.surface.inkBright, 0.25, ALPHAS.muted);
        // The clip itself is painted over the middle.
        for (const [from, to] of [
          [clampedLeft, Math.min(clampedRight, geom.leftX)],
          [Math.max(clampedLeft, geom.rightX), clampedRight],
        ]) {
          if (to <= from) continue;
          drawWaveformPeaks(
            ctx,
            activePeaks,
            activeAsset.channels,
            samplesAtPx,
            { x: from, w: to - from, bodyY: bodyTopPx, bodyH: bodyHeightPx },
            -geom.assetOriginSample,
            activeGainLin,
          );
        }
      }
      // Subtle asset start/end hairline boundaries
      ctx.strokeStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.border);
      ctx.lineWidth = 1;
      if (assetLeftX >= 0 && assetLeftX <= w) vline(ctx, assetLeftX, bodyTopPx, h);
      if (assetRightX >= 0 && assetRightX <= w) vline(ctx, assetRightX, bodyTopPx, h);
    }
  }

  // 4. Other selected audio clips (e.g., all resulting slices after quantize)
  for (const clip of clips) {
    if (clip.id === activeClip.id) continue;
    const clipTrack = song.tracks[clip.track_id] ?? track;
    const clipAsset = song.audio_assets[clip.asset_hash];
    const clipPeaks = clipAsset ? peaksByHash.get(clipAsset.peaks_hash) : undefined;
    const st = resolveClipEditorState(clip, draft, view.tempo, true);
    const leftX = clipSampleToX(view, st.startSample);
    const rightX = Math.max(leftX + 1, clipSampleToX(view, st.endSample));
    if (rightX < 0 || leftX > w) continue;

    ctx.save();
    ctx.beginPath();
    ctx.rect(leftX, bodyTopPx, rightX - leftX, bodyHeightPx);
    ctx.clip();
    ctx.fillStyle = COLORS.surface.lane;
    ctx.fillRect(leftX, bodyTopPx, rightX - leftX, bodyHeightPx);
    if (clip.mute) ctx.globalAlpha = ALPHAS.muted;
    ctx.fillStyle = rgb24WithAlpha(clipTrack.color_rgb, ALPHAS.tint);
    ctx.fillRect(leftX, bodyTopPx, Math.max(1, rightX - leftX - 1), bodyHeightPx);
    if (clipAsset && clipPeaks) {
      ctx.fillStyle = mixRgb24WithAlpha(clipTrack.color_rgb, COLORS.surface.inkBright, 0.25, ALPHAS.secondary);
      drawWaveformPeaks(
        ctx,
        clipPeaks,
        clipAsset.channels,
        samplesAtPx,
        { x: leftX, w: rightX - leftX, bodyY: bodyTopPx, bodyH: bodyHeightPx },
        st.assetOffsetSamples - st.startSample,
        gainDbToLinear(st.gainDb),
      );
    }
    const fInX = st.fadeInSamples > 0 ? clipSampleToX(view, st.startSample + st.fadeInSamples) : leftX;
    const fOutX = st.fadeOutSamples > 0 ? clipSampleToX(view, st.endSample - st.fadeOutSamples) : rightX;
    drawFadeOverlay(ctx, leftX, fInX, bodyTopPx, bodyHeightPx);
    drawFadeOverlay(ctx, rightX, fOutX, bodyTopPx, bodyHeightPx);
    ctx.restore();

    ctx.strokeStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.borderStrong);
    ctx.lineWidth = 1;
    vline(ctx, leftX, bodyTopPx, h);
    vline(ctx, rightX, bodyTopPx, h);
  }

  // 5. Active audio clip (last selected)
  const clipW = Math.max(2, geom.rightX - geom.leftX);
  ctx.save();
  ctx.beginPath();
  ctx.rect(geom.leftX, bodyTopPx, clipW, bodyHeightPx);
  ctx.clip();

  // Opaque lane backdrop hides the dimmed recording underneath so bright waveform has clean contrast
  ctx.fillStyle = COLORS.surface.lane;
  ctx.fillRect(geom.leftX, bodyTopPx, clipW, bodyHeightPx);

  if (activeClip.mute) ctx.globalAlpha = ALPHAS.muted;
  ctx.fillStyle = rgb24WithAlpha(track.color_rgb, ALPHAS.tint);
  ctx.fillRect(geom.leftX, bodyTopPx, clipW, bodyHeightPx);

  // Zero-crossing line inside active clip
  ctx.strokeStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.border);
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(geom.leftX, centerY);
  ctx.lineTo(geom.rightX, centerY);
  ctx.stroke();

  if (activeAsset && activePeaks) {
    ctx.fillStyle = mixRgb24WithAlpha(track.color_rgb, COLORS.surface.inkBright, 0.25, ALPHAS.primary);
    drawWaveformPeaks(
      ctx,
      activePeaks,
      activeAsset.channels,
      samplesAtPx,
      { x: geom.leftX, w: clipW, bodyY: bodyTopPx, bodyH: bodyHeightPx },
      geom.state.assetOffsetSamples - geom.state.startSample,
      activeGainLin,
    );
  } else if (unhydratedAssets.has(activeClip.asset_hash)) {
    drawUnhydratedHatch(ctx, geom.leftX, bodyTopPx, clipW, bodyHeightPx, w);
  }

  // Fade-in & fade-out curves over waveform
  drawFadeOverlay(ctx, geom.leftX, geom.fadeInX, bodyTopPx, bodyHeightPx);
  drawFadeOverlay(ctx, geom.rightX, geom.fadeOutX, bodyTopPx, bodyHeightPx);
  ctx.restore();

  // 6. Quantize transients & projected quantized targets
  if (scene.quantizePreview && scene.quantizePreview.clipId === activeClip.id) {
    drawClipQuantizeOverlay(ctx, view, geom.state.startSample, scene.quantizePreview);
  }

  // 7. Active clip trim boundaries & handles
  const leftHighlight =
    draft.trim?.clipId === activeClip.id || (hoveredHit?.kind === "trim" && hoveredHit.edge === "left");
  const rightHighlight =
    draft.trim?.clipId === activeClip.id || (hoveredHit?.kind === "trim" && hoveredHit.edge === "right");

  drawTrimBoundary(ctx, geom.leftX, bodyTopPx, bodyHeightPx, isEditor, leftHighlight);
  drawTrimBoundary(ctx, geom.rightX, bodyTopPx, bodyHeightPx, isEditor, rightHighlight);

  // Fade-in & fade-out handles
  if (isEditor && clipW >= 12) {
    const fadeInActive =
      (draft.fade?.clipId === activeClip.id && draft.fade.edge === "in") ||
      (hoveredHit?.kind === "fade" && hoveredHit.edge === "in");
    const fadeOutActive =
      (draft.fade?.clipId === activeClip.id && draft.fade.edge === "out") ||
      (hoveredHit?.kind === "fade" && hoveredHit.edge === "out");
    drawFadeHandle(ctx, geom.fadeInHandleX, bodyTopPx, fadeInActive);
    drawFadeHandle(ctx, geom.fadeOutHandleX, bodyTopPx, fadeOutActive);
  }

  // Live numeric badge during active canvas drags (trim, slip, fade, or gain)
  const badgeText = activeDragBadge(draft, activeClip.id);
  if (badgeText) {
    drawCenterBadge(ctx, w, bodyTopPx + 12, badgeText);
  }

  ctx.restore();

  // 8. Top bar & beat ruler
  drawClipRuler(ctx, song, view);

  // 9. Live playhead line synced at 60 Hz
  drawClipPlayhead(ctx, view, scene.transportSample);
}

export function gainDbToLinear(gainDb: number): number {
  return gainDb <= -96 ? 0 : Math.pow(10, gainDb / 20);
}

function buildSampleColumns(view: ClipEditorView): Float64Array {
  const columns = new Float64Array(Math.ceil(view.widthPx) + 1);
  for (let px = 0; px < columns.length; px += 1) {
    columns[px] = clipXToSample(view, px);
  }
  return columns;
}

function vline(ctx: CanvasRenderingContext2D, x: number, y1: number, y2: number): void {
  const px = Math.floor(x) + 0.5;
  ctx.beginPath();
  ctx.moveTo(px, y1);
  ctx.lineTo(px, y2);
  ctx.stroke();
}

function clipGridLines(
  song: SongStateDto,
  view: Pick<ClipEditorView, "scrollTick" | "widthPx" | "pxPerTick">,
): Array<{ tick: number; alpha: LegalAlpha }> {
  const beat = ticksPerBeat(song);
  const bar = ticksPerBar(song);
  const subBeat = PPQ / 4;
  let step = [subBeat, beat, bar].find((t) => t * view.pxPerTick >= MIN_GRID_SPACING_PX) ?? bar;
  while (step * view.pxPerTick < MIN_GRID_SPACING_PX) step *= 2;
  const startTick = Math.max(0, Math.floor(view.scrollTick / step) * step);
  const endTick = view.scrollTick + view.widthPx / view.pxPerTick;
  const lines: Array<{ tick: number; alpha: LegalAlpha }> = [];
  for (let tick = startTick; tick <= endTick; tick += step) {
    const alpha = tick % bar === 0 ? ALPHAS.borderStrong : tick % beat === 0 ? ALPHAS.border : ALPHAS.hairline;
    lines.push({ tick, alpha });
  }
  return lines;
}

function drawClipGrid(
  ctx: CanvasRenderingContext2D,
  song: SongStateDto,
  view: ClipEditorView,
  top: number,
  bottom: number,
): void {
  ctx.lineWidth = 1;
  for (const { tick, alpha } of clipGridLines(song, view)) {
    ctx.strokeStyle = hexWithAlpha(COLORS.surface.inkBright, alpha);
    vline(ctx, clipTickToX(view, tick), top, bottom);
  }
}

function drawClipRuler(ctx: CanvasRenderingContext2D, song: SongStateDto, view: ClipEditorView): void {
  const h = view.rulerHeightPx;
  ctx.fillStyle = COLORS.surface.panel;
  ctx.fillRect(0, 0, view.widthPx, h);

  const beat = ticksPerBeat(song);
  const bar = ticksPerBar(song);
  const barPx = bar * view.pxPerTick;
  let labelEvery = 1;
  while (barPx * labelEvery < MIN_BAR_LABEL_SPACING_PX) labelEvery *= 2;
  const showBeats = beat * view.pxPerTick >= MIN_GRID_SPACING_PX;

  ctx.font = FONT_RULER;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.lineWidth = 1;

  const firstBar = Math.max(0, Math.floor(view.scrollTick / bar / labelEvery) * labelEvery);
  const lastBar = Math.ceil((view.scrollTick + view.widthPx / view.pxPerTick) / bar);
  for (let index = firstBar; index <= lastBar; index += showBeats ? 1 : labelEvery) {
    const x = clipTickToX(view, index * bar);
    if (index % labelEvery === 0) {
      ctx.strokeStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.muted);
      vline(ctx, x, 2, h);
      ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.secondary);
      ctx.fillText(String(index + 1), Math.floor(x) + 4, h / 2 + 0.5);
    }
    if (!showBeats) continue;
    ctx.strokeStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.borderStrong);
    for (let tick = beat; tick < bar; tick += beat) {
      vline(ctx, clipTickToX(view, index * bar + tick), h - 5, h);
    }
  }
  ctx.fillStyle = COLORS.edge.line;
  ctx.fillRect(0, h - 1, view.widthPx, 1);
}

function drawClipPlayhead(ctx: CanvasRenderingContext2D, view: ClipEditorView, transportSample: number): void {
  const x = Math.floor(clipSampleToX(view, Math.max(0, transportSample))) + 0.5;
  if (x < -6 || x > view.widthPx + 6) return;
  ctx.fillStyle = COLORS.sem.playhead;
  ctx.beginPath();
  ctx.moveTo(x - 5, 0);
  ctx.lineTo(x + 5, 0);
  ctx.lineTo(x, 7);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = COLORS.sem.playhead;
  ctx.lineWidth = 1;
  vline(ctx, x, 7, view.heightPx);
}

/** The extremes of every `COARSE_BINS` peak bins over all channels, so that hours of audio draw as fast as seconds. */
const COARSE_BINS = 32;
const coarseByPeaks = new WeakMap<Int16Array, Int16Array>();

function coarsePeaks(peaks: Int16Array, valuesPerBin: number): Int16Array {
  let coarse = coarseByPeaks.get(peaks);
  if (!coarse) {
    const binCount = Math.floor(peaks.length / valuesPerBin);
    coarse = new Int16Array(Math.ceil(binCount / COARSE_BINS) * 2);
    for (let i = 0; i < binCount * valuesPerBin; i += 2) {
      const at = Math.floor(i / (valuesPerBin * COARSE_BINS)) * 2;
      if (peaks[i] < coarse[at]) coarse[at] = peaks[i];
      if (peaks[i + 1] > coarse[at + 1]) coarse[at + 1] = peaks[i + 1];
    }
    coarseByPeaks.set(peaks, coarse);
  }
  return coarse;
}

/** One column per pixel, spanning the extremes of every peak bin and channel under it. */
function drawWaveformPeaks(
  ctx: CanvasRenderingContext2D,
  peaks: Int16Array,
  channels: number,
  samplesAtPx: Float64Array,
  box: { x: number; w: number; bodyY: number; bodyH: number },
  sampleToAssetOffset: number,
  gainLinear: number,
): void {
  const valuesPerBin = Math.max(1, channels) * 2;
  const binCount = Math.floor(peaks.length / valuesPerBin);
  if (binCount <= 0) return;
  const midY = box.bodyY + box.bodyH / 2;
  const scale = ((box.bodyH * 0.44) / 32_768) * gainLinear;
  const minY = box.bodyY;
  const maxY = box.bodyY + box.bodyH;
  const startPx = Math.max(0, Math.floor(box.x));
  const lastPx = Math.min(samplesAtPx.length - 2, Math.ceil(box.x + box.w) - 1);
  for (let px = startPx; px <= lastPx; px += 1) {
    const rawFirst = Math.floor((samplesAtPx[px] + sampleToAssetOffset) / SAMPLES_PER_BIN);
    const rawNext = Math.ceil((samplesAtPx[px + 1] + sampleToAssetOffset) / SAMPLES_PER_BIN);
    if (rawNext <= 0 || rawFirst >= binCount) continue;
    const first = Math.max(0, rawFirst);
    const next = Math.min(binCount, Math.max(first + 1, rawNext));
    // Far out, a column may take up to one coarse bin of its neighbours.
    const isCoarse = next - first >= COARSE_BINS * 4;
    const values = isCoarse ? coarsePeaks(peaks, valuesPerBin) : peaks;
    const from = isCoarse ? Math.floor(first / COARSE_BINS) * 2 : first * valuesPerBin;
    const end = isCoarse ? Math.ceil(next / COARSE_BINS) * 2 : next * valuesPerBin;
    let min = 0;
    let max = 0;
    for (let i = from; i < end; i += 2) {
      if (values[i] < min) min = values[i];
      if (values[i + 1] > max) max = values[i + 1];
    }
    const top = Math.max(minY, midY - max * scale);
    const bottom = Math.min(maxY, midY - min * scale);
    ctx.fillRect(px, top, 1, Math.max(1, bottom - top));
  }
}

/** Shades and strokes an equal-power fade envelope from `edgeX` (0 gain) to `innerX` (unity). */
function drawFadeOverlay(
  ctx: CanvasRenderingContext2D,
  edgeX: number,
  innerX: number,
  y: number,
  h: number,
): void {
  const w = innerX - edgeX;
  if (Math.abs(w) < 0.5) return;
  const steps = Math.max(6, Math.min(64, Math.ceil(Math.abs(w) / 3)));

  ctx.fillStyle = hexWithAlpha(COLORS.surface.canvas, ALPHAS.muted);
  ctx.beginPath();
  ctx.moveTo(edgeX, y);
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    ctx.lineTo(edgeX + t * w, y + (1 - Math.sin((t * Math.PI) / 2)) * h);
  }
  ctx.closePath();
  ctx.fill();

  ctx.strokeStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.secondary);
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const cx = edgeX + t * w;
    const cy = y + (1 - Math.sin((t * Math.PI) / 2)) * h;
    if (i === 0) ctx.moveTo(cx, cy);
    else ctx.lineTo(cx, cy);
  }
  ctx.stroke();
}

function drawTrimBoundary(
  ctx: CanvasRenderingContext2D,
  x: number,
  bodyTopPx: number,
  bodyHeightPx: number,
  isEditor: boolean,
  highlighted: boolean,
): void {
  ctx.strokeStyle = highlighted ? COLORS.text.primary : COLORS.role.select;
  ctx.lineWidth = highlighted ? 2 : 1.5;
  vline(ctx, x, bodyTopPx, bodyTopPx + bodyHeightPx);
  if (!isEditor) return;
  const pillY = Math.round(bodyTopPx + bodyHeightPx / 2 - TRIM_PILL_H_PX / 2);
  ctx.fillStyle = highlighted ? COLORS.text.primary : COLORS.role.select;
  ctx.fillRect(Math.round(x - TRIM_PILL_W_PX / 2), pillY, TRIM_PILL_W_PX, TRIM_PILL_H_PX);
}

function drawFadeHandle(
  ctx: CanvasRenderingContext2D,
  handleX: number,
  bodyTopPx: number,
  highlighted: boolean,
): void {
  ctx.fillStyle = highlighted ? COLORS.role.select : COLORS.surface.inkBright;
  ctx.fillRect(Math.round(handleX), bodyTopPx, CLIP_EDITOR_FADE_HANDLE_PX, CLIP_EDITOR_FADE_HANDLE_PX);
}

/**
 * Draws detected transients AND their projected quantized target positions directly on the waveform
 * when Quantize is active.
 */
export function drawClipQuantizeOverlay(
  ctx: CanvasRenderingContext2D,
  view: ClipEditorView,
  clipStartSample: number,
  preview: AudioQuantizePreview,
): void {
  const { bodyTopPx, bodyHeightPx, widthPx } = view;
  const bottomY = bodyTopPx + bodyHeightPx;

  // 1. Non-cut transients (faint reference lines)
  ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.muted);
  for (const offset of preview.onsets ?? []) {
    if (preview.cuts.has(offset)) continue;
    const x = Math.floor(clipSampleToX(view, clipStartSample + offset));
    if (x < -QUANTIZE_HEAD_PX || x > widthPx + QUANTIZE_HEAD_PX) continue;
    ctx.fillRect(x, bodyTopPx, 1, bodyHeightPx);
  }

  // 2. Cut transients (bright marker + top triangle head)
  for (const offset of preview.cuts) {
    const x = Math.floor(clipSampleToX(view, clipStartSample + offset));
    if (x < -QUANTIZE_HEAD_PX || x > widthPx + QUANTIZE_HEAD_PX) continue;
    ctx.fillStyle = COLORS.role.solo;
    ctx.fillRect(x, bodyTopPx, 1, bodyHeightPx);
    ctx.beginPath();
    ctx.moveTo(x + 0.5 - QUANTIZE_HEAD_PX, bodyTopPx);
    ctx.lineTo(x + 0.5 + QUANTIZE_HEAD_PX, bodyTopPx);
    ctx.lineTo(x + 0.5, bodyTopPx + QUANTIZE_HEAD_PX + 2);
    ctx.closePath();
    ctx.fill();
  }

  // 3. Projected quantized target positions + shift connectors
  const slices = preview.slices ?? [];
  const connectorY = bodyTopPx + Math.min(20, bodyHeightPx * 0.14);
  for (const slice of slices) {
    const sourceX = Math.floor(clipSampleToX(view, clipStartSample + slice.source_offset_samples));
    const targetSample = view.tempo.tickToSample(slice.start_tick);
    const targetX = Math.floor(clipSampleToX(view, targetSample));
    if (
      Math.max(sourceX, targetX) < -QUANTIZE_HEAD_PX ||
      Math.min(sourceX, targetX) > widthPx + QUANTIZE_HEAD_PX
    ) {
      continue;
    }

    // Dashed vertical target line at projected quantized position
    ctx.save();
    ctx.strokeStyle = COLORS.role.select;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    vline(ctx, targetX, bodyTopPx, bottomY);
    ctx.restore();

    // Bottom target marker diamond/triangle
    ctx.fillStyle = COLORS.role.select;
    ctx.beginPath();
    ctx.moveTo(targetX + 0.5 - QUANTIZE_HEAD_PX, bottomY);
    ctx.lineTo(targetX + 0.5 + QUANTIZE_HEAD_PX, bottomY);
    ctx.lineTo(targetX + 0.5, bottomY - QUANTIZE_HEAD_PX - 2);
    ctx.closePath();
    ctx.fill();

    // Horizontal shift connector from source transient -> quantized target
    if (Math.abs(targetX - sourceX) >= 2) {
      ctx.strokeStyle = hexWithAlpha(COLORS.role.select, ALPHAS.secondary);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(sourceX + 0.5, connectorY);
      ctx.lineTo(targetX + 0.5, connectorY);
      ctx.stroke();
    }
  }
}

function drawUnhydratedHatch(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  viewWidthPx: number,
): void {
  ctx.strokeStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.borderStrong);
  ctx.lineWidth = 1;
  ctx.beginPath();
  const hidden = Math.max(0, Math.floor(-x / HATCH_SPACING_PX)) * HATCH_SPACING_PX;
  for (let hx = x + hidden - h; hx < Math.min(viewWidthPx, x + w); hx += HATCH_SPACING_PX) {
    ctx.moveTo(hx, y + h);
    ctx.lineTo(hx + h, y);
  }
  ctx.stroke();
}

function activeDragBadge(draft: ClipEditorDraft, clipId: string): string | null {
  if (draft.gain?.clipId === clipId) return formatDb(draft.gain.gainDb);
  if (draft.fade?.clipId === clipId) {
    const label = draft.fade.edge === "in" ? "Fade In" : "Fade Out";
    return `${label} ${formatMs(draft.fade.samples / SAMPLES_PER_MS)}`;
  }
  if (draft.slip?.clipId === clipId) {
    return `Slip ${formatMs(draft.slip.assetOffsetSamples / SAMPLES_PER_MS)}`;
  }
  if (draft.trim?.clipId === clipId) {
    return `Len ${formatMs((draft.trim.endSample - draft.trim.startSample) / SAMPLES_PER_MS)}`;
  }
  return null;
}

function drawCenterBadge(ctx: CanvasRenderingContext2D, widthPx: number, topY: number, text: string): void {
  ctx.font = FONT_BADGE;
  const textW = Math.ceil(ctx.measureText(text).width);
  const padX = 8;
  const boxW = textW + padX * 2;
  const boxH = 18;
  const boxX = Math.round(widthPx / 2 - boxW / 2);
  ctx.fillStyle = COLORS.surface.canvas;
  ctx.fillRect(boxX, topY, boxW, boxH);
  ctx.strokeStyle = COLORS.edge.strong;
  ctx.lineWidth = 1;
  ctx.strokeRect(boxX + 0.5, topY + 0.5, boxW - 1, boxH - 1);
  ctx.fillStyle = COLORS.text.primary;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, boxX + boxW / 2, topY + boxH / 2 + 0.5);
}
