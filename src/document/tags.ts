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
