import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import { Defuddle } from "defuddle/node";
import { extractHtmlMeta, dateFromUrl, fetchRawHtml, looksLikeBlockPage } from "./fetch";
import { dateBesideHeading } from "./heading-date";
import { assessExtraction, type Assessment } from "./confidence";
import { findAdapter, adapterContext, type AdapterExtract } from "./adapters";
import { normalizeArticleDom, isIntraWord, CELL_BREAK_ATTR, CELL_PIPE_ATTR } from "./normalize-dom";
import { escapeTagOpeners } from "./escape";
import { convertSidenotes } from "./sidenotes";
import { defuddleDocument, unmaskSectionWrapperIds } from "./section-ids";
import { arxivAbsUrl } from "./adapters/arxiv";
import { LITERAL_DOLLAR_ATTR } from "./adapters/util";
import { SOURCE_IMAGE_SCHEME } from "./arxiv-latex";
import {
  stripSiteSuffix,
  splitAuthors,
  headingBesideTitle,
  toIsoDate,
  isVideoEmbedUrl,
  videoEmbedMarker,
} from "./adapters/util";
import type { ArticleMeta } from "./types";
import type { PdfPageImage } from "./pdf-images";

/**
 * Deterministic article extraction + HTML→Markdown conversion. Replaces the
 * old "feed everything to Claude and let it regenerate the body" step. The body
 * structure (lists, math, footnotes, code, tables) is produced by a fixed
 * converter so it is reproducible and golden-fixture testable — Claude never
 * touches the body.
 *
 * Strategy order:
 *   1. A registered site adapter (see ./adapters), when one matches the URL —
 *      it isolates the article body far more reliably than the generic path.
 *   2. Defuddle — generic boilerplate removal, then our converter.
 *   3. Readability — last-resort fallback.
 * The generic path runs Defuddle AND Readability and keeps the fuller body.
 */

export interface ExtractResult {
  body: string; // markdown
  meta: ArticleMeta; // title/author/source_url/published/description (pre-ensureRequiredMeta)
  siteName: string;
  /** Adapter id ("forum-adapter", "wikipedia", "ai-safety-atlas", …) or
   * "defuddle"/"readability" for the generic path. */
  via: string;
  /** True when the post is just a short announcement linking out to the real
   * document (Google Doc / arXiv / PDF) — the body is not the actual article. */
  linkedOut: boolean;
  /** Deterministic extraction-quality assessment (confidence + signals + flags). */
  assessment: Assessment;
  /** Figure images (PDF path, or a converted source's figures) — uploaded + embedded by the pipeline,
   *  replacing `![[__pdfimg_N__]]` placeholders in the body. */
  images?: PdfPageImage[];
  /** Adapter-authored prefix that must survive normalization and LLM review. */
  requiredBodyPrefixMarkdown?: string;
  /** The page's main heading, when it words the title differently from the
   *  metadata. A lead for the reviewer: only a reader can tell "Unpacking the
   *  Theory of Change" (the real title) from "The Alignment Newsletter" (a
   *  masthead over issue #42). */
  pageHeading?: string;
}

// A post is treated as a "link-out" when the body is short AND is essentially
// a pointer to an external canonical document: it announces where the work
// lives ("viewable as a public google doc here"), or it links to an external
// document and says next to nothing besides the link. A short post or comment
// that argues in its own words and merely cites a paper is not a link-out.
// Prevents writing a useless stub to the library.
const LINKOUT_MAX_CHARS = 1500;
const LINKOUT_LINK_RE =
  /https?:\/\/(docs\.google\.com\/document|drive\.google\.com|arxiv\.org\/(abs|pdf))/i;
const LINKOUT_PHRASE_RE =
  /\b(viewable|available|published|posted|read it|find it|full (report|paper|version))\b[^.]{0,40}\b(public )?(google doc|pdf|paper|report|document)\b/i;
// Prose left once links and bare URLs are taken out, below which a body with
// an external-document link is only that link plus a caption.
const LINKOUT_MAX_OWN_PROSE = 300;

function looksLikeLinkOut(body: string): boolean {
  if (body.length > LINKOUT_MAX_CHARS) return false;
  if (LINKOUT_PHRASE_RE.test(body)) return true;
  if (!LINKOUT_LINK_RE.test(body)) return false;
  const ownProse = body
    .replace(/!?\[[^\]]*\]\([^)]*\)/g, " ") // markdown links and images, text included
    .replace(/<?https?:\/\/\S+/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return ownProse.length < LINKOUT_MAX_OWN_PROSE;
}

// Below this an adapter's output is treated as a mis-fire and we fall back to
// the generic extractors rather than trusting an empty/near-empty container.
const MIN_ADAPTER_CHARS = 500;

/** Trailing digits of a string, e.g. "user-content-fn-3" → "3" ("" if none). */
function trailingNum(s: string | null | undefined): string {
  const m = String(s || "").match(/(\d+)\s*$/);
  return m ? m[1] : "";
}

/** Whether an element is a footnotes section/list wrapper (either convention). */
function isFootnotesContainer(el: HTMLElement | null): boolean {
  if (!el || !el.getAttribute) return false;
  return (
    el.getAttribute("data-footnotes") != null ||
    el.id === "footnotes" ||
    el.classList?.contains("footnotes") ||
    el.classList?.contains("footnotes-list")
  );
}

/**
 * A fallback-table cell as one line of Markdown. Raw text bypasses td.escape,
 * so pipes and tag-like `<word>` are escaped here (or the row splits / the text
 * vanishes under rehype-raw). `<code>` (e.g. a LaTeXML listing in a cell, see
 * normalize-dom) stays a code span; `\|` is still a cell-safe pipe inside one.
 * Bold/italic (LaTeXML spans arrive as <strong>/<em> from normalize-dom) stay
 * `**…**` / `_…_`, a web link stays a link, and normalize-dom's break markers
 * become `<br>`. A link to somewhere on the page keeps only its text: its target
 * rarely survives the import, and a dead fragment fails validation.
 */
function fallbackCellText(cell: Element): string {
  return cellMarkdown(cell, "").replace(/\s+/g, " ").trim();
}

const CELL_EMPHASIS: Record<string, string> = { STRONG: "**", B: "**", EM: "_", I: "_" };

/** A footnote marker whose note is in the article. Without one, `[^1]` would
 *  fail validation where the plain number does not. */
function isDefinedFootnoteRef(node: Element): boolean {
  if (node.nodeName !== "SUP" || !node.classList.contains("footnote-ref")) return false;
  const number = node.querySelector("a")?.getAttribute("data-footnote-ref");
  return !!number && !!node.ownerDocument?.getElementById(`fn-${number}`);
}

/** A link target that cannot end the link or split the table cell it sits in. */
function cellLinkTarget(href: string): string {
  return href.replace(/[\s|()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

/** `cell`'s children as inline Markdown; `marks` holds the emphasis already open. */
function cellMarkdown(cell: Element, marks: string): string {
  let out = "";
  let text = ""; // pending text, escaped as one run so a `<` split across nodes is caught
  const flush = () => {
    out += escapeTagOpeners(text.replace(/\|/g, "\\|"));
    text = "";
  };
  const walk = (node: ChildNode) => {
    const mark = CELL_EMPHASIS[node.nodeName];
    if (node.nodeType === 3) {
      text += node.textContent || "";
    } else if (node.nodeName === "BR") {
      text += " ";
    } else if (node.nodeType === 1 && (node as Element).hasAttribute(CELL_BREAK_ATTR)) {
      flush();
      out += "<br>";
    } else if (isDefinedFootnoteRef(node as Element)) {
      flush();
      out += `[^${(node as Element).querySelector("a")!.getAttribute("data-footnote-ref")}]`;
    } else if (node.nodeName === "A" && /^https?:/i.test((node as Element).getAttribute("href") || "")) {
      const label = cellMarkdown(node as Element, marks).replace(/\s+/g, " ");
      if (!label.trim()) {
        text += label;
        return;
      }
      text += /^\s/.test(label) ? " " : "";
      flush();
      out += `[${label.trim().replace(/[[\]]/g, "\\$&")}](${cellLinkTarget((node as Element).getAttribute("href")!)})`;
      text += /\s$/.test(label) ? " " : "";
    } else if (mark && !marks.includes(mark) && !(mark === "_" && isIntraWord(node as Element))) {
      // Emphasis must hug its text (`** x **` does not parse), so the
      // surrounding whitespace moves outside the markers.
      const inner = cellMarkdown(node as Element, marks + mark).replace(/\s+/g, " ");
      if (!inner.trim()) {
        text += inner;
        return;
      }
      text += /^\s/.test(inner) ? " " : "";
      flush();
      out += `${mark}${inner.trim()}${mark}`;
      text += /\s$/.test(inner) ? " " : "";
    } else if (node.nodeName === "CODE") {
      const code = (node.textContent || "").replace(/\s+/g, " ").trim();
      if (!code) return;
      flush();
      let tick = "`";
      while (code.includes(tick)) tick += "`";
      const pad = /^`|`$/.test(code) ? " " : "";
      out += `${tick}${pad}${code.replace(/\|/g, "\\|")}${pad}${tick}`;
    } else {
      node.childNodes.forEach(walk);
    }
  };
  cell.childNodes.forEach(walk);
  flush();
  return out;
}

/** Wix pages hold a tiny blurred copy of each image until it scrolls into view,
 *  and the original sits in the path before the resize instructions. */
function sharpWixImage(src: string): string {
  return src.replace(/^(https:\/\/static\.wixstatic\.com\/media\/[^/]+)\/v1\/[^/]+\/[^/]*\bblur_\d+[^/]*\/[^/]+$/, "$1");
}

/** Turndown with deterministic rules for the failure modes we found in baseline. */
function makeTurndown(baseUrl: string): TurndownService {
  const td = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "_",
    hr: "---",
  });
  td.use(gfm);
  td.remove(["script", "style", "nav", "header", "footer", "aside", "noscript"]);

  // Replaces turndown's built-in fenced rule, which only lengthens the fence
  // for ``` runs at column 0 — CommonMark also closes a fence indented up to 3
  // spaces, so a listing containing an indented ``` would end the block early.
  td.addRule("fencedCodeBlock", {
    filter: (node: HTMLElement) =>
      node.nodeName === "PRE" && node.firstChild?.nodeName === "CODE",
    replacement: (_content: string, node: TurndownService.Node) => {
      const codeEl = node.firstChild as HTMLElement;
      const lang = (codeEl.getAttribute("class") || "").match(/language-(\S+)/)?.[1] || "";
      const code = (codeEl.textContent || "").replace(/\n$/, "");
      const longest = Math.max(
        2,
        ...[...code.matchAll(/^ {0,3}(`{3,})/gm)].map((m) => m[1].length),
      );
      const fence = "`".repeat(longest + 1);
      return `\n\n${fence}${lang}\n${code}\n${fence}\n\n`;
    },
  });

  // Turndown has no rule for <u>, so it passes the raw tag through and the
  // Lens validator flags it (article.html-artifact). Underline carries no
  // meaning Lens renders, so keep the text and drop the tag.
  td.addRule("unwrapUnderline", {
    filter: "u",
    replacement: (content: string) => content,
  });

  // Turndown's default escaping covers Markdown punctuation but never `<` —
  // see escapeTagOpeners. This runs on TEXT nodes only: code spans/blocks
  // bypass escape() in turndown, and rule replacements (video iframes, math)
  // are never passed through it.
  const baseEscape = td.escape.bind(td);
  td.escape = (text: string) => escapeTagOpeners(baseEscape(text));

  // A literal dollar sign an adapter marked in prose (`markLiteralDollars`).
  // Emitted as `\$` so it can never open or close a math span; a rule's
  // replacement bypasses escape(), which would double the backslash.
  td.addRule("literalDollar", {
    filter: (node: HTMLElement) =>
      node.nodeName === "SPAN" && node.hasAttribute?.(LITERAL_DOLLAR_ATTR),
    replacement: () => "\\$",
  });

  // MathJax v2 CommonHTML: LaTeX source lives in .mjx-math[aria-label].
  td.addRule("mathjax", {
    filter: (node: HTMLElement) =>
      node.nodeName === "SPAN" && node.classList.contains("mjpage"),
    replacement: (_content: string, node: TurndownService.Node) => {
      const n = node as HTMLElement;
      const mathEl = n.querySelector(".mjx-math");
      const tex = (mathEl?.getAttribute("aria-label") || "").trim();
      if (!tex) return "";
      const display = n.className.includes("mjpage__block");
      return display ? `\n\n$$${tex}$$\n\n` : `$${tex}$`;
    },
  });

  // A table cell's line break, from normalize-dom's flattening.
  td.addRule("cellBreak", {
    filter: (node: HTMLElement) => node.nodeName === "SPAN" && node.hasAttribute?.(CELL_BREAK_ATTR),
    replacement: () => "<br>",
  });

  // A `|` in a cell's text would split the cell; turndown's escaping leaves it.
  td.addRule("cellPipe", {
    filter: (node: HTMLElement) => node.nodeName === "SPAN" && node.hasAttribute?.(CELL_PIPE_ATTR),
    replacement: () => "\\|",
  });

  // FALLBACK for tables the GFM plugin can't convert (no heading row —
  // ar5iv's ltx_tabular, layout tables): gfm `keep()`s them, dumping raw HTML
  // with class soup into the body. A plain pipe table (cell text only) trades
  // layout for readability, which is strictly better than markup. Added BEFORE
  // the display-equation rule so equation tables keep their $$ conversion, and
  // filtered to heading-less tables so gfm still handles proper data tables.
  td.addRule("fallbackTable", {
    filter: (node: HTMLElement) => {
      if (node.nodeName !== "TABLE") return false;
      if (
        node.classList?.contains("ltx_equation") ||
        node.classList?.contains("ltx_equationgroup")
      )
        return false; // display math — handled by ltxDisplayEquation
      // A gfm-convertible table has a heading row (THEAD, or all-TH first row).
      const firstRow = node.querySelector("tr");
      if (!firstRow) return false;
      const inThead = !!firstRow.closest?.("thead");
      const cells = Array.from(firstRow.children);
      const allTh = cells.length > 0 && cells.every((c) => c.nodeName === "TH");
      return !(inThead || allTh);
    },
    replacement: (content: string, node: TurndownService.Node) => {
      const table = node as HTMLElement;
      const rows = Array.from(table.querySelectorAll("tr")).filter(
        (r) => r.closest("table") === table, // skip nested tables' rows
      );
      const cellsOf = (r: Element) =>
        Array.from(r.children)
          .filter((c) => c.nodeName === "TD" || c.nodeName === "TH")
          .map(fallbackCellText);
      const grid = rows.map(cellsOf).filter((r) => r.some((c) => c));
      if (grid.length === 0) return content;
      const width = Math.max(...grid.map((r) => r.length));
      const pad = (r: string[]) =>
        `| ${Array.from({ length: width }, (_, i) => r[i] ?? "").join(" | ")} |`;
      const sep = `| ${Array.from({ length: width }, () => "---").join(" | ")} |`;
      return `\n\n${pad(grid[0])}\n${sep}\n${grid.slice(1).map(pad).join("\n")}\n\n`;
    },
  });

  // LaTeXML DISPLAY equations: ar5iv/arxiv-html wrap them in
  // <table class="ltx_equation"> / <table class="ltx_equationgroup"> layout
  // tables. The GFM table handling can't convert those, so without this rule
  // they were dumped into the body as kilobytes of raw MathML/HTML — the
  // single biggest structure defect in the 50-article blind eval (all 13 arXiv
  // items flagged). Recover the LaTeX from each inner <math alttext> instead.
  td.addRule("ltxDisplayEquation", {
    filter: (node: HTMLElement) =>
      (node.nodeName === "TABLE" || node.nodeName === "DIV") &&
      (node.classList?.contains("ltx_equation") ||
        node.classList?.contains("ltx_equationgroup")),
    replacement: (content: string, node: TurndownService.Node) => {
      const el = node as HTMLElement;
      const parts = Array.from(el.querySelectorAll("math[alttext]"))
        .map((m) =>
          (m.getAttribute("alttext") || "")
            .replace(/^\s*\\displaystyle\s*/, "")
            .trim(),
        )
        .filter(Boolean);
      if (parts.length === 0) return content; // no LaTeX source — keep default
      // An equation group renders one $$…$$ block with aligned rows.
      return `\n\n$$${parts.join(" \\\\\n")}$$\n\n`;
    },
  });

  // MathML (LaTeXML/ar5iv, Wikipedia): LaTeX source lives in <math alttext="…">.
  // Replacing the whole <math> also stops its presentation-MathML children from
  // leaking as garbled text.
  td.addRule("mathml", {
    // MathML elements are foreign nodes — jsdom reports nodeName as lowercase
    // "math", not "MATH".
    filter: (node: HTMLElement) => node.nodeName?.toLowerCase() === "math",
    replacement: (content: string, node: TurndownService.Node) => {
      const el = node as HTMLElement;
      const tex = (el.getAttribute("alttext") || "").trim();
      if (!tex) return content;
      const display = (el.getAttribute("display") || "").toLowerCase() === "block";
      // Inline math is one line in Markdown: a newline inside `$…$` ends it.
      return display ? `\n\n$$${tex}$$\n\n` : `$${tex.replace(/\s*\n\s*/g, " ")}$`;
    },
  });

  // --- Footnotes -----------------------------------------------------------
  // Normalize BOTH conventions seen in the wild to Markdown [^N] / [^N]: form:
  //   * markdown-it: .footnote-ref / .footnote-item / .footnotes(-list) /
  //     .footnote-backref
  //   * GFM / remark-rehype (GitHub, many static-site generators incl. Astro):
  //     <a data-footnote-ref>, <li id="fn-N">, <section data-footnotes> or
  //     id="footnotes", <a data-footnote-backref> / bare <a href="#fnref…">.

  // Drop footnote back-references and separators (UI, not content).
  td.addRule("footnoteBackref", {
    filter: (node: HTMLElement) =>
      node.classList?.contains("footnote-backref") ||
      node.classList?.contains("footnotes-sep") ||
      node.getAttribute?.("data-footnote-backref") != null ||
      (node.nodeName === "A" &&
        (node.getAttribute("href") || "").startsWith("#fnref")),
    replacement: () => "",
  });

  // Inline footnote markers -> [^N]
  td.addRule("footnoteRef", {
    filter: (node: HTMLElement) =>
      node.classList?.contains("footnote-ref") ||
      (node.nodeName === "SUP" &&
        !!node.querySelector('a[href^="#fn"], a[data-footnote-ref]')),
    replacement: (_content: string, node: TurndownService.Node) => {
      const el = node as HTMLElement;
      const a = el.querySelector("a") || el;
      const num =
        trailingNum(a.getAttribute?.("data-footnote-ref")) ||
        trailingNum(a.getAttribute?.("href")) ||
        trailingNum(a.textContent);
      return num ? `[^${num}]` : "";
    },
  });

  // Footnote definitions -> [^N]: content  (uses already-converted content)
  td.addRule("footnoteItem", {
    filter: (node: HTMLElement) =>
      node.nodeName === "LI" &&
      (node.classList?.contains("footnote-item") ||
        /^(user-content-)?fn[-:]?\d+$/i.test(node.id || "")),
    replacement: (content: string, node: TurndownService.Node) => {
      const num = trailingNum((node as HTMLElement).id);
      const text = content.trim().replace(/\n+/g, " ");
      return num ? `\n[^${num}]: ${text}\n` : content;
    },
  });

  // Neutralize the wrapping footnotes <section> AND its <ol> so the [^N]: items
  // are not re-numbered as an ordered list.
  td.addRule("footnotesWrapper", {
    filter: (node: HTMLElement) =>
      isFootnotesContainer(node) ||
      (node.nodeName === "OL" &&
        (isFootnotesContainer(node.parentNode as HTMLElement | null) ||
          !!node.querySelector('li[id^="fn"], li.footnote-item'))),
    replacement: (content: string) =>
      "\n\n" + content.replace(/\n{3,}/g, "\n\n").trim() + "\n",
  });

  // Drop "dead" anchors that convert to useless Markdown: heading self-links
  // (e.g. <a href="#slug">#</a> → `[#](#slug)`) and empty/broken anchors
  // (e.g. `[](false)`). Anchors wrapping an image/media child are kept so
  // image links survive.
  td.addRule("deadLink", {
    filter: (node: HTMLElement) => {
      if (node.nodeName !== "A") return false;
      if (node.querySelector && node.querySelector("img, picture, svg, video"))
        return false;
      const text = (node.textContent || "").trim();
      return text === "" || /^[#¶§※🔗]+$/u.test(text);
    },
    replacement: () => "",
  });

  // Preserve video embeds (YouTube / Vimeo) as a private marker that the
  // pipeline's resolving-videos stage replaces with the platform's canonical
  // `<clip>[[…]]</clip>` tag (importing the video first when needed) — see
  // video-embeds.ts. Turndown otherwise drops iframes entirely; non-video
  // iframes are still dropped — we never pass through arbitrary frames.
  td.addRule("videoEmbed", {
    filter: (node: HTMLElement) =>
      node.nodeName === "IFRAME" &&
      isVideoEmbedUrl(
        node.getAttribute("src") || node.getAttribute("data-src"),
      ),
    replacement: (_content: string, node: TurndownService.Node) => {
      const el = node as HTMLElement;
      const src = el.getAttribute("src") || el.getAttribute("data-src") || "";
      return `\n\n${videoEmbedMarker(src)}\n\n`;
    },
  });

  // Lazy images: prefer data-src, resolve relative URLs.
  td.addRule("lazyImg", {
    filter: "img",
    replacement: (_content: string, node: TurndownService.Node) => {
      const n = node as HTMLElement;
      let src =
        n.getAttribute("data-src") ||
        n.getAttribute("data-srcset")?.split(" ")[0] ||
        n.getAttribute("src") ||
        "";
      if (!src || src.startsWith("data:")) return "";
      // A figure an adapter carries as bytes (`ConvertedSource.images`): the
      // pipeline uploads it and replaces the placeholder, as for PDF figures.
      if (src.startsWith(SOURCE_IMAGE_SCHEME)) {
        const index = src.slice(SOURCE_IMAGE_SCHEME.length);
        return /^\d+$/.test(index) ? `\n\n![[__pdfimg_${index}__]]\n\n` : "";
      }
      try {
        src = sharpWixImage(new URL(src, baseUrl).href);
      } catch {
        /* keep */
      }
      // Alt text is attribute data, not a text node, so it never passes
      // through escape() on its own (turndown's default img rule escapes alt;
      // this custom rule must do the same or `[`/`<` in alt breaks the image
      // syntax / vanishes under rehype-raw).
      const alt = td.escape(
        (n.getAttribute("alt") || "").replace(/\s+/g, " ").trim(),
      );
      return `![${alt}](${src})`;
    },
  });

  return td;
}

/**
 * HTML body → Markdown. Parses the body with the base URL, runs the deterministic
 * DOM normalization pass (footnote canonicalization + link absolutization), then
 * converts with the shared turndown rules. Single choke point so BOTH the adapter
 * and generic (Defuddle/Readability) paths get identical normalization.
 */
/** Section headings in a markdown body — the structural signal for spotting a
 *  gutted extraction whose raw length still looks plausible. */
export function sectionHeadingCount(md: string): number {
  return (md.match(/^#{2,4} /gm) ?? []).length;
}

/** Footnote definition blocks (`[^id]: …` plus blank/indented continuation
 *  lines), each returned as one trimmed block. */
export function footnoteDefinitionBlocks(md: string): string[] {
  const blocks: string[] = [];
  let current: string[] | null = null;
  for (const line of md.split("\n")) {
    if (/^\[\^[^\]]+\]:/.test(line)) {
      if (current) blocks.push(current.join("\n").trimEnd());
      current = [line];
      continue;
    }
    if (current && (line.trim() === "" || /^\s+\S/.test(line))) {
      current.push(line);
      continue;
    }
    if (current) {
      blocks.push(current.join("\n").trimEnd());
      current = null;
    }
  }
  if (current) blocks.push(current.join("\n").trimEnd());
  return blocks;
}

function htmlToMarkdown(bodyHtml: string, baseUrl: string): string {
  const dom = new JSDOM(`<body>${bodyHtml}</body>`, { url: baseUrl });
  const body = dom.window.document.body;
  normalizeArticleDom(body as unknown as Element, baseUrl);
  // A table neither table rule takes stays raw HTML, with its cell markers in it.
  return makeTurndown(baseUrl)
    .turndown(body.innerHTML)
    .replace(CELL_MARKER_RE, (_whole, attr: string) => (attr === CELL_BREAK_ATTR ? "<br>" : "|"))
    .trim();
}

const CELL_MARKER_RE = new RegExp(`<span (${CELL_BREAK_ATTR}|${CELL_PIPE_ATTR})(?:="")?>[^<]*</span>`, "g");

/** Inline elements holding only a space, as in `,<em> </em>word`. Extractors
 *  drop an empty-looking element and the word break with it, so keep the space
 *  and lose the element. A named anchor stays: links may point at it. So does
 *  a hidden element: its space was never on the page. */
const BLANK_INLINE_RE = /<(xmp|textarea|pre|script|style)\b[\s\S]*?<\/\1\s*>|<(a|b|em|font|i|mark|span|strong|u)(\s[^<>]*)?>((?:\s|&nbsp;|&#160;)+)<\/\2\s*>/gi;

export function keepBlankInlineSpaces(html: string): string {
  return html.replace(BLANK_INLINE_RE, (whole, rawBlock: string, _tag: string, attrs = "", space: string) =>
    rawBlock || /[\s"'](id|name|hidden)\b|display\s*:\s*none|visibility\s*:\s*hidden/i.test(attrs) ? whole : space,
  );
}

/** The page's visible top-level headings. Site chrome can carry an <h1> too. */
function pageHeadings(html: string, url: string): string[] {
  if (!/<h1[\s>]/i.test(html)) return [];
  const doc = new JSDOM(html, { url }).window.document;
  doc.querySelectorAll("h1 br").forEach((br) => br.replaceWith(" "));
  return [...doc.querySelectorAll("h1")]
    .filter((h) => !h.closest("nav, footer, aside"))
    .map((h) => (h.textContent || "").replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/** Internal: the winning extraction's metadata + provenance. */
interface Chosen {
  title: string;
  author: string[];
  published: string;
  via: string;
  siteName?: string;
  /** Canonical URL the adapter recovered (e.g. a mirror's "LW link"). */
  canonicalUrl?: string;
  /** True for a site adapter (owns its byline/date); false for the generic path. */
  adapterAuthored: boolean;
  requiredBodyPrefixMarkdown?: string;
}

/**
 * A usable canonical URL: absolute http(s) with a real path. Pages sometimes
 * declare their site root as canonical (misconfigured templates) — adopting
 * that would collapse every article on the site into one "duplicate".
 */
function usableCanonical(canonical: string | undefined): string {
  if (!canonical) return "";
  try {
    const u = new URL(canonical);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    if (u.pathname === "/" && !u.search) return "";
    return u.href;
  } catch {
    return "";
  }
}

export async function extractArticle(
  html: string,
  url: string,
  opts: {
    sourceUrl?: string;
    /** Fetcher for an adapter's `bodyMarkdownUrl`; injectable for tests. */
    fetchText?: (u: string) => Promise<string>;
    /** Figures of a converted structured source (`ConvertedSource.images`),
     *  referenced from the HTML as `lens-source-image:N`. */
    sourceImages?: PdfPageImage[];
  } = {},
): Promise<ExtractResult> {
  // `url` is where the HTML came from (used for adapter matching, base URL for
  // relative links, and URL-date fallback). `sourceUrl` is what we cite in the
  // document — usually the same, but differs when an adapter redirected the
  // fetch (e.g. arXiv abstract → ar5iv full text).
  const sourceUrl = opts.sourceUrl ?? url;
  const fetchText = opts.fetchText ?? fetchRawHtml;
  // Margin sidenotes live outside the article container that content selection
  // keeps; move them into it as footnotes first.
  html = keepBlankInlineSpaces(convertSidenotes(html));
  // Deterministic seed metadata (og/meta/JSON-LD) — also gives description+siteName.
  const htmlMeta = extractHtmlMeta(html);
  const ctx = adapterContext(url, html);

  let chosen: Chosen | null = null;
  let body: string | null = null;
  // Candidate bodies kept for the cross-extractor consensus confidence signal.
  let defuddleMd: string | undefined;
  let readabilityMd: string | undefined;

  // 1. Authoritative site adapter (short-circuit). Validate its output — if it
  //    mis-fired (wrong/empty container), discard and fall back to generic.
  const adapter = findAdapter(ctx);
  if (adapter) {
    const dom = new JSDOM(html, { url });
    const ex: AdapterExtract | null = adapter.extract(
      dom.window.document as unknown as Document,
      ctx,
    );
    if (ex) {
      // Body source, in precedence order: ready-made Markdown, a Markdown URL we
      // fetch (a site's native .md export — falls back to bodyHtml on failure),
      // or cleaned HTML we convert with the shared turndown.
      let md = "";
      if (typeof ex.bodyMarkdown === "string") {
        md = ex.bodyMarkdown.trim();
      } else if (ex.bodyMarkdownUrl) {
        try {
          const raw = await fetchText(ex.bodyMarkdownUrl);
          md = (ex.transformMarkdown ? ex.transformMarkdown(raw) : raw).trim();
        } catch {
          md = ex.bodyHtml ? htmlToMarkdown(ex.bodyHtml, url) : "";
        }
      } else if (ex.bodyHtml) {
        md = htmlToMarkdown(ex.bodyHtml, url);
      }
      const bodyPrefix = ex.bodyPrefixMarkdown?.trim();
      if (bodyPrefix && md) md = `${bodyPrefix}\n\n${md.trim()}`;
      if (md.length >= (ex.minBodyChars ?? MIN_ADAPTER_CHARS)) {
        body = md;
        chosen = {
          title: ex.title,
          author: ex.author,
          published: ex.published,
          via: adapter.id,
          siteName: ex.siteName,
          canonicalUrl: ex.canonicalUrl,
          adapterAuthored: true,
          requiredBodyPrefixMarkdown: bodyPrefix,
        };
      }
    }
  }

  // 2. Generic: run Defuddle AND Readability, convert both, keep the FULLER
  //    body. Defuddle is clean and usually best, but it occasionally
  //    mis-selects the container or drops the lede; Readability is the safety
  //    net against gross under-extraction.
  if (!chosen) {
    const candidates: {
      bodyHtml: string;
      title: string;
      author: string[];
      published: string;
      via: "defuddle" | "readability";
    }[] = [];
    try {
      // Defuddle reads a section wrapper's id as clutter when its heading's
      // slug contains a pattern like `next-` (see section-ids.ts).
      const doc = defuddleDocument(html, url);
      unmaskSectionWrapperIds(doc);
      const res = await Defuddle(doc, url, { markdown: false });
      if (res.content && res.content.trim()) {
        candidates.push({
          bodyHtml: res.content,
          title: stripSiteSuffix(res.title || "", {
            url,
            siteName: htmlMeta.siteName,
          }),
          author: res.author ? splitAuthors(res.author) : [],
          published: toIsoDate(res.published || ""),
          via: "defuddle",
        });
      }
    } catch {
      /* ignore */
    }
    try {
      const dom = new JSDOM(html, { url });
      const article = new Readability(
        dom.window.document as unknown as Document,
      ).parse();
      if (article?.content) {
        candidates.push({
          bodyHtml: article.content,
          title: stripSiteSuffix(article.title || "", {
            url,
            siteName: htmlMeta.siteName,
          }),
          author: article.byline ? splitAuthors(article.byline) : [],
          published: toIsoDate(article.publishedTime || ""),
          via: "readability",
        });
      }
    } catch {
      /* ignore */
    }

    if (candidates.length > 0) {
      const converted = candidates.map((c) => ({
        c,
        md: htmlToMarkdown(c.bodyHtml, url),
      }));
      const def = converted.find((x) => x.c.via === "defuddle");
      const rea = converted.find((x) => x.c.via === "readability");
      defuddleMd = def?.md;
      readabilityMd = rea?.md;
      // Prefer Defuddle (cleaner); switch to Readability only when it captures
      // substantially more (a strong signal Defuddle under-extracted). Raw
      // length alone can miss a gutted body: on 80k's factory-farming profile
      // Defuddle dropped every article section yet still measured 293k chars,
      // because the 162 footnote definitions dominate both candidates. A large
      // heading deficit catches that shape without penalizing extractions
      // whose only difference is cleaner footnote structure.
      const defuddleGutted =
        def &&
        rea &&
        sectionHeadingCount(rea.md) >= sectionHeadingCount(def.md) + 10;
      const pick =
        def && rea
          ? defuddleGutted || rea.md.length >= def.md.length * 1.25
            ? rea
            : def
          : def || rea!;
      body = pick.md;
      // Readability strips the id-anchored references markup, so on the pages
      // where it rescues a gutted body it typically keeps every [^N] reference
      // but loses all [^N]: definitions — graft those from the Defuddle
      // candidate (same converter, same source anchors, same ids).
      if (
        defuddleGutted &&
        pick === rea &&
        def &&
        footnoteDefinitionBlocks(body).length === 0
      ) {
        const defs = footnoteDefinitionBlocks(def.md);
        if (defs.length > 0) {
          body = `${body.trimEnd()}\n\n${defs.join("\n\n")}\n`;
        }
      }
      chosen = {
        title: pick.c.title,
        author: pick.c.author,
        published: pick.c.published,
        via: pick.c.via,
        adapterAuthored: false,
      };
    }
  }

  if (!chosen || body == null) {
    throw new Error("No extraction strategy could isolate the article body");
  }

  // arXiv metadata authority: the ABSTRACT page's citation_author/citation_date
  // metas are complete, ordered, and carry the exact submission date — while
  // the fetched LaTeXML page's author markup is unreliable (blind eval found
  // missing leading authors, "footnotemark:" fragments, affiliations-as-names)
  // and the arXiv id only yields YYYY-MM-01. One small extra fetch fixes
  // authors, date, and exact title casing at once. Gated on an injected
  // fetchText so unit tests without a stub never touch the network (the
  // pipeline always injects it).
  if (chosen.via === "arxiv" && opts.fetchText) {
    const absUrl = arxivAbsUrl(sourceUrl) || arxivAbsUrl(url);
    if (absUrl) {
      try {
        const absMeta = extractHtmlMeta(await opts.fetchText(absUrl));
        if (absMeta.author.length > 0) chosen.author = absMeta.author;
        if (absMeta.published) chosen.published = absMeta.published;
        // og:title is the clean paper title; <title> fallback carries an
        // "[2312.06942]" prefix — strip it either way.
        const absTitle = absMeta.title.replace(/^\[[^\]]*\]\s*/, "").trim();
        if (absTitle) chosen.title = absTitle;
      } catch {
        /* abs page unavailable — keep the adapter's own extraction */
      }
    }
  }

  // A bot-challenge / access-denied interstitial is not an article — fail
  // honestly so the pipeline records a failure instead of a junk document.
  if (looksLikeBlockPage(body)) {
    throw new Error(
      "Fetched a bot-verification / access-denied page, not an article",
    );
  }

  // Metadata precedence: site adapters own their byline/date; for the generic
  // path, structured page metadata (JSON-LD / citation_* / meta tags) is more
  // reliable than the extractors' heuristic byline, which tends to emit the
  // publication name on org/academic sites.
  const author = chosen.adapterAuthored
    ? chosen.author.length > 0
      ? chosen.author
      : htmlMeta.author
    : htmlMeta.author.length > 0
      ? htmlMeta.author
      : chosen.author;
  const published =
    (chosen.adapterAuthored
      ? chosen.published || htmlMeta.published
      : htmlMeta.published || chosen.published) ||
    dateBesideHeading(html, url) ||
    dateFromUrl(url);
  const siteName = chosen.siteName || htmlMeta.siteName;

  // Cite the canonical URL when one is declared. An adapter's own canonical (a
  // mirror's recovered "LW link") always wins. The page's <link rel="canonical">
  // is trusted only when the fetch was NOT redirected to a different host — an
  // adapter may have redirected (arXiv abstract → ar5iv), where the fetched
  // page's canonical points at the mirror rather than the submitted URL.
  let fetchRedirected = false;
  try {
    fetchRedirected = new URL(url).hostname !== new URL(sourceUrl).hostname;
  } catch {
    /* unparseable — treat as redirected (don't trust page canonical) */
    fetchRedirected = true;
  }
  // A page-declared canonical must also stay on the page's own site: a hostile
  // page declaring canonical=<some legit post> would otherwise be stored with
  // that post's source_url and block the real article from ever importing
  // (dedup poisoning). Adapter-recovered canonicals (fixed host maps) may
  // legitimately cross hosts and are exempt.
  const sameSite = (() => {
    try {
      const a = new URL(url).hostname.replace(/^www\./, "").toLowerCase();
      const c = new URL(htmlMeta.canonicalUrl).hostname
        .replace(/^www\./, "")
        .toLowerCase();
      return a === c || a.endsWith(`.${c}`) || c.endsWith(`.${a}`);
    } catch {
      return false;
    }
  })();
  const canonical =
    usableCanonical(chosen.canonicalUrl) ||
    (fetchRedirected || !sameSite ? "" : usableCanonical(htmlMeta.canonicalUrl));

  const meta: ArticleMeta = {
    title:
      chosen.title ||
      stripSiteSuffix(htmlMeta.title, { url, siteName: htmlMeta.siteName }),
    author,
    source_url: canonical || sourceUrl,
    published,
    description: htmlMeta.description,
  };

  // Figure placeholders exist only for images the caller supplied; any other
  // (a page that happens to use the scheme) would become a dead embed.
  const sourceImages = opts.sourceImages?.length && body.includes("![[__pdfimg_") ? opts.sourceImages : undefined;
  body = body.replace(/!\[\[__pdfimg_(\d+)__\]\]/g, (whole, i: string) =>
    sourceImages && Number(i) < sourceImages.length ? whole : "",
  );

  const assessment = assessExtraction({
    chosenBody: body,
    defuddleBody: defuddleMd,
    readabilityBody: readabilityMd,
    html,
    meta,
    siteName,
  });

  // An arXiv / ar5iv page links to its own PDF — that's the same document, not a
  // "link-out" to an external one — so don't let the heuristic reject the arXiv
  // URL the user submitted (e.g. when full-text is unavailable and we fall back
  // to the abstract).
  const onArxiv = /(^|\.)arxiv\.org$/.test(ctx.host) || ctx.host === "ar5iv.org";

  return {
    body,
    meta,
    siteName,
    via: chosen.via,
    linkedOut: onArxiv ? false : looksLikeLinkOut(body),
    assessment,
    requiredBodyPrefixMarkdown: chosen.requiredBodyPrefixMarkdown,
    images: sourceImages,
    // Site adapters read the page's heading themselves.
    pageHeading: chosen.adapterAuthored
      ? undefined
      : headingBesideTitle(
          pageHeadings(html, url).map((h) => stripSiteSuffix(h, { url, siteName: htmlMeta.siteName })),
          meta.title,
        ),
  };
}
