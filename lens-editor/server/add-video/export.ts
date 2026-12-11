import { parse as parseYaml } from "yaml";
import { parseFrontmatter, setFrontmatter, yamlQuote } from "../yaml";
import { ARTICLE_DISCUSSION_PROMPT } from "../add-article/export";
import { VIDEO_STUB } from "../add-article/stub";
import type { TimestampedWord, FormattedTimestamp } from "./types";

/** Convert seconds to M:SS.mm format (e.g., 1:03.50) */
export function formatTimestamp(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${minutes}:${secs.toFixed(2).padStart(5, "0")}`;
}

/** Convert timestamped words to final timestamps.json format */
export function generateTimestampsJson(
  words: TimestampedWord[],
): FormattedTimestamp[] {
  return words.map((w) => ({
    text: w.text,
    start: formatTimestamp(w.start),
  }));
}

interface MarkdownParams {
  title: string;
  channel: string;
  url: string;
  body: string;
  /** %% comment blocks written between the frontmatter and the transcript,
   *  where people discuss the video (ARTICLE_DISCUSSION_PROMPT for a new one). */
  discussionBlocks?: string;
  tags?: string[];
  /** Write `private: true` (isPrivateVideoMarkdown). */
  private?: boolean;
}

/** Generate markdown with YAML frontmatter */
export function generateMarkdown(params: MarkdownParams): string {
  const lines = [
    "---",
    `title: ${yamlQuote(params.title)}`,
    `channel: ${yamlQuote(params.channel)}`,
    `url: ${yamlQuote(params.url)}`,
  ];
  if (params.private) lines.push("private: true");
  if (params.tags?.length) {
    lines.push("tags:", ...params.tags.map((tag) => `  - ${yamlQuote(tag)}`));
  }
  lines.push("---");
  const parts = [lines.join("\n"), params.discussionBlocks, params.body.trim()]
    .filter(Boolean);
  return parts.join("\n\n") + "\n";
}

/**
 * A video's file before (or without) its transcript: the frontmatter and a
 * discussion area. A later full import fills the transcript in under the
 * notes (parsePromotableStub with VIDEO_STUB).
 */
export function generateVideoStubMarkdown(params: {
  title: string;
  channel: string;
  url: string;
  private?: boolean;
}): string {
  return generateMarkdown({
    ...params,
    body: "",
    discussionBlocks: ARTICLE_DISCUSSION_PROMPT,
    tags: [VIDEO_STUB.tag, "validator-ignore"],
  });
}

// A frontmatter block, its fences allowing trailing blanks (parseFrontmatter).
const FENCED = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/** The platform's rule (content_processor isPrivateVideo): a `private` key,
 *  in any case, set to anything but `false`. */
function flagged(fields: object): boolean {
  return Object.entries(fields).some(([key, value]) => key.toLowerCase() === "private" && value !== false);
}

/**
 * Whether a video's file should be kept private: `private:` in its
 * frontmatter (any case), set to anything but `false` (an empty value too),
 * the rule of the Lens platform (content_processor isPrivateVideo). It errs towards
 * private: a frontmatter that does not parse counts when it has a `private:`
 * line, so an import never takes the flag off by misreading it. Whether the
 * platform itself reads the file as private is platformReadsPrivate.
 */
export function isPrivateVideoMarkdown(markdown: string): boolean {
  const text = markdown.replace(/^\uFEFF/, "");
  const fields = parseFrontmatter(text);
  if (fields) return flagged(fields);
  const block = FENCED.exec(text)?.[1];
  return block !== undefined && /^["']?private["']?[ \t]*:/im.test(block);
}

/**
 * Whether the Lens platform reads the file as private, by its own rules
 * (content_processor parseFrontmatter): the file opens with exactly `---`,
 * nothing is taken out first (no byte order mark, no pending changes), and a
 * frontmatter whose YAML does not parse, a repeated key included, reads as
 * none at all, so as public.
 */
export function platformReadsPrivate(markdown: string): boolean {
  const block = /^---\n([\s\S]*?)\n---/.exec(markdown.replace(/\r\n/g, "\n"))?.[1];
  if (block === undefined) return false;
  try {
    const fields: unknown = parseYaml(block);
    return !!fields && typeof fields === "object" && flagged(fields);
  } catch {
    return false;
  }
}

/**
 * The file with `private: true` in its frontmatter (setFrontmatter: every
 * `private` key becomes that one line, the rest stays as written; fences with
 * trailing blanks become plain `---`). Throws when the platform would still
 * not read the result as private, rather than write a file that only looks
 * marked.
 */
export function withPrivateFlag(markdown: string): string {
  if (platformReadsPrivate(markdown)) return markdown;
  const text = markdown.replace(/^\uFEFF/, "");
  const head = FENCED.exec(text)?.[0] ?? "";
  const fences = head
    .replace(/\r\n/g, "\n")
    .replace(/^---[ \t]*\n/, "---\n")
    .replace(/\n---[ \t]*(\n?)$/, "\n---$1");
  const marked = setFrontmatter(fences, { private: "private: true" }) +
    (head ? "" : "\n") + text.slice(head.length);
  if (!platformReadsPrivate(marked)) {
    throw new Error(
      'Could not mark the video private: the Lens platform cannot read this file\'s frontmatter ' +
        "(a repeated key, or a quote inside a quoted value?), so `private: true` would not take effect there. " +
        "Fix the frontmatter by hand, then import again.",
    );
  }
  return marked;
}

/** Generate filename base: lowercase, hyphenated, no special chars */
export function generateFilenameBase(channel: string, title: string): string {
  // Remove channel name suffix from title if present
  const channelSuffix = new RegExp(
    `\\s*[-–—]\\s*${escapeRegex(channel)}\\s*$`,
    "i",
  );
  const cleanTitle = title.replace(channelSuffix, "");

  // Combine channel and title
  let filename = `${channel}-${cleanTitle}`;

  // Remove special characters, replace spaces/underscores with hyphens
  filename = filename
    .toLowerCase()
    .replace(/[<>:"/\\|?*&]/g, "")
    .replace(/['\u2019]/g, "")
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");

  return filename;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
