// Tags: free key/value details on a shape (IP address, project, cost center…).
// Stored on the shape, so they travel with copy, paste and duplicate.

/** Suggested keys offered in the Inspector. Any other key can be typed. */
export const TAG_PRESETS = [
  "IP address",
  "Hostname",
  "Project",
  "Component",
  "Cost center",
  "Owner",
  "Environment",
  "Version",
];

/** Tags as "Key: value" pairs, in the order they were added. Empty keys are skipped. */
export function tagPairs(tags?: Record<string, string>): { k: string; v: string }[] {
  if (!tags) return [];
  return Object.entries(tags)
    .map(([k, v]) => ({ k: k.trim(), v: String(v ?? "").trim() }))
    .filter((p) => p.k);
}

/** One line for exports: "IP address: 10.0.0.5 · Project: Payments". */
export function tagText(tags?: Record<string, string>): string {
  return tagPairs(tags)
    .map((p) => (p.v ? `${p.k}: ${p.v}` : p.k))
    .join(" · ");
}

/** Tag text size and spacing, in diagram units. Shared by canvas, SVG and layout. */
export const TAG_FONT = 11;
export const TAG_LINE = 14;
export const TAG_PAD_TOP = 8;
export const TAG_PAD_BOTTOM = 6;

/** Height a shape needs at its bottom to show these tags on one line each. */
export function tagSpaceFor(tags?: Record<string, string>): number {
  const n = tagPairs(tags).length;
  return n ? TAG_PAD_TOP + n * TAG_LINE + TAG_PAD_BOTTOM : 0;
}

/** Font for tag keys and values. Shared by the canvas, SVG and width fitting. */
export const TAG_FAMILY = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
export const TAG_KEY_FONT = `600 ${TAG_FONT}px ${TAG_FAMILY}`;
export const TAG_VALUE_FONT = `${TAG_FONT}px ${TAG_FAMILY}`;
/** Room inside a chip: padding on both sides, and the gap between key and value. */
export const TAG_CHIP_PAD = 6;
export const TAG_CHIP_GAP = 5;

/** Width a shape needs so every tag chip shows in full (capped for very long values). */
export function tagNeededWidth(tags: Record<string, string> | undefined, measure: (t: string, f: string) => number): number {
  let need = 0;
  for (const p of tagPairs(tags)) {
    const keyW = measure(p.k, TAG_KEY_FONT);
    const valW = p.v ? measure(p.v, TAG_VALUE_FONT) : 0;
    need = Math.max(need, keyW + (p.v ? TAG_CHIP_GAP + valW : 0) + TAG_CHIP_PAD * 2);
  }
  // A shape's tags sit inside its width with a small margin on each side.
  return need ? Math.min(240, Math.ceil(need + 12)) : 0;
}
