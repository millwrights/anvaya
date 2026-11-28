// Export the diagram as a step-by-step PDF document, in the same spirit as the
// Confluence page: the diagram image, a components table, and a numbered walk
// through every connection (A → B) with its structured fields and notes.
//
// No PDF library is bundled. We render a print-only layer into the app and call
// `window.print()`; on the desktop app Tauri routes that to the native print
// panel, whose "Save as PDF" produces a real, selectable-text PDF.

import type { SceneEdge, SceneNode } from "@/document/types";
import { edgeHasDetail } from "@/document/types";
import { tagText } from "@/document/tags";

const LAYER_ID = "anvaya-pdf-layer";
const STYLE_ID = "anvaya-pdf-style";

const esc = (s: string) =>
  String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

function nodeType(n: SceneNode): string {
  if (n.shape === "icon") return "Service / component";
  const map: Record<string, string> = {
    rounded: "Process",
    rect: "Box",
    ellipse: "Start / end",
    diamond: "Decision",
    note: "Note",
    sticky: "Sticky",
    topic: "Idea",
    frame: "Group",
    text: "Label",
  };
  return map[n.shape] ?? n.shape;
}

const nodeName = (n: SceneNode) => n.text.trim() || nodeType(n);

const PRINT_CSS = `
#${LAYER_ID} { display: none; }
@media print {
  body > *:not(#${LAYER_ID}) { display: none !important; }
  #${LAYER_ID} { display: block !important; }
  @page { size: A4; margin: 18mm 16mm; }
}
#${LAYER_ID} {
  color: #1d1b17; background: #fff;
  font: 11pt/1.5 -apple-system, "Helvetica Neue", Arial, sans-serif;
}
#${LAYER_ID} .pdf-cover { border-bottom: 2px solid #1d1b17; padding-bottom: 10px; margin-bottom: 18px; }
#${LAYER_ID} .pdf-kicker { font-size: 9pt; letter-spacing: .08em; text-transform: uppercase; color: #6b665c; }
#${LAYER_ID} h1 { font-size: 22pt; margin: 4px 0 6px; }
#${LAYER_ID} h2 { font-size: 14pt; margin: 22px 0 8px; border-bottom: 1px solid #d8d3c7; padding-bottom: 4px; break-after: avoid; }
#${LAYER_ID} h3 { font-size: 11.5pt; margin: 16px 0 4px; break-after: avoid; }
#${LAYER_ID} p { margin: 4px 0 8px; }
#${LAYER_ID} .pdf-diagram { width: 100%; text-align: center; margin: 8px 0 4px; padding: 12px; border-radius: 4px; break-inside: avoid; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
#${LAYER_ID} .pdf-diagram img { max-width: 100%; max-height: 220mm; }
#${LAYER_ID} .pdf-caption { font-size: 9pt; color: #6b665c; text-align: center; }
#${LAYER_ID} table { width: 100%; border-collapse: collapse; margin: 6px 0 10px; font-size: 10pt; break-inside: auto; }
#${LAYER_ID} tr { break-inside: avoid; }
#${LAYER_ID} th, #${LAYER_ID} td { border: 1px solid #d8d3c7; padding: 5px 8px; text-align: left; vertical-align: top; }
#${LAYER_ID} th { background: #f3f0e8; font-weight: 600; }
#${LAYER_ID} .pdf-step { border: 1px solid #d8d3c7; border-left: 4px solid #1d1b17; border-radius: 4px; padding: 10px 12px; margin: 12px 0; break-inside: avoid; }
#${LAYER_ID} .pdf-step-head { font-weight: 600; font-size: 11.5pt; }
#${LAYER_ID} .pdf-step-num { display: inline-block; min-width: 26px; color: #6b665c; }
#${LAYER_ID} .pdf-arrow { color: #6b665c; }
#${LAYER_ID} .pdf-label { font-style: italic; color: #4a463e; }
#${LAYER_ID} .pdf-notes { white-space: pre-wrap; background: #faf8f3; border-radius: 3px; padding: 6px 8px; margin-top: 6px; }
#${LAYER_ID} .pdf-foot { margin-top: 24px; font-size: 9pt; color: #6b665c; border-top: 1px solid #d8d3c7; padding-top: 6px; }
`;

/**
 * Build the printable HTML body (without the image, which is injected separately
 * so it can be an async PNG render). `imageSrc` is a data URL, or "" to omit it.
 */
export function buildPdfHtml(
  title: string,
  nodes: SceneNode[],
  edges: SceneEdge[],
  imageSrc: string,
  figureColor: string,
): string {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const components = nodes.filter((n) => n.shape !== "draw" && n.shape !== "frame" && n.shape !== "text");
  const connections = edges.filter((e) => byId.has(e.source) && byId.has(e.target));
  const date = new Date().toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });

  const out: string[] = [];

  out.push(
    `<div class="pdf-cover"><div class="pdf-kicker">Anvaya · Architecture breakdown · ${esc(date)}</div>` +
      `<h1>${esc(title.trim() || "Untitled diagram")}</h1>` +
      `<p>${components.length} component${components.length === 1 ? "" : "s"} · ` +
      `${connections.length} connection${connections.length === 1 ? "" : "s"}</p></div>`,
  );

  out.push(`<h2>1. Diagram</h2>`);
  if (imageSrc) {
    out.push(
      `<div class="pdf-diagram" style="background:${figureColor}"><img src="${imageSrc}" alt="Diagram" /></div>` +
        `<div class="pdf-caption">Figure 1. ${esc(title.trim() || "Diagram")}</div>`,
    );
  } else {
    out.push(`<p><em>Diagram image could not be rendered.</em></p>`);
  }

  out.push(`<h2>2. Components</h2>`);
  if (!components.length) {
    out.push(`<p><em>No components in this diagram.</em></p>`);
  } else {
    out.push(
      `<table><thead><tr><th style="width:6%">#</th><th>Component</th><th style="width:18%">Type</th><th style="width:30%">Tags</th></tr></thead><tbody>` +
        components
          .map(
            (n, i) =>
              `<tr><td>${i + 1}</td><td><strong>${esc(nodeName(n))}</strong></td><td>${esc(nodeType(n))}</td><td>${esc(tagText(n.tags))}</td></tr>`,
          )
          .join("") +
        `</tbody></table>`,
    );
  }

  out.push(`<h2>3. Step-by-step connections</h2>`);
  if (!connections.length) {
    out.push(`<p><em>No connections in this diagram.</em></p>`);
  } else {
    out.push(
      `<p>Each step below describes one connection, in the order it appears in the diagram. ` +
        `Read the steps top to bottom to follow the flow.</p>`,
    );
    connections.forEach((e, i) => {
      const a = nodeName(byId.get(e.source)!);
      const b = nodeName(byId.get(e.target)!);
      const label = e.label.trim();
      out.push(`<div class="pdf-step">`);
      out.push(
        `<div class="pdf-step-head"><span class="pdf-step-num">${i + 1}.</span>` +
          `${esc(a)} <span class="pdf-arrow">→</span> ${esc(b)}</div>`,
      );
      out.push(
        label
          ? `<p><strong>${esc(a)}</strong> connects to <strong>${esc(b)}</strong> ` +
              `<span class="pdf-label">(${esc(label)})</span>.</p>`
          : `<p><strong>${esc(a)}</strong> connects to <strong>${esc(b)}</strong>.</p>`,
      );

      const d = e.detail;
      if (edgeHasDetail(e) && d) {
        const fields = (d.fields ?? []).filter((f) => f.k.trim() || f.v.trim());
        if (fields.length) {
          out.push(
            `<table><thead><tr><th style="width:32%">Field</th><th>Value</th></tr></thead><tbody>` +
              fields.map((f) => `<tr><td>${esc(f.k)}</td><td>${esc(f.v)}</td></tr>`).join("") +
              `</tbody></table>`,
          );
        }
        const notes = (d.notes ?? "").trim();
        if (notes) out.push(`<div class="pdf-notes">${esc(notes)}</div>`);
      }
      out.push(`</div>`);
    });
  }

  out.push(
    `<div class="pdf-foot">Generated from Anvaya · ${components.length} components, ${connections.length} connections · ${esc(date)}</div>`,
  );
  return out.join("\n");
}

/** Blob → data URL, so the PNG is embedded inline in the print layer. */
function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

/**
 * Render the document into a print-only layer and open the print dialog. The
 * caller passes an image renderer so this module stays independent of the engine.
 */
export async function printDiagramPdf(
  title: string,
  nodes: SceneNode[],
  edges: SceneEdge[],
  renderImage: () => Promise<Blob | null>,
  figureColor: string,
): Promise<void> {
  let imageSrc = "";
  try {
    const blob = await renderImage();
    if (blob) imageSrc = await blobToDataUrl(blob);
  } catch {
    /* fall back to a text-only document */
  }

  document.getElementById(LAYER_ID)?.remove();
  document.getElementById(STYLE_ID)?.remove();

  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = PRINT_CSS;
  document.head.appendChild(style);

  const layer = document.createElement("div");
  layer.id = LAYER_ID;
  layer.innerHTML = buildPdfHtml(title, nodes, edges, imageSrc, figureColor);
  document.body.appendChild(layer);

  const cleanup = () => {
    layer.remove();
    style.remove();
    window.removeEventListener("afterprint", cleanup);
  };
  window.addEventListener("afterprint", cleanup);
  // Safety net in case the print dialog never reports completion.
  setTimeout(() => {
    if (document.getElementById(LAYER_ID)) cleanup();
  }, 120_000);

  // Let the image decode before the print pass lays out the page.
  const img = layer.querySelector("img");
  if (img && !img.complete) {
    await new Promise<void>((res) => {
      img.onload = () => res();
      img.onerror = () => res();
    });
  }
  // In the desktop app window.print() is routed through Tauri and returns a promise
  // that rejects when the print permission is missing; surface that instead of
  // failing silently.
  const result = window.print() as unknown;
  if (result instanceof Promise) {
    result.catch((err) => {
      console.error("[anvaya] print failed:", err);
      cleanup();
    });
  }
}
