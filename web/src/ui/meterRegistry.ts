/**
 * Shared 60 Hz Telemetry & Canvas Meter Registry (ADR 0007 §2.1, ADR 0008 §2.4.1).
 *
 * Drives all Track Header mini-meters, Mixer vertical meters, Pre-record Input meters,
 * Transport LCD readout, and Diagnostics audio-load readout from a single rAF loop
 * with zero React re-renders.
 */

import { type EntityId, type TelemetryView } from "../contracts";
import {
  clearMeterClip,
  createMeterBallisticsState,
  dbToMeterNorm,
  updateMeterBallistics,
  type MeterBallisticsState,
} from "./meters";
import { ALPHAS, COLORS, hexWithAlpha } from "./tokens";

export type MeterKind = "mini" | "mixer" | "input";

export interface MeterSpec {
  kind: MeterKind;
  /** `null` for the raw input. */
  trackId: EntityId | null;
  widthPx: number;
  heightPx: number;
}

type RegisteredMeter = MeterSpec & { canvas: HTMLCanvasElement };

export class MeterRegistry {
  private entries = new Map<string, RegisteredMeter>();
  private trackStates = new Map<EntityId, [MeterBallisticsState, MeterBallisticsState]>();
  private inputStates: [MeterBallisticsState, MeterBallisticsState] = [
    createMeterBallisticsState(),
    createMeterBallisticsState(),
  ];

  register(id: string, canvas: HTMLCanvasElement | null, spec: MeterSpec): void {
    if (!canvas) {
      this.entries.delete(id);
      return;
    }
    canvas.style.width = `${spec.widthPx}px`;
    canvas.style.height = `${spec.heightPx}px`;
    this.entries.set(id, { canvas, ...spec });
  }

  clearClip(trackId: EntityId | null): void {
    if (trackId === null) {
      clearMeterClip(this.inputStates[0]);
      clearMeterClip(this.inputStates[1]);
      return;
    }
    const pair = this.trackStates.get(trackId);
    if (pair) {
      clearMeterClip(pair[0]);
      clearMeterClip(pair[1]);
    }
  }

  /** Updates ballistics from TelemetrySAB and renders every mounted meter canvas. */
  tickAndRender(
    telemetry: TelemetryView,
    trackSlotById: ReadonlyMap<EntityId, number>,
    dtSec: number,
  ): void {
    // Update raw input peaks
    updateMeterBallistics(this.inputStates[0], telemetry.inputPeaksFixed[0] ?? 0, dtSec);
    updateMeterBallistics(this.inputStates[1], telemetry.inputPeaksFixed[1] ?? 0, dtSec);

    // Update each active compiled track slot
    for (const [trackId, slot] of trackSlotById.entries()) {
      if (slot < 0 || slot >= 64) continue;
      let pair = this.trackStates.get(trackId);
      if (!pair) {
        pair = [createMeterBallisticsState(), createMeterBallisticsState()];
        this.trackStates.set(trackId, pair);
      }
      updateMeterBallistics(pair[0], telemetry.trackPeaksFixed[slot * 2] ?? 0, dtSec);
      updateMeterBallistics(pair[1], telemetry.trackPeaksFixed[slot * 2 + 1] ?? 0, dtSec);
    }

    // Draw all mounted canvases
    for (const entry of this.entries.values()) {
      const pair =
        entry.kind === "input"
          ? this.inputStates
          : entry.trackId
            ? this.trackStates.get(entry.trackId)
            : undefined;
      this.drawMeterCanvas(entry, pair);
    }
  }

  private drawMeterCanvas(
    { canvas, kind, widthPx: w, heightPx: h }: RegisteredMeter,
    pair: [MeterBallisticsState, MeterBallisticsState] | undefined,
  ): void {
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.max(1, globalThis.devicePixelRatio || 1);
    const pxW = Math.round(w * dpr);
    const pxH = Math.round(h * dpr);
    if (canvas.width !== pxW || canvas.height !== pxH) {
      canvas.width = pxW;
      canvas.height = pxH;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = COLORS.surface.bg0;
    ctx.fillRect(0, 0, w, h);

    if (kind === "input") {
      this.drawHorizontalMeter(ctx, w, h, pair ?? this.inputStates);
    } else {
      this.drawVerticalMeter(ctx, w, h, kind === "mixer", pair);
    }
  }

  private drawVerticalMeter(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    showTicks: boolean,
    pair: [MeterBallisticsState, MeterBallisticsState] | undefined,
  ): void {
    const clipCapH = 4;
    const capGap = 1;
    const barTop = clipCapH + capGap;
    const barH = Math.max(1, h - barTop);
    const chGap = 1;
    const chW = Math.max(1, Math.floor((w - chGap) / 2));

    const normYellow = dbToMeterNorm(-6);
    const normRed = dbToMeterNorm(0);

    for (let ch = 0; ch < 2; ch += 1) {
      const x = ch * (chW + chGap);
      const st = pair?.[ch];

      // Detached 4 px top clip LED cap
      ctx.fillStyle = st?.clipped
        ? COLORS.sem.record
        : hexWithAlpha(COLORS.surface.inkBright, ALPHAS.hairline);
      ctx.fillRect(x, 0, chW, clipCapH);

      if (!st) continue;
      const levelNorm = dbToMeterNorm(st.displayDb);
      if (levelNorm > 0) {
        const greenTop = Math.min(levelNorm, normYellow);
        if (greenTop > 0) {
          const y1 = barTop + barH * (1 - greenTop);
          const y2 = barTop + barH;
          ctx.fillStyle = COLORS.sem.healthy;
          ctx.fillRect(x, y1, chW, Math.max(1, y2 - y1));
        }
        if (levelNorm > normYellow) {
          const yellowTop = Math.min(levelNorm, normRed);
          const y1 = barTop + barH * (1 - yellowTop);
          const y2 = barTop + barH * (1 - normYellow);
          ctx.fillStyle = COLORS.sem.solo;
          ctx.fillRect(x, y1, chW, Math.max(1, y2 - y1));
        }
        if (levelNorm > normRed) {
          const y1 = barTop + barH * (1 - levelNorm);
          const y2 = barTop + barH * (1 - normRed);
          ctx.fillStyle = COLORS.sem.record;
          ctx.fillRect(x, y1, chW, Math.max(1, y2 - y1));
        }
      }

      // Peak-hold hairline
      const holdNorm = dbToMeterNorm(st.peakHoldDb);
      if (holdNorm > 0) {
        const hy = Math.round(barTop + barH * (1 - holdNorm));
        ctx.fillStyle = COLORS.surface.inkBright;
        ctx.fillRect(x, hy, chW, 1);
      }
    }

    // Colorblind-readable scale ticks at -18, -6, 0 dB
    if (showTicks) {
      ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.borderStrong);
      for (const db of [-18, -6, 0]) {
        const y = Math.round(barTop + barH * (1 - dbToMeterNorm(db)));
        ctx.fillRect(0, y, w, 1);
      }
    }
  }

  private drawHorizontalMeter(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    pair: [MeterBallisticsState, MeterBallisticsState],
  ): void {
    const clipW = 4;
    const gap = 1;
    const barW = Math.max(1, w - clipW - gap);
    const chH = Math.max(1, Math.floor((h - gap) / 2));
    const normYellow = dbToMeterNorm(-6);
    const normRed = dbToMeterNorm(0);

    for (let ch = 0; ch < 2; ch += 1) {
      const y = ch * (chH + gap);
      const st = pair[ch];
      const levelNorm = dbToMeterNorm(st.displayDb);

      if (levelNorm > 0) {
        const gEnd = Math.min(levelNorm, normYellow) * barW;
        ctx.fillStyle = COLORS.sem.healthy;
        ctx.fillRect(0, y, gEnd, chH);

        if (levelNorm > normYellow) {
          const yStart = normYellow * barW;
          const yEnd = Math.min(levelNorm, normRed) * barW;
          ctx.fillStyle = COLORS.sem.solo;
          ctx.fillRect(yStart, y, Math.max(1, yEnd - yStart), chH);
        }
        if (levelNorm > normRed) {
          const rStart = normRed * barW;
          const rEnd = levelNorm * barW;
          ctx.fillStyle = COLORS.sem.record;
          ctx.fillRect(rStart, y, Math.max(1, rEnd - rStart), chH);
        }
      }

      const holdNorm = dbToMeterNorm(st.peakHoldDb);
      if (holdNorm > 0) {
        ctx.fillStyle = COLORS.surface.inkBright;
        ctx.fillRect(Math.round(holdNorm * barW), y, 1, chH);
      }

      ctx.fillStyle = st.clipped
        ? COLORS.sem.record
        : hexWithAlpha(COLORS.surface.inkBright, ALPHAS.hairline);
      ctx.fillRect(w - clipW, y, clipW, chH);
    }

    // Scale ticks at -18, -6, 0 dB
    ctx.fillStyle = hexWithAlpha(COLORS.surface.inkBright, ALPHAS.borderStrong);
    for (const db of [-18, -6, 0]) {
      const x = Math.round(dbToMeterNorm(db) * barW);
      ctx.fillRect(x, 0, 1, h);
    }
  }
}
