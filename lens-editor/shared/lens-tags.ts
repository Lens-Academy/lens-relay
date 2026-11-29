/**
 * The XML-style tags of Lens course markdown, which replace its colon
 * directives: `<callout title="T" tone="blue" collapse="closed">` ... `</callout>`
 * (was `:::callout{...}` ... `:::`), `<hide>`, `<note>`, `<footnote>`,
 * `<card>[[path]]</card>`, `<answer id="U">F</answer>`, `<clip>[[path]]</clip>`
 * (was `::video[[path]]`) and `<question type="open">`. The platform's content
 * processor reads both forms for a while, then only the tags; this editor
 * writes the tags and reads both.
 */

export const LENS_TAG_NAMES = ["callout", "hide", "note", "footnote", "card", "answer", "clip", "question"] as const;

export interface LensTag {
  name: string;
  closing: boolean;
  /** Attribute values as written; a bare attribute (`allow-external`) is "". */
  attributes: Record<string, string>;
}

const NAMES = LENS_TAG_NAMES.join("|");
const ATTRIBUTE = /([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/g;
const TAG_LINE = new RegExp(`^[ \\t]*<(/?)(${NAMES})((?:\\s+[\\w-]+(?:\\s*=\\s*(?:"[^"]*"|'[^']*'))?)*)\\s*>[ \\t]*$`);

/** The Lens tag that `line` is, alone on its line (indent and trailing spaces allowed); null for any other line. */
export function lensTagLine(line: string): LensTag | null {
  const m = TAG_LINE.exec(line);
  if (!m || (m[1] && m[3].trim())) return null;
  const attributes: Record<string, string> = {};
  for (const a of m[3].matchAll(ATTRIBUTE)) attributes[a[1]] = a[2] ?? a[3] ?? "";
  return { name: m[2], closing: m[1] === "/", attributes };
}
