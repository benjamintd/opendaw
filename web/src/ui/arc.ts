/** SVG arcs of the round controls. Angles are clockwise from the top. */

function polarPoint(cx: number, cy: number, r: number, angleDeg: number): [number, number] {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)];
}

/** Empty when the arc has no length. */
export function arcPath(cx: number, cy: number, r: number, a0Deg: number, a1Deg: number): string {
  const delta = a1Deg - a0Deg;
  if (Math.abs(delta) < 0.25) return "";
  const start = delta >= 0 ? a0Deg : a1Deg;
  const end = delta >= 0 ? a1Deg : a0Deg;
  const largeArc = end - start > 180 ? 1 : 0;
  const [x0, y0] = polarPoint(cx, cy, r, start);
  const [x1, y1] = polarPoint(cx, cy, r, end);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r.toFixed(2)} ${r.toFixed(2)} 0 ${largeArc} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}
