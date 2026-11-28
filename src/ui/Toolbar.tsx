import { useEffect, useState } from "react";
import { useApp } from "@/app/store";
import { commands, doc } from "@/app/session";
import { renameCurrentDiagram } from "@/workspace/backend";
import { LiveButton } from "./LiveButton";
import { InsertMenu } from "./InsertMenu";
import { ModeMenu } from "./ModeMenu";
import { spacingNotice } from "@/canvas/spacing";
import { arrangeNotice } from "@/canvas/arrange";
import { ThemeMenu } from "./ThemeMenu";
import { ExportMenu } from "./ExportMenu";
import type { Tool } from "@/canvas/CanvasEngine";

const TOOLS: { id: Tool; glyph: string; label: string; key: string }[] = [
  { id: "select", glyph: "⬉", label: "Select", key: "V" },
  { id: "pen", glyph: "✎", label: "Pen (draw)", key: "P" },
  { id: "laser", glyph: "🔦", label: "Laser pointer (trail fades)", key: "L" },
  { id: "eraser", glyph: "🧽", label: "Eraser", key: "E" },
  { id: "rect", glyph: "▭", label: "Box", key: "R" },
  { id: "ellipse", glyph: "◯", label: "Circle / oval", key: "O" },
  { id: "diamond", glyph: "◇", label: "Diamond", key: "D" },
  { id: "sticky", glyph: "🟨", label: "Sticky note", key: "S" },
  { id: "frame", glyph: "⛶", label: "Frame / section", key: "F" },
  { id: "text", glyph: "T", label: "Text", key: "T" },
  { id: "connect", glyph: "↳", label: "Connect", key: "C" },
];

export function Toolbar() {
  const engine = useApp((s) => s.engine);
  const setPaletteOpen = useApp((s) => s.setPaletteOpen);
  const setChatOpen = useApp((s) => s.setChatOpen);
  const setNotice = useApp((s) => s.setNotice);
  const fixSpacing = () => {
    if (!engine) return;
    setNotice(spacingNotice(engine.tidySpacing()));
  };
  const autoArrange = () => {
    if (!engine) return;
    setNotice(arrangeNotice(engine.autoArrange()));
  };
  const setIconsOpen = useApp((s) => s.setIconsOpen);
  const iconsOpen = useApp((s) => s.iconsOpen);
  const toggleSidebar = useApp((s) => s.toggleSidebar);
  const [tool, setTool] = useState<Tool>("select");
  const [title, setTitle] = useState(doc.title());
  const [renaming, setRenaming] = useState(false);

  const commitTitle = (v: string) => {
    const t = v.trim() || "Untitled";
    renameCurrentDiagram(t);
    setTitle(t);
    setRenaming(false);
  };

  useEffect(() => {
    if (!engine) return;
    return engine.subscribe(() => {
      setTool(engine.tool);
      setTitle(doc.title());
    });
  }, [engine]);

  return (
    <div className="toolbar" data-tauri-drag-region>
      <span className="brand" data-tauri-drag-region>
        Anvaya{" "}
        {renaming ? (
          <input
            className="brand-edit"
            autoFocus
            defaultValue={title}
            onFocus={(e) => e.target.select()}
            onBlur={(e) => commitTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
              else if (e.key === "Escape") setRenaming(false);
              e.stopPropagation();
            }}
          />
        ) : (
          <small
            className="brand-title"
            title="Click to rename this diagram"
            onClick={() => setRenaming(true)}
          >
            {title}
          </small>
        )}
      </span>

      <button className="tb icon" onClick={toggleSidebar} title="Toggle sidebar">
        ☰
      </button>

      <div className="toolgroup">
        {TOOLS.map((t) => (
          <button
            key={t.id}
            className={`tb icon ${tool === t.id ? "active" : ""}`}
            onClick={() => engine?.setTool(t.id)}
            title={`${t.label} (${t.key})`}
          >
            {t.glyph}
          </button>
        ))}
      </div>

      <ModeMenu />
      <button className="tb" onClick={fixSpacing} title="Move overlapping shapes apart (one undo step)">
        ⊞ Fix spacing
      </button>
      <button className="tb" onClick={autoArrange} title="Lay the diagram out in tiers, top to bottom (one undo step)">
        ☰ Auto-arrange
      </button>

      <button className="tb" onClick={() => commands.undo()}>
        Undo
      </button>
      <button className="tb" onClick={() => commands.redo()}>
        Redo
      </button>

      <InsertMenu />

      <button
        className={`tb ${iconsOpen ? "active" : ""}`}
        onClick={() => setIconsOpen(!iconsOpen)}
        title="Icon library & SVG import"
      >
        ⬡ Icons
      </button>

      <button className="tb ai-btn" onClick={() => setChatOpen(true)} title="Chat with AI to create or change this diagram">
        ✨ AI
      </button>

      <span className="spacer" data-tauri-drag-region />

      <LiveButton />
      <ThemeMenu />
      <button className="tb" onClick={() => engine?.zoomToFit()}>
        Fit
      </button>
      <ExportMenu />
      <button className="tb" onClick={() => setPaletteOpen(true)}>
        Commands <kbd>⌘K</kbd>
      </button>
    </div>
  );
}
