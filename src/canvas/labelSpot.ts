// Where a connector's label (and its ⓘ badge) sits. The label goes at the middle
// of the line when that spot is clear of shapes; otherwise it slides along the
// line to the nearest clear spot, so it never lands on an icon or its caption.

import type { Pt } from "@/canvas/sketch";

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Point at arc-length fraction f (0..1) along a polyline. */
export function pointAlong(poly: Pt[], f: number): Pt {
  if (poly.length === 0) return { x: 0, y: 0 };
  if (poly.length === 1) return poly[0];
  const cum = [0];
  for (let i = 1; i < poly.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(poly[i].x - poly[i - 1].x, poly[i].y - poly[i - 1].y));
  }
  const total = cum[cum.length - 1];
  if (total === 0) return poly[0];
  const target = Math.min(1, Math.max(0, f)) * total;
  for (let i = 1; i < poly.length; i++) {
    if (cum[i] >= target) {
      const seg = cum[i] - cum[i - 1];
      const t = seg === 0 ? 0 : (target - cum[i - 1]) / seg;
      return {
        x: poly[i - 1].x + (poly[i].x - poly[i - 1].x) * t,
        y: poly[i - 1].y + (poly[i].y - poly[i - 1].y) * t,
      };
    }
  }
  return poly[poly.length - 1];
}

function overlaps(a: Box, b: Box, pad: number): boolean {
  return (
    a.x < b.x + b.w + pad &&
    a.x + a.w > b.x - pad &&
    a.y < b.y + b.h + pad &&
    a.y + a.h > b.y - pad
  );
}

/**
 * The anchor point for a label of width `labelW` (0 when the edge has no label).
 * `badge` reserves room for the ⓘ marker that sits under the label.
 */
export function labelSpot(
  poly: Pt[],
  labelW: number,
  badge: boolean,
  obstacles: Box[],
): Pt {
  const h = labelW > 0 ? (badge ? 36 : 22) : 18;
  const fractions = [0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74, 0.18, 0.82, 0.1, 0.9];
  for (const f of fractions) {
    const p = pointAlong(poly, f);
    const box: Box = { x: p.x - labelW / 2 - 6, y: p.y - 11, w: labelW + 12, h };
    if (!obstacles.some((o) => overlaps(box, o, 4))) return p;
  }
  // Nothing clear: keep the usual midpoint rather than hunting forever.
  return pointAlong(poly, 0.5);
}
