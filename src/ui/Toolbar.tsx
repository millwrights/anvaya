import { useEffect, useState } from "react";
import { useApp } from "@/app/store";
import { commands, doc } from "@/app/session";
import { renameCurrentDiagram } from "@/workspace/backend";
import { LiveButton } from "./LiveButton";
import { InsertMenu } from "./InsertMenu";
import { ModeMenu } from "./ModeMenu";
import { LayoutMenu } from "./LayoutMenu";
import { ExportMenu } from "./ExportMenu";
import { ViewMenu } from "./ViewMenu";
import { ToolDropdown, type ToolChoice } from "./ToolDropdown";
import type { Tool } from "@/canvas/CanvasEngine";

// Shapes and text are grouped; the keyboard shortcuts are unchanged.
const SHAPES: ToolChoice[] = [
  { id: "rect", glyph: "▭", label: "Box", key: "R" },
  { id: "ellipse", glyph: "◯", label: "Circle / oval", key: "O" },
  { id: "diamond", glyph: "◇", label: "Diamond", key: "D" },
  { id: "sticky", glyph: "🟨", label: "Sticky note", key: "S" },
  { id: "frame", glyph: "⛶", label: "Frame / section", key: "F" },
  { id: "text", glyph: "T", label: "Text", key: "T" },
];
const DRAW: ToolChoice[] = [
  { id: "pen", glyph: "✎", label: "Pen", key: "P" },
  { id: "laser", glyph: "🔦", label: "Laser pointer (trail fades)", key: "L" },
  { id: "eraser", glyph: "🧽", label: "Eraser", key: "E" },
];

export function Toolbar() {
  const engine = useApp((s) => s.engine);
  const setChatOpen = useApp((s) => s.setChatOpen);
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
        <button
          className={`tb icon ${tool === "select" ? "active" : ""}`}
          onClick={() => engine?.setTool("select")}
          title="Select (V)"
        >
          ⬉
        </button>
        <ToolDropdown title="Shapes" choices={SHAPES} tool={tool} onPick={(id) => engine?.setTool(id)} />
        <ToolDropdown title="Draw" choices={DRAW} tool={tool} onPick={(id) => engine?.setTool(id)} />
        <button
          className={`tb icon ${tool === "connect" ? "active" : ""}`}
          onClick={() => engine?.setTool("connect")}
          title="Connect (C)"
        >
          ↳
        </button>
      </div>

      <div className="toolgroup">
        <button className="tb icon" onClick={() => commands.undo()} title="Undo (⌘Z)" aria-label="Undo">
          ↶
        </button>
        <button className="tb icon" onClick={() => commands.redo()} title="Redo (⇧⌘Z)" aria-label="Redo">
          ↷
        </button>
      </div>

      <ModeMenu />
      <LayoutMenu />
      <InsertMenu />

      <button className="tb ai-btn" onClick={() => setChatOpen(true)} title="Chat with AI to create or change this diagram">
        ✨ AI
      </button>

      <span className="spacer" data-tauri-drag-region />

      <LiveButton />
      <ExportMenu />
      <ViewMenu />
    </div>
  );
}
