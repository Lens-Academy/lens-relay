/**
 * Parse a relay markdown document into logical sections.
 *
 * Sections are delimited by `#### <Type>` headers (Video, Text, Chat)
 * and frontmatter (---...---). Each section has a character range [from, to)
 * in the original text.
 */

import { isSegmentLine, lensTagLine } from "../../../shared/lens-tags";

export interface Section {
  /** Section type: 'frontmatter', 'video', 'text', 'chat', 'heading', or 'unknown' */
  type: string;
  /** Human-readable label */
  label: string;
  /** Heading level (1–4). 0 for frontmatter and body. */
  level: number;
  /** Start character offset (inclusive) */
  from: number;
  /** End character offset (exclusive) */
  to: number;
  /** The raw text content of this section */
  content: string;
}

/**
 * Parse document text into sections.
 * Recognizes:
 * - YAML frontmatter (--- ... ---)
 * - #### Video / #### Text / #### Chat sections
 * - ## Lens: / ## Test: / ## Learning Outcome: sections
 * - # Lens: / # Module: / # Learning Outcome: / # Meeting: top-level sections
 * - a callout box around whole segments, as headers (`#### Callout: T` ...
 *   `#### End Callout`) or as tag lines (`<callout title="T">` ... `</callout>`)
 */
export function parseSections(text: string): Section[] {
  const sections: Section[] = [];
  if (!text) return sections;

  let pos = 0;

  // 1. Frontmatter
  if (text.startsWith("---\n") || text.startsWith("---\r\n")) {
    const endMarker = text.indexOf("\n---", 3);
    if (endMarker !== -1) {
      // Include the closing --- and its newline
      const fmEnd = text.indexOf("\n", endMarker + 4);
      const to = fmEnd !== -1 ? fmEnd + 1 : text.length;
      sections.push({
        type: "frontmatter",
        label: "Frontmatter",
        level: 0,
        from: 0,
        to,
        content: text.slice(0, to),
      });
      pos = to;
    }
  }

  // 2. Scan for section headers
  // We look for lines starting with # at various levels
  const headerPattern = /^(#{1,4})\s+(.+)$/gm;
  const headers: {
    level: number;
    title: string;
    from: number;
    lineEnd: number;
    /** Set for a callout tag line, which is no `#` header. */
    tag?: { type: string; label: string };
  }[] = [];

  let match: RegExpExecArray | null;
  while ((match = headerPattern.exec(text)) !== null) {
    if (match.index < pos) continue; // skip headers inside frontmatter
    headers.push({
      level: match[1].length,
      title: match[2].trim(),
      from: match.index,
      lineEnd: match.index + match[0].length,
    });
  }

  headers.push(...calloutTagLines(text, pos));
  headers.sort((a, b) => a.from - b.from);

  // If no headers found after frontmatter, the rest is one section
  if (headers.length === 0) {
    if (pos < text.length) {
      sections.push({
        type: "body",
        label: "Content",
        level: 0,
        from: pos,
        to: text.length,
        content: text.slice(pos, text.length),
      });
    }
    return sections;
  }

  // Gap between frontmatter (or doc start) and first header —
  // absorb into the previous section or create a body section.
  // Must not leave gaps: every character must belong to a section.
  if (pos < headers[0].from) {
    if (sections.length > 0) {
      // Extend the frontmatter section to cover the gap
      sections[sections.length - 1].to = headers[0].from;
      sections[sections.length - 1].content = text.slice(
        sections[sections.length - 1].from,
        headers[0].from,
      );
    } else {
      // No frontmatter — create a body section for the gap
      sections.push({
        type: "body",
        label: "Content",
        level: 0,
        from: pos,
        to: headers[0].from,
        content: text.slice(pos, headers[0].from),
      });
    }
  }

  // 3. Create sections from headers
  for (let i = 0; i < headers.length; i++) {
    const header = headers[i];
    const nextFrom = i + 1 < headers.length ? headers[i + 1].from : text.length;

    const sectionContent = text.slice(header.from, nextFrom);
    const type = header.tag?.type ?? classifyHeader(header.title);
    const label = header.tag?.label ?? cleanLabel(header.title);

    sections.push({
      type,
      label,
      level: header.level,
      from: header.from,
      to: nextFrom,
      content: sectionContent,
    });
  }

  return sections;
}

/**
 * The `<callout ...>` and `</callout>` lines that box whole segments: a pair
 * with a segment between them, by the platform's rule (`isSegmentLine`: a
 * `#### <Type>` header of a segment type, or a question embed). They open and
 * close a box just as `#### Callout: T` and `#### End Callout` do (level 4,
 * like those headers). Any other pair is text inside a segment's field, as
 * the colon form `:::callout` is, and an opening line with no closing one too.
 */
function calloutTagLines(text: string, pos: number) {
  const open: { from: number; lineEnd: number; label: string }[] = [];
  const found: {
    level: number;
    title: string;
    from: number;
    lineEnd: number;
    tag: { type: string; label: string };
  }[] = [];
  for (const m of text.slice(pos).matchAll(/^.*$/gm)) {
    const tag = lensTagLine(m[0]);
    if (tag?.name !== "callout" || tag.selfClosing) continue;
    const from = pos + m.index;
    const line = { from, lineEnd: from + m[0].length };
    if (!tag.closing) {
      const title = tag.attributes.title?.trim();
      open.push({ ...line, label: title ? `Callout: ${title}` : "Callout" });
      continue;
    }
    const opener = open.pop();
    if (!opener) continue;
    if (!text.slice(opener.lineEnd, from).split("\n").some(isSegmentLine))
      continue;
    const { label } = opener;
    found.push(
      {
        level: 4,
        title: label,
        from: opener.from,
        lineEnd: opener.lineEnd,
        tag: { type: "callout", label },
      },
      {
        level: 4,
        title: "End Callout",
        ...line,
        tag: { type: "end-callout", label: "End Callout" },
      },
    );
  }
  return found;
}

/** The attributes of a callout section written as a tag line; null for the `#### Callout` form (its tone:: and collapse:: are fields). */
export function calloutTagAttributes(
  section: Section,
): Record<string, string> | null {
  if (section.type !== "callout") return null;
  const tag = lensTagLine(section.content.split("\n", 1)[0]);
  return tag?.name === "callout" && !tag.closing ? tag.attributes : null;
}

function classifyHeader(title: string): string {
  const cleaned = stripCriticMarkup(title);
  const lower = cleaned.toLowerCase().replace(/:$/, "").trim();

  // These types can appear at any heading level (##, ###, ####)
  if (lower === "callout" || lower.startsWith("callout:")) return "callout";
  if (lower === "end callout") return "end-callout";
  if (lower === "video") return "video";
  if (lower === "video-excerpt") return "video-excerpt";
  if (lower === "article-excerpt") return "article-excerpt";
  if (lower === "article") return "article";
  if (lower === "text") return "text";
  if (lower === "chat" || lower.startsWith("chat")) return "chat";
  if (lower === "question") return "question";

  if (lower.startsWith("submodule")) return "submodule";
  if (lower.startsWith("page")) return "page";
  if (lower.startsWith("article")) return "article-ref";
  if (lower.startsWith("video")) return "video-ref";
  if (lower.startsWith("lens")) return "lens-ref";
  if (lower.startsWith("test")) return "test-ref";
  if (lower.startsWith("learning outcome")) return "lo-ref";
  if (lower.startsWith("module")) return "module-ref";
  if (lower.startsWith("meeting")) return "meeting-ref";

  return "heading";
}

function stripCriticMarkup(text: string): string {
  let result = text.replace(/\{>>[\s\S]*?<<\}/g, "");
  result = result.replace(/\{--[\s\S]*?--\}/g, "");
  result = result.replace(/\{\+\+([\s\S]*?)\+\+\}/g, "$1");
  result = result.replace(/^.*?@@/, "");
  return result.trim() || text;
}

function cleanLabel(title: string): string {
  const cleaned = stripCriticMarkup(title);
  const lower = cleaned.toLowerCase().replace(/:$/, "").trim();

  if (lower === "video") return "Video";
  if (lower === "video-excerpt") return "Video Excerpt";
  if (lower === "article-excerpt") return "Article Excerpt";
  if (lower === "article") return "Article";
  if (lower === "text") return "Text";
  if (lower === "chat" || lower.startsWith("chat"))
    return cleaned.replace(/:$/, "").trim();
  if (lower === "question") return "Question";
  if (lower === "callout") return "Callout";
  if (lower.startsWith("callout:")) {
    const title = cleaned.slice(cleaned.indexOf(":") + 1).trim();
    return title ? `Callout: ${title}` : "Callout";
  }
  if (lower === "end callout") return "End Callout";

  const colonIndex = cleaned.indexOf(":");
  if (
    colonIndex !== -1 &&
    ["submodule", "page", "article", "video"].includes(
      lower.split(":")[0].trim(),
    )
  ) {
    return cleaned.slice(colonIndex + 1).trim();
  }

  return cleaned.replace(/:$/, "").trim();
}

/**
 * How many callouts each section sits inside. A `#### Callout:` header (or a
 * `<callout>` line) opens a box around the sections after it until the
 * matching `#### End Callout` (or `</callout>`);
 * boxes nest to any depth. The opener itself is reported at the depth of its
 * box (so it renders as the box's header), the closer at the depth outside;
 * the content panel adds one for the closer so its end marker draws inside.
 */
export function calloutDepths(sections: Section[]): number[] {
  let depth = 0;
  return sections.map((section) => {
    if (section.type === "callout") return ++depth;
    if (section.type === "end-callout") {
      depth = Math.max(0, depth - 1);
      return depth;
    }
    return depth;
  });
}
