/** The shapes that a tempo or an automated value can take between two points. */
import { AutomationCurveTag, type AutomationCurve } from "../contracts";

export const CURVES: readonly { curve: AutomationCurve; tag: AutomationCurveTag; label: string }[] = [
  { curve: "step", tag: AutomationCurveTag.Step, label: "Step" },
  { curve: "linear", tag: AutomationCurveTag.Linear, label: "Linear" },
  { curve: "exponential", tag: AutomationCurveTag.Exponential, label: "Exponential" },
  { curve: "logarithmic", tag: AutomationCurveTag.Logarithmic, label: "Logarithmic" },
  { curve: "smooth", tag: AutomationCurveTag.Smooth, label: "Smooth" },
];

export const curveTag = (curve: AutomationCurve): AutomationCurveTag => CURVES.find((c) => c.curve === curve)!.tag;

/**
 * How far the value has moved to the next point, 0 to 1, at `t` of the way.
 * Mirrors `AutomationCurve::shape` in `daw-model` to the bit.
 */
export function curveShape(curve: AutomationCurve, t: number): number {
  switch (curve) {
    case "linear":
      return t;
    case "step":
      return 0;
    case "exponential":
      return t * t * t;
    case "logarithmic": {
      const u = 1 - t;
      return 1 - u * u * u;
    }
    case "smooth":
      return t * t * (3 - 2 * t);
  }
}
