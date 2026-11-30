/**
 * The XML-style tags of Lens course markdown, which replace its colon
 * directives: `<callout title="T" tone="blue" collapse="closed">` ... `</callout>`
 * (was `:::callout{...}` ... `:::`), `<hide>`, `<note>`, `<footnote>`,
 * `<card>[[path]]</card>`, `<answer id="U">F</answer>`, `<clip>[[path]]</clip>`
 * (was `::video[[path]]`), `<question type="open">`, and a module's choice
 * group `<choose count="2">` over its `# Lens:` entries ... `</choose>` (was a
 * `# Choose: 2` heading with the entries one level down). The platform's content
 * processor reads both forms for a while, then only the tags; this editor
 * writes the tags and reads both.
 *
 * The rules here follow the platform's reader (lens-platform
 * content_processor/src/lens-tags.ts) and must stay in step with it.
 */

export const LENS_TAG_NAMES = ["callout", "hide", "note", "footnote", "card", "answer", "clip", "question", "choose"] as const;

export interface LensTag {
  name: string;
  closing: boolean;
  /** `<card ... />`: opens nothing. */
  selfClosing: boolean;
  /** Attribute values as written; a bare attribute (`allow-external`) is "". */
  attributes: Record<string, string>;
}

const NAMES = LENS_TAG_NAMES.join("|");
/** The platform's tag: attributes double-quoted or bare, no single quotes. */
const TAG = `<(\\/?)(${NAMES})(?![\\w-])((?:\\s+[\\w-]+(?:\\s*=\\s*"[^"]*")?)*)\\s*(\\/?)>`;
const TAG_LINE = new RegExp(`^[ \\t]*${TAG}[ \\t]*$`);
const ATTRIBUTE = /([\w-]+)(?:\s*=\s*"([^"]*)")?/g;

/** The Lens tag that `line` is, alone on its line (indent and trailing spaces allowed); null for any other line. */
export function lensTagLine(line: string): LensTag | null {
  const m = TAG_LINE.exec(line);
  if (!m) return null;
  const attributes: Record<string, string> = {};
  for (const a of m[3].matchAll(ATTRIBUTE)) attributes[a[1]] = a[2] ?? "";
  return { name: m[2], closing: m[1] === "/", selfClosing: m[4] === "/", attributes };
}

/** A `<` that starts one of the tags (or its closing tag). `&lt;` is the escape every reader honours (the platform also takes `\<callout>` as text). */
export const LENS_TAG_START = new RegExp(`<(?=\\/?(?:${NAMES})(?![\\w-]))`, "g");

const TAG_START_AT = new RegExp(LENS_TAG_START.source, "y");

/** Whether a Lens tag starts at `at` in `text`. */
export function isLensTagStart(text: string, at: number): boolean {
  TAG_START_AT.lastIndex = at;
  return TAG_START_AT.test(text);
}

/** Text that must not be read as a Lens tag: `<note>` becomes `&lt;note>`, which shows the same `<`. Other HTML is left alone. */
export function escapeLensTags(text: string): string {
  return text.replace(LENS_TAG_START, "&lt;");
}

/**
 * The opening line of a callout box; its closing line is `</callout>`. A `"`
 * in a value is written `&quot;`, which the platform hands on to markdown,
 * which shows it as `"`.
 */
export function calloutOpen({ title, tone, collapse }: { title?: string | null; tone?: string; collapse?: string | null }): string {
  const attributes = Object.entries({ title, tone, collapse })
    .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "")
    .map(([name, value]) => ` ${name}="${value.replace(/"/g, "&quot;")}"`);
  return `<callout${attributes.join("")}>`;
}

/** The segment types whose `####` header makes a `<callout>` around it a box of segments. */
const SEGMENT_TYPES = new Set([
  "text", "article", "article-excerpt", "video", "video-excerpt", "question", "chat", "roleplay",
  "interview", "widget", "embed", "callout", "end callout", "question set",
]);
const SEGMENT_HEADER = /^(#{4,6})[ \t]+([^:\n]+?)(?::.*)?[ \t]*$/;

/**
 * Whether `line` starts a segment, as the platform decides whether a
 * `<callout>` holds segments (a box around them) or text: a `#### <Type>`
 * header of a segment type, or a lone `![[...Questions/...]]` embed.
 */
export function isSegmentLine(line: string): boolean {
  const header = SEGMENT_HEADER.exec(line);
  if (header) return SEGMENT_TYPES.has(header[2].trim().toLowerCase());
  return /^!\[\[[^\]]*Questions\/[^\]]*\]\][ \t]*$/.test(line);
}

const FENCE = /^[ \t]*(```|~~~)/;
const HEADING = /^(#{1,6})[ \t]/;
const CHOOSE_HEADING = /^(#{1,5})[ \t]+Choose:[ \t]*(\d+)(?:[ \t]+of[ \t]+\d+)?[ \t]*$/i;

/**
 * A module's text with each `<choose count="k">` ... `</choose>` written as
 * the heading form: a `Choose: k` heading at the level of the entries inside,
 * which move one level down, as the platform reads the tag (lens-platform
 * content_processor/src/lens-tags.ts). A tag that is never closed stays.
 */
export function chooseTagsToHeadings(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    if (FENCE.test(lines[i])) fenced = !fenced;
    const tag = fenced ? null : lensTagLine(lines[i]);
    if (!tag || tag.name !== "choose" || tag.closing) {
      out.push(lines[i]);
      continue;
    }
    const end = lines.findIndex((line, j) => j > i && lensTagLine(line)?.name === "choose" && lensTagLine(line)!.closing);
    if (end < 0) {
      out.push(lines[i]);
      continue;
    }
    const inside = lines.slice(i + 1, end);
    const hashes = inside.map((line) => HEADING.exec(line)?.[1]).find(Boolean) ?? "#";
    // No count: 1, as the sync reads a group whose heading has no number (arrangeChoices).
    // `pick` was the attribute's first name, read until the course files are converted.
    out.push(`${hashes} Choose: ${tag.attributes.count || tag.attributes.pick || "1"}`);
    let inFence = false;
    for (const line of inside) {
      if (FENCE.test(line)) inFence = !inFence;
      out.push(!inFence && HEADING.test(line) && !line.startsWith("######") ? `#${line}` : line);
    }
    i = end;
  }
  return out.join("\n");
}

/**
 * The reverse of chooseTagsToHeadings, for a module the sync writes: each
 * `Choose: k` heading (with or without "of n") becomes `<choose count="k">`,
 * the entries under it move one level up, and `</choose>` closes the group
 * after its last line, before the empty lines that end it. The group runs to
 * the next heading at its own level or above.
 */
export function chooseHeadingsToTags(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    if (FENCE.test(lines[i])) fenced = !fenced;
    const m = fenced ? null : CHOOSE_HEADING.exec(lines[i]);
    if (!m) {
      out.push(lines[i]);
      continue;
    }
    const level = m[1].length;
    let end = i + 1;
    let inFence = false;
    for (; end < lines.length; end++) {
      if (FENCE.test(lines[end])) inFence = !inFence;
      const h = inFence ? null : HEADING.exec(lines[end]);
      if (h && h[1].length <= level) break;
    }
    let last = end;
    while (last > i + 1 && !lines[last - 1].trim()) last--;
    out.push(`<choose count="${m[2]}">`);
    inFence = false;
    for (const line of lines.slice(i + 1, last)) {
      if (FENCE.test(line)) inFence = !inFence;
      out.push(!inFence && HEADING.test(line) && line.startsWith("##") ? line.slice(1) : line);
    }
    out.push("</choose>", ...lines.slice(last, end));
    i = end - 1;
  }
  return out.join("\n");
}
