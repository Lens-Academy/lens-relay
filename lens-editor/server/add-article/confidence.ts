import type { ArticleMeta } from "./types";

/**
 * Deterministic extraction-quality assessment — decides, WITHOUT an LLM, whether
 * an extraction is trustworthy or should be routed to the Claude QC step. Uses
 * classic content-extraction signals (cross-extractor consensus, link density,
 * coverage, truncation, structure) — all language-agnostic and char-based so
 * they work on non-English articles too.
 */

export interface ExtractionSignals {
  consensus: number | null; // agreement between Defuddle & Readability (0-1), null if single candidate
  lengthRatio: number | null;
  overlap: number | null; // char-4gram Jaccard
  linkDensity: number; // anchor-text chars / total chars (high = boilerplate)
  coverage: number; // body chars / full-page visible-text chars
  paragraphs: number;
  endsClean: boolean;
  teaser: boolean;
  chars: number;
  /** Section headings the other extractor kept that the chosen body lacks, as that extractor wrote them. */
  missingHeadings: string[];
}

export interface Assessment {
  /** Diagnostic signals behind the flags (retained for calibration/logging). */
  signals: ExtractionSignals;
  flags: string[]; // body flags: truncation, link-heavy, low-consensus, thin, missing-headings; meta flags: no-author, publisher-author, no-date
}

const TEASER_RE =
  /(subscribe to (keep|continue) reading|keep reading with a|read the (full|rest)|this post is for paid|become a (paid )?subscriber|sign up to (keep )?read|to keep reading this post)/i;
const TERMINAL = /[.!?…"'”’)\]》」。！？]$/;

function char4grams(s: string): Set<string> {
  const t = s.toLowerCase().replace(/\s+/g, " ").trim();
  const set = new Set<string>();
  for (let i = 0; i + 4 <= t.length; i += 1) set.add(t.slice(i, i + 4));
  return set;
}

/** Char-4gram Jaccard similarity of two strings (0-1), language-agnostic. Used
 *  for cross-extractor consensus and to gate the QC body-rewrite. */
export function jaccard(a: string, b: string): number {
  const A = char4grams(a);
  const B = char4grams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  const [small, big] = A.size < B.size ? [A, B] : [B, A];
  for (const g of small) if (big.has(g)) inter += 1;
  return inter / (A.size + B.size - inter);
}

/** Fraction of body chars that are inside markdown link text (excludes images). */
function linkDensity(md: string): number {
  let linkChars = 0;
  for (const m of md.matchAll(/(?<!!)\[([^\]]*)\]\([^)]*\)/g)) linkChars += m[1].length;
  const textChars = md.replace(/\s+/g, "").length || 1;
  return Math.min(1, linkChars / textChars);
}

/** Text for comparing headings across extractions: link text kept; footnote markers, section numbers, case and punctuation dropped. */
function comparableText(md: string): string {
  return md
    .replace(/\[\^[^\]]+\]/g, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    // Readability glues a footnote number to its word: "Grace<sup>1</sup>" becomes "Grace1".
    .replace(/(\p{L})\d+(?![\p{L}\p{N}])/gu, "$1")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    // Section numbers: one extractor keeps "1.1 Introduction", the other "Introduction".
    .replace(/^(\d+ )+/, "");
}

/**
 * Section headings (## to ######) of `other` that no line of `chosen` matches.
 * Defuddle can drop a whole section (see section-ids.ts) while the two bodies
 * still agree on length and wording, so the consensus signal misses it.
 * Readability also keeps page chrome Defuddle rightly removes ("Related
 * posts"), so a hit is a lead for the reviewer, not proof of loss.
 */
export function missingHeadings(chosen: string, other: string, title = ""): string[] {
  // Whole lines, counted: a heading's words in a sentence ("the results
  // show…") don't make its section present, nor does a second section's heading.
  const lines = new Map<string, number>();
  for (const line of chosen.split("\n")) {
    const key = comparableText(line);
    lines.set(key, (lines.get(key) ?? 0) + 1);
  }
  // Readability often keeps the page title as a heading ("Machines of Loving
  // Grace1" under the title "Dario Amodei — Machines of Loving Grace").
  const titleKey = comparableText(title);
  // Only a title of several words is distinctive enough to start a heading ("Scaling" is not).
  const isTitle = (key: string) =>
    key === titleKey ||
    (titleKey.split(" ").length >= 3 && key.startsWith(`${titleKey} `)) ||
    (titleKey.includes(key) && key.length * 2 >= titleKey.length);
  const missing: string[] = [];
  for (const m of other.matchAll(/^#{2,6}[ \t]+(.+?)[ \t]*$/gm)) {
    const heading = m[1];
    const key = comparableText(heading);
    if (key.length < 2 || isTitle(key)) continue;
    const left = lines.get(key) ?? 0;
    if (left > 0) lines.set(key, left - 1);
    else if (!missing.includes(heading)) missing.push(heading);
  }
  return missing;
}

function visibleTextLength(html: string): number {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim().length;
}

function isPublisherish(author: string, siteName: string, url: string): boolean {
  const a = author.toLowerCase().replace(/\s+/g, "");
  if (!a) return false;
  if (siteName && a === siteName.toLowerCase().replace(/\s+/g, "")) return true;
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    const parts = host.split(".");
    const label = (parts.length >= 2 ? parts[parts.length - 2] : parts[0]) || "";
    return !!label && a === label.toLowerCase();
  } catch {
    return false;
  }
}

export function assessExtraction(args: {
  chosenBody: string;
  defuddleBody?: string;
  readabilityBody?: string;
  html: string;
  meta: ArticleMeta;
  siteName: string;
}): Assessment {
  const { chosenBody, defuddleBody, readabilityBody, html, meta, siteName } = args;
  const chars = chosenBody.length;

  let consensus: number | null = null;
  let lengthRatio: number | null = null;
  let overlap: number | null = null;
  if (defuddleBody && readabilityBody && defuddleBody.length && readabilityBody.length) {
    lengthRatio =
      Math.min(defuddleBody.length, readabilityBody.length) /
      Math.max(defuddleBody.length, readabilityBody.length);
    overlap = jaccard(defuddleBody, readabilityBody);
    consensus = 0.5 * lengthRatio + 0.5 * overlap;
  }

  const ld = linkDensity(chosenBody);
  const vis = visibleTextLength(html);
  const coverage = vis > 0 ? Math.min(1, chars / vis) : 0;
  const paragraphs = chosenBody.split(/\n{2,}/).filter((p) => p.trim().length > 0).length;
  const trimmed = chosenBody.trim();
  const endsClean = TERMINAL.test(trimmed);
  const teaser = TEASER_RE.test(chosenBody);
  // Checked against both extractors, so it works whichever one was chosen.
  const missing = [
    ...new Set(
      [defuddleBody, readabilityBody].flatMap((other) => (other ? missingHeadings(chosenBody, other, meta.title) : [])),
    ),
  ];

  const flags: string[] = [];
  if (teaser || !endsClean) flags.push("truncation");
  if (ld > 0.45) flags.push("link-heavy");
  if (consensus != null && consensus < 0.55) flags.push("low-consensus");
  if (chars < 800) flags.push("thin");
  if (missing.length > 0) flags.push("missing-headings");
  if (meta.author.length === 0) flags.push("no-author");
  else if (
    meta.author.length === 1 &&
    isPublisherish(meta.author[0], siteName, meta.source_url)
  )
    flags.push("publisher-author");
  if (!meta.published) flags.push("no-date");

  return {
    signals: {
      consensus,
      lengthRatio,
      overlap,
      linkDensity: ld,
      coverage,
      paragraphs,
      endsClean,
      teaser,
      chars,
      missingHeadings: missing,
    },
    flags,
  };
}

/** Most headings the lead lists; a page full of chrome headings must not flood the prompt. */
const MAX_LEAD_HEADINGS = 20;

/** The reviewer's lead for `missingHeadings` hits, or "" when there are none. */
export function missingHeadingsLead(headings: string[]): string {
  if (headings.length === 0) return "";
  const listed = headings.slice(0, MAX_LEAD_HEADINGS).map((h) => `- ${JSON.stringify(h.slice(0, 200))}`);
  if (headings.length > listed.length) listed.push(`- …and ${headings.length - listed.length} more`);
  return `LEAD from the importer: one of the page's two HTML extractors kept these headings (quoted from the page), which are missing from at least one Markdown candidate:
${listed.join("\n")}
Each may be an article section the main extractor dropped whole, or page chrome it rightly removed (related posts, comments, newsletter boxes). Find each in the source HTML. Restore every one that belongs to the article, with all of its text, in source order.`;
}
