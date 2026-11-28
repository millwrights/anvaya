// "Auto-arrange": lay the diagram out in tiers, top to bottom, using the same layered
// layout that generated diagrams use. Connections decide the tiers; back-edges (loops)
// are ignored for ranking but still drawn.

import { backEdges, edgeKey, layoutGraph } from "@/ai/layout";

/** The one-line result shown after "Auto-arrange". */
export function arrangeNotice(r: { moved: number; mindmap: boolean }): string {
  if (r.mindmap) return "Mind map diagrams arrange themselves — switch the mode to Canvas to tier this one";
  if (r.moved === 0) return "Already arranged in tiers";
  return `Arranged in tiers · moved ${r.moved} shape${r.moved === 1 ? "" : "s"}`;
}

export interface ArrangeNode {
  id: string;
  w: number;
  h: number;
}
export interface ArrangeEdge {
  from: string;
  to: string;
}

/**
 * Top-left corners for every node, laid out in tiers. The result keeps the old
 * top-left corner of the whole group (`origin`), so the diagram doesn't jump away.
 */
export function arrangeTiers(
  nodes: ArrangeNode[],
  edges: ArrangeEdge[],
  origin: { x: number; y: number },
): Map<string, { x: number; y: number }> {
  const ids = nodes.map((n) => n.id);
  const size = new Map(nodes.map((n) => [n.id, { w: n.w, h: n.h }]));
  const sized = (id: string) => size.get(id)!;
  const known = new Set(ids);
  const usable = edges.filter((e) => known.has(e.from) && known.has(e.to) && e.from !== e.to);
  const back = backEdges(ids, usable);
  const forward = usable.filter((e) => !back.has(edgeKey(e.from, e.to)));

  const layout = layoutGraph(ids, forward, sized);
  // layoutGraph centres the diagram on (0,0); shift it so its top-left is `origin`.
  const dx = origin.x - layout.bbox.minX;
  const dy = origin.y - layout.bbox.minY;
  const out = new Map<string, { x: number; y: number }>();
  for (const id of ids) {
    const c = layout.pos.get(id)!;
    const { w, h } = sized(id);
    out.set(id, { x: Math.round(c.x - w / 2 + dx), y: Math.round(c.y - h / 2 + dy) });
  }
  return out;
}

export interface GroupedNode extends ArrangeNode {
  /** The container (frame) this shape belongs to, if any. */
  group?: string;
}

/**
 * Generic container-aware layout. Each container is laid out on its own, then treated
 * as one block; the blocks are tiered top to bottom by the connections between them.
 * Containers therefore never overlap each other or the shapes outside them. Nothing
 * here knows what a container means: it is whatever the diagram says it is.
 */
export function arrangeGrouped(
  nodes: GroupedNode[],
  edges: ArrangeEdge[],
  origin: { x: number; y: number },
): { nodes: Map<string, { x: number; y: number }>; containers: Map<string, { x: number; y: number; w: number; h: number }> } {
  const PAD = 30; // inside a container, around its shapes
  const LABEL = 34; // room for the container's title
  const groupIds = new Set(nodes.map((n) => n.group).filter((g): g is string => !!g));
  const unitOf = (n: GroupedNode) => (n.group && groupIds.has(n.group) ? `g:${n.group}` : `n:${n.id}`);

  const members = new Map<string, GroupedNode[]>();
  for (const n of nodes) {
    const u = unitOf(n);
    members.set(u, [...(members.get(u) ?? []), n]);
  }

  // 1) Lay out each container's own shapes, relative to the container's top-left.
  const inner = new Map<string, Map<string, { x: number; y: number }>>();
  const unitSize = new Map<string, { w: number; h: number }>();
  for (const [u, ms] of members) {
    if (!u.startsWith("g:")) {
      unitSize.set(u, { w: ms[0].w, h: ms[0].h });
      continue;
    }
    const ids = new Set(ms.map((m) => m.id));
    const pos = arrangeTiers(
      ms.map((m) => ({ id: m.id, w: m.w, h: m.h })),
      edges.filter((e) => ids.has(e.from) && ids.has(e.to)),
      { x: 0, y: 0 },
    );
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const m of ms) {
      const p = pos.get(m.id)!;
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + m.w);
      maxY = Math.max(maxY, p.y + m.h);
    }
    const shifted = new Map<string, { x: number; y: number }>();
    for (const m of ms) {
      const p = pos.get(m.id)!;
      shifted.set(m.id, { x: p.x - minX + PAD, y: p.y - minY + PAD + LABEL });
    }
    inner.set(u, shifted);
    unitSize.set(u, { w: maxX - minX + PAD * 2, h: maxY - minY + PAD * 2 + LABEL });
  }

  // 2) Arrange the blocks by the connections between them.
  const unitEdges: ArrangeEdge[] = [];
  const seen = new Set<string>();
  const unitById = new Map(nodes.map((n) => [n.id, unitOf(n)]));
  for (const e of edges) {
    const a = unitById.get(e.from), b = unitById.get(e.to);
    if (!a || !b || a === b) continue;
    const key = `${a}>${b}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unitEdges.push({ from: a, to: b });
  }
  const blocks = [...unitSize].map(([id, s]) => ({ id, w: s.w, h: s.h }));
  const outer = arrangeTiers(blocks, unitEdges, origin);

  // 3) Place every shape and container.
  const outNodes = new Map<string, { x: number; y: number }>();
  const containers = new Map<string, { x: number; y: number; w: number; h: number }>();
  for (const [u, ms] of members) {
    const up = outer.get(u)!;
    if (!u.startsWith("g:")) {
      outNodes.set(ms[0].id, up);
      continue;
    }
    containers.set(u.slice(2), { ...up, ...unitSize.get(u)! });
    for (const m of ms) {
      const p = inner.get(u)!.get(m.id)!;
      outNodes.set(m.id, { x: up.x + p.x, y: up.y + p.y });
    }
  }
  return { nodes: outNodes, containers };
}
