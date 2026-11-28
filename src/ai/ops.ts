// Structured edits to the open diagram. The model replies with a list of these
// operations (never a whole new diagram), so untouched shapes keep their place
// and every edit a user made by hand survives. The whole list applies in one
// undo step.

import type { CanvasEngine } from "@/canvas/CanvasEngine";
import { commands, doc } from "@/app/session";
import type { NodeShape, SceneNode } from "@/document/types";
import { ICON_BY_KEY, ICON_GLYPH, iconNodeSize, iconTint } from "@/document/icons";
import { ALLOWED } from "./diagram";

export type Op =
  | { op: "add_node"; ref: string; label: string; shape?: string; icon?: string }
  | { op: "update_node"; id: string; label?: string; shape?: string }
  | { op: "remove_node"; id: string }
  | { op: "add_edge"; from: string; to: string; label?: string }
  | { op: "update_edge"; id: string; label?: string }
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
        shape: shape && (ALLOWED as string[]).includes(shape) ? shape : undefined,
        icon: str(o.icon, 80),
      };
    }
    case "update_node": {
      const id = str(o.id, 80);
      if (!id) return break_(skipped, "update_node needs id");
      const shape = str(o.shape, 20);
      return {
        op: "update_node",
        id,
        label: str(o.label, 200),
        shape: shape && (ALLOWED as string[]).includes(shape) ? shape : undefined,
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
    case "update_edge": {
      const id = str(o.id, 80);
      if (!id) return break_(skipped, "update_edge needs id");
      return { op: "update_edge", id, label: str(o.label, 120) };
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
export function applyOps(engine: CanvasEngine, ops: Op[]): ApplyResult {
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
  // Every box already on the canvas, plus each new one as it is placed.
  const occupied: { x: number; y: number; w: number; h: number }[] = doc
    .allNodes()
    .filter((n) => n.shape !== "frame")
    .map((n) => ({ x: n.x, y: n.y, w: n.w, h: n.h }));
  const GAP = 24;

  // Where each new ref should sit: beside the existing node it's linked from.
  const anchorOf = new Map<string, string>();
  for (const op of ops) {
    if (op.op !== "add_edge") continue;
    if (refsFrom(ops).has(op.to) && !anchorOf.has(op.to) && doc.getNode(op.from)) {
      anchorOf.set(op.to, op.from);
    }
  }

  const resolve = (id: string): string | null => {
    if (refs.has(id)) return refs.get(id)!;
    return doc.getNode(id) ? id : null;
  };

  // New shapes first, so an edge may refer to a shape listed after it.
  const ordered = [...ops.filter((o) => o.op === "add_node"), ...ops.filter((o) => o.op !== "add_node")];

  doc.transact(() => {
    for (const op of ordered) {
      switch (op.op) {
        case "add_node": {
          if (refs.has(op.ref)) {
            result.skipped.push(`duplicate ref "${op.ref}"`);
            break;
          }
          const icon = op.icon ? ICON_BY_KEY.get(op.icon) : undefined;
          const size = icon ? iconNodeSize(op.label) : { w: 150, h: 64 };
          // Pick the first spot that doesn't overlap anything already on the canvas
          // (or placed earlier in this change): beside the anchor, then further out.
          const anchorId = anchorOf.get(op.ref);
          const anchor = anchorId ? doc.getNode(anchorId) : undefined;
          const candidates: { x: number; y: number }[] = [];
          if (anchor) {
            candidates.push(
              { x: anchor.x + anchor.w + 100, y: anchor.y + anchor.h / 2 - size.h / 2 },
              { x: anchor.x, y: anchor.y + anchor.h + 60 },
              { x: anchor.x - size.w - 100, y: anchor.y + anchor.h / 2 - size.h / 2 },
              { x: anchor.x, y: anchor.y - size.h - 60 },
            );
          }
          const top = bounds ? bounds.minY : v.y + v.h / 2;
          for (let i = 0; i < 60; i++) candidates.push({ x: baseX, y: top + i * (size.h + 40) });
          const clear = (c: { x: number; y: number }) =>
            occupied.every(
              (b) =>
                !(c.x < b.x + b.w + GAP && c.x + size.w > b.x - GAP && c.y < b.y + b.h + GAP && c.y + size.h > b.y - GAP),
            );
          const { x, y } = candidates.find(clear) ?? candidates[candidates.length - 1];
          occupied.push({ x, y, w: size.w, h: size.h });
          const node: SceneNode = icon
            ? commands.createIcon(icon.svg, x, y, ICON_GLYPH, icon.mono ? iconTint(icon) : undefined, op.label)
            : commands.createNode({ shape: (op.shape ?? "rounded") as NodeShape, x, y, text: op.label });
          refs.set(op.ref, node.id);
          result.added++;
          result.changes.push(`Added “${op.label}”`);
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
          if (op.label !== undefined) commands.setText(id, op.label);
          if (op.shape && !n.src) commands.updateNodes([id], { shape: op.shape as NodeShape });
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
          if (op.label !== undefined) commands.updateEdge(op.id, { label: op.label });
          result.updated++;
          result.changes.push(`Labelled “${link}” ${op.label ? `“${op.label}”` : "(cleared)"}`);
          break;
        }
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
  });
  return result;
}

/** Refs introduced by add_node operations in this batch. */
function refsFrom(ops: Op[]): Set<string> {
  return new Set(ops.flatMap((o) => (o.op === "add_node" ? [o.ref] : [])));
}
