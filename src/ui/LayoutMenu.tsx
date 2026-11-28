import { useState } from "react";
import { useApp } from "@/app/store";
import { spacingNotice } from "@/canvas/spacing";
import { arrangeNotice } from "@/canvas/arrange";

// Layout actions in one toolbar menu: arrange the diagram in tiers, or move
// overlapping shapes apart. Both are one undo step.
export function LayoutMenu() {
  const engine = useApp((s) => s.engine);
  const setNotice = useApp((s) => s.setNotice);
  const [open, setOpen] = useState(false);

  const run = (fn: () => string) => {
    setNotice(fn());
    setOpen(false);
  };

  return (
    <div className="layout-menu">
      <button
        className="tb"
        title="Layout — arrange the diagram or fix overlaps (one undo step)"
        onClick={() => setOpen((o) => !o)}
        disabled={!engine}
      >
        Layout ▾
      </button>
      {open && (
        <>
          <div className="ins-scrim" onClick={() => setOpen(false)} />
          <div className="ins-pop layout-pop">
            <div className="ins-head">Layout</div>
            <button
              className="ins-item"
              onClick={() => run(() => arrangeNotice(engine!.autoArrange()))}
            >
              ☰ Auto-arrange in tiers
              <span className="layout-hint">Top to bottom, following the connections</span>
            </button>
            <button
              className="ins-item"
              onClick={() => run(() => spacingNotice(engine!.tidySpacing()))}
            >
              ⊞ Fix spacing
              <span className="layout-hint">Move overlapping shapes apart</span>
            </button>
          </div>
        </>
      )}
    </div>
  );
}
