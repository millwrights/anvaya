// "Fix spacing": push overlapping shapes apart until every pair has room between
// them. Works on any diagram, however it was made. Each pass moves two overlapping
// shapes apart along the axis where they overlap least, so the layout stays close
// to what the author drew. Fixed shapes (locked, or part of a mind-map tree) never
// move; the shape that can move takes the whole step.

export interface SpacingBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Fixed shapes are never moved. */
  fixed?: boolean;
}

export interface SpacingResult {
  /** New top-left corners for shapes that moved. */
  moves: Map<string, { x: number; y: number }>;
  /** Pairs that still overlap because both shapes are fixed. */
  unresolved: number;
  /** Pairs still closer than the gap after all passes (should be 0). */
  remaining: number;
}

export function resolveSpacing(input: SpacingBox[], gap = 24, maxPasses = 5000): SpacingResult {
  const boxes = input.map((b) => ({ ...b }));
  const start = new Map(boxes.map((b) => [b.id, { x: b.x, y: b.y }]));

  for (let pass = 0; pass < maxPasses; pass++) {
    let moved = false;
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i];
        const b = boxes[j];
        // Overlap including the gap we want between shapes.
        const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) + gap;
        const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) + gap;
        if (ox <= 0 || oy <= 0) continue;
        if (a.fixed && b.fixed) continue;

        // Push along the axis with the smaller overlap.
        const alongX = ox < oy;
        const amount = alongX ? ox : oy;
        const ca = alongX ? a.x + a.w / 2 : a.y + a.h / 2;
        const cb = alongX ? b.x + b.w / 2 : b.y + b.h / 2;
        const dir = ca <= cb ? 1 : -1; // b moves away from a in the same sense

        // Movers: the free shape takes the step; if both are free, split it.
        const shareA = a.fixed ? 0 : b.fixed ? amount : amount / 2;
        const shareB = a.fixed ? amount : b.fixed ? 0 : amount / 2;
        const apply = (box: SpacingBox, by: number, sign: number) => {
          if (box.fixed || by === 0) return;
          if (alongX) box.x += sign * by;
          else box.y += sign * by;
        };
        apply(a, shareA, -dir);
        apply(b, shareB, dir);
        moved = true;
      }
    }
    if (!moved) break;
  }

  const moves = new Map<string, { x: number; y: number }>();
  for (const b of boxes) {
    const s = start.get(b.id)!;
    const x = Math.round(b.x);
    const y = Math.round(b.y);
    if (x !== s.x || y !== s.y) moves.set(b.id, { x, y });
  }

  let unresolved = 0;
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i];
      const b = boxes[j];
      if (!(a.fixed && b.fixed)) continue;
      const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (ox > 0 && oy > 0) unresolved++;
    }
  }
  let remaining = 0;
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i];
      const b = boxes[j];
      const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) + gap;
      const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) + gap;
      if (ox > 0 && oy > 0 && !(a.fixed && b.fixed)) remaining++;
    }
  }
  return { moves, unresolved, remaining };
}

/** The one-line result shown after "Fix spacing". */
export function spacingNotice(r: { moved: number; unresolved: number; remaining?: number }): string {
  if ((r.remaining ?? 0) > 0) {
    return `Moved ${r.moved} · ${r.remaining} overlap${r.remaining === 1 ? "" : "s"} still left — try again or move them by hand`;
  }
  if (r.unresolved > 0) {
    return `Moved ${r.moved} · ${r.unresolved} overlap${r.unresolved === 1 ? "" : "s"} left between locked shapes`;
  }
  if (r.moved === 0) return "Spacing is already clear";
  return `Spacing fixed · moved ${r.moved} shape${r.moved === 1 ? "" : "s"}`;
}
