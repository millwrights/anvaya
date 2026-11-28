import { useState } from "react";
import type { Tool } from "@/canvas/CanvasEngine";

export interface ToolChoice {
  id: Tool;
  glyph: string;
  label: string;
  key: string;
}

// A tool group in the toolbar: shows the tool you last picked from it, and opens
// a small list of the others. Keyboard shortcuts still work.
export function ToolDropdown({
  title,
  choices,
  tool,
  onPick,
}: {
  title: string;
  choices: ToolChoice[];
  tool: Tool;
  onPick: (id: Tool) => void;
}) {
  const [open, setOpen] = useState(false);
  const [last, setLast] = useState<Tool>(choices[0].id);
  const inGroup = choices.some((c) => c.id === tool);
  const shown = choices.find((c) => c.id === (inGroup ? tool : last)) ?? choices[0];

  return (
    <div className="tool-dropdown">
      <button
        className={`tb icon ${inGroup ? "active" : ""}`}
        title={`${title} — ${shown.label} (${shown.key})`}
        onClick={() => setOpen((o) => !o)}
      >
        <span aria-hidden="true">{shown.glyph}</span>
        <span className="tool-caret" aria-hidden="true">▾</span>
      </button>
      {open && (
        <>
          <div className="ins-scrim" onClick={() => setOpen(false)} />
          <div className="ins-pop tool-pop">
            <div className="ins-head">{title}</div>
            {choices.map((c) => (
              <button
                key={c.id}
                className={`ins-item tool-item ${tool === c.id ? "on" : ""}`}
                onClick={() => {
                  setLast(c.id);
                  onPick(c.id);
                  setOpen(false);
                }}
              >
                <span className="tool-glyph" aria-hidden="true">{c.glyph}</span>
                <span className="tool-label">{c.label}</span>
                <kbd>{c.key}</kbd>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
