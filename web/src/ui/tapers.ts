/**
 * Exact forward & inverse slider/knob taper laws (ADR 0008 §2.4.3).
 */

import type { ParamDescriptorDto } from "../contracts";

export type TaperKind = "studio_fader" | "log" | "quadratic" | "linear" | "bool";

export interface TaperCurve {
  readonly kind: TaperKind;
  readonly min: number;
  readonly max: number;
  /** One step of the value, as a part of the whole range. Not set when it moves freely. */
  readonly stepU?: number;
  uToValue(u: number): number;
  valueToU(v: number): number;
}

export function clamp01(u: number): number {
  if (!Number.isFinite(u)) return 0;
  return u < 0 ? 0 : u > 1 ? 1 : u;
}

function clampRange(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return v < min ? min : v > max ? max : v;
}

/**
 * Studio Fader taper (ADR 0008 §2.4.3):
 *   0 dB sits at exactly 75% travel (`u = 0.75`).
 *   `[0.00, 0.20] <-> [-96, -36]`
 *   `[0.20, 0.75] <-> [-36,   0]`
 *   `[0.75, 1.00] <-> [  0, +12]` (Track/Route) or `[0, +24]` (Clip)
 */
export function createFaderTaper(kind: "track" | "route" | "clip" = "track"): TaperCurve {
  const maxDb = kind === "clip" ? 24.0 : 12.0;
  return {
    kind: "studio_fader",
    min: -96.0,
    max: maxDb,
    uToValue(uRaw: number): number {
      const u = clamp01(uRaw);
      if (u <= 0.2) {
        return -96.0 + (u / 0.2) * 60.0;
      }
      if (u <= 0.75) {
        return -36.0 + ((u - 0.2) / 0.55) * 36.0;
      }
      return ((u - 0.75) / 0.25) * maxDb;
    },
    valueToU(vRaw: number): number {
      const v = clampRange(vRaw, -96.0, maxDb);
      if (v <= -36.0) {
        return ((v + 96.0) / 60.0) * 0.2;
      }
      if (v <= 0.0) {
        return 0.2 + ((v + 36.0) / 36.0) * 0.55;
      }
      return 0.75 + (v / maxDb) * 0.25;
    },
  };
}

export function createPanTaper(): TaperCurve {
  return {
    kind: "linear",
    min: -1.0,
    max: 1.0,
    uToValue(uRaw: number): number {
      const u = clamp01(uRaw);
      return -1.0 + 2.0 * u;
    },
    valueToU(vRaw: number): number {
      const v = clampRange(vRaw, -1.0, 1.0);
      return (v + 1.0) / 2.0;
    },
  };
}

export function createLinearTaper(min: number, max: number, step: number | null = null): TaperCurve {
  const span = max - min;
  const stepped = step !== null && step > 0;
  return {
    kind: "linear",
    min,
    max,
    stepU: stepped && span > 0 ? step / span : undefined,
    uToValue(uRaw: number): number {
      const raw = min + span * clamp01(uRaw);
      return stepped ? clampRange(min + Math.round((raw - min) / step) * step, min, max) : raw;
    },
    valueToU(vRaw: number): number {
      if (span <= 0) return 0;
      const v = clampRange(vRaw, min, max);
      return clamp01((v - min) / span);
    },
  };
}

export function createParamTaper(param: ParamDescriptorDto): TaperCurve {
  const { unit, min, max } = param;

  if (unit === "bool") {
    return {
      kind: "bool",
      min: 0.0,
      max: 1.0,
      stepU: 1,
      uToValue(uRaw: number): number {
        return clamp01(uRaw) >= 0.5 ? 1.0 : 0.0;
      },
      valueToU(vRaw: number): number {
        return vRaw >= 0.5 ? 1.0 : 0.0;
      },
    };
  }

  // Logarithmic: Hz, Ms with min > 0, Ratio, and Linear with min > 0 && max/min >= 10 (e.g. eq4.mid_q)
  const isLog =
    min > 0 &&
    max > min &&
    (unit === "hz" ||
      unit === "ms" ||
      unit === "ratio" ||
      (unit === "linear" && max / min >= 10));

  if (isLog) {
    const ratio = max / min;
    const logRatio = Math.log(ratio);
    return {
      kind: "log",
      min,
      max,
      uToValue(uRaw: number): number {
        const u = clamp01(uRaw);
        return min * Math.pow(ratio, u);
      },
      valueToU(vRaw: number): number {
        const v = clampRange(vRaw, min, max);
        return clamp01(Math.log(v / min) / logRatio);
      },
    };
  }

  // Quadratic: Ms with min == 0 (e.g. reverb.pre_delay_ms)
  if (unit === "ms" && min === 0 && max > 0) {
    return {
      kind: "quadratic",
      min,
      max,
      uToValue(uRaw: number): number {
        const u = clamp01(uRaw);
        return max * u * u;
      },
      valueToU(vRaw: number): number {
        const v = clampRange(vRaw, 0, max);
        return clamp01(Math.sqrt(v / max));
      },
    };
  }

  // Default: Linear (remaining Db, Percent, Linear)
  return createLinearTaper(min, max, param.step);
}

/**
 * Incremental drag delta (ADR 0008 §2.4.3):
 * `u += deltaPx / (rangePx * (shift ? 10 : 1))`
 * Guarantees zero mid-drag jump when toggling `Shift`.
 */
export function stepDragNorm(
  currentU: number,
  deltaPx: number,
  rangePx: number,
  shiftKey: boolean,
): number {
  if (rangePx <= 0 || !Number.isFinite(deltaPx)) return clamp01(currentU);
  const divisor = rangePx * (shiftKey ? 10 : 1);
  return clamp01(currentU + deltaPx / divisor);
}
