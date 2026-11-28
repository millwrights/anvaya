// Structured edits to the open diagram. The model replies with a list of these
// operations (never a whole new diagram), so untouched shapes keep their place
// and every edit a user made by hand survives. The whole list applies in one
// undo step.

import type { CanvasEngine } from "@/canvas/CanvasEngine";
import { commands, doc } from "@/app/session";
import type { EdgeRouting, NodeShape, SceneNode } from "@/document/types";
import { ICON_BY_KEY, ICON_GLYPH, iconNodeSize, iconTint } from "@/document/icons";
import { ALLOWED } from "./diagram";
import { fitBox } from "@/document/textfit";
import { spacingNotice } from "@/canvas/spacing";

export type Op =
  | {
      op: "add_node";
      ref: string;
      label: string;
      shape?: string;
      icon?: string;
      frame?: string;
      place?: "top";
      fontSize?: number;
      bold?: boolean;
    }
  | { op: "update_node"; id: string; label?: string; shape?: string; frame?: string; fontSize?: number; bold?: boolean }
  | { op: "add_frame"; ref: string; label: string }
  | { op: "remove_node"; id: string }
  | { op: "add_edge"; from: string; to: string; label?: string }
  | { op: "update_edge"; id: string; label?: string; routing?: EdgeRouting }
  | { op: "fix_spacing" }
  | { op: "remove_edge"; id: string };

export interface ParsedReply {
  reply: string;
  ops: Op[];
  /** Operations that were malformed or unknown, described for the user. */
  skipped: string[];
}

export interface ApplyResult {
  added: number;
  updated: number;
  removed: number;
  linked: number;
  /** One line per change actually made, in the words of the diagram. */
  changes: string[];
  /** Operations that could not be applied (unknown id, bad ref…), for the user. */
  skipped: string[];
}

const str = (v: unknown, max: number): string | undefined =>
  typeof v === "string" ? v.slice(0, max) : undefined;

/** Shapes the model may name: the box shapes plus "text" (a label with no box, for headings). */
const SHAPES: string[] = [...(ALLOWED as string[]), "text"];
/** Connector styles the chat may set. */
const ROUTINGS: string[] = ["straight", "curved", "step"];
const ROUTING_NAMES: Record<EdgeRouting, string> = { straight: "straight", curved: "curved", step: "elbow" };

/** Space between a shape placed "top" and the content beneath it. */
const TOP_GAP = 40;
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(8, Math.min(96, Math.round(v))) : undefined;
const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);

/** The text style an operation asks for (font size in points, bold), if any. */
function styleOf(op: { fontSize?: number; bold?: boolean }): Partial<SceneNode["style"]> {
  const s: Partial<SceneNode["style"]> = {};
  if (op.fontSize !== undefined) s.fontSize = op.fontSize;
  if (op.bold !== undefined) s.bold = op.bold;
  return s;
}

/** Pull the JSON object out of a model reply (tolerates code fences and stray text). */
function extractObject(text: string): unknown {
  let t = text.trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start === -1 || end < start) {
    throw new Error("The model did not return a change. Try rephrasing your request.");
  }
  try {
    return JSON.parse(t.slice(start, end + 1));
  } catch {
    throw new Error("The model's reply was not valid JSON. Try again.");
  }
}

/** Validate one operation. Returns null (and a note) when it is malformed. */
function normalizeOp(raw: unknown, skipped: string[]): Op | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  switch (o.op) {
    case "add_node": {
      const ref = str(o.ref, 40), label = str(o.label, 200);
      if (!ref || label === undefined) return break_(skipped, "add_node needs ref and label");
      const shape = str(o.shape, 20);
      return {
        op: "add_node",
        ref,
        label,
        shape: shape && SHAPES.includes(shape) ? shape : undefined,
        icon: str(o.icon, 80),
        frame: str(o.frame, 40),
        place: o.place === "top" ? "top" : undefined,
        fontSize: num(o.fontSize),
        bold: bool(o.bold),
      };
    }
    case "add_frame": {
      const ref = str(o.ref, 40), label = str(o.label, 200);
      if (!ref || label === undefined) return break_(skipped, "add_frame needs ref and label");
      return { op: "add_frame", ref, label };
    }
    case "update_node": {
      const id = str(o.id, 80);
      if (!id) return break_(skipped, "update_node needs id");
      const shape = str(o.shape, 20);
      return {
        op: "update_node",
        id,
        label: str(o.label, 200),
        shape: shape && SHAPES.includes(shape) ? shape : undefined,
        frame: str(o.frame, 80),
        fontSize: num(o.fontSize),
        bold: bool(o.bold),
      };
    }
    case "remove_node":
    case "remove_edge": {
      const id = str(o.id, 80);
      if (!id) return break_(skipped, `${o.op} needs id`);
      return { op: o.op, id };
    }
    case "add_edge": {
      const from = str(o.from, 80), to = str(o.to, 80);
      if (!from || !to) return break_(skipped, "add_edge needs from and to");
      return { op: "add_edge", from, to, label: str(o.label, 120) };
    }
    case "fix_spacing":
      return { op: "fix_spacing" };
    case "update_edge": {
      const id = str(o.id, 80);
      if (!id) return break_(skipped, "update_edge needs id");
      const routing = ROUTINGS.includes(o.routing as string) ? (o.routing as EdgeRouting) : undefined;
      return { op: "update_edge", id, label: str(o.label, 120), routing };
    }
    default:
      return break_(skipped, `unknown operation "${String(o.op)}"`);
  }
}

function break_(skipped: string[], why: string): null {
  skipped.push(why);
  return null;
}

/** Parse the model's reply into a reply sentence and validated operations. */
export function parseModifyReply(raw: string): ParsedReply {
  const obj = extractObject(raw) as { reply?: unknown; ops?: unknown };
  const skipped: string[] = [];
  const list = Array.isArray(obj.ops) ? obj.ops : [];
  const ops: Op[] = [];
  for (const item of list) {
    const op = normalizeOp(item, skipped);
    if (op) ops.push(op);
  }
  return {
    reply: str(obj.reply, 600) ?? "",
    ops,
    skipped,
  };
}

/** Bounding box of every node currently on the canvas (null when empty). */
function contentBounds(): { minX: number; minY: number; maxX: number; maxY: number } | null {
  const nodes = doc.allNodes();
  if (nodes.length === 0) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const n of nodes) {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + n.w);
    maxY = Math.max(maxY, n.y + n.h);
  }
  return { minX, minY, maxX, maxY };
}

/**
 * Apply operations to the open diagram in one undo step. New nodes sit just to
 * the right of the existing node they connect from; otherwise they go in a
 * column to the right of the diagram.
 */
type Box = { x: number; y: number; w: number; h: number };

/**
 * Where each new shape goes. A shape linked from a shape already on the canvas (or
 * placed earlier in this change) sits in a row directly beneath it, so "load balancer
 * under the web server" and "servers under the load balancer" read top-down. A shape
 * with no such link goes to the first clear spot further out.
 */
function planNewPositions(
  ops: Op[],
  sizes: Map<string, { w: number; h: number }>,
  base: { x: number; top: number },
): Map<string, { x: number; y: number }> {
  const GAP = 24; // clear space kept around every shape
  const ROW_GAP = 90; // from a parent's bottom edge to its row
  const COL_GAP = 40; // between siblings in a row
  const boxes: Box[] = doc
    .allNodes()
    .filter((n) => n.shape !== "frame")
    .map((n) => ({ x: n.x, y: n.y, w: n.w, h: n.h }));
  const clear = (x: number, y: number, w: number, h: number) =>
    boxes.every((b) => !(x < b.x + b.w + GAP && x + w > b.x - GAP && y < b.y + b.h + GAP && y + h > b.y - GAP));
  const planned = new Map<string, Box>();
  const put = (ref: string, x: number, y: number) => {
    const s = sizes.get(ref)!;
    planned.set(ref, { x, y, w: s.w, h: s.h });
    boxes.push({ x, y, w: s.w, h: s.h });
  };
  const boxOf = (id: string): Box | undefined => {
    const p = planned.get(id);
    if (p) return p;
    const n = doc.getNode(id);
    return n ? { x: n.x, y: n.y, w: n.w, h: n.h } : undefined;
  };
  // The first clear slot in the column beyond everything on the canvas.
  const columnSpot = (s: { w: number; h: number }) => {
    let last = { x: base.x, y: base.top };
    for (let i = 0; i < 80; i++) {
      last = { x: base.x, y: base.top + i * (s.h + COL_GAP) };
      if (clear(last.x, last.y, s.w, s.h)) return last;
    }
    return last;
  };
  // Beside the parent, when its row slot is taken.
  const nearestSpot = (parent: Box, s: { w: number; h: number }) => {
    const options = [
      { x: parent.x + parent.w + 100, y: parent.y + parent.h / 2 - s.h / 2 },
      { x: parent.x, y: parent.y + parent.h + 60 },
      { x: parent.x - s.w - 100, y: parent.y + parent.h / 2 - s.h / 2 },
      { x: parent.x, y: parent.y - s.h - 60 },
    ];
    return options.find((o) => clear(o.x, o.y, s.w, s.h)) ?? columnSpot(s);
  };
  // Children in one row, centred under their parent. If the row is blocked, the whole
  // row slides sideways, then drops a row, so the children stay together.
  const placeRow = (parent: Box, kids: string[]) => {
    const total = kids.reduce((sum, k) => sum + sizes.get(k)!.w, 0) + (kids.length - 1) * COL_GAP;
    const rowH = Math.max(...kids.map((k) => sizes.get(k)!.h));
    const x0 = parent.x + parent.w / 2 - total / 2;
    const y0 = parent.y + parent.h + ROW_GAP;
    const fits = (x: number, y: number) => {
      let cx = x;
      for (const k of kids) {
        const s = sizes.get(k)!;
        if (!clear(cx, y, s.w, s.h)) return false;
        cx += s.w + COL_GAP;
      }
      return true;
    };
    let spot: { x: number; y: number } | null = null;
    search: for (let drop = 0; drop < 4; drop++) {
      for (let step = 0; step <= 12; step++) {
        for (const sign of step === 0 ? [1] : [1, -1]) {
          const x = x0 + sign * step * 60;
          const y = y0 + drop * (rowH + COL_GAP);
          if (fits(x, y)) {
            spot = { x, y };
            break search;
          }
        }
      }
    }
    if (spot) {
      let x = spot.x;
      for (const k of kids) {
        const s = sizes.get(k)!;
        put(k, x, spot.y);
        x += s.w + COL_GAP;
      }
      return;
    }
    // No clean row anywhere nearby: place each child on its own.
    let x = x0;
    for (const k of kids) {
      const s = sizes.get(k)!;
      const at = clear(x, y0, s.w, s.h) ? { x, y: y0 } : nearestSpot(parent, s);
      put(k, at.x, at.y);
      x += s.w + COL_GAP;
    }
  };

  // Each new shape hangs from the first connection that points at it.
  const childrenOf = new Map<string, string[]>();
  const hung = new Set<string>();
  for (const op of ops) {
    if (op.op !== "add_edge" || !sizes.has(op.to) || hung.has(op.to)) continue;
    hung.add(op.to);
    childrenOf.set(op.from, [...(childrenOf.get(op.from) ?? []), op.to]);
  }
  // Place rows whose parent is known, repeatedly, so chains (A → B → C) work.
  let progress = true;
  while (progress) {
    progress = false;
    for (const [pid, kids] of childrenOf) {
      const todo = kids.filter((k) => !planned.has(k));
      if (!todo.length) continue;
      const pb = boxOf(pid);
      if (!pb) continue;
      placeRow(pb, todo);
      progress = true;
    }
  }
  // Anything not hung from a placed shape goes to the first clear slot further out.
  for (const ref of sizes.keys()) {
    if (planned.has(ref)) continue;
    const spot = columnSpot(sizes.get(ref)!);
    put(ref, spot.x, spot.y);
  }
  return new Map([...planned].map(([ref, p]) => [ref, { x: p.x, y: p.y }]));
}

export function applyOps(
  engine: CanvasEngine,
  ops: Op[],
  opts?: { arrange?: boolean },
): ApplyResult {
  const result: ApplyResult = { added: 0, updated: 0, removed: 0, linked: 0, changes: [], skipped: [] };
  const nameOf = (id: string): string => {
    const n = doc.getNode(id);
    if (n) return n.text?.trim() || "(untitled)";
    const e = doc.getEdge(id);
    return e ? `${nameOf(e.source)} → ${nameOf(e.target)}` : id;
  };
  const refs = new Map<string, string>(); // ref → new node id
  const bounds = contentBounds();
  const v = engine.viewportWorld();
  const baseX = bounds ? bounds.maxX + 120 : v.x + v.w / 2;
  const baseTop = bounds ? bounds.minY : v.y + v.h / 2;
  // Size of each new shape (its first occurrence), then where each one goes.
  const sizes = new Map<string, { w: number; h: number }>();
  for (const op of ops) {
    if (op.op === "add_node" && !sizes.has(op.ref)) {
      const icon = op.icon ? ICON_BY_KEY.get(op.icon) : undefined;
      sizes.set(op.ref, icon ? iconNodeSize(op.label) : (fitBox((op.shape ?? "rounded") as NodeShape, styleOf(op), op.label) ?? { w: 150, h: 64 }));
    }
  }
  const plan = planNewPositions(ops, sizes, { x: baseX, top: baseTop });
  // "place": "top" (titles, headings) goes centred above everything already on the canvas.
  if (bounds) {
    for (const op of ops) {
      if (op.op !== "add_node" || op.place !== "top") continue;
      const s = sizes.get(op.ref);
      if (!s) continue;
      plan.set(op.ref, {
        x: (bounds.minX + bounds.maxX) / 2 - s.w / 2,
        y: bounds.minY - s.h - TOP_GAP,
      });
    }
  }

  const resolve = (id: string): string | null => {
    if (refs.has(id)) return refs.get(id)!;
    return doc.getNode(id) ? id : null;
  };

  // New shapes first, so an edge may refer to a shape listed after it.
  // Frames first (shapes go into them), then new shapes, then everything else.
  const ordered = [
    ...ops.filter((o) => o.op === "add_frame"),
    ...ops.filter((o) => o.op === "add_node"),
    ...ops.filter((o) => o.op !== "add_node" && o.op !== "add_frame"),
  ];
  // A container named in an operation must be a frame on the canvas.
  const frameOf = (ref: string): string | null => {
    const id = resolve(ref);
    return id && doc.getNode(id)?.shape === "frame" ? id : null;
  };

  let wantSpacing = false;
  doc.transact(() => {
    for (const op of ordered) {
      switch (op.op) {
        case "add_node": {
          if (refs.has(op.ref)) {
            result.skipped.push(`duplicate ref "${op.ref}"`);
            break;
          }
          const icon = op.icon ? ICON_BY_KEY.get(op.icon) : undefined;
          // The plan gives top-left corners; the create commands take the centre.
          const s = sizes.get(op.ref) ?? { w: 150, h: 64 };
          const at = plan.get(op.ref) ?? { x: baseX, y: baseTop };
          const cx = at.x + s.w / 2;
          const cy = at.y + s.h / 2;
          const node: SceneNode = icon
            ? commands.createIcon(icon.svg, cx, cy, ICON_GLYPH, icon.mono ? iconTint(icon) : undefined, op.label)
            : commands.createNode({ shape: (op.shape ?? "rounded") as NodeShape, x: cx, y: cy, text: op.label });
          const patch = icon ? {} : styleOf(op);
          if (Object.keys(patch).length) {
            // Apply the requested text style, then resize the box to fit it, keeping its centre.
            commands.updateNodesStyle([node.id], patch);
            const fit = fitBox(node.shape, { ...node.style, ...patch }, op.label);
            if (fit) doc.updateNode(node.id, { w: fit.w, h: fit.h, x: Math.round(cx - fit.w / 2), y: Math.round(cy - fit.h / 2) });
          }
          if (op.frame) {
            const fid = frameOf(op.frame);
            if (fid) doc.updateNode(node.id, { frameId: fid });
            else result.skipped.push(`no frame "${op.frame}" for “${op.label}”`);
          }
          refs.set(op.ref, node.id);
          result.added++;
          result.changes.push(`Added “${op.label}”`);
          break;
        }
        case "add_frame": {
          if (refs.has(op.ref)) {
            result.skipped.push(`duplicate ref "${op.ref}"`);
            break;
          }
          // Size is set by autoArrange, once the shapes inside are placed.
          const f = commands.createShape("frame", { x: baseX, y: baseTop, w: 300, h: 200 });
          doc.updateNode(f.id, { text: op.label });
          refs.set(op.ref, f.id);
          result.added++;
          result.changes.push(`Added frame “${op.label}”`);
          break;
        }
        case "update_node": {
          const id = resolve(op.id);
          if (!id) {
            result.skipped.push(`no shape with id "${op.id}"`);
            break;
          }
          const n = doc.getNode(id)!;
          const before = nameOf(id);
          if (op.frame !== undefined) {
            const fid = frameOf(op.frame);
            if (fid) doc.updateNode(id, { frameId: fid });
            else result.skipped.push(`no frame "${op.frame}" for “${nameOf(id)}”`);
          }
          if (op.label !== undefined) commands.setText(id, op.label);
          if (op.shape && !n.src) commands.updateNodes([id], { shape: op.shape as NodeShape });
          const patch = n.src ? {} : styleOf(op);
          if (Object.keys(patch).length) {
            commands.updateNodesStyle([id], patch);
            const cur = doc.getNode(id)!;
            const fit = fitBox(cur.shape, cur.style, cur.text || "");
            // Grow only: a box the user sized by hand keeps its size.
            if (fit) doc.updateNode(id, { w: Math.max(cur.w, fit.w), h: Math.max(cur.h, fit.h) });
          }
          result.updated++;
          result.changes.push(
            op.label !== undefined && op.label !== before ? `Renamed “${before}” → “${op.label}”` : `Updated “${before}”`,
          );
          break;
        }
        case "remove_node": {
          const id = resolve(op.id);
          if (!id) {
            result.skipped.push(`no shape with id "${op.id}"`);
            break;
          }
          const gone = nameOf(id);
          commands.deleteNodes([id]);
          result.removed++;
          result.changes.push(`Removed “${gone}”`);
          break;
        }
        case "add_edge": {
          const from = resolve(op.from), to = resolve(op.to);
          if (!from || !to) {
            result.skipped.push(`link ${op.from} → ${op.to}: unknown shape`);
            break;
          }
          const edge = commands.connect(from, to, "flow");
          if (op.label) commands.updateEdge(edge.id, { label: op.label });
          result.linked++;
          result.changes.push(`Linked “${nameOf(from)}” → “${nameOf(to)}”${op.label ? ` (${op.label})` : ""}`);
          break;
        }
        case "update_edge": {
          const e = doc.getEdge(op.id);
          if (!e) {
            result.skipped.push(`no connection with id "${op.id}"`);
            break;
          }
          const link = nameOf(op.id);
          if (op.label !== undefined) {
            commands.updateEdge(op.id, { label: op.label });
            result.changes.push(`Labelled “${link}” ${op.label ? `“${op.label}”` : "(cleared)"}`);
          }
          if (op.routing !== undefined && op.routing !== e.routing) {
            commands.updateEdge(op.id, { routing: op.routing });
            result.changes.push(`Made “${link}” ${ROUTING_NAMES[op.routing]}`);
          }
          result.updated++;
          break;
        }
        case "fix_spacing":
          wantSpacing = true;
          break;
        case "remove_edge": {
          if (!doc.getEdge(op.id)) {
            result.skipped.push(`no connection with id "${op.id}"`);
            break;
          }
          const link = nameOf(op.id);
          commands.deleteEdge(op.id);
          result.removed++;
          result.changes.push(`Removed link “${link}”`);
          break;
        }
      }
    }
    // Architecture diagrams read top to bottom, so the whole diagram is re-tiered
    // in the same undo step as the change.
    if (opts?.arrange && result.added + result.updated + result.removed + result.linked > 0) {
      const r = engine.autoArrange();
      if (r.moved > 0) result.changes.push("Arranged in tiers, top to bottom");
    }
    // Push apart any shapes that still overlap, in the same undo step.
    if (wantSpacing) {
      const r = engine.tidySpacing();
      result.changes.push(spacingNotice(r));
    }
  });
  return result;
}
