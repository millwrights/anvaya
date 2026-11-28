import { useState } from "react";
import { TAG_PRESETS, tagPairs } from "@/document/tags";

// Key/value tags for one shape. Rows are kept while you type; the shape is updated
// as you go, and rows with an empty key are not saved. Mount with key={shape.id}.
export function TagEditor({
  tags,
  onChange,
}: {
  tags: Record<string, string> | undefined;
  onChange: (tags: Record<string, string>) => void;
}) {
  const [rows, setRows] = useState<{ k: string; v: string }[]>(() => {
    const init = tagPairs(tags);
    return init.length ? init : [];
  });

  const commit = (next: { k: string; v: string }[]) => {
    setRows(next);
    const out: Record<string, string> = {};
    for (const r of next) {
      const k = r.k.trim().slice(0, 40);
      if (k) out[k] = r.v.slice(0, 200);
    }
    onChange(out);
  };

  const setRow = (i: number, patch: Partial<{ k: string; v: string }>) =>
    commit(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <div className="tag-editor">
      {rows.map((r, i) => (
        <div className="tag-row" key={i}>
          <input
            className="tag-key"
            list="tag-keys"
            placeholder="Key"
            value={r.k}
            spellCheck={false}
            onChange={(e) => setRow(i, { k: e.target.value })}
          />
          <input
            className="tag-val"
            placeholder="Value"
            value={r.v}
            spellCheck={false}
            onChange={(e) => setRow(i, { v: e.target.value })}
          />
          <button
            className="tag-del"
            title="Remove tag"
            aria-label="Remove tag"
            onClick={() => commit(rows.filter((_, j) => j !== i))}
          >
            ×
          </button>
        </div>
      ))}
      <button className="tag-add" onClick={() => commit([...rows, { k: "", v: "" }])}>
        + Add tag
      </button>
      <datalist id="tag-keys">
        {TAG_PRESETS.map((p) => (
          <option key={p} value={p} />
        ))}
      </datalist>
    </div>
  );
}
