// Word-wrap for SVG export. The canvas wraps node text to the box width; the SVG
// must break lines in the same places so exported text stays inside its box. We
// measure with a 2D canvas using the same CSS font the canvas text uses.

let ctx: CanvasRenderingContext2D | null | undefined;

function measurer(): CanvasRenderingContext2D | null {
  if (ctx === undefined) {
    try {
      ctx = document.createElement("canvas").getContext("2d");
    } catch {
      ctx = null;
    }
  }
  return ctx ?? null;
}

/**
 * Break `text` into lines no wider than `maxWidth` when drawn with `font`
 * (a CSS font shorthand, e.g. "500 14px Inter"). Existing newlines are kept.
 * A single word wider than the box stays whole rather than being cut.
 */
export function wrapLines(text: string, maxWidth: number, font: string): string[] {
  const c = measurer();
  if (!c || maxWidth <= 0) return text.split("\n");
  c.font = font;
  const out: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(" ")) {
      const candidate = line ? `${line} ${word}` : word;
      if (!line || c.measureText(candidate).width <= maxWidth) {
        line = candidate;
      } else {
        out.push(line);
        line = word;
      }
    }
    out.push(line);
  }
  return out;
}

/**
 * Shorten `text` with an ellipsis so it fits on one line of `maxWidth` when drawn
 * with `font`. Tags use one line each, so long values are cut rather than wrapped.
 */
export function fitLine(text: string, maxWidth: number, font: string): string {
  const c = measurer();
  if (!c || maxWidth <= 0) return text;
  c.font = font;
  if (c.measureText(text).width <= maxWidth) return text;
  let out = text;
  while (out.length > 1 && c.measureText(out + "…").width > maxWidth) out = out.slice(0, -1);
  return out + "…";
}

/** Width of `text` drawn with `font`, in diagram units. */
export function measureText(text: string, font: string): number {
  const c = measurer();
  if (!c) return text.length * 6;
  c.font = font;
  return c.measureText(text).width;
}
