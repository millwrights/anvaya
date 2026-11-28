import type { SceneEdge, SceneNode } from "@/document/types";
import type { CanvasEngine } from "@/canvas/CanvasEngine";
import { isTauri } from "@/workspace/tauri";
import { commands, doc } from "./session";

// A simple in-app clipboard for nodes (and edges wholly within the copied set).
let clip: { nodes: SceneNode[]; edges: SceneEdge[] } = { nodes: [], edges: [] };

export function copySelection(engine: CanvasEngine) {
  const ids = new Set(engine.getSelection());
  if (ids.size === 0) return;
  clip = {
    nodes: [...ids].map((id) => doc.getNode(id)).filter(Boolean) as SceneNode[],
    edges: doc.allEdges().filter((e) => ids.has(e.source) && ids.has(e.target)),
  };
  // Copying boxes replaces whatever image was on the system clipboard, so a
  // stale image can't shadow the boxes on the next paste.
  if (isTauri) void import("@tauri-apps/plugin-clipboard-manager").then((m) => m.clear()).catch(() => {});
}

function pasteBoxes(engine: CanvasEngine): boolean {
  if (clip.nodes.length === 0) return false;
  const ids = commands.insertClones(clip.nodes, clip.edges, 24, 24);
  engine.setSelection(ids);
  return true;
}

/** Centre of the visible canvas, in world space. */
function viewportCenter(engine: CanvasEngine) {
  const v = engine.viewportWorld();
  return { x: v.x + v.w / 2, y: v.y + v.h / 2 };
}

/** Raw RGBA pixels from the native clipboard → a PNG file the engine can place. */
async function rgbaToPngFile(img: {
  size(): Promise<{ width: number; height: number }>;
  rgba(): Promise<Uint8Array>;
}): Promise<File> {
  const { width, height } = await img.size();
  const pixels = await img.rgba();
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("No 2D context for clipboard image");
  ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("PNG encode failed"))), "image/png"),
  );
  return new File([blob], "pasted.png", { type: "image/png" });
}

/** Place an SVG string on the canvas as a vector icon, centred in the view. */
function placeSvgIcon(engine: CanvasEngine, svg: string) {
  const c = viewportCenter(engine);
  const n = commands.createIcon(svg, c.x, c.y, 96);
  engine.setSelection([n.id]);
}

/**
 * Cmd+V. Priority: an image on the system clipboard (copied from a browser or
 * another app), then boxes copied inside Anvaya, then SVG markup as text.
 * The desktop webview doesn't reliably deliver the native `paste` event, so this
 * reads the clipboard directly through the native plugin.
 */
export async function pasteFromClipboard(engine: CanvasEngine): Promise<void> {
  if (isTauri) {
    const m = await import("@tauri-apps/plugin-clipboard-manager");
    try {
      const img = await m.readImage();
      engine.addImageFile(await rgbaToPngFile(img), viewportCenter(engine));
      return;
    } catch {
      /* no image on the clipboard */
    }
    if (pasteBoxes(engine)) return;
    try {
      const text = await m.readText();
      if (text.includes("<svg")) placeSvgIcon(engine, text);
    } catch {
      /* nothing usable */
    }
    return;
  }

  // Browser build: the async clipboard API.
  if (pasteBoxes(engine)) return;
  try {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const type = item.types.find((t) => t.startsWith("image/"));
      if (!type) continue;
      const blob = await item.getType(type);
      engine.addImageFile(new File([blob], "pasted", { type }), viewportCenter(engine));
      return;
    }
    const text = await navigator.clipboard.readText();
    if (text.includes("<svg")) placeSvgIcon(engine, text);
  } catch {
    /* clipboard access denied or empty */
  }
}
