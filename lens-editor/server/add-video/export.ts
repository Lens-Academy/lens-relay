import { parseFrontmatter, yamlQuote } from "../yaml";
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

/**
 * Whether a video's file is private: `private:` in its frontmatter, set to
 * anything but `false`. The Lens platform shows a private video, and its
 * transcript, only to members of a cohort whose course uses it (lens-platform
 * `content_processor` isPrivateVideo, the same rule). A frontmatter that does
 * not parse counts as private when it has a `private:` line, so an import
 * never takes the flag off by misreading it.
 */
export function isPrivateVideoMarkdown(markdown: string): boolean {
  const fields = parseFrontmatter(markdown);
  if (fields) return fields.private != null && fields.private !== false;
  const block = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*$/m.exec(markdown)?.[1];
  return block !== undefined && /^private[ \t]*:/m.test(block);
}

/**
 * The file with `private: true` in its frontmatter: an existing `private:`
 * line is set to true, or the line is added after `url:` (at the end of the
 * block when there is none). Unchanged when it is private already.
 */
export function withPrivateFlag(markdown: string): string {
  if (isPrivateVideoMarkdown(markdown)) return markdown;
  const open = /^---[ \t]*\r?\n/.exec(markdown);
  const close = open && /^---[ \t]*$/m.exec(markdown.slice(open[0].length));
  if (!open || !close) return `---\nprivate: true\n---\n\n${markdown}`;
  const start = open[0].length;
  const end = start + close.index;
  const block = markdown.slice(start, end);
  const lines = block.split("\n");
  const own = lines.findIndex((line) => /^private[ \t]*:/.test(line));
  if (own >= 0) {
    lines[own] = "private: true";
  } else {
    const url = lines.findIndex((line) => /^url[ \t]*:/.test(line));
    // The block ends with the newline before the closing fence.
    lines.splice(url >= 0 ? url + 1 : Math.max(lines.length - 1, 0), 0, "private: true");
  }
  return markdown.slice(0, start) + lines.join("\n") + markdown.slice(end);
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
