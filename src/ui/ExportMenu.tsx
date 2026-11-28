import { useRef, useState } from "react";
import { useApp } from "@/app/store";
import { doc } from "@/app/session";
import { downloadBlob, downloadDocument, slug } from "@/workspace/serialize";
import { exportExcalidraw, importExcalidraw } from "@/workspace/excalidraw";
import { printDiagramPdf } from "@/workspace/pdf";
import { PRESETS } from "@/document/theme";

type ExportBg = "black" | "white";

// The export background's canvas colour, from the matching built-in theme.
const bgHex = (bg: ExportBg) => {
  const c = PRESETS[bg === "white" ? "light" : "dark"].canvas.canvasBg;
  return "#" + c.toString(16).padStart(6, "0");
};

// Export the current diagram as a high-resolution image, a vector SVG, or the
// raw .anvaya document.
export function ExportMenu() {
  const engine = useApp((s) => s.engine);
  const setConfluenceOpen = useApp((s) => s.setConfluenceOpen);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [bg, setBg] = useState<ExportBg>("white");
  const fileRef = useRef<HTMLInputElement>(null);

  const fname = (ext: string) => `${slug(doc.title())}.${ext}`;

  const excalidraw = () => {
    downloadBlob(new Blob([exportExcalidraw()], { type: "application/json" }), fname("excalidraw"));
    setOpen(false);
  };

  const onImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ""; // allow re-selecting the same file
    if (!file || !engine) return;
    try {
      importExcalidraw(engine, await file.text());
    } catch (err) {
      console.error("[anvaya] Excalidraw import failed:", err);
    }
    setOpen(false);
  };

  const raster = async (format: "png" | "jpeg") => {
    if (!engine || busy) return;
    setBusy(true);
    try {
      const blob = await engine.exportImage(format, 3, bg);
      if (blob) downloadBlob(blob, fname(format === "jpeg" ? "jpg" : "png"));
    } finally {
      setBusy(false);
      setOpen(false);
    }
  };

  const pdf = async () => {
    if (!engine || busy) return;
    setOpen(false);
    setBusy(true);
    try {
      await printDiagramPdf(
        doc.title(),
        doc.allNodes(),
        doc.allEdges(),
        () => engine.exportImage("png", 2, bg),
        bgHex(bg),
      );
    } catch (err) {
      console.error("[anvaya] PDF export failed:", err);
    } finally {
      setBusy(false);
    }
  };

  const svg = () => {
    if (!engine) return;
    const markup = engine.exportSVG(bg);
    downloadBlob(new Blob([markup], { type: "image/svg+xml" }), fname("svg"));
    setOpen(false);
  };

  const json = () => {
    downloadDocument(doc.toJSON());
    setOpen(false);
  };

  return (
    <div className="export-menu">
      <button className="tb" onClick={() => setOpen((o) => !o)} disabled={busy}>
        {busy ? "Exporting…" : "Export"}
      </button>
      {open && (
        <>
          <div className="ins-scrim" onClick={() => setOpen(false)} />
          <div className="ins-pop export-pop">
            <div className="ins-head">Export as</div>
            <div className="export-bg" role="group" aria-label="Image background">
              <span>Background</span>
              {(["white", "black"] as const).map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-pressed={bg === c}
                  onClick={() => setBg(c)}
                >
                  {c === "white" ? "White" : "Black"}
                </button>
              ))}
            </div>
            <button className="ins-item" onClick={() => void raster("png")}>
              🖼️ PNG · high-res
            </button>
            <button className="ins-item" onClick={() => void raster("jpeg")}>
              📷 JPEG · high-res
            </button>
            <button className="ins-item" onClick={svg}>
              ✒️ SVG · vector
            </button>
            <button className="ins-item" onClick={() => void pdf()}>
              📄 PDF · step-by-step
            </button>
            <div className="ins-sep" />
            <button className="ins-item" onClick={json}>
              🗂️ Anvaya file
            </button>
            <button className="ins-item" onClick={excalidraw}>
              🎨 Excalidraw file
            </button>
            <div className="ins-sep" />
            <button
              className="ins-item"
              onClick={() => {
                setConfluenceOpen(true);
                setOpen(false);
              }}
            >
              📘 Publish to Confluence…
            </button>
            <div className="ins-sep" />
            <button className="ins-item" onClick={() => fileRef.current?.click()}>
              📥 Import Excalidraw…
            </button>
          </div>
        </>
      )}
      <input
        ref={fileRef}
        type="file"
        accept=".excalidraw,application/json"
        style={{ display: "none" }}
        onChange={onImportFile}
      />
    </div>
  );
}
