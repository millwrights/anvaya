import {
  Application,
  Container,
  Graphics,
  Rectangle,
  Sprite,
  Texture,
  Text,
  TextStyle,
  type Renderer,
} from "pixi.js";
import { getStrokePoints } from "perfect-freehand";
import type { AnvayaDoc } from "@/document/doc";
import type { Commands } from "@/commands/commands";
import type { EdgeRouting, NodeShape, NodeStyle, SceneEdge, SceneNode } from "@/document/types";
import { edgeHasDetail } from "@/document/types";
import {
  applyTheme,
  currentTheme,
  fontStack,
  onThemeChange,
  readableText,
  resolveStyle,
  shapeDefaults,
  theme,
  type ThemeKey,
} from "@/document/theme";
import { ICON_GLYPH, themedIconInk } from "@/document/icons";
import { modePreset, renderStyleOf, type RenderStyle } from "@/document/modes";
import { hashStr, inkColor, ptsAttr, sketchOutline, type Pt } from "@/canvas/sketch";
import { Camera, type Point } from "@/render/camera";
import { labelSpot, type Box } from "@/canvas/labelSpot";
import { wrapLines } from "@/canvas/wrapText";
import { resolveSpacing } from "@/canvas/spacing";
import { tagPairs, TAG_CHIP_GAP, TAG_CHIP_PAD, TAG_FAMILY, TAG_FONT, TAG_KEY_FONT, TAG_LINE, TAG_PAD_TOP, TAG_VALUE_FONT } from "@/document/tags";
import { fitLine, measureText } from "@/canvas/wrapText";
import { arrangeGrouped } from "@/canvas/arrange";

// The marker/handwriting font stack used for SketchNotes mode (matches the
// "marker" key in theme.ts FONT_FAMILIES).
/** How far an infographic/sketch card is drawn outside an icon's box. */
const CARD_OUTSET = 8;
/** Space between a title and the diagram beneath it. */
const TITLE_GAP = 40;
const SKETCH_FONT ="'Marker Felt', 'Comic Sans MS', 'Segoe Print', cursive";

/** Order-independent key for a pair of node ids. */
function pairKey(a: string, b: string): string {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

export type Tool =
  | "select"
  | "connect"
  | "pen"
  | "laser"
  | "eraser"
  | "rect"
  | "ellipse"
  | "diamond"
  | "sticky"
  | "frame"
  | "text";

const SHAPE_TOOLS: Tool[] = ["rect", "ellipse", "diamond", "sticky", "frame", "text"];
export const INK_COLORS = ["#ffffff", "#2e9bff", "#5ce0ff", "#34e668", "#ffe000", "#ffab24", "#ff5a4a", "#cf74ff"];
export const INK_WIDTHS = [2, 3.5, 6];
const DEFAULT_INK_COLOR = INK_COLORS[0];
const DEFAULT_INK_WIDTH = INK_WIDTHS[0];
// Laser pointer: a bright trail that stays while the button is held, then fades
// out after release — nothing is saved to the doc.
const LASER_COLOR = 0xff2d2d;
const LASER_FADE_MS = 700; // fade-out duration after the pointer is released

function toolShape(t: Tool): SceneNode["shape"] {
  return t === "text"
    ? "text"
    : t === "diamond"
      ? "diamond"
      : t === "ellipse"
        ? "ellipse"
        : t === "sticky"
          ? "sticky"
          : t === "frame"
            ? "frame"
            : "rect";
}

interface Handle {
  key: "nw" | "ne" | "sw" | "se";
  x: number;
  y: number;
}

type Listener = () => void;

/**
 * CanvasEngine ties the renderer (PixiJS/WebGL) to the CRDT document and the
 * interaction layer. Rendering is split into two paths for performance:
 *   - renderScene():  rebuilds node/edge/selection graphics. Runs on doc or
 *                     selection change only.
 *   - applyCamera():  updates the world transform + grid. Cheap; runs on pan/zoom.
 * The heavy content lives on the GPU; text editing happens in a DOM overlay
 * (see EditorOverlay in the React layer), mirroring Figma/tldraw.
 */
export class CanvasEngine {
  readonly camera = new Camera();
  tool: Tool = "select";
  private inkColor = DEFAULT_INK_COLOR;
  private inkWidth = DEFAULT_INK_WIDTH;
  private laserGfx = new Graphics();
  private laserPts: { x: number; y: number }[] = [];
  private laserActive = false;
  private laserReleaseT: number | null = null; // when the pointer lifted (starts the fade)

  private app!: Application;
  private world = new Container();
  private gridLayer = new Graphics();
  // One container for edges + nodes so they can interleave by a shared z-order.
  private contentLayer = new Container();
  private previewGfx = new Graphics();
  private overlayLayer = new Container();

  private selection = new Set<string>();
  private edgeSel: string | null = null;
  private hoveredId: string | null = null;
  private hoverWorld: Point | null = null; // last cursor position, for the live connect anchor
  private spaceHeld = false; // hold Space to pan instead of marquee-select

  private sceneDirty = true;
  private cameraDirty = true;
  private rafHandle = 0;

  private listeners = new Set<Listener>();
  private editRequest: ((id: string) => void) | null = null;
  private pasteFallback: (() => void) | null = null;
  private cursorCb: ((w: Point) => void) | null = null;
  private unsubTheme: (() => void) | null = null;
  private texCache = new Map<string, Texture>();
  private resizeObs?: ResizeObserver;
  private edgeTip?: HTMLDivElement;
  private hoverEdgeId: string | null = null;
  private editingId: string | null = null;
  private lastRenderZoom = 1;
  private exportRes = 0; // >0 while rendering for image export (forces crisp text)

  /** Text-texture density so labels stay crisp when zoomed in (or exporting). */
  private textRes(): number {
    // When exporting, bake text at the export scale so labels are razor-sharp.
    if (this.exportRes) return Math.min(16, Math.max(6, this.exportRes * 2));
    // Bake with headroom past the current zoom: the scene only re-rasterizes text
    // when zoom changes by >1.5x (see applyCamera), so a label baked at exactly the
    // current zoom gets upscaled — and goes soft — as the user zooms in before the
    // next re-bake. Baking ~1.6x denser keeps it at >=1:1 density across that window.
    const HEADROOM = 1.6;
    return Math.min(8, Math.max(2, this.camera.zoom * (window.devicePixelRatio || 1) * HEADROOM));
  }

  constructor(
    private host: HTMLElement,
    private doc: AnvayaDoc,
    private cmd: Commands,
  ) {}

  async init() {
    this.app = new Application();
    await this.app.init({
      background: theme.canvasBg,
      antialias: true,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
      autoDensity: true,
      resizeTo: this.host,
      preference: "webgl",
    });
    this.host.appendChild(this.app.canvas);

    // Keep the renderer matched to the host whenever it changes size (e.g. the
    // icon column or sidebar opening/closing), not just on window resize.
    this.resizeObs = new ResizeObserver(() => {
      if (!this.app) return;
      this.app.resize();
      this.markCamera();
    });
    this.resizeObs.observe(this.host);

    // Hover tooltip for annotated connectors (a one-line preview of the detail).
    const tip = document.createElement("div");
    tip.className = "edge-tip";
    tip.style.cssText =
      "position:absolute;z-index:5;max-width:240px;display:none;pointer-events:none;" +
      "padding:4px 8px;border-radius:6px;font:12px -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;" +
      "background:rgba(18,20,26,0.96);color:#e8ebf0;border:1px solid rgba(255,255,255,0.12);white-space:nowrap;";
    this.host.appendChild(tip);
    this.edgeTip = tip;

    // previewGfx lives in world space (above nodes) so drag-to-draw previews
    // track the camera automatically.
    this.world.addChild(this.gridLayer, this.contentLayer, this.previewGfx);
    this.app.stage.addChild(this.world, this.overlayLayer);
    this.laserGfx.eventMode = "none";
    this.app.stage.addChild(this.laserGfx); // screen-space, above everything

    this.bindInput();
    this.unsubTheme = onThemeChange(() => this.refreshTheme());
    window.addEventListener("paste", this.onPaste);
    window.addEventListener("keydown", this.onSpaceKey);
    window.addEventListener("keyup", this.onSpaceKey);
    this.host.addEventListener("dragover", this.onDragOver);
    this.host.addEventListener("drop", this.onDrop);
    this.doc.ydoc.on("update", this.onDocUpdate);
    this.app.ticker.add(this.tick);

    // Frame the existing content.
    this.zoomToFit();
    this.markScene();
    this.markCamera();
  }

  /** Re-apply theme colors: canvas background, grid, and all node/edge colors. */
  refreshTheme() {
    if (!this.app) return;
    this.app.renderer.background.color = theme.canvasBg;
    this.markCamera();
    this.markScene();
  }

  /** The active paint style, derived from the document's visualization mode. */
  private renderStyle(): RenderStyle {
    return renderStyleOf(this.doc.mode());
  }

  /** The current visualization mode (see document/modes.ts). */
  getMode(): string {
    return this.doc.mode();
  }

  /**
   * Switch the diagram's visualization mode. This re-skins the same nodes and
   * edges — it never rebuilds them. MindMap mode additionally arranges the
   * content as a tree (reflowing an existing one, or deriving one from edges).
   */
  setMode(mode: string) {
    if (this.doc.mode() === mode) return;
    const wasMindmap = modePreset(this.doc.mode()).layout === "mindmap";
    this.doc.setMode(mode);
    // Leaving MindMap releases the tree: shapes keep where the tree put them and
    // behave as ordinary shapes again (so Auto-arrange and Fix spacing can act).
    if (wasMindmap && modePreset(mode).layout !== "mindmap") {
      this.doc.transact(() => {
        for (const n of this.doc.allNodes()) {
          if (n.layoutId) this.doc.updateNode(n.id, { layoutId: null, parentId: null });
        }
      });
    }
    if (modePreset(mode).layout === "mindmap") this.ensureMindmap();
    this.markScene();
    this.emit();
  }

  /** Canvas-style modes don't use mind-map ownership; release any left over from before. */
  private releaseStaleTree() {
    if (modePreset(this.getMode()).layout === "mindmap") return;
    const stale = this.doc.allNodes().filter((n) => n.layoutId);
    if (!stale.length) return;
    this.doc.transact(() => {
      for (const n of stale) this.doc.updateNode(n.id, { layoutId: null, parentId: null });
    });
  }

  /** Ensure there is a mind-map layout and reflow it (builds one if needed). */
  private ensureMindmap() {
    const nodes = this.doc.allNodes().filter((n) => n.shape !== "frame");
    if (!nodes.length) return;
    const existing = nodes.find((n) => n.layoutId);
    if (existing?.layoutId) {
      this.cmd.reflowLayout(existing.layoutId);
      this.separateFromTree();
      return;
    }
    // Derive a tree: BFS over edges from the best root (no incoming edges,
    // most outgoing). Unreached nodes stay where they are.
    const edges = this.doc.allEdges();
    const adj = new Map<string, string[]>();
    const indeg = new Map<string, number>();
    for (const n of nodes) {
      adj.set(n.id, []);
      indeg.set(n.id, 0);
    }
    for (const e of edges) {
      if (!adj.has(e.source) || !adj.has(e.target)) continue;
      adj.get(e.source)!.push(e.target);
      indeg.set(e.target, (indeg.get(e.target) ?? 0) + 1);
    }
    let root = nodes[0];
    let best = -1;
    for (const n of nodes) {
      const score = (indeg.get(n.id) === 0 ? 1000 : 0) + adj.get(n.id)!.length;
      if (score > best) {
        best = score;
        root = n;
      }
    }
    // Attach a layout WITHOUT changing the root's shape (makeMindmapRoot would
    // force it to a "topic" and destroy an icon/image root). MindMap mode only
    // rearranges — it never rewrites what a node is.
    const layoutId = `ml_${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
    this.doc.putLayout({ id: layoutId, rootId: root.id, algorithm: "mindmap-right", params: {} });
    this.doc.updateNode(root.id, { layoutId });
    const seen = new Set<string>([root.id]);
    const queue = [root.id];
    while (queue.length) {
      const pid = queue.shift()!;
      for (const cid of adj.get(pid) ?? []) {
        if (seen.has(cid)) continue;
        seen.add(cid);
        this.doc.updateNode(cid, { parentId: pid, layoutId });
        queue.push(cid);
      }
    }
    this.cmd.reflowLayout(layoutId);
    this.separateFromTree();
  }

  /**
   * "Auto-arrange": lay the diagram out in tiers, top to bottom, following its
   * connections. Frames, locked shapes and mind-map shapes are left alone. One undo.
   */
  autoArrange(): { moved: number; mindmap: boolean } {
    if (modePreset(this.getMode()).layout === "mindmap") return { moved: 0, mindmap: true };
    this.releaseStaleTree();
    // A frame that owns no shapes (a plain drawn box, such as a board column) is only
    // a backdrop: shapes inside it keep their places.
    const all = this.doc.allNodes();
    const owned = new Set(all.filter((n) => n.frameId).map((n) => n.frameId!));
    const backdrops = all.filter((f) => f.shape === "frame" && !owned.has(f.id));
    const insideBackdrop = (n: SceneNode) => {
      const cx = n.x + n.w / 2, cy = n.y + n.h / 2;
      return backdrops.some((f) => cx >= f.x && cx <= f.x + f.w && cy >= f.y && cy <= f.y + f.h);
    };
    const allNodes = all.filter(
      (n) => n.shape !== "frame" && !n.locked && !n.layoutId && !insideBackdrop(n),
    );
    // A title is a label-only shape with no connections. It is not part of the
    // tiers: it sits centred above the arranged diagram instead.
    const connected = new Set(this.doc.allEdges().flatMap((e) => [e.source, e.target]));
    const titles = allNodes.filter((n) => n.shape === "text" && !n.src && !n.frameId && !connected.has(n.id));
    const titleIds = new Set(titles.map((t) => t.id));
    const nodes = allNodes.filter((n) => !titleIds.has(n.id));
    if (nodes.length === 0) return { moved: 0, mindmap: false };
    const ids = new Set(nodes.map((n) => n.id));
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    // Anchor on the top-left of everything that gets arranged, including the containers
    // around them, so a second run lands in the same place.
    const boxes = [
      ...nodes.map((n) => ({ x: n.x, y: n.y })),
      ...all.filter((f) => f.shape === "frame" && owned.has(f.id)).map((f) => ({ x: f.x, y: f.y })),
    ];
    const origin = {
      x: Math.min(...boxes.map((b) => b.x)),
      y: Math.min(...boxes.map((b) => b.y)),
    };
    // Containers (frames) are laid out as blocks, so their contents never overlap
    // other containers. Whatever containers the diagram has, they are respected.
    const frameIds = new Set(this.doc.allNodes().filter((f) => f.shape === "frame").map((f) => f.id));
    const next = arrangeGrouped(
      nodes.map((n) => ({
        id: n.id,
        w: n.w,
        h: n.h,
        group: n.frameId && frameIds.has(n.frameId) ? n.frameId : undefined,
      })),
      this.doc
        .allEdges()
        .filter((e) => ids.has(e.source) && ids.has(e.target))
        .map((e) => ({ from: e.source, to: e.target })),
      origin,
    );
    let moved = 0;
    this.doc.transact(() => {
      for (const n of nodes) {
        const p = next.nodes.get(n.id)!;
        if (p.x !== n.x || p.y !== n.y) {
          this.doc.updateNode(n.id, { x: p.x, y: p.y });
          moved++;
        }
      }
      next.containers.forEach((box, fid) => {
        const f = this.doc.getNode(fid);
        // Only write what changed: an identical write still makes an undo step.
        if (f && (f.x !== box.x || f.y !== box.y || f.w !== box.w || f.h !== box.h)) {
          this.doc.updateNode(fid, { x: box.x, y: box.y, w: box.w, h: box.h });
        }
      });
      // Titles go centred above everything just arranged (containers included).
      if (titles.length) {
        const tops = [
          ...[...next.nodes.entries()].map(([id, p]) => ({ x: p.x, y: p.y, w: nodeById.get(id)!.w })),
          ...[...next.containers.values()].map((b) => ({ x: b.x, y: b.y, w: b.w })),
        ];
        const minX = Math.min(...tops.map((b) => b.x));
        const maxX = Math.max(...tops.map((b) => b.x + b.w));
        const minY = Math.min(...tops.map((b) => b.y));
        for (const t of titles) {
          const x = Math.round((minX + maxX) / 2 - t.w / 2);
          const y = Math.round(minY - t.h - TITLE_GAP);
          if (t.x !== x || t.y !== y) {
            this.doc.updateNode(t.id, { x, y });
            moved++;
          }
        }
      }
    });
    this.markScene();
    return { moved, mindmap: false };
  }

  /**
   * "Fix spacing": move overlapping shapes apart so every shape has room around it.
   * Frames are backdrops and are not moved. Locked shapes and mind-map tree shapes
   * stay put. The whole fix is one undo step.
   */
  tidySpacing(): { moved: number; unresolved: number; remaining: number } {
    this.releaseStaleTree();
    const before = new Map(this.doc.allNodes().map((n) => [n.id, { x: n.x, y: n.y }]));
    // In MindMap the tree layout is the source of truth: re-arrange it first, so a
    // shape dragged onto a branch goes back to its place in the tree.
    if (modePreset(this.getMode()).layout === "mindmap") {
      const layouts = new Set(
        this.doc.allNodes().flatMap((n) => (n.layoutId ? [n.layoutId] : [])),
      );
      layouts.forEach((lid) => this.cmd.reflowLayout(lid));
    }
    const nodes = this.doc.allNodes().filter((n) => n.shape !== "frame");
    const { moves, unresolved, remaining } = resolveSpacing(
      nodes.map((n) => ({
        id: n.id,
        x: n.x,
        y: n.y,
        w: n.w,
        h: n.h,
        // Locked shapes never move; tree shapes move only through the layout above.
        fixed: !!n.locked || !!n.layoutId,
      })),
      24,
    );
    if (moves.size) {
      this.doc.transact(() => {
        moves.forEach((p, id) => this.doc.updateNode(id, { x: p.x, y: p.y }));
      });
    }
    this.markScene();
    // Count every shape whose position changed, including the layout re-arrangement.
    let moved = 0;
    for (const n of this.doc.allNodes()) {
      const b = before.get(n.id);
      if (!b || b.x !== n.x || b.y !== n.y) moved++;
    }
    return { moved, unresolved, remaining };
  }

  /**
   * A mind-map reflow moves only the tree's shapes, so a shape outside the tree can
   * end up under one. Move those (never tree shapes) to the nearest clear spot.
   */
  private separateFromTree() {
    type Item = { id: string; inTree: boolean; x: number; y: number; w: number; h: number };
    const items: Item[] = this.doc
      .allNodes()
      .filter((n) => n.shape !== "frame")
      .map((n) => ({ id: n.id, inTree: !!n.layoutId, x: n.x, y: n.y, w: n.w, h: n.h }));
    const GAP = 16;
    const hits = (a: Item, b: Item) =>
      a.x < b.x + b.w + GAP && a.x + a.w > b.x - GAP && a.y < b.y + b.h + GAP && a.y + a.h > b.y - GAP;
    const step = 40;
    const dirs = [
      [1, 0],
      [0, 1],
      [-1, 0],
      [0, -1],
    ];
    for (const item of items) {
      if (item.inTree) continue;
      const others = items.filter((o) => o !== item);
      if (!others.some((o) => hits(item, o))) continue;
      let spot: { x: number; y: number } | null = null;
      for (let r = 1; r <= 60 && !spot; r++) {
        for (const [dx, dy] of dirs) {
          const cand = { x: item.x + dx * r * step, y: item.y + dy * r * step };
          const probe: Item = { ...item, x: cand.x, y: cand.y };
          if (!others.some((o) => hits(probe, o))) {
            spot = cand;
            break;
          }
        }
      }
      if (spot) {
        this.doc.updateNode(item.id, { x: Math.round(spot.x), y: Math.round(spot.y) });
        item.x = Math.round(spot.x);
        item.y = Math.round(spot.y);
      }
    }
  }

  /** A vivid accent color for a node in infographic mode. */
  private nodeAccent(n: SceneNode, s: NodeStyle): string {
    if (s.stroke && s.stroke !== "#00000000" && s.strokeWidth !== 0) return s.stroke;
    const palette = ["#2e9bff", "#34e668", "#ffab24", "#cf74ff", "#ff5a4a", "#5ce0ff"];
    return palette[hashStr(n.id) % palette.length];
  }

  destroy() {
    this.doc.ydoc.off("update", this.onDocUpdate);
    this.unsubTheme?.();
    window.removeEventListener("paste", this.onPaste);
    window.removeEventListener("keydown", this.onSpaceKey);
    window.removeEventListener("keyup", this.onSpaceKey);
    this.host.removeEventListener("dragover", this.onDragOver);
    this.host.removeEventListener("drop", this.onDrop);
    this.resizeObs?.disconnect();
    this.edgeTip?.remove();
    cancelAnimationFrame(this.rafHandle);
    this.app?.destroy(true, { children: true });
  }

  // ── image paste / drag-drop ────────────────────────────────────────────────
  private onPaste = (e: ClipboardEvent) => {
    const el = document.activeElement;
    if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || (el as HTMLElement).isContentEditable))
      return; // let text paste into the field being edited
    const items = e.clipboardData?.items;
    let pastedImage = false;
    if (items) {
      for (const it of items) {
        if (it.type.startsWith("image/")) {
          const f = it.getAsFile();
          if (f) {
            e.preventDefault();
            this.addImageFile(f);
            pastedImage = true;
          }
        }
      }
    }
    // No image on the clipboard → fall back to the in-app clipboard (copied nodes).
    if (!pastedImage && this.pasteFallback) {
      e.preventDefault();
      this.pasteFallback();
    }
  };
  // Hold Space to pan the canvas (so left-drag on empty space can marquee-select).
  private onSpaceKey = (e: KeyboardEvent) => {
    if (e.code !== "Space") return;
    const el = document.activeElement;
    if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || (el as HTMLElement).isContentEditable))
      return; // don't hijack the spacebar while typing
    this.spaceHeld = e.type === "keydown";
    if (this.app) this.app.canvas.style.cursor = this.spaceHeld ? "grab" : "default";
  };
  private onDragOver = (e: DragEvent) => e.preventDefault();
  private onDrop = (e: DragEvent) => {
    e.preventDefault();
    const files = e.dataTransfer?.files;
    if (!files) return;
    const r = this.app.canvas.getBoundingClientRect();
    const world = this.camera.screenToWorld(e.clientX - r.left, e.clientY - r.top);
    for (const f of files) if (f.type.startsWith("image/")) this.addImageFile(f, world);
  };

  // ── external subscription (React) ─────────────────────────────────────────
  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit() {
    this.listeners.forEach((l) => l());
  }
  onEditRequest(fn: (id: string) => void) {
    this.editRequest = fn;
  }
  /** Called on Cmd+V when the system clipboard has no image (in-app node paste). */
  onPasteFallback(fn: () => void) {
    this.pasteFallback = fn;
  }
  /** Report the pointer's world position (for collaboration presence cursors). */
  onCursorMove(fn: (w: Point) => void) {
    this.cursorCb = fn;
  }

  getSelection(): string[] {
    return [...this.selection];
  }
  setSelection(ids: string[]) {
    this.selection = new Set(ids);
    this.edgeSel = null;
    this.markScene();
    this.emit();
  }
  /** Select every object on the canvas (Cmd/Ctrl+A). */
  selectAll() {
    this.setSelection(this.doc.allNodes().map((n) => n.id));
  }

  /**
   * Move the selection to the nearest node in a cardinal direction (arrow-key
   * navigation). Picks the closest node that lies within a 90° cone toward
   * `dir`, and pans it into view. Returns true if it moved.
   */
  selectNeighbor(dir: "left" | "right" | "up" | "down"): boolean {
    const cur = this.selection.size === 1 ? this.doc.getNode([...this.selection][0]) : null;
    const nodes = this.doc.allNodes().filter((n) => n.shape !== "frame");
    if (!nodes.length) return false;
    // No single selection yet → just grab the top-left-most node to start.
    if (!cur) {
      const first = [...nodes].sort((a, b) => a.y - b.y || a.x - b.x)[0];
      this.setSelection([first.id]);
      this.panTo(first.x + first.w / 2, first.y + first.h / 2);
      return true;
    }
    const cx = cur.x + cur.w / 2;
    const cy = cur.y + cur.h / 2;
    let best: SceneNode | null = null;
    let bestScore = Infinity;
    for (const n of nodes) {
      if (n.id === cur.id) continue;
      const dx = n.x + n.w / 2 - cx;
      const dy = n.y + n.h / 2 - cy;
      const along = dir === "right" ? dx : dir === "left" ? -dx : dir === "down" ? dy : -dy;
      const across = dir === "left" || dir === "right" ? Math.abs(dy) : Math.abs(dx);
      if (along <= 1 || across > along) continue; // must be within ~45° of the direction
      const score = along + across * 0.5; // prefer close & well-aligned
      if (score < bestScore) {
        bestScore = score;
        best = n;
      }
    }
    if (!best) return false;
    this.setSelection([best.id]);
    const v = this.viewportWorld();
    const bcx = best.x + best.w / 2;
    const bcy = best.y + best.h / 2;
    if (bcx < v.x || bcx > v.x + v.w || bcy < v.y || bcy > v.y + v.h) this.panTo(bcx, bcy);
    return true;
  }
  getEdgeSelection(): string | null {
    return this.edgeSel;
  }
  setEdgeSelection(id: string | null) {
    this.edgeSel = id;
    this.selection.clear();
    this.markScene();
    this.emit();
  }
  /** Current pen ink (color + width) applied to new freehand strokes. */
  getInk() {
    return { color: this.inkColor, width: this.inkWidth };
  }
  setInk(color: string, width: number) {
    this.inkColor = color;
    this.inkWidth = width;
    this.emit();
  }

  setTool(t: Tool) {
    this.tool = t;
    if (this.app) {
      const drawing =
        t === "pen" || t === "laser" || t === "connect" || t === "eraser" || SHAPE_TOOLS.includes(t);
      this.app.canvas.style.cursor = drawing ? "crosshair" : "default";
      this.clearPreview(); // drop any transient preview (e.g. the eraser ring)
    }
    this.emit();
  }

  /** Screen rect (CSS px) of a node, for positioning DOM overlays. */
  nodeScreenRect(id: string) {
    const n = this.doc.getNode(id);
    if (!n) return null;
    const tl = this.camera.worldToScreen(n.x, n.y);
    return { x: tl.x, y: tl.y, w: n.w * this.camera.zoom, h: n.h * this.camera.zoom };
  }

  /** Screen-space bounding rect (CSS px) of the whole selection, for the
   *  floating toolbar. Null when nothing (or only edges) is selected. */
  selectionScreenRect() {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const id of this.selection) {
      const r = this.nodeScreenRect(id);
      if (!r) continue;
      x0 = Math.min(x0, r.x);
      y0 = Math.min(y0, r.y);
      x1 = Math.max(x1, r.x + r.w);
      y1 = Math.max(y1, r.y + r.h);
    }
    if (x0 === Infinity) return null;
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  /** The node currently being text-edited (so overlays can hide), or null. */
  getEditingId(): string | null {
    return this.editingId;
  }

  requestEdit(id: string) {
    this.editRequest?.(id);
  }

  /** While a node's DOM editor is open, suppress its baked-in label (so the
   *  live text isn't drawn twice). */
  setEditingId(id: string | null) {
    this.editingId = id;
    this.markScene();
  }

  // ── dirty flags / ticker ──────────────────────────────────────────────────
  private markScene() {
    this.sceneDirty = true;
  }
  private markCamera() {
    this.cameraDirty = true;
  }
  private onDocUpdate = () => {
    this.markScene();
    this.emit();
  };
  private tick = () => {
    if (this.cameraDirty) {
      this.applyCamera();
      this.cameraDirty = false;
    }
    if (this.sceneDirty) {
      this.renderScene();
      this.sceneDirty = false;
    }
    if (this.laserPts.length) this.drawLaser(); // animate the fading laser trail
  };

  /** A glowing red laser trail (screen space). It stays at full strength while
   *  the pointer is held, then the whole trail fades out after release. */
  private drawLaser() {
    const g = this.laserGfx;
    g.clear();
    const pts = this.laserPts;
    if (pts.length < 2) {
      if (!this.laserActive) this.laserPts = [];
      return;
    }
    let a = 1;
    if (!this.laserActive && this.laserReleaseT != null) {
      a = 1 - (performance.now() - this.laserReleaseT) / LASER_FADE_MS;
      if (a <= 0) {
        this.laserPts = [];
        return;
      }
    }
    const path = () => {
      g.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x, pts[i].y);
    };
    path();
    g.stroke({ color: LASER_COLOR, width: 11, alpha: a * 0.28, cap: "round", join: "round" }); // halo
    path();
    g.stroke({ color: 0xffffff, width: 3, alpha: a * 0.95, cap: "round", join: "round" }); // bright core
    const tip = pts[pts.length - 1];
    g.circle(tip.x, tip.y, 10).fill({ color: LASER_COLOR, alpha: a * 0.4 });
    g.circle(tip.x, tip.y, 3.5).fill({ color: 0xffffff, alpha: a * 0.98 });
  }

  // ── camera / grid ─────────────────────────────────────────────────────────
  private applyCamera() {
    const z = this.camera.zoom;
    this.world.scale.set(z);
    this.world.position.set(-this.camera.x * z, -this.camera.y * z);
    this.drawGrid();
    // Re-rasterize text at a higher density when zoom changes a lot (keeps
    // labels crisp instead of pixelated when zoomed in).
    const ratio = z / this.lastRenderZoom;
    if (ratio > 1.5 || ratio < 0.66) this.markScene();
    this.emit(); // let overlays reposition
  }

  private drawGrid() {
    const g = this.gridLayer;
    g.clear();
    const zoom = this.camera.zoom;
    const w = this.app.screen.width / zoom;
    const h = this.app.screen.height / zoom;
    const left = this.camera.x;
    const top = this.camera.y;

    // Adaptive spacing: keep dots ~28px+ apart on screen.
    let step = 32;
    while (step * zoom < 28) step *= 4;
    const fade = Math.min(1, (step * zoom - 28) / 40); // fade dots in as they spread

    const startX = Math.ceil(left / step) * step;
    const startY = Math.ceil(top / step) * step;
    const rad = 1.1 / zoom;
    for (let x = startX; x < left + w; x += step) {
      for (let y = startY; y < top + h; y += step) {
        g.circle(x, y, rad);
      }
    }
    g.fill({ color: theme.grid, alpha: 0.5 + 0.35 * fade });
  }

  // ── scene rendering ───────────────────────────────────────────────────────
  private renderScene() {
    this.contentLayer.removeChildren().forEach((c) => c.destroy());
    this.overlayLayer.removeChildren().forEach((c) => c.destroy());

    const nodes = this.doc.allNodes();
    const byId = new Map(nodes.map((n) => [n.id, n]));

    // Mind-map branches: implicit parent→child connectors (drawn from the tree
    // structure, not from explicit edges). Always at the very back. A pair that
    // already has an explicit (labeled) edge is skipped so the two don't double.
    const explicitPairs = this.explicitEdgePairs();
    for (const n of nodes) {
      if (n.parentId && n.layoutId) {
        const p = byId.get(n.parentId);
        if (p && !explicitPairs.has(pairKey(n.parentId, n.id))) this.drawBranch(p, n);
      }
    }
    // Frames always render behind everything else (they're sections/containers).
    const framesBack = nodes.slice().sort((a, b) => a.z - b.z);
    for (const n of framesBack) if (n.shape === "frame") this.drawFrameNode(n);

    // Edges and non-frame nodes share one z-order so arrows can sit above or below
    // objects. Edges without an explicit z default below all objects (as before).
    const drawables: { z: number; draw: () => void }[] = [];
    for (const n of nodes)
      if (n.shape !== "frame") drawables.push({ z: n.z, draw: () => this.drawNode(n) });
    for (const e of this.doc.allEdges())
      drawables.push({ z: e.z ?? -1, draw: () => this.drawEdge(e, byId) });
    drawables.sort((a, b) => a.z - b.z);
    for (const d of drawables) d.draw();

    this.drawEdgeHandles(byId);
    this.drawSelection(byId);
    this.drawConnectHandles();
    this.lastRenderZoom = this.camera.zoom;
  }

  // ── export ────────────────────────────────────────────────────────────────
  /** World-space bounding box of all content, with padding. */
  private exportBounds(pad = 32): { x: number; y: number; w: number; h: number } {
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    const acc = (x: number, y: number) => {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    };
    for (const n of this.doc.allNodes()) {
      acc(n.x, n.y);
      acc(n.x + n.w, n.y + n.h);
    }
    const byId = new Map(this.doc.allNodes().map((n) => [n.id, n]));
    for (const e of this.doc.allEdges()) {
      const pts = this.edgePoints(e, byId);
      if (pts) for (const p of pts) acc(p.x, p.y);
    }
    if (!isFinite(minX)) {
      minX = 0;
      minY = 0;
      maxX = 400;
      maxY = 300;
    }
    return { x: minX - pad, y: minY - pad, w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 };
  }

  /**
   * Render all content to a high-resolution raster image (PNG transparent, JPEG
   * on background). Shapes are vector-crisp; text is re-baked at the export scale
   * so labels are razor-sharp. `scale` is the minimum pixel density; small
   * diagrams are upscaled toward an HD target and everything is capped to the GPU
   * texture limit.
   */
  /**
   * Render the diagram to PNG/JPEG. `background` picks the export look: "black" or
   * "white" renders with that preset so the ink stays readable; omit it to keep
   * the current theme. The user's theme is restored afterwards.
   */
  async exportImage(
    format: "png" | "jpeg",
    scale = 3,
    background?: "black" | "white",
  ): Promise<Blob | null> {
    const prev = currentTheme();
    const want: ThemeKey | null =
      background === undefined ? null : background === "white" ? "light" : "dark";
    const switched = want !== null && want !== prev;
    if (want && switched) applyTheme(want);
    try {
      return await this.renderExport(format, scale);
    } finally {
      if (switched) applyTheme(prev);
    }
  }

  private async renderExport(format: "png" | "jpeg", scale: number): Promise<Blob | null> {
    const b = this.exportBounds();
    const maxDim = Math.max(b.w, b.h);
    const target = 2600; // aim for a crisp HD longest edge even for small diagrams
    const res = Math.max(
      1,
      Math.min(8, 8192 / maxDim, Math.max(scale, target / maxDim)),
    );

    // Re-render with high-density text before extracting.
    this.exportRes = res;
    this.renderScene();
    try {
      const canvas = this.app.renderer.extract.canvas({
        target: this.contentLayer,
        frame: new Rectangle(b.x, b.y, b.w, b.h),
        resolution: res,
        antialias: true,
        // Fill with the theme background: ink colours are picked for that background,
        // so a transparent PNG would show pale labels on white viewers.
        clearColor: theme.canvasBg,
      }) as HTMLCanvasElement;
      return await new Promise((resolve) =>
        canvas.toBlob(
          (blob) => resolve(blob),
          format === "jpeg" ? "image/jpeg" : "image/png",
          0.95,
        ),
      );
    } finally {
      this.exportRes = 0;
      this.renderScene(); // restore on-screen text density
    }
  }

  /** Render all content to a resolution-independent SVG string. */
  /**
   * Vector export. With `background` ("black" | "white") the file is filled with that
   * background and drawn in its theme, so icon panels and labels match it. Without
   * it the file is transparent and drops onto any surface.
   */
  exportSVG(background?: "black" | "white"): string {
    const prev = currentTheme();
    const want: ThemeKey | null =
      background === undefined ? null : background === "white" ? "light" : "dark";
    const switched = want !== null && want !== prev;
    if (want && switched) applyTheme(want);
    try {
      return this.renderSVG(background !== undefined);
    } finally {
      if (switched) applyTheme(prev);
    }
  }

  private renderSVG(filled: boolean): string {
    const b = this.exportBounds();
    const byId = new Map(this.doc.allNodes().map((n) => [n.id, n]));
    const nodes = this.doc.allNodes();
    const out: string[] = [];
    // mind-map branches (behind), then frames, then edges + nodes by z.
    const explicitPairs = this.explicitEdgePairs();
    for (const n of nodes) {
      if (n.parentId && n.layoutId) {
        const p = byId.get(n.parentId);
        if (p && !explicitPairs.has(pairKey(n.parentId, n.id))) out.push(this.branchSVG(p, n));
      }
    }
    for (const n of nodes.slice().sort((a, b) => a.z - b.z))
      if (n.shape === "frame") out.push(this.nodeSVG(n));
    const drawables: { z: number; svg: () => string }[] = [];
    for (const n of nodes)
      if (n.shape !== "frame") drawables.push({ z: n.z, svg: () => this.nodeSVG(n) });
    const edges = this.doc.allEdges();
    for (const e of edges) drawables.push({ z: e.z ?? -1, svg: () => this.edgeSVG(e, byId) });
    drawables.sort((a, b) => a.z - b.z);
    for (const d of drawables) out.push(d.svg());

    // Annotated edges → numbered markers on the lines + a detail appendix below,
    // so click-to-open detail survives a static export.
    const annotated = edges.filter(edgeHasDetail);
    const numberOf = new Map(annotated.map((e, i) => [e.id, i + 1]));
    for (const e of annotated) {
      const sample = this.sampleEdge(e, byId);
      if (!sample || !sample.length) continue;
      const mid = sample[Math.floor(sample.length / 2)];
      const my = mid.y + (e.label.trim() ? 16 : 0);
      const num = numberOf.get(e.id)!;
      out.push(
        `<circle cx="${mid.x}" cy="${my}" r="9" fill="#3b82f6"/>` +
          `<text x="${mid.x}" y="${my + 4}" text-anchor="middle" font-family="-apple-system, sans-serif" ` +
          `font-size="11" font-weight="700" fill="#ffffff">${num}</text>`,
      );
    }
    let extraH = 0;
    if (annotated.length) {
      const ap = this.appendixSVG(annotated, numberOf, byId, b);
      out.push(ap.svg);
      extraH = ap.height;
    }

    const totalH = b.h + extraH;
    if (filled) {
      out.unshift(
        `<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${totalH}" fill="${hex(theme.canvasBg)}"/>`,
      );
    }
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(b.w)}" height="${Math.round(totalH)}" ` +
      `viewBox="${b.x} ${b.y} ${b.w} ${totalH}">\n${out.join("\n")}\n</svg>\n`
    );
  }

  /** A self-contained appendix panel listing every annotated edge's detail. */
  private appendixSVG(
    edges: SceneEdge[],
    numberOf: Map<string, number>,
    byId: Map<string, SceneNode>,
    b: { x: number; y: number; w: number; h: number },
  ): { svg: string; height: number } {
    const padX = 16, padY = 14, lineH = 18, titleH = 24, entryGap = 12, gapAbove = 24;
    const maxChars = Math.max(30, Math.floor((b.w - padX * 2 - 26) / 6.2));
    const trunc = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
    const entries = edges.map((e) => {
      const sn = byId.get(e.source)?.text.trim() || "source";
      const tn = byId.get(e.target)?.text.trim() || "target";
      const fields = (e.detail?.fields ?? []).filter((f) => f.k.trim() || f.v.trim());
      const fline = fields
        .map((f) => (f.k.trim() && f.v.trim() ? `${f.k}: ${f.v}` : f.k.trim() || f.v.trim()))
        .join("  ·  ");
      const notes = (e.detail?.notes ?? "").trim().replace(/\s+/g, " ");
      const lines: string[] = [];
      if (fline) lines.push(trunc(fline, maxChars));
      if (notes) lines.push(trunc(notes, maxChars));
      return { num: numberOf.get(e.id)!, head: trunc(`${sn} → ${tn}`, maxChars), lines };
    });
    let h = padY + titleH;
    for (const en of entries) h += lineH + en.lines.length * lineH + entryGap;
    h += padY - entryGap;
    const x = b.x, y = b.y + b.h + gapAbove, w = b.w;
    const FONT = `font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"`;
    let s =
      `<rect x="${x}" y="${y}" width="${w}" height="${Math.round(h)}" rx="10" fill="#141720" stroke="#2a2e3a" stroke-width="1"/>` +
      `<text x="${x + padX}" y="${y + padY + 13}" ${FONT} font-size="12" font-weight="700" fill="#8a90a0" letter-spacing="0.5">CONNECTION DETAILS</text>`;
    let cy = y + padY + titleH + 12;
    for (const en of entries) {
      s +=
        `<circle cx="${x + padX + 8}" cy="${cy - 4}" r="8" fill="#3b82f6"/>` +
        `<text x="${x + padX + 8}" y="${cy}" text-anchor="middle" ${FONT} font-size="11" font-weight="700" fill="#ffffff">${en.num}</text>` +
        `<text x="${x + padX + 26}" y="${cy}" ${FONT} font-size="14" font-weight="600" fill="#e8ebf0">${esc(en.head)}</text>`;
      cy += lineH;
      for (const ln of en.lines) {
        s += `<text x="${x + padX + 26}" y="${cy}" ${FONT} font-size="13" fill="#aeb4c2">${esc(ln)}</text>`;
        cy += lineH;
      }
      cy += entryGap;
    }
    return { svg: s, height: gapAbove + Math.round(h) };
  }

  private branchSVG(parent: SceneNode, child: SceneNode): string {
    const x1 = parent.x + parent.w;
    const y1 = parent.y + parent.h / 2;
    const x2 = child.x;
    const y2 = child.y + child.h / 2;
    const midX = (x1 + x2) / 2;
    return `<path d="M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}" fill="none" stroke="${hex(theme.edge)}" stroke-width="2" stroke-opacity="0.9"/>`;
  }

  private nodeSVG(n: SceneNode): string {
    return this.nodeSVGBase(n) + this.tagsSVG(n);
  }

  private nodeSVGBase(n: SceneNode): string {
    const s = resolveStyle(n.shape, n.style);
    if (n.shape === "draw") {
      const pts = (n.points ?? [])
        .reduce<string[]>((acc, _v, i, a) => {
          if (i % 2 === 0) acc.push(`${n.x + a[i]},${n.y + a[i + 1]}`);
          return acc;
        }, [])
        .join(" ");
      return `<polyline points="${pts}" fill="none" stroke="${s.stroke}" stroke-width="${s.strokeWidth}" stroke-linecap="round" stroke-linejoin="round"/>`;
    }
    if (n.shape === "image" && n.src) {
      return `<image href="${esc(n.src)}" x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}"/>`;
    }
    if (n.shape === "icon" && n.src) {
      const fill = s.fill && s.fill !== "#00000000" ? themedIconInk(s.fill) : "#1a1d23";
      const colored = n.src.includes("currentColor") ? n.src.replace(/currentColor/g, fill) : n.src;
      const uri = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(colored);
      const caption = n.text.trim();
      // Same knockout as the canvas: lines pass beneath the icon and its caption.
      const kp = caption && this.renderStyle() !== "clean" ? CARD_OUTSET : 2;
      const knock = `<rect x="${n.x - kp}" y="${n.y - kp}" width="${n.w + kp * 2}" height="${n.h + kp * 2}" rx="8" fill="${hex(theme.canvasBg)}"/>`;
      if (!caption) {
        return knock + `<image href="${esc(uri)}" x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}"/>`;
      }
      const glyph = Math.max(16, Math.min(n.w, ICON_GLYPH, n.h - ICON_GLYPH * 0.25));
      const gx = n.x + (n.w - glyph) / 2;
      const cy = n.y + glyph + 4 + 13; // baseline of first caption line
      const rs = this.renderStyle();
      let card = "";
      if (rs === "infographic") {
        card = `<rect x="${n.x - 8}" y="${n.y - 8}" width="${n.w + 16}" height="${n.h + 16}" rx="12" fill="#ffffff" fill-opacity="0.05" stroke="${this.nodeAccent(n, s)}" stroke-width="1.5"/>`;
      } else if (rs === "sketch") {
        const pts = sketchOutline("rounded", n.x - 8, n.y - 8, n.w + 16, n.h + 16, hashStr(n.id), 1.2);
        card = `<polygon points="${ptsAttr(pts)}" fill="none" stroke="${inkColor(theme.canvasBg)}" stroke-width="1.6" stroke-linejoin="round"/>`;
      }
      const capFont = rs === "sketch" ? SKETCH_FONT : "-apple-system, sans-serif";
      const capFill = rs === "sketch" ? inkColor(theme.canvasBg) : theme.text;
      return (
        knock +
        card +
        `<image href="${esc(uri)}" x="${gx}" y="${n.y}" width="${glyph}" height="${glyph}"/>` +
        `<text x="${n.x + n.w / 2}" y="${cy}" text-anchor="middle" font-family="${esc(capFont)}" ` +
        `font-size="13" font-weight="${rs === "infographic" ? 700 : 600}" fill="${capFill}">${esc(caption)}</text>`
      );
    }
    let shape = "";
    if (n.shape !== "text") {
      const rs = this.renderStyle();
      if (rs === "sketch") {
        const ink = inkColor(theme.canvasBg);
        const seed = hashStr(n.id);
        const outer = sketchOutline(n.shape, n.x, n.y, n.w, n.h, seed, 1.3);
        shape = `<polygon points="${ptsAttr(outer)}" fill="${s.fill}" fill-opacity="0.92" stroke="${ink}" stroke-width="1.8" stroke-linejoin="round"/>`;
      } else if (rs === "infographic") {
        const accent = this.nodeAccent(n, s);
        shape =
          `<rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="14" fill="${s.fill}"/>` +
          `<rect x="${n.x}" y="${n.y}" width="7" height="${n.h}" rx="3" fill="${accent}"/>`;
      } else {
        const stroke =
          s.strokeWidth > 0 && s.stroke && s.stroke !== "#00000000"
            ? `stroke="${s.stroke}" stroke-width="${s.strokeWidth}"`
            : `stroke="none"`;
        if (n.shape === "ellipse")
          shape = `<ellipse cx="${n.x + n.w / 2}" cy="${n.y + n.h / 2}" rx="${n.w / 2}" ry="${n.h / 2}" fill="${s.fill}" ${stroke}/>`;
        else if (n.shape === "diamond")
          shape = `<polygon points="${n.x + n.w / 2},${n.y} ${n.x + n.w},${n.y + n.h / 2} ${n.x + n.w / 2},${n.y + n.h} ${n.x},${n.y + n.h / 2}" fill="${s.fill}" ${stroke}/>`;
        else
          shape = `<rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="${this.cornerRadius(n.shape)}" fill="${s.fill}" ${stroke}/>`;
      }
    }
    const label = n.text.trim();
    return shape + (label ? this.textSVG(n, s, label) : "");
  }

  private textSVG(n: SceneNode, s: NodeStyle, label: string): string {
    const align = s.align ?? "center";
    const anchor = align === "left" ? "start" : align === "right" ? "end" : "middle";
    const pad = 10;
    const x = align === "left" ? n.x + pad : align === "right" ? n.x + n.w - pad : n.x + n.w / 2;
    const rs = this.renderStyle();
    const family = rs === "sketch" ? SKETCH_FONT : fontStack(s.fontFamily);
    const weight = s.bold || rs === "infographic" ? 700 : 500;
    // Wrap to the box like the canvas does (same font), so long text stays inside.
    const lines = wrapLines(label, n.w - pad * 2, `${weight} ${s.fontSize}px ${family}`);
    const lh = s.fontSize * 1.25;
    const top = n.y + (n.h - (n.tagSpace ?? 0)) / 2 - ((lines.length - 1) * lh) / 2;
    const deco = [s.underline && "underline", s.strike && "line-through"].filter(Boolean).join(" ");
    const tspans = lines
      .map((ln, i) => `<tspan x="${x}" y="${top + i * lh}">${esc(ln)}</tspan>`)
      .join("");
    const fill =
      rs === "sketch" && !n.text.trim() ? inkColor(theme.canvasBg) : readableText(s.textColor, s.fill);
    return (
      `<text text-anchor="${anchor}" dominant-baseline="central" ` +
      `font-family="${esc(family)}" font-size="${s.fontSize}" ` +
      `font-weight="${weight}" font-style="${s.italic ? "italic" : "normal"}" ` +
      `fill="${fill}"${deco ? ` text-decoration="${deco}"` : ""}>${tspans}</text>`
    );
  }

  private edgeSVG(e: SceneEdge, byId: Map<string, SceneNode>): string {
    const pts = this.edgePoints(e, byId);
    if (!pts) return "";
    const rs = this.renderStyle();
    const color =
      e.style.stroke ??
      (rs === "sketch" ? inkColor(theme.canvasBg) : hex(e.kind === "flow" ? theme.edgeFlow : theme.edge));
    const width = e.style.width ?? (rs === "sketch" ? 1.8 : 2);
    const poly = this.routedPolyline(pts, e.routing ?? "curved", this.endpointDirs(e, pts, byId));
    const arrowEnd = e.arrowEnd ?? e.kind === "flow";
    const arrowStart = e.arrowStart ?? false;
    const head = e.arrowHead ?? "triangle";
    let headLen = width * 2 + 8;
    let halfW = width * 1.3 + 4;
    if (head === "thin") {
      headLen = width * 2.6 + 12;
      halfW = width * 0.8 + 2.5;
    } else if (head === "diamond") {
      headLen = width * 2.4 + 10;
      halfW = width * 1.1 + 3.5;
    } else if (head === "circle") {
      halfW = width * 1.1 + 3.5;
    }
    const retractLen = head === "open" ? width : head === "circle" ? halfW * 2 : headLen;
    const stroke = poly.map((p) => ({ ...p }));
    if (arrowEnd) retract(stroke, true, retractLen);
    if (arrowStart) retract(stroke, false, retractLen);

    const parts: string[] = [];
    parts.push(
      `<polyline points="${stroke.map((p) => `${p.x},${p.y}`).join(" ")}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`,
    );
    if (arrowEnd)
      parts.push(
        arrowheadSVG(poly[poly.length - 1], poly[poly.length - 2], color, headLen, halfW, head, width),
      );
    if (arrowStart) parts.push(arrowheadSVG(poly[0], poly[1], color, headLen, halfW, head, width));

    if (e.label.trim()) {
      const w = e.label.length * 6.6 + 10;
      const mid = labelSpot(poly, w, false, this.labelObstacles(byId));
      parts.push(
        `<rect x="${mid.x - w / 2}" y="${mid.y - 10}" width="${w}" height="20" rx="5" fill="${hex(theme.canvasBg)}" fill-opacity="0.92"/>`,
      );
      parts.push(
        `<text x="${mid.x}" y="${mid.y}" text-anchor="middle" dominant-baseline="central" font-family="${esc(rs === "sketch" ? SKETCH_FONT : "-apple-system, sans-serif")}" font-size="12" fill="${rs === "sketch" ? inkColor(theme.canvasBg) : theme.text}">${esc(e.label)}</text>`,
      );
    }
    return parts.join("");
  }

  private drawNode(n: SceneNode) {
    const s = resolveStyle(n.shape, n.style);

    if (n.shape === "draw") {
      this.drawStrokeNode(n, s.stroke, s.strokeWidth);
      return;
    }

    if (n.shape === "image") {
      this.drawImageNode(n);
      return;
    }

    if (n.shape === "icon") {
      this.drawIconNode(n);
      this.drawTags(n);
      return;
    }

    const rs = this.renderStyle();

    // "text" nodes are label-only (no box).
    if (n.shape !== "text") {
      if (rs === "sketch") this.drawSketchBox(n, s);
      else if (rs === "infographic") this.drawInfographicBox(n, s);
      else this.drawCleanBox(n, s);
    }

    this.drawTags(n);
    const placeholder =
      n.shape === "topic" ? "Topic" : n.shape === "text" ? "Text" : n.shape === "sticky" ? "Note" : "";
    const label = this.editingId === n.id ? "" : n.text.trim() || placeholder;
    if (label) {
      const col =
        rs === "sketch" && !n.text.trim()
          ? inkColor(theme.canvasBg)
          : n.text.trim()
            ? readableText(s.textColor, s.fill)
            : theme.edge;
      const align = s.align ?? "center";
      const ax = align === "left" ? 0 : align === "right" ? 1 : 0.5;
      const pad = 10;
      const family = rs === "sketch" ? SKETCH_FONT : fontStack(s.fontFamily);
      const t = new Text({
        text: label,
        style: new TextStyle({
          fill: col,
          fontSize: s.fontSize,
          fontWeight: s.bold || rs === "infographic" ? "700" : "500",
          fontStyle: s.italic ? "italic" : "normal",
          letterSpacing: 0.1,
          fontFamily: family,
          align,
          wordWrap: true,
          wordWrapWidth: n.w - pad * 2,
        }),
      });
      t.resolution = this.textRes();
      t.anchor.set(ax, 0.5);
      const cx = n.x + (align === "left" ? pad : align === "right" ? n.w - pad : n.w / 2);
      const cy = n.y + (n.h - (n.tagSpace ?? 0)) / 2;
      t.position.set(cx, cy);
      this.contentLayer.addChild(t);
      // Pixi Text has no underline/strikethrough — draw them as lines under the run.
      if (s.underline || s.strike) {
        const tw = t.width;
        const left = cx - ax * tw;
        const lw = Math.max(1, s.fontSize * 0.07);
        const dec = new Graphics();
        if (s.underline)
          dec.moveTo(left, cy + s.fontSize * 0.5).lineTo(left + tw, cy + s.fontSize * 0.5);
        if (s.strike) dec.moveTo(left, cy).lineTo(left + tw, cy);
        dec.stroke({ color: col, width: lw });
        this.contentLayer.addChild(dec);
      }
    }
  }

  /**
   * Tag chips for a shape: a rounded pill per tag, "key  value", centred in the bottom
   * band. Shared by the canvas and the SVG export so both show the same layout.
   */
  private tagChips(n: SceneNode): { key: string; value: string; x: number; y: number; w: number; h: number; keyW: number }[] {
    const space = n.tagSpace ?? 0;
    const pairs = tagPairs(n.tags);
    if (!space || !pairs.length) return [];
    const keyFont = TAG_KEY_FONT;
    const valFont = TAG_VALUE_FONT;
    const CHIP_H = 12;
    const PAD_X = TAG_CHIP_PAD;
    const GAP = TAG_CHIP_GAP;
    const maxW = n.w - 12;
    const y0 = n.y + n.h - space;
    return pairs.map((p, i) => {
      const key = fitLine(p.k, maxW - PAD_X * 2, keyFont);
      const keyW = measureText(key, keyFont);
      const room = maxW - keyW - GAP - PAD_X * 2;
      const value = p.v ? fitLine(p.v, Math.max(16, room), valFont) : "";
      const valW = value ? measureText(value, valFont) : 0;
      const w = Math.min(maxW, keyW + (value ? GAP + valW : 0) + PAD_X * 2);
      return {
        key,
        value,
        keyW,
        w,
        h: CHIP_H,
        x: n.x + n.w / 2 - w / 2,
        y: y0 + TAG_PAD_TOP + i * TAG_LINE + (TAG_LINE - CHIP_H) / 2,
      };
    });
  }

  /** Tags inside the bottom of a shape, as chips (only when Show tags is on). */
  private drawTags(n: SceneNode) {
    const space = n.tagSpace ?? 0;
    if (!space || !this.doc.showTags() || n.shape === "draw" || n.shape === "frame") return;
    const chips = this.tagChips(n);
    if (!chips.length) return;
    const s = resolveStyle(n.shape, n.style);
    // Icons have no box behind their tags, so the tags sit on the canvas. Other shapes
    // have their fill behind the tags.
    const filled = !!s.fill && s.fill !== "#00000000" && n.shape !== "icon";
    const y0 = n.y + n.h - space;
    // A see-through shape would show lines behind its tags, so paint the band first.
    if (!filled) {
      const band = new Graphics();
      band.rect(n.x, y0, n.w, space).fill(theme.canvasBg);
      this.contentLayer.addChild(band);
    }
    // A thin rule above the tags marks them apart from the shape's name.
    const rule = new Graphics();
    rule.moveTo(n.x + 10, y0 + 0.5).lineTo(n.x + n.w - 10, y0 + 0.5);
    rule.stroke({ color: theme.text, width: 0.5, alpha: 0.3 });
    this.contentLayer.addChild(rule);
    const rs = this.renderStyle();
    const family = rs === "sketch" ? SKETCH_FONT : TAG_FAMILY;
    const ink = rs === "sketch" ? inkColor(theme.canvasBg) : theme.text;
    const tagKey = "#4c8dff";
    for (const c of chips) {
      const g = new Graphics();
      g.roundRect(c.x, c.y, c.w, c.h, c.h / 2).fill({ color: tagKey, alpha: 0.14 });
      g.stroke({ color: tagKey, width: 0.75, alpha: 0.55 });
      this.contentLayer.addChild(g);
      const kt = new Text({
        text: c.key,
        style: new TextStyle({ fill: tagKey, fontSize: TAG_FONT, fontWeight: "600", fontFamily: family }),
      });
      kt.resolution = this.textRes();
      kt.anchor.set(0, 0.5);
      kt.position.set(c.x + 6, c.y + c.h / 2);
      this.contentLayer.addChild(kt);
      if (c.value) {
        const vt = new Text({
          text: c.value,
          style: new TextStyle({ fill: ink, fontSize: TAG_FONT, fontFamily: family }),
        });
        vt.resolution = this.textRes();
        vt.anchor.set(0, 0.5);
        vt.position.set(c.x + 6 + c.keyW + 5, c.y + c.h / 2);
        this.contentLayer.addChild(vt);
      }
    }
  }

  /** SVG twin of drawTags: the same chips, in the same places. */
  private tagsSVG(n: SceneNode): string {
    const space = n.tagSpace ?? 0;
    if (!space || !this.doc.showTags() || n.shape === "draw" || n.shape === "frame") return "";
    const chips = this.tagChips(n);
    if (!chips.length) return "";
    const s = resolveStyle(n.shape, n.style);
    const filled = !!s.fill && s.fill !== "#00000000" && n.shape !== "icon";
    const y0 = n.y + n.h - space;
    const out: string[] = [];
    if (!filled) {
      out.push(`<rect x="${n.x}" y="${y0}" width="${n.w}" height="${space}" fill="${hex(theme.canvasBg)}"/>`);
    }
    out.push(`<line x1="${n.x + 10}" y1="${y0 + 0.5}" x2="${n.x + n.w - 10}" y2="${y0 + 0.5}" stroke="${theme.text}" stroke-width="0.5" opacity="0.3"/>`);
    const family = TAG_FAMILY;
    const tagKey = "#4c8dff";
    for (const c of chips) {
      const cy = c.y + c.h / 2;
      out.push(
        `<rect x="${c.x}" y="${c.y}" width="${c.w}" height="${c.h}" rx="${c.h / 2}" fill="${tagKey}" fill-opacity="0.14" stroke="${tagKey}" stroke-opacity="0.55" stroke-width="0.75"/>`,
      );
      out.push(
        `<text x="${c.x + 6}" y="${cy}" dominant-baseline="central" font-family="${esc(family)}" font-size="${TAG_FONT}" font-weight="600" fill="${tagKey}">${esc(c.key)}</text>`,
      );
      if (c.value) {
        out.push(
          `<text x="${c.x + 6 + c.keyW + 5}" y="${cy}" dominant-baseline="central" font-family="${esc(family)}" font-size="${TAG_FONT}" fill="${theme.text}">${esc(c.value)}</text>`,
        );
      }
    }
    return out.join("");
  }

  /** Clean (default) box: soft drop shadow, fill, optional border. */
  private drawCleanBox(n: SceneNode, s: NodeStyle) {
    const r = this.cornerRadius(n.shape);
    if (n.shadow !== false) {
      const inv = 1 / this.camera.zoom;
      for (const L of [
        { dy: 8 * inv, sp: 5 * inv, a: 0.05 },
        { dy: 4 * inv, sp: 2.5 * inv, a: 0.07 },
        { dy: 1.5 * inv, sp: 0.5 * inv, a: 0.08 },
      ]) {
        const sh = new Graphics();
        this.shapePath(sh, n.shape, n.x - L.sp, n.y + L.dy, n.w + L.sp * 2, n.h, r);
        sh.fill({ color: 0x000000, alpha: L.a });
        this.contentLayer.addChild(sh);
      }
    }
    const g = new Graphics();
    this.shapePath(g, n.shape, n.x, n.y, n.w, n.h, r);
    g.fill(s.fill);
    if (s.strokeWidth > 0 && s.stroke && s.stroke !== "#00000000") {
      g.stroke({ color: s.stroke, width: s.strokeWidth });
    }
    this.contentLayer.addChild(g);
  }

  /** Sketch box: a wobbly hand-drawn outline (double-stroked) over the fill. */
  private drawSketchBox(n: SceneNode, s: NodeStyle) {
    const ink = inkColor(theme.canvasBg);
    const seed = hashStr(n.id);
    const flat = (pts: Pt[]) => pts.flatMap((p) => [p.x, p.y]);
    const outer = sketchOutline(n.shape, n.x, n.y, n.w, n.h, seed, 1.3);
    const g = new Graphics();
    g.poly(flat(outer));
    g.fill({ color: s.fill, alpha: 0.92 });
    g.stroke({ color: ink, width: 1.8, cap: "round", join: "round" });
    this.contentLayer.addChild(g);
  }

  /** Infographic box: a flat panel with a bold left accent stripe. */
  private drawInfographicBox(n: SceneNode, s: NodeStyle) {
    const r = 14;
    const accent = this.nodeAccent(n, s);
    const g = new Graphics();
    g.roundRect(n.x, n.y, n.w, n.h, r).fill(s.fill);
    this.contentLayer.addChild(g);
    const bar = new Graphics();
    bar.roundRect(n.x, n.y, 7, n.h, r);
    bar.fill(accent);
    // Clip the stripe to the panel so its right corners stay square-ish inside.
    const mask = new Graphics();
    mask.roundRect(n.x, n.y, n.w, n.h, r).fill(0xffffff);
    bar.mask = mask;
    this.contentLayer.addChild(mask);
    this.contentLayer.addChild(bar);
  }

  private cornerRadius(shape: SceneNode["shape"]): number {
    return shape === "topic" || shape === "rounded" || shape === "sticky" ? 12 : 6;
  }

  private shapePath(g: Graphics, shape: SceneNode["shape"], x: number, y: number, w: number, h: number, r: number) {
    if (shape === "ellipse") g.ellipse(x + w / 2, y + h / 2, w / 2, h / 2);
    else if (shape === "diamond")
      g.poly([x + w / 2, y, x + w, y + h / 2, x + w / 2, y + h, x, y + h / 2]);
    else g.roundRect(x, y, w, h, r);
  }

  /** Render a titled frame/section (behind content, label at top-left). */
  private drawFrameNode(n: SceneNode) {
    const s = resolveStyle(n.shape, n.style);
    const g = new Graphics();
    g.roundRect(n.x, n.y, n.w, n.h, 8).fill(s.fill).stroke({ color: s.stroke, width: 1.5 });
    this.contentLayer.addChild(g);
    if (this.editingId === n.id) return;
    const t = new Text({
      text: n.text.trim() || "Frame",
      style: new TextStyle({
        fill: readableText(s.textColor, s.fill),
        fontSize: 14,
        fontWeight: "600",
        fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
      }),
    });
    t.resolution = this.textRes();
    t.position.set(n.x + 10, n.y + 8);
    this.contentLayer.addChild(t);
  }

  /** Render a vector icon / imported SVG, recolored to its tint and cached as a
   *  texture (crisp at normal zoom, loads lazily like an image). */
  private drawIconNode(n: SceneNode) {
    if (!n.src) return;
    const caption = this.editingId === n.id ? "" : n.text.trim();
    // Captioned icons (from the AI/MCP builders) reserve a square glyph on top and
    // draw the label beneath; bare icons (dropped from the picker) fill the box.
    const glyph = caption ? Math.max(16, Math.min(n.w, ICON_GLYPH, n.h - (n.tagSpace ?? 0) - ICON_GLYPH * 0.25)) : 0;
    // In infographic/sketch modes a captioned icon becomes a "card": a panel or a
    // hand-drawn outline framing the glyph + label.
    const rs = this.renderStyle();
    // Connectors are drawn beneath nodes. An opaque panel in the canvas colour keeps
    // a line from crossing the icon or its caption (lines end at the panel's edge).
    // Sketch and infographic captions sit inside a card drawn 8px outside the box.
    const kp = caption && rs !== "clean" ? CARD_OUTSET : 2;
    const knock = new Graphics();
    knock.roundRect(n.x - kp, n.y - kp, n.w + kp * 2, n.h + kp * 2, 8).fill(theme.canvasBg);
    this.contentLayer.addChild(knock);
    if (caption && rs === "infographic") {
      const accent = this.nodeAccent(n, resolveStyle("icon", n.style));
      const card = new Graphics();
      card
        .roundRect(n.x - 8, n.y - 8, n.w + 16, n.h + 16, 12)
        .fill({ color: 0xffffff, alpha: 0.05 })
        .stroke({ color: accent, width: 1.5 });
      this.contentLayer.addChild(card);
    } else if (caption && rs === "sketch") {
      const ink = inkColor(theme.canvasBg);
      const pts = sketchOutline("rounded", n.x - 8, n.y - 8, n.w + 16, n.h + 16, hashStr(n.id), 2.2);
      const g = new Graphics();
      g.poly(pts.flatMap((p) => [p.x, p.y]));
      g.stroke({ color: ink, width: 1.6, cap: "round", join: "round" });
      this.contentLayer.addChild(g);
    }
    const fill = themedIconInk(n.style.fill || "#e8ebf0");
    const colored = n.src.includes("currentColor") ? n.src.replace(/currentColor/g, fill) : n.src;
    const uri = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(colored);
    const tex = this.texCache.get(uri);
    if (!tex) {
      const img = new Image();
      img.onload = () => {
        this.texCache.set(uri, Texture.from(img));
        this.markScene();
      };
      img.src = uri;
    } else {
      const sprite = new Sprite(tex);
      if (caption) {
        sprite.width = glyph;
        sprite.height = glyph;
        sprite.position.set(n.x + (n.w - glyph) / 2, n.y);
      } else {
        sprite.width = n.w;
        sprite.height = n.h - (n.tagSpace ?? 0);
        sprite.position.set(n.x, n.y);
      }
      this.contentLayer.addChild(sprite);
    }
    if (caption) {
      const t = new Text({
        text: caption,
        style: new TextStyle({
          fill: rs === "sketch" ? inkColor(theme.canvasBg) : theme.text,
          fontSize: 13,
          fontWeight: rs === "infographic" ? "700" : "600",
          letterSpacing: 0.1,
          fontFamily: rs === "sketch" ? SKETCH_FONT : "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
          align: "center",
          wordWrap: true,
          wordWrapWidth: n.w,
        }),
      });
      t.resolution = this.textRes();
      t.anchor.set(0.5, 0);
      t.position.set(n.x + n.w / 2, n.y + glyph + 4);
      this.contentLayer.addChild(t);
    }
  }

  /** Render an embedded image (from a cached texture, loading lazily). */
  private drawImageNode(n: SceneNode) {
    if (!n.src) return;
    const tex = this.texCache.get(n.src);
    if (!tex) {
      // placeholder while the image decodes
      const g = new Graphics();
      g.roundRect(n.x, n.y, n.w, n.h, 4).fill("#1c2230").stroke({ color: "#33405c", width: 1 });
      this.contentLayer.addChild(g);
      const img = new Image();
      img.onload = () => {
        this.texCache.set(n.src!, Texture.from(img));
        this.markScene();
      };
      img.src = n.src;
      return;
    }
    const sprite = new Sprite(tex);
    sprite.position.set(n.x, n.y);
    sprite.width = n.w;
    sprite.height = n.h;
    this.contentLayer.addChild(sprite);
  }

  /** Load an image file (paste/drop/picker) into a new image node. */
  addImageFile(file: File, world?: Point) {
    const reader = new FileReader();
    reader.onload = () => {
      const src = reader.result as string;
      const img = new Image();
      img.onload = () => {
        const max = 360;
        const scale = Math.min(1, max / Math.max(img.width, img.height));
        const w = img.width * scale;
        const h = img.height * scale;
        const pos =
          world ??
          this.camera.screenToWorld(this.app.screen.width / 2, this.app.screen.height / 2);
        const node = this.cmd.createImage(src, pos.x, pos.y, w, h);
        this.setSelection([node.id]);
      };
      img.src = src;
    };
    reader.readAsDataURL(file);
  }

  /** Render a freehand pen stroke (points are relative to n.x,n.y). */
  private drawStrokeNode(n: SceneNode, color: string, width: number) {
    const pts = n.points;
    if (!pts || pts.length < 4) return;
    const g = new Graphics();
    this.inkStroke(g, pts, n.x, n.y, width);
    g.stroke({ color, width, cap: "round", join: "round" });
    this.contentLayer.addChild(g);
  }

  /**
   * Build a smooth freehand path. perfect-freehand's `getStrokePoints` applies
   * the same input streamlining tldraw uses (low-pass filter that removes the
   * jitter/lag of Apple Pencil over Sidecar); we then draw quadratic curves
   * through the smoothed points and STROKE the result (constant width). We stroke
   * rather than fill an outline so overlapping/looping handwriting doesn't turn
   * into filled blobs. `pts` is a flat [x0,y0,x1,y1,…] array.
   */
  private inkStroke(g: Graphics, pts: number[], ox: number, oy: number, width: number) {
    const input: number[][] = [];
    for (let i = 0; i < pts.length; i += 2) input.push([ox + pts[i], oy + pts[i + 1]]);
    const sp = getStrokePoints(input, { streamline: 0.55, size: width });
    const n = sp.length;
    if (n < 2) return;
    const px = (i: number) => sp[i].point[0];
    const py = (i: number) => sp[i].point[1];
    g.moveTo(px(0), py(0));
    if (n < 3) {
      for (let i = 1; i < n; i++) g.lineTo(px(i), py(i));
      return;
    }
    let i = 1;
    for (; i < n - 2; i++) {
      g.quadraticCurveTo(px(i), py(i), (px(i) + px(i + 1)) / 2, (py(i) + py(i + 1)) / 2);
    }
    g.quadraticCurveTo(px(n - 2), py(n - 2), px(n - 1), py(n - 1));
  }

  // ── drag-to-draw previews (world space, above nodes) ───────────────────────
  private clearPreview() {
    this.previewGfx.clear();
  }
  private previewShape(shape: SceneNode["shape"], a: Point, b: Point) {
    const g = this.previewGfx;
    g.clear();
    const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
    const w = Math.abs(b.x - a.x), h = Math.abs(b.y - a.y);
    if (shape === "ellipse") g.ellipse(x + w / 2, y + h / 2, w / 2, h / 2);
    else if (shape === "diamond")
      g.poly([x + w / 2, y, x + w, y + h / 2, x + w / 2, y + h, x, y + h / 2]);
    else g.roundRect(x, y, w, h, shape === "text" ? 4 : 6);
    g.stroke({ color: theme.selection, width: 1.5 / this.camera.zoom });
  }
  private previewStroke(pts: number[]) {
    const g = this.previewGfx;
    g.clear();
    if (pts.length < 4) return;
    this.inkStroke(g, pts, 0, 0, this.inkWidth);
    g.stroke({ color: this.inkColor, width: this.inkWidth, cap: "round", join: "round" });
  }

  // ── snapping & alignment guides ────────────────────────────────────────────
  /** Snap the dragged rect's edges/centers to other objects; return delta + guides. */
  private computeSnap(x: number, y: number, w: number, h: number, exclude: Set<string>) {
    const thr = 6 / this.camera.zoom;
    const xs: number[] = [];
    const ys: number[] = [];
    for (const n of this.doc.allNodes()) {
      if (exclude.has(n.id)) continue;
      xs.push(n.x, n.x + n.w / 2, n.x + n.w);
      ys.push(n.y, n.y + n.h / 2, n.y + n.h);
    }
    const pick = (mine: number[], targets: number[]) => {
      let best: { delta: number; at: number } | null = null;
      for (const m of mine)
        for (const t of targets) {
          const d = t - m;
          if (Math.abs(d) <= thr && (!best || Math.abs(d) < Math.abs(best.delta)))
            best = { delta: d, at: t };
        }
      return best;
    };
    const sx = pick([x, x + w / 2, x + w], xs);
    const sy = pick([y, y + h / 2, y + h], ys);
    const guides: { vertical: boolean; at: number }[] = [];
    if (sx) guides.push({ vertical: true, at: sx.at });
    if (sy) guides.push({ vertical: false, at: sy.at });
    return { dx: sx ? sx.delta : 0, dy: sy ? sy.delta : 0, guides };
  }

  private drawGuides(guides: { vertical: boolean; at: number }[]) {
    const g = this.previewGfx;
    g.clear();
    const vp = this.viewportWorld();
    for (const gd of guides) {
      if (gd.vertical) g.moveTo(gd.at, vp.y).lineTo(gd.at, vp.y + vp.h);
      else g.moveTo(vp.x, gd.at).lineTo(vp.x + vp.w, gd.at);
    }
    g.stroke({ color: 0xff4d8d, width: 1 / this.camera.zoom, alpha: 0.9 });
  }

  /** A smooth mind-map branch from parent's right side to child's left side. */
  /** Unordered node-pair keys for every explicit edge, to dedupe branch curves. */
  private explicitEdgePairs(): Set<string> {
    const set = new Set<string>();
    for (const e of this.doc.allEdges()) {
      if (e.source && e.target) set.add(pairKey(e.source, e.target));
    }
    return set;
  }

  private drawBranch(parent: SceneNode, child: SceneNode) {
    const x1 = parent.x + parent.w;
    const y1 = parent.y + parent.h / 2;
    const x2 = child.x;
    const y2 = child.y + child.h / 2;
    const midX = (x1 + x2) / 2;
    const g = new Graphics();
    g.moveTo(x1, y1).bezierCurveTo(midX, y1, midX, y2, x2, y2);
    g.stroke({ color: theme.edge, width: 2, alpha: 0.9 });
    this.contentLayer.addChild(g);
  }

  /**
   * [sourceEnd, ...waypoints, targetEnd] in world coords, or null.
   * Either end may be attached to a node (border/anchor) or a free-floating point.
   */
  /** The box a connector attaches to. A captioned icon in card styles draws its
   *  card CARD_OUTSET px outside the box, so connectors end on the card's edge
   *  (where the arrowhead is visible) instead of inside the knockout panel. */
  private attachBox(n: SceneNode): SceneNode {
    if (!n.src || !n.text.trim() || this.renderStyle() === "clean" || n.shape !== "icon") return n;
    return { ...n, x: n.x - CARD_OUTSET, y: n.y - CARD_OUTSET, w: n.w + CARD_OUTSET * 2, h: n.h + CARD_OUTSET * 2 };
  }

  private edgePoints(e: SceneEdge, byId: Map<string, SceneNode>): Point[] | null {
    const a = e.source ? byId.get(e.source) : undefined;
    const b = e.target ? byId.get(e.target) : undefined;
    // A valid end is either a node or a free point; bail only if an end has neither.
    if (!a && !e.sourcePoint) return null;
    if (!b && !e.targetPoint) return null;
    const wps = e.waypoints ?? [];
    // Each node end aims toward the first bend, else the other end.
    const tgtRef = e.targetPoint ?? (b ? center(b) : undefined);
    const srcRef = e.sourcePoint ?? (a ? center(a) : undefined);
    const from = e.sourcePoint
      ? { x: e.sourcePoint.x, y: e.sourcePoint.y }
      : e.sourceAnchor
        ? anchorPoint(a!, e.sourceAnchor)
        : borderPoint(this.attachBox(a!), wps[0] ?? tgtRef!);
    const to = e.targetPoint
      ? { x: e.targetPoint.x, y: e.targetPoint.y }
      : e.targetAnchor
        ? anchorPoint(b!, e.targetAnchor)
        : borderPoint(this.attachBox(b!), wps[wps.length - 1] ?? srcRef!);
    return [from, ...wps.map((w) => ({ x: w.x, y: w.y })), to];
  }

  /** Outward normals at each attached end (endpoint minus node center), so a
   *  curved connector leaves/enters perpendicular to the shape. */
  private endpointDirs(e: SceneEdge, pts: Point[], byId: Map<string, SceneNode>) {
    const a = e.source ? byId.get(e.source) : undefined;
    const b = e.target ? byId.get(e.target) : undefined;
    const first = pts[0];
    const last = pts[pts.length - 1];
    const ca = a ? center(a) : undefined;
    const cb = b ? center(b) : undefined;
    return {
      from: ca ? unit(first.x - ca.x, first.y - ca.y) : null,
      to: cb ? unit(last.x - cb.x, last.y - cb.y) : null,
    };
  }

  /** The drawn connector path as a dense polyline, honoring its routing style.
   *  `dirs` are the outward normals at each end (so a curve leaves/enters
   *  perpendicular to the shape and its arrowhead points into the box). */
  private routedPolyline(
    pts: Point[],
    routing: EdgeRouting,
    dirs?: { from: Point | null; to: Point | null },
  ): Point[] {
    if (routing === "straight") return pts;
    if (routing === "step") {
      const out: Point[] = [pts[0]];
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        const midX = (a.x + b.x) / 2;
        out.push({ x: midX, y: a.y }, { x: midX, y: b.y }, b);
      }
      return out;
    }
    // curved (Catmull-Rom) — sampled by on-screen length so it stays smooth when
    // zoomed in (a fixed step facets into a visible zig-zag at high zoom).
    if (pts.length === 2) {
      const from = pts[0];
      const to = pts[1];
      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const horiz = Math.abs(dx) >= Math.abs(dy);
      const k = 0.5;
      const d = Math.hypot(dx, dy) || 1;
      // Prefer the shape's outward normal so the curve leaves/enters
      // perpendicular to the edge; fall back to the dominant-axis heuristic.
      const c1 = dirs?.from
        ? { x: from.x + dirs.from.x * d * 0.42, y: from.y + dirs.from.y * d * 0.42 }
        : horiz ? { x: from.x + dx * k, y: from.y } : { x: from.x, y: from.y + dy * k };
      const c2 = dirs?.to
        ? { x: to.x + dirs.to.x * d * 0.42, y: to.y + dirs.to.y * d * 0.42 }
        : horiz ? { x: to.x - dx * k, y: to.y } : { x: to.x, y: to.y - dy * k };
      const n = this.curveSteps(from, c1, c2, to);
      const out: Point[] = [from];
      for (let i = 1; i <= n; i++) out.push(bezierPoint(from, c1, c2, to, i / n));
      return out;
    }
    const segs = catmullRom(pts);
    const out: Point[] = [pts[0]];
    let prev = pts[0];
    for (const s of segs) {
      const n = this.curveSteps(prev, s.c1, s.c2, s.p);
      for (let i = 1; i <= n; i++) out.push(bezierPoint(prev, s.c1, s.c2, s.p, i / n));
      prev = s.p;
    }
    return out;
  }

  /** How many segments to sample a bezier into: ~1 point per 6 on-screen pixels. */
  private curveSteps(p0: Point, c1: Point, c2: Point, p1: Point): number {
    const len =
      Math.hypot(c1.x - p0.x, c1.y - p0.y) +
      Math.hypot(c2.x - c1.x, c2.y - c1.y) +
      Math.hypot(p1.x - c2.x, p1.y - c2.y); // control-polygon length ≈ upper bound
    return Math.max(8, Math.min(200, Math.ceil((len * this.camera.zoom) / 6)));
  }

  /** Draw an arrowhead of the given style at `tip`, pointing away from `from`. */
  private arrowhead(
    g: Graphics,
    tip: Point,
    from: Point,
    color: string | number,
    len: number,
    halfW: number,
    style: NonNullable<SceneEdge["arrowHead"]> = "triangle",
    width = 2,
  ) {
    const dx = tip.x - from.x;
    const dy = tip.y - from.y;
    const d = Math.hypot(dx, dy) || 1;
    const ux = dx / d;
    const uy = dy / d; // unit along the line, toward the tip
    const px = -uy;
    const py = ux; // perpendicular
    const bx = tip.x - ux * len;
    const by = tip.y - uy * len; // base center
    const ax = bx + px * halfW;
    const ay = by + py * halfW; // one base corner
    const cx = bx - px * halfW;
    const cy = by - py * halfW; // other base corner

    if (style === "open") {
      // Two lines meeting at the tip — the classic sharp/open arrow.
      g.moveTo(ax, ay).lineTo(tip.x, tip.y).lineTo(cx, cy);
      g.stroke({ color, width, cap: "round", join: "round" });
    } else if (style === "diamond") {
      const mx = tip.x - ux * (len / 2);
      const my = tip.y - uy * (len / 2);
      g.moveTo(tip.x, tip.y)
        .lineTo(mx + px * halfW, my + py * halfW)
        .lineTo(bx, by)
        .lineTo(mx - px * halfW, my - py * halfW)
        .closePath()
        .fill(color);
    } else if (style === "circle") {
      g.circle(tip.x - ux * halfW, tip.y - uy * halfW, halfW).fill(color);
    } else {
      // triangle / thin — filled isosceles (thin just uses a narrower base).
      g.moveTo(tip.x, tip.y).lineTo(ax, ay).lineTo(cx, cy).closePath().fill(color);
    }
  }

  /** Boxes an edge label must not sit on: every shape except frames (backdrops) and freehand ink. */
  private labelObstacles(byId: Map<string, SceneNode>): Box[] {
    const out: Box[] = [];
    byId.forEach((n) => {
      if (n.shape !== "frame" && n.shape !== "draw") out.push({ x: n.x, y: n.y, w: n.w, h: n.h });
    });
    return out;
  }

  private drawEdge(e: SceneEdge, byId: Map<string, SceneNode>) {
    const pts = this.edgePoints(e, byId);
    if (!pts) return;
    const rs = this.renderStyle();
    const color =
      e.style.stroke ??
      (rs === "sketch" ? inkColor(theme.canvasBg) : e.kind === "flow" ? theme.edgeFlow : theme.edge);
    const width = e.style.width ?? (rs === "sketch" ? 1.8 : 2);
    // Connectors stay smooth in every style (no hand-drawn wobble), like tldraw.
    const poly = this.routedPolyline(pts, e.routing ?? "curved", this.endpointDirs(e, pts, byId));
    const arrowEnd = e.arrowEnd ?? e.kind === "flow";
    const arrowStart = e.arrowStart ?? false;
    const head = e.arrowHead ?? "triangle";
    // Arrowhead scales with line width; geometry varies by style.
    let headLen = width * 2 + 8;
    let halfW = width * 1.3 + 4;
    if (head === "thin") {
      headLen = width * 2.6 + 12;
      halfW = width * 0.8 + 2.5;
    } else if (head === "diamond") {
      headLen = width * 2.4 + 10;
      halfW = width * 1.1 + 3.5;
    } else if (head === "circle") {
      halfW = width * 1.1 + 3.5;
    }
    // How far the line must stop short so it doesn't poke through the head.
    const retractLen =
      head === "open" ? width : head === "circle" ? halfW * 2 : headLen;

    // The stroke ends at the arrowhead's base (retracted).
    const stroke = poly.map((p) => ({ ...p }));
    if (arrowEnd) retract(stroke, true, retractLen);
    if (arrowStart) retract(stroke, false, retractLen);

    const g = new Graphics();
    g.moveTo(stroke[0].x, stroke[0].y);
    for (let i = 1; i < stroke.length; i++) g.lineTo(stroke[i].x, stroke[i].y);
    g.stroke({ color, width, cap: "round", join: "round" });

    if (arrowEnd)
      this.arrowhead(g, poly[poly.length - 1], poly[poly.length - 2], color, headLen, halfW, head, width);
    if (arrowStart) this.arrowhead(g, poly[0], poly[1], color, headLen, halfW, head, width);
    this.contentLayer.addChild(g);

    // Label and ⓘ badge: at the line's middle, or the nearest spot clear of shapes.
    const hasBadge = edgeHasDetail(e);
    let t: Text | null = null;
    if (e.label.trim()) {
      t = new Text({
        text: e.label,
        style: new TextStyle({
          fill: rs === "sketch" ? inkColor(theme.canvasBg) : theme.text,
          fontSize: 12,
          fontFamily: rs === "sketch" ? SKETCH_FONT : "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
        }),
      });
      t.resolution = this.textRes();
      t.anchor.set(0.5);
    }
    const mid = labelSpot(poly, t ? t.width : 0, hasBadge, this.labelObstacles(byId));
    if (t) {
      t.position.set(mid.x, mid.y);
      // readable pill behind the label so the line doesn't cross the text
      const pad = 5;
      const bg = new Graphics();
      bg.roundRect(mid.x - t.width / 2 - pad, mid.y - t.height / 2 - 2, t.width + pad * 2, t.height + 4, 5)
        .fill({ color: theme.canvasBg, alpha: 0.92 });
      this.contentLayer.addChild(bg);
      this.contentLayer.addChild(t);
    }

    // Detail badge: a small ⓘ under the label signalling click-to-open detail.
    if (hasBadge) {
      const by = e.label.trim() ? mid.y + 16 : mid.y;
      const r = 8;
      const g2 = new Graphics();
      g2.circle(mid.x, by, r).fill(theme.canvasBg).stroke({ color, width: 1.5 });
      this.contentLayer.addChild(g2);
      const it = new Text({
        text: "i",
        style: new TextStyle({
          fill: color,
          fontSize: 11,
          fontWeight: "700",
          fontStyle: "italic",
          fontFamily: "Georgia, 'Times New Roman', serif",
        }),
      });
      it.resolution = this.textRes();
      it.anchor.set(0.5);
      it.position.set(mid.x, by);
      this.contentLayer.addChild(it);
    }
  }

  /** First-line preview of an edge's detail, for the hover tooltip. */
  private edgeDetailPreview(e: SceneEdge): string {
    const d = e.detail;
    if (!d) return "";
    const fields = (d.fields ?? []).filter((f) => f.k.trim() || f.v.trim());
    const notes = (d.notes ?? "").trim();
    let head = "";
    let extra = fields.length;
    if (fields.length) {
      const f = fields[0];
      head = f.k.trim() && f.v.trim() ? `${f.k}: ${f.v}` : f.k.trim() || f.v.trim();
      extra = fields.length - 1 + (notes ? 1 : 0);
    } else if (notes) {
      head = notes.split("\n")[0];
      extra = 0;
    }
    if (head.length > 48) head = head.slice(0, 47) + "…";
    return extra > 0 ? `${head}  ·  +${extra} more` : head;
  }

  /** Show/hide the connector hover tooltip at a host-relative screen point. */
  private updateEdgeTip(edgeId: string | null, screen: { x: number; y: number }) {
    if (!this.edgeTip) return;
    const e = edgeId ? this.doc.getEdge(edgeId) : null;
    if (!e || !edgeHasDetail(e)) {
      if (this.hoverEdgeId) {
        this.edgeTip.style.display = "none";
        this.hoverEdgeId = null;
      }
      return;
    }
    this.hoverEdgeId = edgeId;
    this.edgeTip.textContent = this.edgeDetailPreview(e);
    this.edgeTip.style.left = `${Math.round(screen.x + 14)}px`;
    this.edgeTip.style.top = `${Math.round(screen.y + 16)}px`;
    this.edgeTip.style.display = "block";
  }

  /** Dense polyline of the drawn connector (for hit-testing). */
  private sampleEdge(e: SceneEdge, byId: Map<string, SceneNode>): Point[] | null {
    const pts = this.edgePoints(e, byId);
    if (!pts) return null;
    return this.routedPolyline(pts, e.routing ?? "curved");
  }

  /** The exact polyline the connector is painted with — routed with endpoint
   *  directions and, in sketch style, the same hand-drawn jitter — so overlays
   *  (the selection highlight) trace the visible line instead of a bare curve. */
  private drawnEdgePolyline(e: SceneEdge, byId: Map<string, SceneNode>): Point[] | null {
    const pts = this.edgePoints(e, byId);
    if (!pts) return null;
    return this.routedPolyline(pts, e.routing ?? "curved", this.endpointDirs(e, pts, byId));
  }

  private hitEdge(world: Point): string | null {
    const byId = new Map(this.doc.allNodes().map((n) => [n.id, n]));
    const tol = 8 / this.camera.zoom;
    let best: { id: string; d: number } | null = null;
    for (const e of this.doc.allEdges()) {
      const s = this.sampleEdge(e, byId);
      if (!s) continue;
      for (let i = 0; i < s.length - 1; i++) {
        const d = distToSegment(world, s[i], s[i + 1]);
        if (d < tol && (!best || d < best.d)) best = { id: e.id, d };
      }
    }
    return best?.id ?? null;
  }

  /**
   * Hit an edge control: a free/attached endpoint (end set), a waypoint
   * (add:false), or a segment midpoint add-handle (add:true).
   */
  private hitEdgeHandle(
    world: Point,
  ): { index: number; add: boolean; end?: "source" | "target" } | null {
    if (!this.edgeSel) return null;
    const e = this.doc.getEdge(this.edgeSel);
    if (!e) return null;
    const byId = new Map(this.doc.allNodes().map((n) => [n.id, n]));
    const pts = this.edgePoints(e, byId);
    if (!pts) return null;
    const tol = 9 / this.camera.zoom;
    // Endpoints first so they win over an overlapping segment add-handle.
    if (Math.hypot(world.x - pts[0].x, world.y - pts[0].y) < tol)
      return { index: 0, add: false, end: "source" };
    const lastP = pts[pts.length - 1];
    if (Math.hypot(world.x - lastP.x, world.y - lastP.y) < tol)
      return { index: pts.length - 1, add: false, end: "target" };
    const wps = e.waypoints ?? [];
    for (let i = 0; i < wps.length; i++) {
      if (Math.hypot(world.x - wps[i].x, world.y - wps[i].y) < tol) return { index: i, add: false };
    }
    for (let s = 0; s < pts.length - 1; s++) {
      const mx = (pts[s].x + pts[s + 1].x) / 2;
      const my = (pts[s].y + pts[s + 1].y) / 2;
      if (Math.hypot(world.x - mx, world.y - my) < tol) return { index: s, add: true };
    }
    return null;
  }

  private drawEdgeHandles(byId: Map<string, SceneNode>) {
    if (!this.edgeSel) return;
    const e = this.doc.getEdge(this.edgeSel);
    if (!e) return;
    const pts = this.edgePoints(e, byId);
    if (!pts) return;
    const z = this.camera.zoom;
    // highlight the connector (trace the painted line, jitter and all)
    const sample = this.drawnEdgePolyline(e, byId);
    if (sample) {
      const hl = new Graphics();
      hl.moveTo(sample[0].x, sample[0].y);
      for (let i = 1; i < sample.length; i++) hl.lineTo(sample[i].x, sample[i].y);
      hl.stroke({ color: theme.selection, width: 4 / z, alpha: 0.28, cap: "round" });
      this.overlayLayer.addChild(hl);
    }
    // segment midpoint add-handles (hollow accent dots)
    for (let s = 0; s < pts.length - 1; s++) {
      const mx = (pts[s].x + pts[s + 1].x) / 2;
      const my = (pts[s].y + pts[s + 1].y) / 2;
      const g = new Graphics();
      g.circle(mx, my, 4 / z).fill(theme.selection).stroke({ color: "#ffffff", width: 1 / z });
      this.overlayLayer.addChild(g);
    }
    // existing waypoint handles (solid white)
    for (const w of e.waypoints ?? []) {
      const g = new Graphics();
      g.circle(w.x, w.y, 5.5 / z).fill("#ffffff").stroke({ color: theme.selection, width: 1.5 / z });
      this.overlayLayer.addChild(g);
    }
    // endpoint handles — draggable to reposition or (re)attach the ends.
    for (const end of [pts[0], pts[pts.length - 1]]) {
      const g = new Graphics();
      g.circle(end.x, end.y, 6.5 / z).fill(theme.selection).stroke({ color: "#ffffff", width: 2 / z });
      this.overlayLayer.addChild(g);
    }
  }

  // ── hover-to-connect: connection points on the hovered node ────────────────
  private connectHandles(n: SceneNode): Point[] {
    return [
      { x: n.x + n.w / 2, y: n.y }, // N
      { x: n.x + n.w, y: n.y + n.h / 2 }, // E
      { x: n.x + n.w / 2, y: n.y + n.h }, // S
      { x: n.x, y: n.y + n.h / 2 }, // W
    ];
  }

  /**
   * A connection can start from anywhere along the hovered node's border, not
   * just fixed points. Returns the exact attachment point (world) plus its
   * fractional anchor, so the connector stays glued to that spot on the object.
   */
  private hitConnectZone(
    world: Point,
  ): { nodeId: string; x: number; y: number; fx: number; fy: number } | null {
    if (!this.hoveredId) return null;
    const n = this.doc.getNode(this.hoveredId);
    if (!n) return null;
    // A selected node's corner resize handles win over the border band.
    const band = 12 / this.camera.zoom;
    if (distToPerimeter(n, world) > band) return null;
    const a = perimeterAnchor(n, world);
    const p = anchorPoint(n, a);
    return { nodeId: n.id, x: p.x, y: p.y, fx: a.fx, fy: a.fy };
  }

  private drawConnectHandles() {
    if (!this.hoveredId) return;
    const n = this.doc.getNode(this.hoveredId);
    if (!n) return;
    const z = this.camera.zoom;
    // "Connect from anywhere on this edge" — highlight the whole perimeter.
    if (!this.selection.has(n.id)) {
      const ring = new Graphics();
      ring
        .roundRect(n.x - 2, n.y - 2, n.w + 4, n.h + 4, this.cornerRadius(n.shape) + 2)
        .stroke({ color: theme.accent, width: 1.5 / z, alpha: 0.5 });
      this.overlayLayer.addChild(ring);
    }
    // Grab handles on each side — drag one out to draw a connector, or drop in
    // empty space to spawn a new connected node (Miro-style quick-connect).
    for (const h of this.connectHandles(n)) {
      const g = new Graphics();
      g.circle(h.x, h.y, 4.5 / z).fill("#ffffff").stroke({ color: theme.accent, width: 1.5 / z });
      this.overlayLayer.addChild(g);
    }
    // live anchor: the exact spot the connector will attach as you move along the edge
    if (this.hoverWorld && distToPerimeter(n, this.hoverWorld) <= 12 / z) {
      const p = anchorPoint(n, perimeterAnchor(n, this.hoverWorld));
      const dot = new Graphics();
      dot.circle(p.x, p.y, 11 / z).fill({ color: theme.accent, alpha: 0.18 });
      dot.circle(p.x, p.y, 6 / z).fill(theme.accent).stroke({ color: "#ffffff", width: 2 / z });
      this.overlayLayer.addChild(dot);
    }
  }

  // ── eraser ──────────────────────────────────────────────────────────────────
  /** Delete any stroke / shape / connector the eraser passes over (object eraser). */
  private eraseAt(world: Point) {
    const r = 16 / this.camera.zoom;
    const kill: string[] = [];
    for (const n of this.doc.allNodes()) {
      if (n.locked) continue;
      if (n.shape === "draw") {
        if (strokeNear(n, world, r)) kill.push(n.id);
      } else if (n.shape !== "frame") {
        // brush over a shape (incl. a stray box) to remove it
        if (world.x >= n.x && world.x <= n.x + n.w && world.y >= n.y && world.y <= n.y + n.h)
          kill.push(n.id);
      }
    }
    if (kill.length) {
      const dead = new Set(kill);
      this.cmd.deleteNodes(kill);
      this.setSelection(this.getSelection().filter((id) => !dead.has(id)));
    }
    const eid = this.hitEdge(world);
    if (eid) {
      this.cmd.deleteEdge(eid);
      if (this.edgeSel === eid) this.setEdgeSelection(null);
    }
  }

  /** A soft ring showing the eraser's reach (lives in the preview layer). */
  private drawEraserCursor(world: Point) {
    const g = this.previewGfx;
    g.clear();
    const z = this.camera.zoom;
    g.circle(world.x, world.y, 16 / z)
      .fill({ color: 0xffffff, alpha: 0.08 })
      .stroke({ color: 0xff5a4a, width: 1.5 / z, alpha: 0.9 });
  }

  private previewLink(from: Point, to: Point) {
    const g = this.previewGfx;
    g.clear();
    const z = this.camera.zoom;
    g.moveTo(from.x, from.y).lineTo(to.x, to.y);
    g.stroke({ color: theme.edgeFlow, width: 2 / z, cap: "round" });
    const ang = Math.atan2(to.y - from.y, to.x - from.x);
    const len = 12 / z;
    const sp = Math.PI / 8;
    g.moveTo(to.x, to.y)
      .lineTo(to.x - len * Math.cos(ang - sp), to.y - len * Math.sin(ang - sp))
      .lineTo(to.x - len * Math.cos(ang + sp), to.y - len * Math.sin(ang + sp))
      .closePath()
      .fill(theme.edgeFlow);
  }

  /** The rubber-band selection box (world space, above content). */
  private drawMarquee(a: Point, b: Point) {
    const g = this.previewGfx;
    g.clear();
    const z = this.camera.zoom;
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    const w = Math.abs(b.x - a.x);
    const h = Math.abs(b.y - a.y);
    g.rect(x, y, w, h)
      .fill({ color: theme.selection, alpha: 0.1 })
      .stroke({ color: theme.selection, width: 1 / z, alpha: 0.9 });
  }

  /** Ids of nodes whose box overlaps the marquee rectangle. */
  private nodesInRect(a: Point, b: Point): string[] {
    const x0 = Math.min(a.x, b.x);
    const y0 = Math.min(a.y, b.y);
    const x1 = Math.max(a.x, b.x);
    const y1 = Math.max(a.y, b.y);
    return this.doc
      .allNodes()
      .filter((n) => n.x < x1 && n.x + n.w > x0 && n.y < y1 && n.y + n.h > y0)
      .map((n) => n.id);
  }

  private drawSelection(byId: Map<string, SceneNode>) {
    const z = this.camera.zoom;
    for (const id of this.selection) {
      const n = byId.get(id);
      if (!n) continue;
      const r = this.cornerRadius(n.shape) + 3;
      // soft outer glow + crisp inner accent ring
      const glow = new Graphics();
      glow.roundRect(n.x - 4, n.y - 4, n.w + 8, n.h + 8, r);
      glow.stroke({ color: theme.selection, width: 4 / z, alpha: 0.16 });
      this.overlayLayer.addChild(glow);
      const g = new Graphics();
      g.roundRect(n.x - 3, n.y - 3, n.w + 6, n.h + 6, r);
      g.stroke({ color: theme.selection, width: 1.5 / z });
      this.overlayLayer.addChild(g);
    }
    // resize handles for single selection (not for freehand strokes or locked)
    if (this.selection.size === 1) {
      const n = byId.get([...this.selection][0]);
      if (n && n.shape !== "draw" && !n.locked) {
        for (const h of handlesFor(n)) {
          const hs = 8 / z;
          const g = new Graphics();
          g.roundRect(h.x - hs / 2, h.y - hs / 2, hs, hs, 2 / z)
            .fill("#ffffff")
            .stroke({ color: theme.selection, width: 1.5 / z });
          this.overlayLayer.addChild(g);
        }
      }
    }
    this.overlayLayer.scale.set(this.camera.zoom);
    this.overlayLayer.position.set(
      -this.camera.x * this.camera.zoom,
      -this.camera.y * this.camera.zoom,
    );
  }

  // ── hit testing ───────────────────────────────────────────────────────────
  private hitNode(world: Point): SceneNode | null {
    const nodes = this.doc.allNodes().sort((a, b) => b.z - a.z);
    let frameHit: SceneNode | null = null;
    for (const n of nodes) {
      const inside =
        world.x >= n.x && world.x <= n.x + n.w && world.y >= n.y && world.y <= n.y + n.h;
      if (!inside) continue;
      if (n.shape === "frame") {
        if (!frameHit) frameHit = n; // frames yield to content on top of them
      } else {
        return n;
      }
    }
    return frameHit;
  }

  /** Ids of nodes whose center sits inside frame `f` (moved with the frame). */
  private nodesInFrame(f: SceneNode): string[] {
    return this.doc
      .allNodes()
      .filter(
        (n) =>
          n.id !== f.id &&
          n.shape !== "frame" &&
          n.x + n.w / 2 >= f.x &&
          n.x + n.w / 2 <= f.x + f.w &&
          n.y + n.h / 2 >= f.y &&
          n.y + n.h / 2 <= f.y + f.h,
      )
      .map((n) => n.id);
  }

  private hitHandle(world: Point): Handle | null {
    if (this.selection.size !== 1) return null;
    const n = this.doc.getNode([...this.selection][0]);
    if (!n || n.locked || n.shape === "draw") return null;
    const tol = 9 / this.camera.zoom;
    for (const h of handlesFor(n)) {
      if (Math.abs(world.x - h.x) < tol && Math.abs(world.y - h.y) < tol)
        return h;
    }
    return null;
  }

  // ── input ─────────────────────────────────────────────────────────────────
  private bindInput() {
    const el = this.app.canvas;
    let mode:
      | "idle"
      | "pan"
      | "move"
      | "resize"
      | "create"
      | "draw"
      | "laser"
      | "erase"
      | "wp"
      | "link"
      | "marquee" = "idle";
    let marqueeStart: Point | null = null; // world anchor of the selection box
    let marqueeBase: string[] = []; // selection to add to (shift-drag)
    // A link starts either anchored to a node (fx/fy set) or free-floating (nodeId "").
    let linkSource: {
      nodeId: string;
      x: number;
      y: number;
      fx?: number;
      fy?: number;
    } | null = null;
    let last = { x: 0, y: 0 };
    let moveOrigin: { id: string; x: number; y: number }[] = [];
    let resizeHandle: Handle | null = null;
    let resizeStart: SceneNode | null = null;
    let downWorld: Point = { x: 0, y: 0 };
    let dragged = false;
    let strokePts: number[] = []; // world coords for pen tool
    let wpEdge: string | null = null; // connector being reshaped
    let wpIndex = 0;
    let wpEnd: "source" | "target" | null = null; // dragging a connector endpoint
    // Quick-connect (Miro-style): a link dragged out from a hovered node's border
    // with the select tool. Dropped in empty space it spawns a new connected node.
    let linkQuick = false;

    const dragWaypoint = (world: Point) => {
      if (!wpEdge) return;
      if (wpEnd) {
        // Live-drag a free endpoint; snapping/attaching happens on release.
        this.cmd.setEdgeEndpoint(wpEdge, wpEnd, {
          point: { x: Math.round(world.x), y: Math.round(world.y) },
        });
        return;
      }
      const e = this.doc.getEdge(wpEdge);
      if (!e) return;
      const wps = (e.waypoints ?? []).map((w) => ({ ...w }));
      if (wpIndex < wps.length) {
        wps[wpIndex] = { x: Math.round(world.x), y: Math.round(world.y) };
        this.cmd.setWaypoints(wpEdge, wps);
      }
    };

    const localXY = (e: { clientX: number; clientY: number }) => {
      const r = el.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };

    el.addEventListener("pointerdown", (e) => {
      el.setPointerCapture(e.pointerId);
      const p = localXY(e);
      const world = this.camera.screenToWorld(p.x, p.y);
      last = p;
      downWorld = world;
      this.updateEdgeTip(null, p); // hide connector preview while interacting
      dragged = false;

      // middle button or space-pan → pan
      if (e.button === 1) {
        mode = "pan";
        return;
      }

      // Drawing tools take precedence over selection/hit-testing.
      if (this.tool === "pen") {
        mode = "draw";
        strokePts = [world.x, world.y];
        this.previewStroke(strokePts);
        return;
      }
      if (this.tool === "laser") {
        mode = "laser";
        this.laserActive = true;
        this.laserReleaseT = null;
        this.laserPts = [{ x: p.x, y: p.y }]; // screen space
        return;
      }
      if (this.tool === "eraser") {
        mode = "erase";
        this.eraseAt(world);
        this.drawEraserCursor(world);
        return;
      }
      if (SHAPE_TOOLS.includes(this.tool)) {
        mode = "create";
        this.previewShape(toolShape(this.tool), world, world);
        return;
      }

      // Arrow tool: press-drag-release. Either end may land on an object (attaches)
      // or in open space (stays a free, open-ended endpoint — no block is created).
      if (this.tool === "connect") {
        const hitN = this.hitNode(world);
        if (hitN) {
          const a = freeAnchor(hitN, world);
          const p = anchorPoint(hitN, a);
          linkSource = { nodeId: hitN.id, x: p.x, y: p.y, fx: a.fx, fy: a.fy };
        } else {
          linkSource = { nodeId: "", x: world.x, y: world.y };
        }
        mode = "link";
        linkQuick = false;
        this.previewLink({ x: linkSource.x, y: linkSource.y }, world);
        return;
      }

      // Grabbing a connector endpoint / waypoint / add-handle takes priority.
      const eh = this.hitEdgeHandle(world);
      if (eh && this.edgeSel) {
        if (eh.end) {
          wpEnd = eh.end; // drag the whole end of the arrow
        } else if (eh.add) {
          const e = this.doc.getEdge(this.edgeSel);
          const wps = (e?.waypoints ?? []).map((w) => ({ ...w }));
          wps.splice(eh.index, 0, { x: Math.round(world.x), y: Math.round(world.y) });
          this.cmd.setWaypoints(this.edgeSel, wps);
          wpIndex = eh.index;
        } else {
          wpIndex = eh.index;
        }
        wpEdge = this.edgeSel;
        mode = "wp";
        return;
      }

      const handle = this.hitHandle(world);
      if (handle) {
        mode = "resize";
        resizeHandle = handle;
        resizeStart = this.doc.getNode([...this.selection][0])!;
        return;
      }

      // Dragging out from anywhere along a hovered node's border starts an arrow,
      // anchored at that exact point on the object.
      const ch = this.hitConnectZone(world);
      if (ch && this.tool === "select") {
        mode = "link";
        linkQuick = true;
        linkSource = ch;
        this.previewLink({ x: ch.x, y: ch.y }, world);
        return;
      }

      const hit = this.hitNode(world);

      if (hit) {
        const groupSel = this.cmd.expandGroups([hit.id]); // clicking a member selects the group
        if (e.shiftKey) {
          const s = new Set(this.selection);
          const has = groupSel.every((id) => s.has(id));
          groupSel.forEach((id) => (has ? s.delete(id) : s.add(id)));
          this.setSelection([...s]);
        } else if (!this.selection.has(hit.id)) {
          this.setSelection(groupSel);
        }
        mode = "move";
        // Build the move set: selection (minus locked) + any framed contents.
        const ids = new Set(this.getSelection());
        for (const id of this.getSelection()) {
          const nn = this.doc.getNode(id);
          if (nn && nn.shape === "frame") for (const c of this.nodesInFrame(nn)) ids.add(c);
        }
        moveOrigin = [...ids]
          .map((id) => this.doc.getNode(id))
          .filter((n): n is SceneNode => !!n && !n.locked)
          .map((n) => ({ id: n.id, x: n.x, y: n.y }));
      } else {
        // No node under the cursor — try selecting a connector.
        const eid = this.hitEdge(world);
        if (eid) {
          this.setEdgeSelection(eid);
          mode = "idle";
        } else if (this.spaceHeld || this.tool !== "select") {
          // Hold Space (or a non-select tool) → pan the canvas.
          if (!e.shiftKey) this.setSelection([]);
          this.setEdgeSelection(null);
          mode = "pan";
        } else {
          // Drag on empty canvas → rubber-band (marquee) select.
          this.setEdgeSelection(null);
          marqueeBase = e.shiftKey ? [...this.selection] : [];
          if (!e.shiftKey) this.setSelection([]);
          marqueeStart = world;
          mode = "marquee";
        }
      }
    });

    el.addEventListener("pointermove", (e) => {
      const p = localXY(e);
      const dx = p.x - last.x;
      const dy = p.y - last.y;
      if (Math.abs(p.x - last.x) + Math.abs(p.y - last.y) > 0) dragged = true;
      const world = this.camera.screenToWorld(p.x, p.y);
      this.cursorCb?.(world);

      if (mode === "pan") {
        this.camera.panBy(dx, dy);
        this.markCamera();
      } else if (mode === "move") {
        let ddx = world.x - downWorld.x;
        let ddy = world.y - downWorld.y;
        // Snap the primary node's edges/centers to nearby objects; show guides.
        const prim = moveOrigin[0];
        const pn = prim && this.doc.getNode(prim.id);
        if (prim && pn) {
          const snap = this.computeSnap(
            prim.x + ddx,
            prim.y + ddy,
            pn.w,
            pn.h,
            new Set(moveOrigin.map((o) => o.id)),
          );
          ddx += snap.dx;
          ddy += snap.dy;
          this.drawGuides(snap.guides);
        }
        this.doc.transact(() => {
          for (const o of moveOrigin)
            this.cmd.moveNode(o.id, o.x + ddx, o.y + ddy);
        });
      } else if (mode === "resize" && resizeHandle && resizeStart) {
        this.applyResize(resizeStart, resizeHandle, world);
      } else if (mode === "create") {
        this.previewShape(toolShape(this.tool), downWorld, world);
      } else if (mode === "draw") {
        // Apple Pencil (and other high-rate pointers) coalesce many samples into
        // one move event; pull them all out so the stroke follows the real path
        // instead of one jagged point per frame. Drop near-duplicate samples.
        const samples = e.getCoalescedEvents?.() ?? [];
        const minWorld = 0.6 / this.camera.zoom; // ~0.6 screen px
        for (const ev of samples.length ? samples : [e]) {
          const lp = localXY(ev);
          const w = this.camera.screenToWorld(lp.x, lp.y);
          const m = strokePts.length;
          if (m >= 2) {
            const ex = w.x - strokePts[m - 2];
            const ey = w.y - strokePts[m - 1];
            if (ex * ex + ey * ey < minWorld * minWorld) continue;
          }
          strokePts.push(w.x, w.y);
        }
        this.previewStroke(strokePts);
      } else if (mode === "laser") {
        const samples = e.getCoalescedEvents?.() ?? [];
        for (const ev of samples.length ? samples : [e]) {
          const lp = localXY(ev);
          this.laserPts.push({ x: lp.x, y: lp.y });
        }
      } else if (mode === "erase") {
        // Erase along the whole swept path (coalesced samples catch fast drags).
        const samples = e.getCoalescedEvents?.() ?? [];
        for (const ev of samples.length ? samples : [e]) {
          const lp = localXY(ev);
          this.eraseAt(this.camera.screenToWorld(lp.x, lp.y));
        }
        this.drawEraserCursor(world);
      } else if (mode === "wp") {
        dragWaypoint(world);
      } else if (mode === "link") {
        this.previewLink(linkSource!, world);
      } else if (mode === "marquee" && marqueeStart) {
        this.drawMarquee(marqueeStart, world);
        const inside = this.nodesInRect(marqueeStart, world);
        this.setSelection([...new Set([...marqueeBase, ...inside])]);
      } else if (mode === "idle" && this.tool === "select") {
        // Hover: show connection points on the node under the cursor.
        const hit = this.hitNode(world);
        const id = hit && hit.shape !== "frame" && hit.shape !== "draw" ? hit.id : null;
        if (id !== this.hoveredId) {
          this.hoveredId = id;
          this.markScene();
        }
        this.hoverWorld = world;
        if (this.hoveredId) this.markScene(); // refresh the live connect anchor
        // Hover an annotated connector → one-line detail preview + pointer cursor.
        const eid = id ? null : this.hitEdge(world);
        this.updateEdgeTip(eid, localXY(e));
        el.style.cursor = this.hitConnectZone(world)
          ? "crosshair"
          : eid
            ? "pointer"
            : "default";
      } else if (mode === "idle" && this.tool === "eraser") {
        this.drawEraserCursor(world); // ring follows the pointer
      }
      last = p;
    });

    const endDrag = (e: PointerEvent) => {
      try {
        el.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      // a move that owns a layout should reflow it
      if (mode === "move") {
        this.clearPreview(); // remove alignment guides
        if (dragged)
          for (const id of this.getSelection()) this.cmd.reflowOwningLayout(id);
      } else if (mode === "create") {
        this.commitShape(downWorld, this.camera.screenToWorld(last.x, last.y), dragged);
      } else if (mode === "draw") {
        const stroke = this.cmd.createStroke(strokePts, this.inkColor, this.inkWidth);
        if (stroke) this.setSelection([]); // stay in the pen tool, ready for the next stroke
        strokePts = [];
        this.clearPreview();
      } else if (mode === "laser") {
        this.laserActive = false;
        this.laserReleaseT = performance.now(); // now the whole trail fades out
      } else if (mode === "erase") {
        this.clearPreview(); // drop the eraser ring
      } else if (mode === "link" && linkSource) {
        const src = linkSource;
        const world = this.camera.screenToWorld(last.x, last.y);
        const target = this.hitNode(world);
        // Ignore accidental taps that didn't actually drag anywhere.
        const dist = Math.hypot(world.x - src.x, world.y - src.y);
        // Miro-style quick-connect: dragged out from a node into empty space →
        // spawn a new connected node at the drop point and open it for typing.
        if (linkQuick && src.nodeId !== "" && !target && dist >= 14 / this.camera.zoom) {
          const source = this.doc.getNode(src.nodeId);
          const shape = quickConnectShape(source?.shape);
          const node = this.cmd.createNode({ shape, x: world.x, y: world.y });
          this.cmd.connect(src.nodeId, node.id, "flow");
          this.setSelection([node.id]);
          this.requestEdit(node.id);
          linkSource = null;
          linkQuick = false;
          this.clearPreview();
          mode = "idle";
          return;
        }
        // Released back on the node it started from: that's a wobbly drag on the
        // border handle, not an intended loop, so don't leave a self-arrow behind.
        const returnedToSource = src.nodeId !== "" && target?.id === src.nodeId;
        if (dist >= 6 / this.camera.zoom && !returnedToSource) {
          const ends: {
            sourceAnchor?: { fx: number; fy: number };
            targetAnchor?: { fx: number; fy: number };
            sourcePoint?: { x: number; y: number };
            targetPoint?: { x: number; y: number };
          } = {};
          // Source end: attached to its node, or a free open point.
          if (src.nodeId !== "") ends.sourceAnchor = { fx: src.fx!, fy: src.fy! };
          else ends.sourcePoint = { x: Math.round(src.x), y: Math.round(src.y) };
          // Target end: attach if released on an object, else leave it open-ended.
          if (target && target.id !== src.nodeId) ends.targetAnchor = cleanAnchor(freeAnchor(target, world));
          else ends.targetPoint = { x: Math.round(world.x), y: Math.round(world.y) };
          const edge = this.cmd.connect(src.nodeId, target ? target.id : "", "flow", ends);
          // A freehand endpoint inside an object would hide behind it — lift it.
          if (isInteriorAnchor(ends.sourceAnchor) || isInteriorAnchor(ends.targetAnchor))
            this.cmd.bringToFront([edge.id]);
          this.setEdgeSelection(edge.id); // select it so ends can be nudged or deleted
        }
        // Arrow tool makes one arrow, then returns to select for editing.
        if (this.tool === "connect") this.setTool("select");
        linkSource = null;
        this.clearPreview();
      } else if (mode === "wp" && wpEnd && wpEdge && dragged) {
        // Released an endpoint: attach to the object under it, else leave it open.
        const world = this.camera.screenToWorld(last.x, last.y);
        const node = this.hitNode(world);
        const e = this.doc.getEdge(wpEdge);
        const otherId = wpEnd === "source" ? e?.target : e?.source;
        if (node && node.id !== otherId) {
          const anchor = cleanAnchor(freeAnchor(node, world));
          this.cmd.setEdgeEndpoint(wpEdge, wpEnd, { node: node.id, anchor });
          if (isInteriorAnchor(anchor)) this.cmd.bringToFront([wpEdge]);
        }
      } else if (mode === "marquee") {
        this.clearPreview(); // remove the selection box; selection already applied live
      }
      mode = "idle";
      marqueeStart = null;
      marqueeBase = [];
      resizeHandle = null;
      resizeStart = null;
      wpEdge = null;
      wpEnd = null;
    };
    el.addEventListener("pointerup", endDrag);

    el.addEventListener("dblclick", (e) => {
      // Only the Select tool acts on double-click (create / edit). While drawing
      // (pen, eraser, a shape, or connect), a double-tap must do nothing — no
      // stray box.
      if (this.tool !== "select") return;
      const p = localXY(e);
      const world = this.camera.screenToWorld(p.x, p.y);
      // Double-click a waypoint to remove it (endpoints aren't removable).
      const eh = this.hitEdgeHandle(world);
      if (eh && !eh.add && !eh.end && this.edgeSel) {
        const edge = this.doc.getEdge(this.edgeSel);
        const wps = (edge?.waypoints ?? []).filter((_, i) => i !== eh.index);
        this.cmd.setWaypoints(this.edgeSel, wps);
        return;
      }
      const hit = this.hitNode(world);
      if (hit) {
        this.requestEdit(hit.id);
      } else {
        const n = this.cmd.createNode({ shape: "rounded", x: world.x, y: world.y });
        this.setSelection([n.id]);
        this.requestEdit(n.id);
      }
    });

    el.addEventListener("pointerleave", () => {
      this.hoverWorld = null;
      if (mode === "idle") this.clearPreview(); // drop the eraser hover-ring
      if (this.hoveredId) {
        this.hoveredId = null;
        this.markScene();
      }
      this.updateEdgeTip(null, { x: 0, y: 0 }); // hide connector preview
    });

    el.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const p = localXY(e);
        if (e.ctrlKey || e.metaKey) {
          const factor = Math.exp(-e.deltaY * 0.01);
          this.camera.zoomAt(p.x, p.y, factor);
        } else {
          this.camera.panBy(-e.deltaX, -e.deltaY);
        }
        this.markCamera();
      },
      { passive: false },
    );
  }

  /** Commit a drag-to-draw shape. A click (no drag) yields a default-size box. */
  private commitShape(a: Point, b: Point, dragged: boolean) {
    this.clearPreview();
    const shape = toolShape(this.tool);
    const def = shapeDefaults[shape];
    let rect = {
      x: Math.min(a.x, b.x),
      y: Math.min(a.y, b.y),
      w: Math.abs(b.x - a.x),
      h: Math.abs(b.y - a.y),
    };
    if (!dragged || (rect.w < 6 && rect.h < 6)) {
      rect = { x: a.x - def.w / 2, y: a.y - def.h / 2, w: def.w, h: def.h };
    }
    const node = this.cmd.createShape(shape, rect);
    this.setSelection([node.id]);
    this.setTool("select"); // shapes revert to select; the pen tool stays active
    this.requestEdit(node.id);
  }

  private applyResize(start: SceneNode, h: Handle, world: Point) {
    let { x, y, w } = start;
    const right = start.x + start.w;
    const bottom = start.y + start.h;
    let nx = x,
      ny = y,
      nw = w,
      nh = start.h;
    const min = 40;
    if (h.key === "se") {
      nw = Math.max(min, world.x - x);
      nh = Math.max(min, world.y - y);
    } else if (h.key === "ne") {
      nw = Math.max(min, world.x - x);
      ny = Math.min(world.y, bottom - min);
      nh = bottom - ny;
    } else if (h.key === "sw") {
      nx = Math.min(world.x, right - min);
      nw = right - nx;
      nh = Math.max(min, world.y - y);
    } else if (h.key === "nw") {
      nx = Math.min(world.x, right - min);
      ny = Math.min(world.y, bottom - min);
      nw = right - nx;
      nh = bottom - ny;
    }
    this.cmd.updateNode(start.id, {
      x: Math.round(nx),
      y: Math.round(ny),
      w: Math.round(nw),
      h: Math.round(nh),
    });
  }

  // ── viewport helpers ──────────────────────────────────────────────────────
  zoomToFit(padding = 80) {
    const nodes = this.doc.allNodes();
    if (nodes.length === 0) {
      this.camera.x = -this.host.clientWidth / 2;
      this.camera.y = -this.host.clientHeight / 2;
      this.camera.zoom = 1;
      this.markCamera();
      return;
    }
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const n of nodes) {
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + n.w);
      maxY = Math.max(maxY, n.y + n.h);
    }
    const w = maxX - minX + padding * 2;
    const h = maxY - minY + padding * 2;
    const sw = this.host.clientWidth || 1;
    const sh = this.host.clientHeight || 1;
    this.camera.zoom = Math.min(2, Math.min(sw / w, sh / h));
    this.camera.x = minX - padding - (sw / this.camera.zoom - w) / 2;
    this.camera.y = minY - padding - (sh / this.camera.zoom - h) / 2;
    this.markCamera();
  }

  zoomBy(factor: number) {
    this.camera.zoomAt(this.host.clientWidth / 2, this.host.clientHeight / 2, factor);
    this.markCamera();
  }

  /** Zoom to an absolute level (1 = 100%), centered on the viewport. */
  zoomTo(level: number) {
    this.zoomBy(level / this.camera.zoom);
  }

  // ── overview helpers (minimap) ─────────────────────────────────────────────
  contentBounds(): { minX: number; minY: number; maxX: number; maxY: number } | null {
    const nodes = this.doc.allNodes();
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

  viewportWorld(): { x: number; y: number; w: number; h: number } {
    return {
      x: this.camera.x,
      y: this.camera.y,
      w: this.app.screen.width / this.camera.zoom,
      h: this.app.screen.height / this.camera.zoom,
    };
  }

  /** Center the viewport on a world point. */
  panTo(cx: number, cy: number) {
    this.camera.x = cx - this.app.screen.width / this.camera.zoom / 2;
    this.camera.y = cy - this.app.screen.height / this.camera.zoom / 2;
    this.markCamera();
  }

  get pixiRenderer(): Renderer {
    return this.app.renderer;
  }
}

// ── geometry helpers ──────────────────────────────────────────────────────────
function center(n: SceneNode): Point {
  return { x: n.x + n.w / 2, y: n.y + n.h / 2 };
}

/** Point where the segment from n's center toward `toward` crosses n's border. */
/** World point for a free anchor expressed as fractions of the node's box. */
function anchorPoint(n: SceneNode, a: { fx: number; fy: number }): Point {
  return { x: n.x + a.fx * n.w, y: n.y + a.fy * n.h };
}

/** Shape a quick-connect spawns: mirror the source when it's a labelled box,
 *  else fall back to a plain rounded card (frames/images/strokes/text). */
function quickConnectShape(src?: SceneNode["shape"]): NodeShape {
  const mirror: NodeShape[] = ["topic", "rect", "rounded", "ellipse", "diamond", "note", "sticky"];
  return src && mirror.includes(src) ? src : "rounded";
}

/** Shortest distance from a point to the node's rectangular border. */
/** True when point `p` lies within `r` of any segment of a freehand stroke. */
function strokeNear(n: SceneNode, p: Point, r: number): boolean {
  const pts = n.points;
  if (!pts || pts.length < 2) return false;
  const r2 = r * r;
  if (pts.length < 4) {
    const dx = p.x - (n.x + pts[0]);
    const dy = p.y - (n.y + pts[1]);
    return dx * dx + dy * dy <= r2;
  }
  for (let i = 0; i + 3 < pts.length; i += 2) {
    if (distToSegSq(p.x, p.y, n.x + pts[i], n.y + pts[i + 1], n.x + pts[i + 2], n.y + pts[i + 3]) <= r2)
      return true;
  }
  return false;
}

function distToSegSq(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const ex = px - (ax + t * dx);
  const ey = py - (ay + t * dy);
  return ex * ex + ey * ey;
}

function distToPerimeter(n: SceneNode, p: Point): number {
  const left = n.x,
    right = n.x + n.w,
    top = n.y,
    bottom = n.y + n.h;
  const inside = p.x >= left && p.x <= right && p.y >= top && p.y <= bottom;
  if (inside) return Math.min(p.x - left, right - p.x, p.y - top, bottom - p.y);
  const cx = Math.max(left, Math.min(right, p.x));
  const cy = Math.max(top, Math.min(bottom, p.y));
  return Math.hypot(p.x - cx, p.y - cy);
}

/** True when an anchor sits well inside an object (not hugging an edge). Such an
 *  arrow is lifted above objects so its freehand endpoint stays visible. */
function isInteriorAnchor(a?: { fx: number; fy: number }): boolean {
  if (!a) return false;
  const m = 0.15;
  return a.fx > m && a.fx < 1 - m && a.fy > m && a.fy < 1 - m;
}

/** Snap a free anchor to a clean point (edge-midpoints, corners, or center) when
 *  it lands near one — so most connectors attach tidily, while an intentional
 *  off-point drop stays exactly where you put it. */
function cleanAnchor(a: { fx: number; fy: number }): { fx: number; fy: number } {
  const snap = (v: number) => {
    for (const t of [0, 0.5, 1]) if (Math.abs(v - t) < 0.16) return t;
    return v;
  };
  return { fx: snap(a.fx), fy: snap(a.fy) };
}

/** The exact point under `p`, clamped to the box, as fractions [0..1] — no border snap.
 *  Lets a connector attach freehand anywhere on an object, including its middle. */
function freeAnchor(n: SceneNode, p: Point): { fx: number; fy: number } {
  return {
    fx: n.w ? Math.max(0, Math.min(1, (p.x - n.x) / n.w)) : 0.5,
    fy: n.h ? Math.max(0, Math.min(1, (p.y - n.y) / n.h)) : 0.5,
  };
}

/** Nearest point on the node's border to `p`, as fractions [0..1] of its box. */
function perimeterAnchor(n: SceneNode, p: Point): { fx: number; fy: number } {
  const left = n.x,
    right = n.x + n.w,
    top = n.y,
    bottom = n.y + n.h;
  const cx = Math.max(left, Math.min(right, p.x));
  const cy = Math.max(top, Math.min(bottom, p.y));
  // Snap the clamped point onto whichever edge it is closest to.
  const dl = cx - left,
    dr = right - cx,
    dt = cy - top,
    db = bottom - cy;
  const m = Math.min(dl, dr, dt, db);
  let px = cx,
    py = cy;
  if (m === dl) px = left;
  else if (m === dr) px = right;
  else if (m === dt) py = top;
  else py = bottom;
  return {
    fx: n.w ? (px - n.x) / n.w : 0.5,
    fy: n.h ? (py - n.y) / n.h : 0.5,
  };
}

// ── SVG export helpers ─────────────────────────────────────────────────────
function hex(n: number): string {
  return "#" + ((n >>> 0) & 0xffffff).toString(16).padStart(6, "0");
}
function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
function arrowheadSVG(
  tip: Point,
  from: Point,
  color: string,
  len: number,
  halfW: number,
  style: NonNullable<SceneEdge["arrowHead"]>,
  width: number,
): string {
  const dx = tip.x - from.x;
  const dy = tip.y - from.y;
  const d = Math.hypot(dx, dy) || 1;
  const ux = dx / d;
  const uy = dy / d;
  const px = -uy;
  const py = ux;
  const bx = tip.x - ux * len;
  const by = tip.y - uy * len;
  const ax = bx + px * halfW;
  const ay = by + py * halfW;
  const cx = bx - px * halfW;
  const cy = by - py * halfW;
  if (style === "open")
    return `<polyline points="${ax},${ay} ${tip.x},${tip.y} ${cx},${cy}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`;
  if (style === "diamond") {
    const mx = tip.x - ux * (len / 2);
    const my = tip.y - uy * (len / 2);
    return `<polygon points="${tip.x},${tip.y} ${mx + px * halfW},${my + py * halfW} ${bx},${by} ${mx - px * halfW},${my - py * halfW}" fill="${color}"/>`;
  }
  if (style === "circle")
    return `<circle cx="${tip.x - ux * halfW}" cy="${tip.y - uy * halfW}" r="${halfW}" fill="${color}"/>`;
  return `<polygon points="${tip.x},${tip.y} ${ax},${ay} ${cx},${cy}" fill="${color}"/>`;
}

function borderPoint(n: SceneNode, toward: Point): Point {
  const c = center(n);
  const dx = toward.x - c.x;
  const dy = toward.y - c.y;
  if (dx === 0 && dy === 0) return c;
  const hw = n.w / 2;
  const hh = n.h / 2;
  // Intersect the ray from the center with the node's ACTUAL outline, so arrows
  // touch the shape cleanly instead of stopping at the bounding box (which for a
  // diamond/ellipse leaves a gap where the corner sticks out past the shape).
  let scale: number;
  if (n.shape === "diamond") {
    scale = 1 / (Math.abs(dx) / hw + Math.abs(dy) / hh); // rhombus |x|/hw+|y|/hh=1
  } else if (n.shape === "ellipse") {
    scale = 1 / Math.hypot(dx / hw, dy / hh); // ellipse (x/hw)^2+(y/hh)^2=1
  } else {
    scale = 1 / Math.max(Math.abs(dx) / hw, Math.abs(dy) / hh); // rectangle
  }
  return { x: c.x + dx * scale, y: c.y + dy * scale };
}

/** Unit vector, or null for a zero-length input. */
function unit(dx: number, dy: number): Point | null {
  const m = Math.hypot(dx, dy);
  return m < 1e-6 ? null : { x: dx / m, y: dy / m };
}

/** Catmull-Rom → cubic-bezier segments for a smooth curve through all points. */
function catmullRom(pts: Point[]): { c1: Point; c2: Point; p: Point }[] {
  const segs: { c1: Point; c2: Point; p: Point }[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] ?? pts[i + 1];
    segs.push({
      c1: { x: p1.x + (p2.x - p0.x) / 6, y: p1.y + (p2.y - p0.y) / 6 },
      c2: { x: p2.x - (p3.x - p1.x) / 6, y: p2.y - (p3.y - p1.y) / 6 },
      p: p2,
    });
  }
  return segs;
}

function bezierPoint(p0: Point, c1: Point, c2: Point, p1: Point, t: number): Point {
  const u = 1 - t;
  const a = u * u * u,
    b = 3 * u * u * t,
    c = 3 * u * t * t,
    d = t * t * t;
  return {
    x: a * p0.x + b * c1.x + c * c2.x + d * p1.x,
    y: a * p0.y + b * c1.y + c * c2.y + d * p1.y,
  };
}

/** Shorten a polyline by `len` from one end (so an arrowhead can sit there). */
function retract(poly: Point[], fromEnd: boolean, len: number) {
  let rem = len;
  while (poly.length >= 2 && rem > 0) {
    const a = fromEnd ? poly[poly.length - 1] : poly[0];
    const b = fromEnd ? poly[poly.length - 2] : poly[1];
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    const d = Math.hypot(dx, dy) || 1;
    if (d >= rem) {
      const np = { x: a.x - (dx / d) * rem, y: a.y - (dy / d) * rem };
      if (fromEnd) poly[poly.length - 1] = np;
      else poly[0] = np;
      rem = 0;
    } else {
      rem -= d;
      if (fromEnd) poly.pop();
      else poly.shift();
    }
  }
}

/** Distance from point p to segment ab. */
function distToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const cx = a.x + t * dx;
  const cy = a.y + t * dy;
  return Math.hypot(p.x - cx, p.y - cy);
}

function handlesFor(n: SceneNode): Handle[] {
  return [
    { key: "nw", x: n.x, y: n.y },
    { key: "ne", x: n.x + n.w, y: n.y },
    { key: "sw", x: n.x, y: n.y + n.h },
    { key: "se", x: n.x + n.w, y: n.y + n.h },
  ];
}
