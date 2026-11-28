import { useState } from "react";
import { useApp } from "@/app/store";
import { applyTheme, currentTheme, THEME_LIST, type ThemeKey } from "@/document/theme";
import { commands, doc } from "@/app/session";

// Less-used controls: zoom, theme and the command palette.
export function ViewMenu() {
  const engine = useApp((s) => s.engine);
  const setPaletteOpen = useApp((s) => s.setPaletteOpen);
  const [open, setOpen] = useState(false);
  const [theme, setTheme] = useState<ThemeKey>(currentTheme());
  const [tagsOn, setTagsOn] = useState(doc.showTags());

  const pickTheme = (key: ThemeKey) => {
    applyTheme(key);
    setTheme(key);
  };

  return (
    <div className="view-menu">
      <button
        className={`tb icon ${open ? "active" : ""}`}
        title="View — zoom, theme and commands"
        onClick={() => {
          setTheme(currentTheme());
          setTagsOn(doc.showTags());
          setOpen((o) => !o);
        }}
      >
        ⋯
      </button>
      {open && (
        <>
          <div className="ins-scrim" onClick={() => setOpen(false)} />
          <div className="ins-pop view-pop">
            <button
              className="ins-item"
              disabled={!engine}
              onClick={() => {
                engine?.zoomToFit();
                setOpen(false);
              }}
            >
              Fit to screen <kbd>⇧1</kbd>
            </button>
            <button
              className="ins-item"
              onClick={() => {
                setPaletteOpen(true);
                setOpen(false);
              }}
            >
              Command palette <kbd>⌘K</kbd>
            </button>
            <button
              className={`ins-item ${tagsOn ? "on" : ""}`}
              onClick={() => {
                commands.setTagsVisible(!tagsOn);
                setTagsOn(!tagsOn);
                setOpen(false);
              }}
            >
              Show tags
              <span className="mode-check">{tagsOn ? "✓" : ""}</span>
            </button>
            <div className="ins-sep" />
            <div className="ins-head">Theme</div>
            {THEME_LIST.map((t) => (
              <button
                key={t.key}
                className={`ins-item ${theme === t.key ? "on" : ""}`}
                onClick={() => pickTheme(t.key)}
              >
                {t.name}
                {theme === t.key && <span className="mode-check">✓</span>}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
