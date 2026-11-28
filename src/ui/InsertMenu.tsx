import { useState } from "react";
import { useApp } from "@/app/store";
import { commands } from "@/app/session";
import { TEMPLATES } from "@/app/templates";

const EMOJIS = [
  "✅", "❌", "⭐", "🔥", "💡", "⚠️", "📌", "🎯", "🚀", "❤️", "👍", "👎",
  "🙂", "😀", "🤔", "🎉", "📈", "📉", "🐛", "🔒", "🔑", "⏰", "💬", "📝",
];

// Everything you add to a diagram, in one menu: icons, ready-made templates and
// stickers. Icons open the library panel; templates and stickers place content.
export function InsertMenu() {
  const engine = useApp((s) => s.engine);
  const iconsOpen = useApp((s) => s.iconsOpen);
  const setIconsOpen = useApp((s) => s.setIconsOpen);
  const [open, setOpen] = useState(false);
  if (!engine) return null;

  const placeSticker = (emo: string) => {
    const vp = engine.viewportWorld();
    const n = commands.createShape("text", {
      x: vp.x + vp.w / 2 - 32,
      y: vp.y + vp.h / 2 - 32,
      w: 64,
      h: 64,
    });
    commands.updateNode(n.id, { text: emo, style: { fontSize: 52 } });
    engine.setSelection([n.id]);
    setOpen(false);
  };

  return (
    <div className="insert-menu">
      <button className={`tb ${open ? "active" : ""}`} onClick={() => setOpen((o) => !o)} title="Insert icons, templates or stickers">
        Insert ▾
      </button>
      {open && (
        <>
          <div className="ins-scrim" onClick={() => setOpen(false)} />
          <div className="ins-pop insert-pop">
            <button
              className={`ins-item ${iconsOpen ? "on" : ""}`}
              onClick={() => {
                setIconsOpen(!iconsOpen);
                setOpen(false);
              }}
            >
              ⬡ Icon library
              <span className="layout-hint">Cloud, network and brand icons</span>
            </button>
            <div className="ins-sep" />
            <div className="ins-head">Templates</div>
            {TEMPLATES.map((t) => (
              <button
                key={t.id}
                className="ins-item"
                onClick={() => {
                  t.apply(engine);
                  setOpen(false);
                }}
              >
                {t.name}
              </button>
            ))}
            <div className="ins-sep" />
            <div className="ins-head">Stickers</div>
            <div className="emo-grid">
              {EMOJIS.map((e) => (
                <button key={e} className="emo-btn" onClick={() => placeSticker(e)}>
                  {e}
                </button>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
