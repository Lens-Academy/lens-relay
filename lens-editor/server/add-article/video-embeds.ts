import * as path from "node:path";
import {
  checkRelayVideoIds,
  readRelayDocAtPath,
  relayArticleFolder,
  relayTranscriptFolder,
} from "../add-video/relay-docs";
import { extractVideoInput } from "../add-video/video-url";
import { fetchYouTubeTranscript } from "../add-video/fetch-transcript";
import { importVideo } from "../add-video/pipeline";
import { extractWords, flattenToWords } from "../add-video/transcript";

/**
 * Resolve the `__lensvideo:<url>__` markers that extraction emits for video
 * embeds (see adapters/util.ts videoEmbedMarker) into the platform's canonical
 * `<clip>[[../video_transcripts/…]]</clip>` tag (once `::video[[…]]`):
 *
 *   - a video that already has a transcript document on the relay is linked;
 *   - a YouTube video without one is imported first (transcript document, no
 *     lens) through the add-video pipeline, then linked;
 *   - anything else — a non-YouTube host, an unparseable URL, a YouTube video
 *     without captions (its transcript would be empty, which the content
 *     validator rejects), or a failed video import — degrades to a plain autolink so the article import is
 *     never held hostage by an auxiliary video, with the outcome recorded for
 *     the report and visible to the LLM reviewer.
 *
 * Substitution is total: every marker is replaced, so the private marker
 * syntax can never leak into a validated draft or the written document. All
 * bodies (both review candidates) are resolved against one shared URL map so
 * a video shared between candidates is imported at most once. Video imports
 * are idempotent from the article's side: an import interrupted mid-way is
 * found by the duplicate check on retry and simply linked.
 */

// Greedy up to the last `__` of the whitespace-bounded token, so URLs whose
// video id itself contains `__` stay intact.
export const VIDEO_MARKER_RE = /__lensvideo:(\S+)__(?!\S)/g;

export interface VideoEmbedResolution {
  url: string;
  outcome:
    | "linked-existing"
    | "imported"
    | "external-link"
    | "inline-link"
    | "no-captions"
    | "import-failed";
  /** Full relay transcript path (e.g. "Lens Edu/video_transcripts/x.md") for
   *  linked-existing/imported outcomes. */
  transcriptPath?: string;
  error?: string;
}

/** Wikilink target for a transcript, relative to the articles folder:
 * "Lens Edu/video_transcripts/x.md" → "../video_transcripts/x". */
export function transcriptWikilinkTarget(transcriptPath: string): string {
  const articleFolder = process.env.RELAY_ARTICLE_FOLDER || "Lens Edu/articles";
  return path.posix
    .relative(articleFolder, transcriptPath)
    .replace(/\.md$/, "");
}

/** The transcripts the resolved embeds link to, keyed by their path in the
 * content repo ("video_transcripts/x.md"), for the platform's validation: it
 * sees only the files it is sent. */
export async function readTranscriptFiles(
  resolutions: VideoEmbedResolution[],
  signal?: AbortSignal,
  log: (message: string) => void = () => {},
): Promise<Record<string, string>> {
  const root = path.posix.dirname(relayArticleFolder());
  const files: Record<string, string> = {};
  for (const transcriptPath of new Set(resolutions.map((r) => r.transcriptPath))) {
    if (!transcriptPath) continue;
    try {
      const text = await readRelayDocAtPath(transcriptPath, signal);
      if (text === null) log(`transcript ${transcriptPath} not found for validation`);
      else files[path.posix.relative(root, transcriptPath)] = text;
    } catch (err) {
      signal?.throwIfAborted();
      log(`could not read transcript ${transcriptPath} for validation: ${err}`);
    }
  }
  return files;
}

/** Content paths ("video_transcripts/x.md") of the transcripts the `<clip>`
 * tags of the article at `articlePath` ("articles/a.md") reference. */
export function clipTranscriptPaths(markdown: string, articlePath: string): string[] {
  const paths = new Set<string>();
  for (const m of markdown.matchAll(/<clip\b[^>]*>\[\[([^\]|#]+)[^\]]*\]\]<\/clip>/g)) {
    const target = path.posix.join(path.posix.dirname(articlePath), m[1].trim());
    // The platform takes transcripts from video_transcripts/ only.
    if (target.startsWith("video_transcripts/")) {
      paths.add(target.endsWith(".md") ? target : `${target}.md`);
    }
  }
  return [...paths];
}

/** The embed of a transcript's video, alone on its line. */
function clipTag(transcriptPath: string): string {
  return `<clip>[[${transcriptWikilinkTarget(transcriptPath)}]]</clip>`;
}

/** Prefer the canonical watch URL over an embed/player URL for plain links,
 * preserving a timestamp (`t`/`start`) when the source link carried one. */
function displayUrl(raw: string): string {
  const yt = extractVideoInput(raw);
  if (yt) {
    try {
      const u = new URL(raw);
      const t = u.searchParams.get("t") || u.searchParams.get("start");
      if (t && /^[\dhms]+$/i.test(t)) {
        return `${yt.url}${yt.url.includes("?") ? "&" : "?"}t=${t}`;
      }
    } catch {
      /* fall through to the bare canonical URL */
    }
    return yt.url;
  }
  try {
    const u = new URL(raw);
    const vimeo = u.pathname.match(/^\/video\/(\d+)/);
    if (u.hostname === "player.vimeo.com" && vimeo) {
      return `https://vimeo.com/${vimeo[1]}`;
    }
  } catch {
    /* keep the raw URL */
  }
  return raw;
}

/** Whether the marker at `offset` stands alone on an unindented line — the
 * only position where a `<clip>` tag is valid and renders. Markers
 * inside footnote definitions, list items, or other indented/inline contexts
 * must degrade to a plain link: the platform only resolves own-line top-level
 * imports, and a clip inside a footnote would break its continuation. */
function isTopLevelMarker(body: string, offset: number, length: number): boolean {
  const lineStart = body.lastIndexOf("\n", offset - 1) + 1;
  const prefix = body.slice(lineStart, offset);
  const lineEnd = body.indexOf("\n", offset + length);
  const suffix = body.slice(offset + length, lineEnd < 0 ? body.length : lineEnd);
  return prefix === "" && suffix.trim() === "";
}

export interface ResolveVideoEmbedsOptions {
  /** Prefix for the add-video work directories (one per imported video). */
  jobId: string;
  createdAt: string;
  signal?: AbortSignal;
  log?: (message: string) => void;
}

export interface ResolveVideoEmbedsResult {
  bodies: string[];
  resolutions: VideoEmbedResolution[];
}

export async function resolveVideoEmbeds(
  bodies: string[],
  opts: ResolveVideoEmbedsOptions,
): Promise<ResolveVideoEmbedsResult> {
  const { jobId, createdAt, signal, log = () => {} } = opts;

  const urls: string[] = [];
  const topLevelUrls = new Set<string>();
  for (const body of bodies) {
    for (const m of body.matchAll(VIDEO_MARKER_RE)) {
      if (!urls.includes(m[1])) urls.push(m[1]);
      if (isTopLevelMarker(body, m.index!, m[0].length)) topLevelUrls.add(m[1]);
    }
  }
  if (urls.length === 0) return { bodies, resolutions: [] };

  const videoByUrl = new Map(urls.map((u) => [u, extractVideoInput(u)]));
  const videoIds = [...new Set(
    [...videoByUrl.values()].filter((v) => v !== null).map((v) => v!.video_id),
  )];

  // Existing transcripts. A failed check links the videos instead of
  // importing them: an import that cannot see the library could write a
  // public second copy of a private video.
  let existing: Record<string, string | null> = {};
  let lookupError: string | null = null;
  if (videoIds.length > 0) {
    try {
      existing = await checkRelayVideoIds(videoIds, signal);
    } catch (err) {
      signal?.throwIfAborted();
      lookupError = `could not look up whether the video is already in the library: ${err instanceof Error ? err.message : err}`;
      log(`video dedup check failed, linking the videos instead: ${err}`);
    }
  }

  const topFolder = relayTranscriptFolder().split("/")[0];
  const resolutions: VideoEmbedResolution[] = [];
  const replacementByUrl = new Map<string, string>();
  const importedById = new Map<string, Promise<string | null>>();

  await Promise.all(
    urls.map(async (url) => {
      const video = videoByUrl.get(url) ?? null;
      if (!video) {
        resolutions.push({ url, outcome: "external-link" });
        replacementByUrl.set(url, `<${displayUrl(url)}>`);
        return;
      }
      // A video that only ever appears in inline/indented context (e.g. a
      // footnote definition) is a citation, not an article embed: link it,
      // don't import a transcript for it.
      if (!topLevelUrls.has(url)) {
        resolutions.push({ url, outcome: "inline-link" });
        replacementByUrl.set(url, `<${displayUrl(url)}>`);
        return;
      }
      if (lookupError) {
        resolutions.push({ url, outcome: "import-failed", error: lookupError });
        replacementByUrl.set(url, `<${displayUrl(url)}>`);
        return;
      }
      const existingPath = existing[video.video_id];
      if (existingPath) {
        const transcriptPath = (topFolder + existingPath).replace(/^\/+/, "");
        resolutions.push({ url, outcome: "linked-existing", transcriptPath });
        replacementByUrl.set(
          url,
          clipTag(transcriptPath),
        );
        return;
      }
      try {
        // Two URLs for the same video share one import.
        let pending = importedById.get(video.video_id);
        if (!pending) {
          pending = (async () => {
            const payload = await fetchYouTubeTranscript(video, signal);
            // No captions: no transcript document (it would be empty), a link instead.
            if (flattenToWords(extractWords(payload.transcript_raw)).length === 0) return null;
            const { mdPath } = await importVideo(
              `${jobId}-video-${video.video_id}`,
              payload,
              createdAt,
              { createLens: false, signal },
            );
            return mdPath;
          })();
          importedById.set(video.video_id, pending);
        }
        const transcriptPath = await pending;
        if (transcriptPath === null) {
          resolutions.push({ url, outcome: "no-captions" });
          replacementByUrl.set(url, `<${displayUrl(url)}>`);
          return;
        }
        resolutions.push({ url, outcome: "imported", transcriptPath });
        replacementByUrl.set(
          url,
          clipTag(transcriptPath),
        );
      } catch (err) {
        signal?.throwIfAborted();
        const message = err instanceof Error ? err.message : String(err);
        log(`video import failed for ${video.url}, linking instead: ${message}`);
        resolutions.push({ url, outcome: "import-failed", error: message });
        replacementByUrl.set(url, `<${displayUrl(url)}>`);
      }
    }),
  );

  const resolved = bodies.map((body) =>
    body.replace(VIDEO_MARKER_RE, (whole, url: string, offset: number) => {
      // A `<clip>` tag is only valid alone on an unindented line; any
      // other occurrence (footnote definition, list item, inline) degrades to
      // a plain link even when the video was imported for a top-level embed.
      if (!isTopLevelMarker(body, offset, whole.length)) return `<${displayUrl(url)}>`;
      // Total substitution: an unmapped marker (impossible in normal flow)
      // still degrades to a plain link rather than leaking marker syntax.
      return replacementByUrl.get(url) ?? `<${displayUrl(url)}>`;
    }),
  );
  return { bodies: resolved, resolutions };
}
