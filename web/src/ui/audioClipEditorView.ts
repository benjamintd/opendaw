/** Geometry, framing, zoom/scroll, and hit testing for the Audio Clip Editor. No drawing. */

import { PPQ, type AudioAssetDto, type AudioClipDto, type EntityId } from "../contracts";
import { clipStartSample } from "../state/clips";
import { clampEffectiveFades } from "../state/sip";
import type { TempoLookup } from "./timelineView";
import { LAYOUT } from "./tokens";

export const CLIP_EDITOR_RULER_H_PX = LAYOUT.rulerHeight;
export const CLIP_EDITOR_FADE_HANDLE_PX = 8;
export const CLIP_EDITOR_FADE_GRAB_PX = 10;
export const CLIP_EDITOR_TRIM_GRAB_PX = 8;
/** The longest song fits in a narrow window. */
export const CLIP_EDITOR_MIN_PX_PER_TICK = 0.00001;
export const CLIP_EDITOR_MAX_PX_PER_TICK = 4.0;
const FIT_PADDING_RATIO = 0.08;

export interface ClipEditorViewport {
  /** Horizontal scroll origin in song ticks (may be negative when showing dimmed pre-bar-1 recording). */
  scrollTick: number;
  pxPerTick: number;
}

export interface ClipEditorView extends ClipEditorViewport {
  widthPx: number;
  heightPx: number;
  rulerHeightPx: number;
  bodyTopPx: number;
  bodyHeightPx: number;
  tempo: TempoLookup;
}

/** Uncommitted interactive drags previewed at 60 Hz with zero React re-renders. */
export interface ClipEditorDraft {
  trim: {
    clipId: EntityId;
    startSample: number;
    endSample: number;
    assetOffsetSamples: number;
    fadeInSamples: number;
    fadeOutSamples: number;
  } | null;
  slip: { clipId: EntityId; assetOffsetSamples: number } | null;
  fade: { clipId: EntityId; edge: "in" | "out"; samples: number } | null;
  gain: { clipId: EntityId; gainDb: number } | null;
}

export const EMPTY_CLIP_EDITOR_DRAFT: ClipEditorDraft = {
  trim: null,
  slip: null,
  fade: null,
  gain: null,
};

export interface ResolvedClipState {
  startSample: number;
  endSample: number;
  lengthSamples: number;
  assetOffsetSamples: number;
  fadeInSamples: number;
  fadeOutSamples: number;
  gainDb: number;
}

export function createClipEditorView(
  size: { widthPx: number; heightPx: number },
  viewport: ClipEditorViewport,
  tempo: TempoLookup,
): ClipEditorView {
  const rulerHeightPx = CLIP_EDITOR_RULER_H_PX;
  const bodyTopPx = rulerHeightPx;
  const bodyHeightPx = Math.max(1, size.heightPx - bodyTopPx);
  return {
    widthPx: Math.max(1, size.widthPx),
    heightPx: Math.max(1, size.heightPx),
    rulerHeightPx,
    bodyTopPx,
    bodyHeightPx,
    scrollTick: viewport.scrollTick,
    pxPerTick: viewport.pxPerTick,
    tempo,
  };
}

/** Converts song samples to ticks safely, even for negative samples before bar 1. */
export function signedSampleToTick(tempo: TempoLookup, sample: number): number {
  if (sample >= 0) return tempo.sampleToTick(Math.floor(sample));
  const samplesPerBeat = Math.max(1, tempo.tickToSample(PPQ));
  return (sample / samplesPerBeat) * PPQ;
}

/** Converts song ticks to samples safely, even for negative ticks before bar 1. */
export function signedTickToSample(tempo: TempoLookup, tick: number): number {
  if (tick >= 0) return tempo.tickToSample(Math.round(tick));
  const samplesPerBeat = Math.max(1, tempo.tickToSample(PPQ));
  return Math.round((tick / PPQ) * samplesPerBeat);
}

export function clipTickToX(view: ClipEditorView, tick: number): number {
  return (tick - view.scrollTick) * view.pxPerTick;
}

export function clipXToTick(view: ClipEditorView, x: number): number {
  return view.scrollTick + x / view.pxPerTick;
}

export function clipSampleToX(view: ClipEditorView, sample: number): number {
  return clipTickToX(view, signedSampleToTick(view.tempo, sample));
}

export function clipXToSample(view: ClipEditorView, x: number): number {
  return signedTickToSample(view.tempo, clipXToTick(view, x));
}

/** Resolves effective clip bounds, fades, offset, and gain with any in-flight drag draft applied. */
export function resolveClipEditorState(
  clip: AudioClipDto,
  draft: ClipEditorDraft,
  tempo: TempoLookup,
  applyGainToAll = false,
): ResolvedClipState {
  const trimDraft = draft.trim?.clipId === clip.id ? draft.trim : null;
  const startSample = trimDraft?.startSample ?? clipStartSample(clip, tempo);
  const endSample = trimDraft?.endSample ?? startSample + clip.length_samples;
  const lengthSamples = Math.max(1, endSample - startSample);
  const assetOffsetSamples =
    trimDraft?.assetOffsetSamples ??
    (draft.slip?.clipId === clip.id ? draft.slip.assetOffsetSamples : clip.asset_offset_samples);
  const fadeDraft = draft.fade?.clipId === clip.id ? draft.fade : null;
  const { fadeIn, fadeOut } = clampEffectiveFades(
    trimDraft?.fadeInSamples ?? (fadeDraft?.edge === "in" ? fadeDraft.samples : clip.fade_in_samples),
    trimDraft?.fadeOutSamples ?? (fadeDraft?.edge === "out" ? fadeDraft.samples : clip.fade_out_samples),
    lengthSamples,
  );
  const gainDb =
    draft.gain && (applyGainToAll || draft.gain.clipId === clip.id) ? draft.gain.gainDb : clip.gain_db;
  return {
    startSample,
    endSample,
    lengthSamples,
    assetOffsetSamples,
    fadeInSamples: fadeIn,
    fadeOutSamples: fadeOut,
    gainDb,
  };
}

/** Frames the union range of one or more audio clips cleanly with margin on both sides. */
export function fitClipsToViewport(
  clips: readonly AudioClipDto[],
  tempo: TempoLookup,
  widthPx: number,
): ClipEditorViewport {
  const safeWidth = Math.max(64, widthPx);
  if (clips.length === 0) {
    return { scrollTick: 0, pxPerTick: 48 / PPQ };
  }
  let minStartSample = Infinity;
  let maxEndSample = -Infinity;
  for (const clip of clips) {
    const start = clipStartSample(clip, tempo);
    const end = start + clip.length_samples;
    if (start < minStartSample) minStartSample = start;
    if (end > maxEndSample) maxEndSample = end;
  }
  const startTick = signedSampleToTick(tempo, minStartSample);
  const endTick = signedSampleToTick(tempo, maxEndSample);
  const spanTicks = Math.max(PPQ / 4, endTick - startTick);
  const usableWidth = safeWidth * (1 - 2 * FIT_PADDING_RATIO);
  const pxPerTick = clampPxPerTick(usableWidth / spanTicks);
  const scrollTick = startTick - (safeWidth * FIT_PADDING_RATIO) / pxPerTick;
  return { scrollTick, pxPerTick };
}

export function clampPxPerTick(pxPerTick: number): number {
  if (!Number.isFinite(pxPerTick)) return 48 / PPQ;
  return Math.min(CLIP_EDITOR_MAX_PX_PER_TICK, Math.max(CLIP_EDITOR_MIN_PX_PER_TICK, pxPerTick));
}

/** Zooms around `anchorX` (in canvas CSS pixels), keeping the tick under `anchorX` stationary. */
export function zoomClipViewport(
  viewport: ClipEditorViewport,
  factor: number,
  anchorX: number,
): ClipEditorViewport {
  const nextPxPerTick = clampPxPerTick(viewport.pxPerTick * factor);
  const anchorTick = viewport.scrollTick + anchorX / viewport.pxPerTick;
  return {
    pxPerTick: nextPxPerTick,
    scrollTick: anchorTick - anchorX / nextPxPerTick,
  };
}

/** Clamps horizontal scroll so the underlying recording and selected clips never vanish completely. */
export function clampClipScrollTick(
  viewport: ClipEditorViewport,
  clips: readonly AudioClipDto[],
  activeAsset: AudioAssetDto | undefined,
  activeClip: AudioClipDto,
  tempo: TempoLookup,
  widthPx: number,
): ClipEditorViewport {
  let minSample = clipStartSample(activeClip, tempo) - activeClip.asset_offset_samples;
  let maxSample = minSample + (activeAsset?.total_samples ?? activeClip.length_samples);
  for (const clip of clips) {
    const s = clipStartSample(clip, tempo);
    if (s < minSample) minSample = s;
    if (s + clip.length_samples > maxSample) maxSample = s + clip.length_samples;
  }
  const marginTicks = (widthPx * 0.5) / viewport.pxPerTick;
  const minTick = signedSampleToTick(tempo, minSample) - marginTicks;
  const maxTick = signedSampleToTick(tempo, maxSample) - marginTicks;
  const lo = Math.min(minTick, maxTick);
  const hi = Math.max(minTick, maxTick);
  return {
    ...viewport,
    scrollTick: Math.min(hi, Math.max(lo, viewport.scrollTick)),
  };
}

export interface ActiveClipGeometry {
  state: ResolvedClipState;
  leftX: number;
  rightX: number;
  fadeInX: number;
  fadeOutX: number;
  fadeInHandleX: number;
  fadeOutHandleX: number;
  assetOriginSample: number;
  assetEndSample: number;
}

export function activeClipGeometry(
  view: ClipEditorView,
  clip: AudioClipDto,
  asset: AudioAssetDto | undefined,
  draft: ClipEditorDraft,
): ActiveClipGeometry {
  const state = resolveClipEditorState(clip, draft, view.tempo, true);
  const leftX = clipSampleToX(view, state.startSample);
  const rightX = Math.max(leftX + 2, clipSampleToX(view, state.endSample));
  const fadeInX = state.fadeInSamples > 0 ? clipSampleToX(view, state.startSample + state.fadeInSamples) : leftX;
  const fadeOutX = state.fadeOutSamples > 0 ? clipSampleToX(view, state.endSample - state.fadeOutSamples) : rightX;
  const maxHandleX = Math.max(leftX, rightX - CLIP_EDITOR_FADE_HANDLE_PX);
  const fadeInHandleX = Math.min(maxHandleX, Math.max(leftX, fadeInX - CLIP_EDITOR_FADE_HANDLE_PX / 2));
  const fadeOutHandleX = Math.min(maxHandleX, Math.max(leftX, fadeOutX - CLIP_EDITOR_FADE_HANDLE_PX / 2));
  const assetOriginSample = state.startSample - state.assetOffsetSamples;
  const assetEndSample = assetOriginSample + (asset?.total_samples ?? state.lengthSamples);
  return {
    state,
    leftX,
    rightX,
    fadeInX,
    fadeOutX,
    fadeInHandleX,
    fadeOutHandleX,
    assetOriginSample,
    assetEndSample,
  };
}

export type ClipEditorHit =
  | { kind: "ruler" }
  | { kind: "fade"; edge: "in" | "out" }
  | { kind: "trim"; edge: "left" | "right" }
  | { kind: "body" }
  | { kind: "background" };

/** Hit-tests the Audio Clip Editor canvas for ruler, fade handles, trim edges, or slip body. */
export function hitTestClipEditor(
  view: ClipEditorView,
  clip: AudioClipDto,
  asset: AudioAssetDto | undefined,
  draft: ClipEditorDraft,
  x: number,
  y: number,
): ClipEditorHit {
  if (y < view.rulerHeightPx) return { kind: "ruler" };
  const geom = activeClipGeometry(view, clip, asset, draft);

  // Fade handles sit in the top strip of the waveform body.
  const inFadeBand = y >= view.bodyTopPx && y <= view.bodyTopPx + CLIP_EDITOR_FADE_HANDLE_PX + 6;
  if (inFadeBand && geom.rightX - geom.leftX >= 12) {
    const inDist = Math.abs(x - (geom.fadeInHandleX + CLIP_EDITOR_FADE_HANDLE_PX / 2));
    const outDist = Math.abs(x - (geom.fadeOutHandleX + CLIP_EDITOR_FADE_HANDLE_PX / 2));
    const hitsIn = inDist <= CLIP_EDITOR_FADE_GRAB_PX;
    const hitsOut = outDist <= CLIP_EDITOR_FADE_GRAB_PX;
    if (hitsIn && hitsOut) return { kind: "fade", edge: inDist <= outDist ? "in" : "out" };
    if (hitsIn) return { kind: "fade", edge: "in" };
    if (hitsOut) return { kind: "fade", edge: "out" };
  }

  // Left and right trim handles along the active clip boundaries.
  if (asset) {
    const leftDist = Math.abs(x - geom.leftX);
    const rightDist = Math.abs(x - geom.rightX);
    const hitsLeft = leftDist <= CLIP_EDITOR_TRIM_GRAB_PX;
    const hitsRight = rightDist <= CLIP_EDITOR_TRIM_GRAB_PX;
    if (hitsLeft && hitsRight) return { kind: "trim", edge: leftDist <= rightDist ? "left" : "right" };
    if (hitsLeft) return { kind: "trim", edge: "left" };
    if (hitsRight) return { kind: "trim", edge: "right" };
  }

  if (x > geom.leftX && x < geom.rightX && y >= view.bodyTopPx) {
    return { kind: "body" };
  }
  return { kind: "background" };
}
