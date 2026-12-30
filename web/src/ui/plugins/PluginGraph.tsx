/**
 * Draws a `GraphSpec` and lets its nodes be dragged. Local drags, remote previews and durable
 * edits all go through `draw` on DOM refs, never through React state (ADR 0007 §2.1).
 */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { ParamDescriptorDto, PluginDescriptorDto, PreviewTarget } from "../../contracts";
import type { DawController } from "../../state/dawStore";
import { GRAPH_HEIGHT, clamp, type GraphAxis, type GraphCanvas, type GraphNodeSpec, type GraphSpec } from "./graphSpec";

const DRAG_THRESHOLD_PX = 3;
const FINE_DRAG_FACTOR = 0.1;
const WHEEL_FACTOR = 0.1;
const WHEEL_LINE_PX = 16;
/** The wheel has no release, so its gesture ends when it rests. */
const WHEEL_END_MS = 200;

type Values = Record<string, number>;

export interface PluginGraphProps {
  controller: DawController;
  pluginId: string;
  descriptor: PluginDescriptorDto;
  spec: GraphSpec<string>;
  /** The parameters, and the context of the graph, by key. */
  values: Values;
  disabled: boolean;
}

/** One gesture over any number of parameters, committed as one batch. */
class ParamGesture {
  private readonly open = new Map<string, PreviewTarget>();

  constructor(
    private readonly controller: DawController,
    private readonly params: ReadonlyMap<string, { param: ParamDescriptorDto; target: PreviewTarget }>,
  ) {}

  set(key: string, value: number): void {
    const { param, target } = this.params.get(key)!;
    if (!this.open.has(key)) {
      if (!this.controller.beginParamDrag(target)) return;
      this.open.set(key, target);
    }
    this.controller.updateParamDrag(target, clamp(value, param.min, param.max));
  }

  end(): void {
    const targets = [...this.open.values()];
    this.open.clear();
    if (targets.length > 0) void this.controller.endParamDrags(targets);
  }
}

interface Drag {
  pointerId: number;
  node: GraphNodeSpec<string>;
  x: number;
  y: number;
  moved: boolean;
  /** Where each axis is, unclamped, so that a node meets the pointer again after an overshoot. */
  px: Map<GraphAxis<string>, number>;
}

function canvasOf(svg: SVGSVGElement): GraphCanvas {
  const part = (name: string) => svg.querySelector(`[data-part="${name}"]`)!;
  return {
    path: (name, d) => part(name).setAttribute("d", d),
    text: (name, text) => {
      part(name).textContent = text;
    },
    move: (name, x, y) => part(name).setAttribute("transform", `translate(${x.toFixed(2)} ${y.toFixed(2)})`),
    toggle: (name, className, on) => part(name).classList.toggle(className, on),
  };
}

export const PluginGraph: React.FC<PluginGraphProps> = ({
  controller,
  pluginId,
  descriptor,
  spec,
  values,
  disabled,
}) => {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const liveRef = useRef<Values>(values);
  const durableRef = useRef<Values | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const wheelTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const params = useMemo(
    () =>
      new Map(
        descriptor.params.map((param) => [
          param.key,
          { param, target: { kind: "plugin_param" as const, pluginId, paramId: param.param_id } },
        ]),
      ),
    [descriptor, pluginId],
  );
  const gesture = useMemo(() => new ParamGesture(controller, params), [controller, params]);

  const show = useCallback(
    (changed: Values) => {
      liveRef.current = { ...liveRef.current, ...changed };
      if (svgRef.current) spec.draw(canvasOf(svgRef.current), liveRef.current);
    },
    [spec],
  );

  // Only what changed in the song: the rest may be ahead of it, in a drag or a preview.
  useLayoutEffect(() => {
    const before = durableRef.current;
    durableRef.current = values;
    const changed = [...spec.keys, ...(spec.context ?? [])].filter((key) => before?.[key] !== values[key]);
    if (changed.length === 0) return;
    show(
      Object.fromEntries(
        changed.map((key) => {
          const param = params.get(key);
          return [key, (param && controller.draggedParamValue(param.target)) ?? values[key]];
        }),
      ),
    );
  }, [values, spec, params, controller, show]);

  useEffect(() => {
    const unsubscribe = spec.keys.map((key) =>
      controller.subscribePreviewTarget(params.get(key)!.target, (value) => show({ [key]: value })),
    );
    return () => unsubscribe.forEach((off) => off());
  }, [spec, params, controller, show]);

  const endGesture = useCallback(() => {
    clearTimeout(wheelTimerRef.current);
    dragRef.current = null;
    gesture.end();
  }, [gesture]);

  // The dock can close, or the plugin go, in the middle of a drag.
  useEffect(() => endGesture, [endGesture]);

  const moveAxis = (px: Drag["px"], axis: GraphAxis<string> | undefined, deltaPx: number) => {
    if (!axis || deltaPx === 0) return;
    const at = (px.get(axis) ?? axis.toPx(liveRef.current)) + deltaPx;
    const value = axis.toValue(at, liveRef.current);
    if (value === null) return;
    px.set(axis, at);
    gesture.set(axis.key, value);
  };

  // React's wheel listeners are passive, and this one has to keep the device chain from scrolling.
  const handleWheel = (e: WheelEvent) => {
    const id = e.target instanceof Element ? e.target.closest("[data-node]")?.getAttribute("data-node") : null;
    const axis = spec.nodes.find((node) => node.id === id)?.alt;
    if (!axis || disabled) return;
    e.preventDefault();
    const deltaPx = e.deltaY * (e.deltaMode === WheelEvent.DOM_DELTA_LINE ? WHEEL_LINE_PX : 1) * WHEEL_FACTOR;
    moveAxis(dragRef.current?.px ?? new Map(), axis, e.shiftKey ? deltaPx * FINE_DRAG_FACTOR : deltaPx);
    if (dragRef.current) return;
    clearTimeout(wheelTimerRef.current);
    wheelTimerRef.current = setTimeout(endGesture, WHEEL_END_MS);
  };
  const handleWheelRef = useRef(handleWheel);
  useLayoutEffect(() => {
    handleWheelRef.current = handleWheel;
  });
  useEffect(() => {
    const svg = svgRef.current;
    const onWheel = (e: WheelEvent) => handleWheelRef.current(e);
    svg?.addEventListener("wheel", onWheel, { passive: false });
    return () => svg?.removeEventListener("wheel", onWheel);
  }, []);

  const handlePointerDown = (node: GraphNodeSpec<string>, e: React.PointerEvent<SVGGElement>) => {
    if (disabled || e.button !== 0 || dragRef.current) return;
    endGesture();
    dragRef.current = { pointerId: e.pointerId, node, x: e.clientX, y: e.clientY, moved: false, px: new Map() };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // The pointer is already gone.
    }
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
    drag.moved = true;
    drag.x = e.clientX;
    drag.y = e.clientY;
    const factor = e.shiftKey ? FINE_DRAG_FACTOR : 1;
    if (e.altKey && drag.node.alt) {
      moveAxis(drag.px, drag.node.alt, dy * factor);
    } else {
      moveAxis(drag.px, drag.node.x, dx * factor);
      moveAxis(drag.px, drag.node.y, dy * factor);
    }
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    endGesture();
    const { click } = drag.node;
    if (e.type !== "pointerup" || drag.moved || !click) return;
    const { param, target } = params.get(click.key)!;
    if (controller.liveParamValue(target) !== click.value) {
      void controller.setPluginParam(pluginId, param.param_id, click.value);
    }
  };

  const reset = (node: GraphNodeSpec<string>) => {
    if (disabled) return;
    for (const axis of [node.x, node.y, node.alt]) {
      if (!axis || axis.toValue(axis.toPx(liveRef.current), liveRef.current) === null) continue;
      const value = params.get(axis.key)!.param.default;
      if (liveRef.current[axis.key] !== value) gesture.set(axis.key, value);
    }
    endGesture();
  };

  // Every parameter is also a slider next to the graph, which is what the keyboard and
  // assistive technology use.
  const height = spec.height ?? GRAPH_HEIGHT;
  return (
    <svg
      ref={svgRef}
      className={`daw-graph ${disabled ? "daw-graph--disabled" : ""}`}
      width={spec.width}
      height={height}
      aria-hidden="true"
      data-testid={`plugin-graph-${pluginId}${spec.id ? `-${spec.id}` : ""}`}
    >
      {spec.scene}
      {spec.nodes.map((node) => (
        <g
          key={node.id}
          className={`daw-graph__node ${node.x && node.y ? "" : node.x ? "daw-graph__node--x" : "daw-graph__node--y"}`}
          data-node={node.id}
          data-part={node.id}
          data-tip={node.tip}
          data-testid={`plugin-node-${pluginId}-${node.id}`}
          onPointerDown={(e) => handlePointerDown(node, e)}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onLostPointerCapture={handlePointerUp}
          onDoubleClick={() => reset(node)}
        >
          <circle className="daw-graph__hit" r={13} />
          <circle className="daw-graph__halo" r={9} />
          <circle className="daw-graph__dot" r={node.badge ? 6.5 : 5} />
          {node.badge && (
            <text className="daw-graph__node-badge" y={0.5} textAnchor="middle" dominantBaseline="central">
              {node.badge}
            </text>
          )}
        </g>
      ))}
    </svg>
  );
};
