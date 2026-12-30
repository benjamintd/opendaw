/**
 * jsdom has no canvas backend. Every canvas gets a stub 2D context that records its
 * draw calls and the paint state they were issued with, so tests can assert on drawing.
 */
import { afterEach } from "vitest";

export interface RecordedCall {
  op: string;
  args: unknown[];
  fillStyle: unknown;
  strokeStyle: unknown;
  globalAlpha: number;
}

const METHODS = [
  "arc", "beginPath", "clearRect", "clip", "closePath", "fill", "fillRect", "fillText",
  "lineTo", "moveTo", "rect", "roundRect", "scale", "setLineDash", "setTransform", "stroke", "strokeRect", "translate",
] as const;

const recorded = new WeakMap<HTMLCanvasElement, RecordedCall[]>();
let contexts = new WeakMap<HTMLCanvasElement, unknown>();

/** Draw calls made on `canvas` so far. Clear with `.length = 0`. */
export function canvasCalls(canvas: HTMLCanvasElement): RecordedCall[] {
  let calls = recorded.get(canvas);
  if (!calls) recorded.set(canvas, (calls = []));
  return calls;
}

function createStubContext(canvas: HTMLCanvasElement): unknown {
  const calls = canvasCalls(canvas);
  const paint = { fillStyle: "", strokeStyle: "", globalAlpha: 1, lineWidth: 1, font: "", textAlign: "start", textBaseline: "alphabetic" };
  const stack: Array<typeof paint> = [];
  const ctx: Record<string, unknown> = Object.assign(paint, {
    canvas,
    save: () => stack.push({ ...paint }),
    restore: () => Object.assign(paint, stack.pop()),
    measureText: (text: string) => ({ width: text.length * 6 }),
  });
  for (const op of METHODS) {
    ctx[op] = (...args: unknown[]) => {
      const { fillStyle, strokeStyle, globalAlpha } = paint;
      calls.push({ op, args, fillStyle, strokeStyle, globalAlpha });
      // The rAF loop redraws forever; keep memory flat in long tests.
      if (calls.length > 50_000) calls.splice(0, 25_000);
    };
  }
  return ctx;
}

// jsdom lacks these, and Testing Library then drops the coordinates.
if (typeof MouseEvent !== "undefined") {
  globalThis.PointerEvent ??= class extends MouseEvent {
    readonly pointerId: number;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
    }
  } as unknown as typeof PointerEvent;
  globalThis.DragEvent ??= class extends MouseEvent {} as unknown as typeof DragEvent;
}

// Audio tests may opt into the node environment, which has no DOM.
if (typeof HTMLCanvasElement !== "undefined") {
  HTMLCanvasElement.prototype.getContext = function getContext(this: HTMLCanvasElement) {
    let ctx = contexts.get(this);
    if (!ctx) contexts.set(this, (ctx = createStubContext(this)));
    return ctx;
  } as unknown as typeof HTMLCanvasElement.prototype.getContext;
}

afterEach(() => {
  contexts = new WeakMap();
});
