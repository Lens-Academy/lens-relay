import * as path from "node:path";
import * as fs from "node:fs/promises";
import type { ArticleImportMode, ArticleJob, ArticleMeta } from "./types";
import { fetchRawBytes, fetchRawHtml, MIN_ARTICLE_CHARS } from "./fetch";
import { formEmbedFromUrl, formEmbedMeta, formTitleFromHtml, type FormEmbed } from "./form-embeds";
import { embedPdfImages } from "./pdf";
import { dedupUrlVariants } from "./url-normalize";
import { hostRemoteImages, newImageBudget, type HostImagesResult } from "./image-hosting";
import {
  deadMirrorImagesLead,
  isMirrorProxyImage,
  mirrorProxyImageUrls,
  resolveMirrorProxyImages,
} from "./mirror-images";
import {
  ArticleReviewRejectedError,
  ArticleReviewUnavailableError,
  MAX_REVIEW_ROUNDS,
  UNREVIEWED_STATUS,
  REVIEW_VERSION,
  buildMetadataNotice,
  buildRevertNotice,
  resolveArticleReviewerConfig,
  reviewArticle,
  type ArticleReviewBase,
  type ArticleReviewCandidates,
  type ReviewOutcome,
} from "./claude";
import { buildSourceEvidence, writeSourceEvidence } from "./source-evidence";
import { lostColors, lostColorsLead } from "./color-lead";
import { missingHeadingsLead } from "./confidence";
import {
  normalizeArticleBody,
  type NormalizationChange,
} from "./normalize-article";
import { assertArticleValid, validateArticleDraft, type ArticleValidationResult } from "./platform-validation";
import { forceTableCellCounts, normalizeTables } from "./table-repair";
import {
  createMemoryArticleReviewReporter,
  type ArticleReviewReporter,
} from "./review-report";
import {
  generateArticleMarkdown,
  generateArticleStubMarkdown,
  generateArticleFilenameBase,
  articleFilenameCandidates,
} from "./export";
import { isStub, parsePromotableArticleStub, VIDEO_STUB } from "./stub";
import {
  createRelayDoc,
  checkRelayDocsExist,
  checkRelayArticleUrls,
  createRelayAttachment,
  checkRelayVideoFiles,
  readRelayDocAtPath,
  relayTranscriptFolder,
  editorOpenUrl,
  editRelayDocText,
} from "../add-video/relay-docs";
import type { VideoInput } from "../add-video/video-url";
import {
  fetchYouTubeTranscript,
  fetchYouTubeVideoMeta,
} from "../add-video/fetch-transcript";
import {
  generateFilenameBase as generateVideoFilenameBase,
  generateVideoStubMarkdown,
  withPrivateFlag,
} from "../add-video/export";
import { importVideo } from "../add-video/pipeline";
import { readTranscriptFiles, resolveVideoEmbeds } from "./video-embeds";
import { maybeCreateLens } from "../lens-doc";
import { DuplicateDocumentError } from "./duplicate";
import { frontmatterText, parseFrontmatter } from "../yaml";

const WORK_BASE = "/tmp/articles";
export const NO_CAPTIONS_WARNING =
  'YouTube has no captions for this video, so its transcript is empty. Paste the transcript in, or add "noSpeech: true" to its frontmatter if the video has no speech. Until then the content validator reports it as an error wherever it is used.';
const EVIDENCE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
let lastEvidencePrune = 0;

async function pruneExpiredEvidence(): Promise<void> {
  if (Date.now() - lastEvidencePrune < 24 * 60 * 60 * 1000) return;
  lastEvidencePrune = Date.now();
  for (const entry of await fs.readdir(WORK_BASE, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const full = path.join(WORK_BASE, entry.name);
    const stat = await fs.stat(full).catch(() => null);
    if (stat && stat.mtimeMs < Date.now() - EVIDENCE_RETENTION_MS) {
      await fs.rm(full, { recursive: true }).catch(() => {});
    }
  }
}
/** Time limit for one image-rehosting pass; what is unfinished then stays
 *  external. */
const IMAGE_PHASE_TIMEOUT_MS = 90_000;

function relayArticleFolder(): string {
  return process.env.RELAY_ARTICLE_FOLDER || "Lens Edu/articles";
}

interface ExistingArticleMatch {
  path: string;
  stubContent?: string;
  /** The spelling that matched: the stored source_url but for a trailing slash. */
  matchedUrl?: string;
}

interface ArticleImportBehavior {
  stubOnly: boolean;
  createLens: boolean;
}

export function articleImportBehavior(
  mode: ArticleImportMode,
): ArticleImportBehavior {
  switch (mode) {
    case "stub":
      return { stubOnly: true, createLens: false };
    case "article":
      return { stubOnly: false, createLens: false };
    case "article-and-lens":
      return { stubOnly: false, createLens: true };
    default: {
      const exhaustive: never = mode;
      throw new Error(`Unhandled article import mode: ${exhaustive}`);
    }
  }
}

/**
 * Write an online form's embed record (see form-embeds.ts). Every import mode
 * writes the same file: a form has no text to stub, import or build a lens on.
 */
async function processFormEmbed(
  job: ArticleJob,
  form: FormEmbed,
  createdDate: string,
  folder: string,
  reporter: ArticleReviewReporter,
  setStage: (stage: string) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const topFolder = folder.split("/")[0];
  await setStage("checking-duplicates");
  const existing = await findExistingArticle([job.url, form.embedUrl], signal);
  if (existing) {
    throw new DuplicateDocumentError(
      `This form already has an embed file: ${topFolder}${existing.path}`,
      topFolder + existing.path,
      existing.matchedUrl,
    );
  }

  await setStage("fetching-form-title");
  let title = "";
  try {
    title = formTitleFromHtml(await fetchRawHtml(form.embedUrl, signal), form.provider);
  } catch (err) {
    signal?.throwIfAborted();
    console.warn(`[add-article] could not read the form's title, using "${form.provider} form": ${err}`);
  }
  const meta = formEmbedMeta(form, title);
  job.title = meta.title;

  const markdown = generateArticleMarkdown(meta, "", createdDate);
  const filenameBase = generateArticleFilenameBase(meta.author, meta.title);
  await setStage("validating");
  assertArticleValid(await validateArticleDraft(`articles/${filenameBase}.md`, markdown, { signal }));
  await setStage("writing");
  const docPath = await withArticleWriteLock(async () => {
    signal?.throwIfAborted();
    const candidates = articleFilenameCandidates(filenameBase, form.embedUrl).map(
      (b) => `${folder}/${b}.md`,
    );
    const taken = await checkRelayDocsExist(candidates, signal);
    const chosen = candidates.find((p) => !taken[p]);
    if (!chosen) throw new Error(`Document already exists: ${candidates[0]}`);
    await createRelayDoc(chosen, markdown, signal);
    return chosen;
  });
  job.relay_url = editorOpenUrl(docPath);
  job.relay_path = docPath;
  job.updated_at = new Date().toISOString();
  await reporter.finalDocument(markdown);
  console.log(`[add-article] Wrote form embed ${docPath}`);
}

/**
 * Import a YouTube video's transcript: mint + fetch the transcript
 * server-side, then reuse the add-video pipeline (Claude formatting,
 * timestamp alignment, relay write, optional lens). importMode maps as
 * "article" → transcript only, "article-and-lens" → + lens, "stub" → only
 * the file with its discussion area (title, channel, link, no transcript),
 * which a later full import fills in under the notes.
 */
async function processYouTubeVideo(
  job: ArticleJob,
  video: VideoInput,
  behavior: ArticleImportBehavior,
  setStage: (stage: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  // Duplicate check by video id -- the same relay check the bookmarklet
  // endpoint uses -- for every file that holds the video (a library can hold
  // two). A failed check stops the import: without it a re-import could not
  // find its document, a private import could not mark it, and any import
  // could write a public second copy of a private video.
  setStage("checking-duplicates");
  let existingPaths: string[];
  try {
    existingPaths = (await checkRelayVideoFiles([video.video_id], signal))[video.video_id] ?? [];
  } catch (err) {
    signal?.throwIfAborted();
    throw new Error(
      `Could not look up whether this video is already in the library, so nothing was ${job.replaceExisting ? "re-imported" : "imported"}. Try again. (${err instanceof Error ? err.message : err})`,
    );
  }
  const existingPath = existingPaths[0];
  const topFolder = relayTranscriptFolder().split("/")[0];
  // A video stub is not a duplicate for a full import: the transcript is
  // filled in under its notes.
  let stubPath: string | undefined;
  // Said when a duplicate is skipped: the import still marked it private.
  let marked = "";
  if (existingPath) {
    // A private import marks the files before anything else, so one that is
    // skipped, or fails later, still leaves the video private.
    if (job.private) {
      let changed = false;
      for (const path of existingPaths) changed = (await markVideoPrivate(topFolder + path, signal)) || changed;
      if (changed) {
        marked = existingPaths.length > 1
          ? `. It is now marked private, in all ${existingPaths.length} files that hold it: ${existingPaths.map((path) => topFolder + path).join(", ")}.`
          : ". It is now marked private.";
      }
    }
    let content: string | null = null;
    try {
      content = await readRelayDocAtPath(topFolder + existingPath, signal);
    } catch (err) {
      signal?.throwIfAborted();
      console.warn(`[add-article] could not read ${existingPath} to see whether it is a video stub: ${err}`);
    }
    if (content !== null) job.title ??= documentTitle(content);
    if (content !== null && isStub(content, VIDEO_STUB)) {
      job.relay_url = editorOpenUrl(topFolder + existingPath);
      if (behavior.stubOnly) {
        throw new DuplicateDocumentError(
          `A video stub already exists for this video: ${topFolder}${existingPath}${marked}`,
          topFolder + existingPath,
        );
      }
      stubPath = topFolder + existingPath;
    }
  }
  if (existingPath && !stubPath && !job.replaceExisting) {
    job.relay_url = editorOpenUrl(topFolder + existingPath);
    throw new DuplicateDocumentError(
      `This video was already imported: ${topFolder}${existingPath}${marked}`,
      topFolder + existingPath,
    );
  }
  const replaceExisting = job.replaceExisting && existingPath && !stubPath
    ? { mdPath: topFolder + existingPath }
    : undefined;

  if (behavior.stubOnly) {
    setStage("fetching-video-details");
    const meta = await fetchYouTubeVideoMeta(video, signal);
    job.title = meta.title;
    setStage("writing");
    const mdPath = `${relayTranscriptFolder()}/${generateVideoFilenameBase(meta.channel, meta.title)}.md`;
    // Never write over another video's file that happens to share the name.
    if ((await checkRelayDocsExist([mdPath], signal))[mdPath]) {
      throw new Error(`Document already exists: ${mdPath}`);
    }
    signal?.throwIfAborted();
    await createRelayDoc(
      mdPath,
      generateVideoStubMarkdown({
        title: meta.title,
        channel: meta.channel,
        url: video.url,
        private: job.private,
      }),
      signal,
    );
    job.relay_url = editorOpenUrl(mdPath);
    job.relay_path = mdPath;
    job.updated_at = new Date().toISOString();
    console.log(`[add-article] Wrote video stub ${mdPath}`);
    return;
  }

  setStage("fetching-transcript");
  const payload = await fetchYouTubeTranscript(video, signal);
  job.title = payload.title;
  job.updated_at = new Date().toISOString();

  const { mdPath, hasTranscript } = await importVideo(job.id, payload, job.created_at, {
    createLens: behavior.createLens,
    replaceExisting,
    stubPath,
    private: job.private,
    signal,
    onStage: setStage,
    // Surface the link as soon as the path is known -- the placeholder doc
    // exists during processing, and a later failure doc stays reachable.
    onRelayUrl: (relayUrl) => {
      job.relay_url = relayUrl;
      job.updated_at = new Date().toISOString();
    },
  });
  job.relay_path = mdPath;
  if (!hasTranscript) job.warning = NO_CAPTIONS_WARNING;
  console.log(
    `[add-article] Imported video transcript for ${job.url} ("${payload.title}")`,
  );
}

/**
 * Mark a video's file private where it stands: only its frontmatter changes
 * (editRelayDocText), so its notes keep their authors. Returns whether the
 * file changed. Throws when it cannot be marked, so a private import never
 * goes on with the video public.
 */
async function markVideoPrivate(path: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const changed = await editRelayDocText(path, withPrivateFlag, signal);
    if (changed) console.log(`[add-article] Marked ${path} private`);
    return changed;
  } catch (err) {
    signal?.throwIfAborted();
    throw new Error(
      `${path} is already in the library but could not be marked private, so nothing was imported. Add "private: true" to its frontmatter, or try again. (${err instanceof Error ? err.message : err})`,
    );
  }
}

function documentTitle(markdown: string): string | undefined {
  return frontmatterText(parseFrontmatter(markdown)?.title);
}

async function findExistingArticle(
  urls: string[],
  signal?: AbortSignal,
): Promise<ExistingArticleMatch | null> {
  const variants = dedupUrlVariants(...urls);
  const result = await checkRelayArticleUrls(variants, signal);
  const matchedUrl = variants.find((variant) => result.found[variant]);
  if (!matchedUrl) return null;
  const path = result.found[matchedUrl]!;
  const stub = variants
    .map((variant) => result.stubs[variant])
    .find((candidate) => candidate?.path === path);
  return { path, stubContent: stub?.content, matchedUrl };
}

// Serializes the resolve-filename → write step across concurrently-running jobs
// (the queue fires jobs in parallel). Without it, two distinct pages that share
// a filename base could both see the same candidate free and overwrite each
// other (the relay upsert replaces on conflict). Process-local; cross-process
// safety would need a relay create-only upsert (deferred to the relay PR).
let articleWriteChain: Promise<unknown> = Promise.resolve();
function withArticleWriteLock<T>(fn: () => Promise<T>): Promise<T> {
  const result = articleWriteChain.then(fn, fn);
  articleWriteChain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function onlyTableErrors(validation: ArticleValidationResult): boolean {
  // A truncated issue list may hide other errors: only a complete one counts.
  if (validation.truncated) return false;
  const errors = validation.issues.filter((issue) => issue.severity === "error");
  return errors.length > 0 && errors.every((issue) => issue.code === "article.table-malformed");
}

function markdownBody(markdown: string): string {
  const match = markdown.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
  return (match ? markdown.slice(match[0].length) : markdown)
    .trim()
    .replace(/^%%\r?\n[\s\S]*?\r?\n%%\r?\n+/, "")
    .trim();
}

export function assertRequiredBodyPrefix(
  body: string,
  requiredPrefix?: string,
): void {
  if (!requiredPrefix) return;
  const trimmed = body.trimStart();
  const occurrences = trimmed.split(requiredPrefix).length - 1;
  if (
    occurrences !== 1 ||
    (trimmed !== requiredPrefix && !trimmed.startsWith(`${requiredPrefix}\n\n`))
  ) {
    throw new Error(
      "The mandatory source download links were removed, changed, moved, or duplicated during article processing",
    );
  }
}

async function reportNormalizationChanges(
  reporter: ArticleReviewReporter,
  changes: NormalizationChange[],
): Promise<void> {
  if (!changes.length) return;
  console.log(`[add-article] Applied normalizations: ${JSON.stringify(changes)}`);
  for (const change of changes) {
    await reporter.programmatic({
      code: change.code,
      count: change.count,
      before: change.samples[0]?.before,
      after: change.samples[0]?.after,
      detail: { samples: change.samples },
    });
  }
}

/**
 * Readable publisher from a URL host, e.g. "https://bluedot.org/x" → "Bluedot".
 * Uses the registrable label (the part before the public suffix) rather than the
 * left-most subdomain, so "plato.stanford.edu" → "Stanford", not "Plato".
 */
export function publisherFromUrl(url: string): string {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    const parts = host.split(".").filter(Boolean);
    if (parts.length === 0) return host;
    // second-to-last label is usually the site name; skip short ccTLD-ish labels
    // (co/com/org/gov/ac/etc.) so "bbc.co.uk" → "Bbc".
    let label = parts.length >= 2 ? parts[parts.length - 2] : parts[0];
    if (parts.length >= 3 && label.length <= 3) label = parts[parts.length - 3];
    return label ? label.charAt(0).toUpperCase() + label.slice(1) : host;
  } catch {
    return "";
  }
}

/**
 * The Lens Edu content schema requires a non-empty author. A page without a
 * person's byline gets the publication or site name. A missing `published`
 * stays blank, which the schema allows.
 */
export function ensureRequiredMeta(meta: ArticleMeta, siteName: string): ArticleMeta {
  const author =
    meta.author.length > 0
      ? meta.author
      : [siteName.trim() || publisherFromUrl(meta.source_url)].filter(Boolean);
  return { ...meta, author };
}

/** The fragment of a submitted URL, unless it is a browser's text-highlight link. */
function urlFragment(url: string): string {
  try {
    const { hash } = new URL(url);
    return hash.startsWith("#:~:") ? "" : hash;
  } catch {
    return "";
  }
}

/**
 * Import an article deterministically: fetch raw HTML, isolate the article and
 * convert HTML→Markdown with a fixed converter (no LLM in the body path), then
 * write the finished document straight to the relay. Because extraction is
 * effectively instant there is no placeholder doc — and therefore no
 * placeholder→final churn in git-sync. On any failure nothing is written and
 * the job is marked failed by the queue.
 */
export async function processArticle(
  job: ArticleJob,
  signal?: AbortSignal,
  suppliedReporter?: ArticleReviewReporter,
): Promise<void> {
  console.log(`[add-article] Processing ${job.url}`);
  void pruneExpiredEvidence();
  const createdDate = new Date().toISOString().slice(0, 10);
  const folder = relayArticleFolder();
  const topFolder = folder.split("/")[0];
  const behavior = articleImportBehavior(job.importMode);
  const isStubOnly = behavior.stubOnly;
  const reporter = suppliedReporter ?? createMemoryArticleReviewReporter(job);
  const setStage = async (stage: string) => {
    // A cancelled/deadlined job must actually STOP — Promise.race in the queue
    // settles the job status but cannot kill this pipeline, so every stage
    // boundary re-checks the signal. Without this, a "cancelled" job kept
    // running and wrote its article minutes later (ghost writes; duplicates
    // after a retry).
    signal?.throwIfAborted();
    job.stage = stage;
    job.updated_at = new Date().toISOString();
    await reporter.stage(stage);
  };

  // YouTube URLs import the video's transcript through the video pipeline
  // instead of scraping the watch page as an "article". Non-video YouTube
  // URLs and stub mode were already rejected at submit time (routes.ts); the
  // classification was stored on the job at enqueue.
  if (job.video) {
    return processYouTubeVideo(job, job.video, behavior, setStage, signal);
  }

  const form = formEmbedFromUrl(job.url);
  if (form) {
    return processFormEmbed(job, form, createdDate, folder, reporter, setStage, signal);
  }

  // Reject the common duplicate case before downloading and parsing the page.
  // A matched stub is retained for a later full import to promote in place.
  let existingStub: ExistingArticleMatch | null = null;
  await setStage("checking-duplicates");
  try {
    const existing = await findExistingArticle([job.url], signal);
    if (existing) {
      if (!existing.stubContent) {
        throw new DuplicateDocumentError(
          `This URL was already imported: ${topFolder}${existing.path}`,
          topFolder + existing.path,
          existing.matchedUrl,
        );
      }
      if (isStubOnly) {
        job.title ??= documentTitle(existing.stubContent);
        throw new DuplicateDocumentError(
          `An article stub already exists for this URL: ${topFolder}${existing.path}`,
          topFolder + existing.path,
          existing.matchedUrl,
        );
      }
      existingStub = existing;
    }
  } catch (err) {
    if (err instanceof DuplicateDocumentError) {
      throw err;
    }
    console.warn(`[add-article] early source_url dedup check failed, proceeding: ${err}`);
  }

  // Fetch once and retain the source independently of the chosen extractor.
  // Claude reads only these local evidence files; it never fetches the source.
  await setStage("fetching-source-evidence");
  const workDir = path.join(WORK_BASE, job.id);
  const evidence = await buildSourceEvidence(job.url, signal);
  await writeSourceEvidence(workDir, evidence);
  const availableExtractions = evidence.htmlCandidates
    ? Object.values(evidence.htmlCandidates).filter((candidate): candidate is typeof evidence.extraction => !!candidate)
    : [evidence.extraction];
  let ex = evidence.extraction;
  // Lets the queue grant a long article more time before its deadline.
  job.source_chars = Math.max(...availableExtractions.map((candidate) => candidate.body.length));
  // Keep the preferred extraction's body as its own candidate. Metadata may be
  // completed from the companion extraction without silently relabelling that
  // companion body as the rendered candidate.
  const found = (field: "title" | "published") =>
    availableExtractions.map((candidate) => candidate.meta[field]).find(Boolean) ?? "";
  ex = {
    ...ex,
    meta: { ...ex.meta, title: ex.meta.title || found("title"), published: ex.meta.published || found("published") },
  };
  if (evidence.manifest.linked_tables) {
    await reporter.programmatic({
      code: "programmatic.linked-tables-inlined",
      count: evidence.manifest.linked_tables.inlined.length,
      detail: evidence.manifest.linked_tables,
    });
  }
  // Headings one extractor kept that a candidate lacks: possibly a section the
  // other dropped whole (confidence.ts). The reviewer gets them as a lead.
  const missingHeadings = [
    ...new Set(availableExtractions.flatMap((candidate) => candidate.assessment?.signals?.missingHeadings ?? [])),
  ];
  // Colours the article's words rely on, which Markdown cannot keep.
  const colors = [
    ...new Set([evidence.rawHtml, evidence.renderedHtml].flatMap((html) =>
      lostColors(html, availableExtractions.map((candidate) => candidate.body).join("\n")),
    )),
  ];
  await reporter.extraction({
    via: ex.via,
    linked_out: ex.linkedOut,
    assessment_flags: ex.assessment.flags,
    missing_headings: missingHeadings,
    lost_colors: colors,
    source_kind: evidence.manifest.source_kind,
    media_type: evidence.manifest.media_type,
    fetched_url: evidence.manifest.fetched_url,
    candidate_chars: ex.body.length,
  });

  // 3. Validate.
  if (!ex.meta.title) {
    throw new Error("Could not determine article title from page");
  }
  if (!isStubOnly && availableExtractions.every((candidate) => candidate.linkedOut)) {
    throw new Error(
      "This post is a link-out announcement (the article lives in an external Google Doc/arXiv/PDF). Import the linked source directly instead.",
    );
  }
  if (!isStubOnly && Math.max(...availableExtractions.map((candidate) => candidate.body.length)) < MIN_ARTICLE_CHARS) {
    throw new Error(
      `Extracted article suspiciously short (${ex.body.length} chars) — aborting`,
    );
  }
  let meta = ensureRequiredMeta(ex.meta, ex.siteName);
  let body = ex.body;
  let requiredBodyPrefix = ex.requiredBodyPrefixMarkdown;
  job.title = meta.title;

  // 4. Duplicate detection by SOURCE URL. The real duplicate signal is the
  //    source_url, not the filename (which is author+title and collides across
  //    distinct pages). Check every spelling of this article's identity — the
  //    submitted URL, the page's canonical URL, and their normalized forms
  //    (tracking params / trailing slash / mirror host stripped) — so the same
  //    article via a mirror or a utm-tagged link is refused too. Degrades
  //    gracefully: if the relay check errors, fall through to the filename
  //    guard below rather than blocking the import.
  await setStage("checking-duplicates");
  let filenameBase = generateArticleFilenameBase(meta.author, meta.title);
  if (!filenameBase) {
    throw new Error(`Could not derive filename from title: ${meta.title}`);
  }
  try {
    const existing = await findExistingArticle(
      [job.url, meta.source_url],
      signal,
    );
    if (existing) {
      if (!existing.stubContent) {
        throw new DuplicateDocumentError(
          `This URL was already imported: ${topFolder}${existing.path}`,
          topFolder + existing.path,
        );
      }
      if (isStubOnly) {
        throw new DuplicateDocumentError(
          `An article stub already exists for this URL: ${topFolder}${existing.path}`,
          topFolder + existing.path,
        );
      }
      if (existingStub && existingStub.path !== existing.path) {
        throw new Error(
          `Multiple article stubs match this URL (${topFolder}${existingStub.path} and ${topFolder}${existing.path}). Resolve the duplicate stubs before importing the full article.`,
        );
      }
      existingStub = existing;
    }
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.startsWith("This URL was already imported:") ||
        err.message.startsWith("An article stub already exists") ||
        err.message.startsWith("Multiple article stubs match"))
    ) {
      throw err;
    }
    console.warn(`[add-article] source_url dedup check failed, proceeding: ${err}`);
  }

  // 4.2. Write the stub now, before the slow part (review, images), so people
  //      can open the file and start adding notes while the import runs. The
  //      full article is merged into it at the end exactly as when importing
  //      over a stub that was already there (step 5): the notes are kept, and
  //      a stub that gained other text stops the import rather than lose it.
  //      If the import fails or is cancelled, the stub stays and a retry
  //      fills it in. A stub-only import ends here.
  let stubSourceUrl: string | undefined;
  if (!existingStub) {
    await setStage(isStubOnly ? "writing" : "creating-stub");
    const stubMarkdown = generateArticleStubMarkdown(meta, createdDate);
    const stubPath = await withArticleWriteLock(async () => {
      signal?.throwIfAborted();
      const candidates = articleFilenameCandidates(
        filenameBase,
        meta.source_url || job.url,
      ).map((b) => `${folder}/${b}.md`);
      const existing = await checkRelayDocsExist(candidates, signal);
      const chosen = candidates.find((p) => !existing[p]);
      if (!chosen) {
        throw new Error(`Document already exists: ${candidates[0]}`);
      }
      await createRelayDoc(chosen, stubMarkdown, signal);
      return chosen;
    });
    existingStub = {
      path: stubPath.slice(topFolder.length),
      stubContent: stubMarkdown,
    };
    stubSourceUrl = meta.source_url;
    job.relay_url = editorOpenUrl(stubPath);
    job.relay_path = stubPath;
    job.updated_at = new Date().toISOString();
    if (isStubOnly) {
      await reporter.finalDocument(stubMarkdown);
      console.log(`[add-article] Wrote stub ${stubPath}`);
      return;
    }
    console.log(`[add-article] Wrote stub ${stubPath}; importing the full text into it`);
  }

  // The images this job put in the relay: every validation is told they
  // exist, so their ![[attachments/...]] embeds resolve.
  const attachments = new Set<string>();
  const uploadAttachment = async (p: string, data: Uint8Array, mime: string) => {
    const result = await createRelayAttachment(topFolder, p, data, mime, signal);
    attachments.add(p.replace(/^\//, ""));
    return result;
  };

  // 4.5. Host + embed any PDF figure images: upload each to the folder's
  //      /attachments/ and replace its placeholder with the embed. Images that
  //      fail to upload are dropped (the text stays); never fails the import.
  if (ex.images?.length) {
    await setStage("uploading-images");
    const beforeImages = body;
    body = await embedPdfImages(body, ex.images, filenameBase, uploadAttachment);
    await reporter.programmatic({
      code: "programmatic.pdf-images-hosted",
      count: ex.images.filter((_, index) => beforeImages.includes(`![[__pdfimg_${index}__]]`)).length,
      before: beforeImages,
      after: body,
    });
  }

  // 4.6. Rehost hotlinked images as attachments, for every HTML import:
  //      hotlinks rot (ar5iv regenerates, sites redesign) and the library
  //      should be self-contained. Each image is capped in size, the article
  //      in total bytes; failures keep the external URL (an upgrade, never a
  //      gate) and are recorded in the report. PDF figures are hosted above.
  //      Both review candidates share one cache, so an image is fetched once.
  const hostedImages = new Map<string, string>();
  const imageBudget = newImageBudget();
  //      GreaterWrong /proxy-assets/ images (a mirror-fetched forum post) never
  //      load: they are first swapped for the post's real images from the
  //      forum API (read once per post), and any left over are
  //      collected for the report and the review lead.
  const forumApiAnswers = new Map<string, Promise<string>>();
  const deadMirrorImages = new Set<string>();
  const hostImages = async (markdown: string, slug: string, sourceUrl: string) => {
    let result: HostImagesResult = { hosted: 0, kept: [] };
    // A time limit per call (so at most two per article), so a slow or
    // tarpitting image host can never eat the job deadline and fail the import.
    // An owned timer, not AbortSignal.any + AbortSignal.timeout: those hold
    // their sources weakly and the timeout can be collected between fetches
    // (the hazard fetch-timeout.ts documents).
    const ctrl = new AbortController();
    const timer = setTimeout(
      () => ctrl.abort(new Error("image hosting time limit reached")),
      IMAGE_PHASE_TIMEOUT_MS,
    );
    const forwardAbort = () => ctrl.abort(signal?.reason);
    if (signal?.aborted) forwardAbort();
    else signal?.addEventListener("abort", forwardAbort, { once: true });
    try {
      const before = markdown;
      markdown = await resolveMirrorProxyImages(markdown, sourceUrl, (apiUrl) => {
        // One read per API URL; a failed read is not kept, so the other
        // candidate may try again.
        let answer = forumApiAnswers.get(apiUrl);
        if (!answer) {
          answer = fetchRawBytes(apiUrl, ctrl.signal, { accept: "application/json" }).then((r) =>
            new TextDecoder("utf-8").decode(r.bytes),
          );
          answer.catch(() => forumApiAnswers.delete(apiUrl));
          forumApiAnswers.set(apiUrl, answer);
        }
        return answer;
      });
      const resolved = mirrorProxyImageUrls(before).length - mirrorProxyImageUrls(markdown).length;
      const out = await hostRemoteImages(markdown, slug, {
        fetchImage: async (url, maxBytes, imageAbort) => {
          const r = await fetchRawBytes(url, imageAbort, { accept: "image/*", maxBytes });
          return { bytes: r.bytes, contentType: r.contentType };
        },
        upload: uploadAttachment,
        budget: imageBudget,
        signal: ctrl.signal,
        cache: hostedImages,
        onResult: (r) => { result = r; },
      });
      for (const url of mirrorProxyImageUrls(out)) deadMirrorImages.add(url);
      result.kept = result.kept.map((k) =>
        isMirrorProxyImage(k.url)
          ? { ...k, reason: `GreaterWrong /proxy-assets/ link, which does not load: re-host by hand (${k.reason})` }
          : k,
      );
      return { body: out, result, resolved: { count: resolved, before, after: markdown } };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", forwardAbort);
    }
  };
  if (ex.via !== "pdf" && /!\[[^\]]*\]\(https?:/.test(body)) {
    await setStage("uploading-images");
    const beforeImages = body;
    const hosting = await hostImages(body, filenameBase, meta.source_url || job.url);
    body = hosting.body;
    if (hosting.resolved.count > 0) {
      await reporter.programmatic({
        code: "programmatic.mirror-proxy-images-resolved",
        count: hosting.resolved.count,
        before: hosting.resolved.before,
        after: hosting.resolved.after,
      });
    }
    if (hosting.result.hosted > 0 || hosting.result.kept.length > 0) {
      await reporter.programmatic({
        code: "programmatic.images-hosted",
        count: hosting.result.hosted,
        before: beforeImages,
        after: body,
        detail: { kept_external: hosting.result.kept },
      });
    }
  }

  // 4.7. Resolve video-embed markers into `<clip>[[…]]</clip>` tags, importing
  //      each video's transcript first when the relay doesn't have it yet.
  //      Both review candidates share one resolution so a video is imported at
  //      most once; unresolvable embeds degrade to plain links (recorded), so
  //      an auxiliary video can never fail the article import.
  let unrenderedBodyResolved = evidence.htmlCandidates?.unrendered?.body;
  let transcriptFiles: Record<string, string> = {};
  if ([body, unrenderedBodyResolved ?? ""].some((b) => b.includes("__lensvideo:"))) {
    await setStage("resolving-videos");
    const beforeVideos = body;
    const videoBodies = unrenderedBodyResolved !== undefined ? [body, unrenderedBodyResolved] : [body];
    const videoResult = await resolveVideoEmbeds(videoBodies, {
      jobId: job.id,
      createdAt: job.created_at,
      signal,
      log: (message) => console.warn(`[add-article] ${message}`),
    });
    body = videoResult.bodies[0];
    const noCaptions = videoResult.resolutions.filter((r) => r.outcome === "no-captions");
    if (noCaptions.length > 0) {
      job.warning = `YouTube has no captions for ${noCaptions.map((r) => r.url).join(", ")}, so the article links to it instead of embedding it. To embed it, import the video, paste its transcript in, and replace the link with the embed.`;
    }
    if (unrenderedBodyResolved !== undefined) unrenderedBodyResolved = videoResult.bodies[1];
    transcriptFiles = await readTranscriptFiles(videoResult.resolutions, signal, (message) =>
      console.warn(`[add-article] ${message}`),
    );
    await reporter.programmatic({
      code: "programmatic.video-embeds-resolved",
      count: videoResult.resolutions.length,
      before: beforeVideos,
      after: body,
      detail: {
        resolutions: videoResult.resolutions.map(({ url, outcome, transcriptPath }) => ({
          url,
          outcome,
          ...(transcriptPath ? { transcript: transcriptPath } : {}),
        })),
      },
    });
  }

  // Safe normalization happens before validation. The first validation's
  // warnings and errors are review evidence; hybrid errors are repairable by
  // Claude for up to three review rounds, while final validation is the hard gate.
  let reviewed = false;
  // Why the LLM review did not complete (content filter, no PASS/REJECT).
  // Set: the article is still written, flagged `review-status: unreviewed`.
  let needsCheck: string | undefined;
  const NO_DECISION = "the review gave no PASS/REJECT";
  // A pass that fell back to another model after a refusal keeps that model
  // for the repair rounds, and provenance names the model that made the last pass.
  let reviewer = resolveArticleReviewerConfig();
  const trackReviewModel = (model: string) => {
    if (model !== reviewer.model) reviewer = { ...reviewer, model };
  };
  // A reviewer pass can bring back what normalizeTables repairs (maths pipes
  // in a cell, a caption against a table), so its output gets the same pass.
  const reviewedBody = async (markdown: string): Promise<string> => {
    const tables = normalizeTables(markdownBody(markdown));
    await reportNormalizationChanges(reporter, tables.changes);
    return tables.body;
  };
  await setStage("normalizing");
  const normalized = normalizeArticleBody(body, meta.source_url || job.url, {
    pdf: ex.via === "pdf-datalab",
  });
  body = normalized.body;
  assertRequiredBodyPrefix(body, requiredBodyPrefix);
  const hasDualCandidates = !!(
    evidence.htmlCandidates?.rendered && evidence.htmlCandidates.unrendered
  );
  if (!hasDualCandidates) await reportNormalizationChanges(reporter, normalized.changes);

  await setStage("validating-draft");
  let draft = generateArticleMarkdown(meta, body, createdDate);
  let validationStarted = Date.now();
  let validation = await validateArticleDraft(
    `articles/${filenameBase}.md`,
    draft,
    { signal, attachments, files: transcriptFiles },
  );
  let initialValidationDuration = Date.now() - validationStarted;
  let reviewCandidates: ArticleReviewCandidates | undefined;
  let candidateValidations: Record<ArticleReviewBase, typeof validation> | undefined;
  let candidateValidationDurations: Record<ArticleReviewBase, number> | undefined;
  let candidateNormalizationChanges: Record<ArticleReviewBase, NormalizationChange[]> | undefined;
  let candidateMeta: Record<ArticleReviewBase, ArticleMeta> | undefined;
  let candidateRequiredPrefix: Record<ArticleReviewBase, string | undefined> | undefined;

  const renderedExtraction = evidence.htmlCandidates?.rendered;
  const unrenderedExtraction = evidence.htmlCandidates?.unrendered;
  if (renderedExtraction && unrenderedExtraction) {
    const unrenderedMeta = ensureRequiredMeta(
      { ...unrenderedExtraction.meta, published: unrenderedExtraction.meta.published || meta.published },
      unrenderedExtraction.siteName,
    );
    let unrenderedBody = unrenderedBodyResolved ?? unrenderedExtraction.body;
    const unrenderedFilenameBase = generateArticleFilenameBase(
      unrenderedMeta.author,
      unrenderedMeta.title,
    ) || filenameBase;
    if (unrenderedExtraction.via !== "pdf") {
      unrenderedBody = (await hostImages(unrenderedBody, unrenderedFilenameBase, unrenderedMeta.source_url || job.url)).body;
    }
    const unrenderedNormalized = normalizeArticleBody(
      unrenderedBody,
      unrenderedMeta.source_url || job.url,
    );
    unrenderedBody = unrenderedNormalized.body;
    assertRequiredBodyPrefix(unrenderedBody, unrenderedExtraction.requiredBodyPrefixMarkdown);
    const unrenderedDraft = generateArticleMarkdown(unrenderedMeta, unrenderedBody, createdDate);
    const unrenderedValidationStarted = Date.now();
    const unrenderedValidation = await validateArticleDraft(
      `articles/${unrenderedFilenameBase}.md`,
      unrenderedDraft,
      { signal, attachments, files: transcriptFiles },
    );
    const unrenderedValidationDuration = Date.now() - unrenderedValidationStarted;

    reviewCandidates = {
      rendered: draft,
      unrendered: unrenderedDraft,
      validation: {
        rendered: validation.issues,
        unrendered: unrenderedValidation.issues,
      },
    };
    candidateValidations = { rendered: validation, unrendered: unrenderedValidation };
    candidateValidationDurations = {
      rendered: initialValidationDuration,
      unrendered: unrenderedValidationDuration,
    };
    candidateNormalizationChanges = {
      rendered: normalized.changes,
      unrendered: unrenderedNormalized.changes,
    };
    candidateMeta = { rendered: meta, unrendered: unrenderedMeta };
    candidateRequiredPrefix = {
      rendered: renderedExtraction.requiredBodyPrefixMarkdown,
      unrendered: unrenderedExtraction.requiredBodyPrefixMarkdown,
    };
  } else {
    await reporter.validation("initial", validation, initialValidationDuration);
    await reporter.originalDocument(draft);
  }

  await setStage("source-review");
  let reviewStarted = Date.now();
  let metaBeforeReview = meta;
  let outcome: ReviewOutcome | undefined;
  try {
    outcome = await reviewArticle(
      workDir,
      draft,
      meta,
      validation.issues,
      0,
      signal,
      reviewer,
      reviewCandidates,
      [
        buildMetadataNotice({
          dateMissing: !meta.published,
          // Either candidate may have found what the other missed.
          authorIsFallback: availableExtractions.every((candidate) => candidate.meta.author.length === 0),
          forumAccounts: ex.via === "forum-adapter",
          pdfProperties: ex.via.startsWith("pdf"),
          urlFragment: urlFragment(job.url),
          pageHeading: availableExtractions.map((candidate) => candidate.pageHeading).find(Boolean),
          title: meta.title,
        }),
        missingHeadingsLead(missingHeadings),
        deadMirrorImagesLead([...deadMirrorImages]),
        lostColorsLead(colors),
      ]
        .filter(Boolean)
        .join("\n\n"),
    );
    trackReviewModel(outcome.model);
    if (
      outcome.selectedBase &&
      candidateValidations &&
      candidateValidationDurations &&
      candidateNormalizationChanges &&
      candidateMeta &&
      candidateRequiredPrefix
    ) {
      validation = candidateValidations[outcome.selectedBase];
      initialValidationDuration = candidateValidationDurations[outcome.selectedBase];
      metaBeforeReview = candidateMeta[outcome.selectedBase];
      requiredBodyPrefix = candidateRequiredPrefix[outcome.selectedBase];
      await reportNormalizationChanges(
        reporter,
        candidateNormalizationChanges[outcome.selectedBase],
      );
      await reporter.baseSelection(outcome.selectedBase);
      await reporter.validation("initial", validation, initialValidationDuration);
      await reporter.originalDocument(outcome.originalMarkdown);
    }
    await reporter.llm(
      0,
      outcome.review,
      validation.issues.map((issue) => issue.code).filter((code): code is string => !!code),
      metaBeforeReview,
      outcome.meta,
      outcome.originalMarkdown,
      outcome.markdown,
      Date.now() - reviewStarted,
    );
    if (outcome.reverted.length > 0) {
      await reporter.protectedReverts(0, outcome.reverted);
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    if (reviewCandidates) {
      // No base was chosen: what gets written (if anything) is the
      // rendered candidate, the single-candidate default.
      if (error instanceof ArticleReviewUnavailableError && candidateNormalizationChanges) {
        await reportNormalizationChanges(reporter, candidateNormalizationChanges.rendered);
      }
      await reporter.validation("initial", validation, initialValidationDuration);
      await reporter.originalDocument(draft);
    }
    if (error instanceof ArticleReviewRejectedError) {
      await reporter.llmRejected(
        0,
        { decision: "reject", reason: error.reason },
        validation.issues.map((issue) => issue.code).filter((code): code is string => !!code),
        metaBeforeReview,
        Date.now() - reviewStarted,
      );
    } else {
      await reporter.llmFailure(
        0,
        error,
        Date.now() - reviewStarted,
        validation.issues.map((issue) => issue.code).filter((code): code is string => !!code),
      );
    }
    if (!(error instanceof ArticleReviewUnavailableError)) throw error;
    // The review could not give a verdict; that is no verdict on the
    // article. Write the deterministic draft, flagged for a Claude check.
    needsCheck = error.flagReason;
    console.warn(`[add-article] job=${job.id} importing unreviewed: ${error.message}`);
  }
  if (outcome) {
    if (outcome.review.unconfirmed) needsCheck ??= NO_DECISION;
    meta = outcome.meta;
    body = await reviewedBody(outcome.markdown);
    assertRequiredBodyPrefix(body, requiredBodyPrefix);
    filenameBase = generateArticleFilenameBase(meta.author, meta.title);
    draft = generateArticleMarkdown(meta, body, createdDate);

    await setStage("validating-repair");
    validationStarted = Date.now();
    validation = await validateArticleDraft(`articles/${filenameBase}.md`, draft, { signal, attachments, files: transcriptFiles });
    await reporter.validation("post-review", validation, Date.now() - validationStarted);
    // A pass whose protected-content edits were reverted must be followed by a
    // confirmation pass: an LLM checks that the reverted article is still
    // coherent (the reviewer may have made compensating edits elsewhere) and
    // can REJECT if it cannot stand. The notice rides on the repair loop.
    let pendingRevertNotice = outcome.reverted.length > 0 ? buildRevertNotice(outcome.reverted) : "";
    for (
      let repairRound = 1;
      (!validation.valid || pendingRevertNotice) && repairRound < MAX_REVIEW_ROUNDS;
      repairRound++
    ) {
      await setStage(repairRound === 1 ? "repair-review" : `repair-review-${repairRound + 1}`);
      reviewStarted = Date.now();
      const metaBeforeRepair = meta;
      const draftBeforeRepair = draft;
      try {
        outcome = await reviewArticle(
          workDir,
          draft,
          meta,
          validation.issues,
          repairRound,
          signal,
          reviewer,
          undefined,
          pendingRevertNotice,
        );
        trackReviewModel(outcome.model);
        if (outcome.review.unconfirmed) {
          needsCheck ??= NO_DECISION;
        } else if (needsCheck === NO_DECISION) {
          // A later pass reviewed the whole article and gave a verdict.
          needsCheck = undefined;
        }
        await reporter.llm(
          repairRound,
          outcome.review,
          validation.issues.map((issue) => issue.code).filter((code): code is string => !!code),
          metaBeforeRepair,
          outcome.meta,
          draftBeforeRepair,
          outcome.markdown,
          Date.now() - reviewStarted,
        );
        if (outcome.reverted.length > 0) {
          await reporter.protectedReverts(repairRound, outcome.reverted);
          pendingRevertNotice = buildRevertNotice(outcome.reverted);
        } else {
          pendingRevertNotice = "";
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        if (error instanceof ArticleReviewRejectedError) {
          await reporter.llmRejected(
            repairRound,
            { decision: "reject", reason: error.reason },
            validation.issues.map((issue) => issue.code).filter((code): code is string => !!code),
            metaBeforeRepair,
            Date.now() - reviewStarted,
          );
        } else {
          await reporter.llmFailure(
            repairRound,
            error,
            Date.now() - reviewStarted,
            validation.issues.map((issue) => issue.code).filter((code): code is string => !!code),
          );
        }
        if (!(error instanceof ArticleReviewUnavailableError)) throw error;
        // Keep the last reviewed draft; nobody confirmed what follows.
        needsCheck ??= error.flagReason;
        pendingRevertNotice = "";
        console.warn(`[add-article] job=${job.id} repair round ${repairRound + 1} unavailable, importing flagged: ${error.message}`);
        break;
      }
      meta = outcome.meta;
      body = await reviewedBody(outcome.markdown);
      assertRequiredBodyPrefix(body, requiredBodyPrefix);
      filenameBase = generateArticleFilenameBase(meta.author, meta.title);
      draft = generateArticleMarkdown(meta, body, createdDate);
      validationStarted = Date.now();
      validation = await validateArticleDraft(`articles/${filenameBase}.md`, draft, { signal, attachments, files: transcriptFiles });
      await reporter.validation(
        repairRound === 1 ? "post-repair-review" : `post-repair-review-${repairRound + 1}`,
        validation,
        Date.now() - validationStarted,
      );
    }
    if (pendingRevertNotice) {
      throw new Error(
        "protected-content edits were reverted in the final review round and no round remained to confirm the result",
      );
    }
  }
  // A miscounted table row must not discard a whole paper. When the review
  // rounds are spent and table rows are the only errors left, make the
  // counts match, flag each changed row for a human, and write the article.
  if (!validation.valid && onlyTableErrors(validation)) {
    const forced = forceTableCellCounts(body);
    if (forced.rows.length > 0) {
      await setStage("forcing-table-cells");
      body = forced.body;
      draft = generateArticleMarkdown(meta, body, createdDate);
      await reporter.programmatic({
        code: "programmatic.table-cell-counts-forced",
        count: forced.rows.length,
        before: forced.rows[0].before,
        after: forced.rows[0].after,
        detail: { rows: forced.rows },
      });
      validationStarted = Date.now();
      validation = await validateArticleDraft(`articles/${filenameBase}.md`, draft, { signal, attachments, files: transcriptFiles });
      await reporter.validation("post-table-repair", validation, Date.now() - validationStarted);
    }
  }
  assertArticleValid(validation);
  reviewed = !needsCheck;
  if (needsCheck) {
    job.review_status = "unreviewed";
    job.review_note = needsCheck;
  }
  job.title = meta.title;

  // 5. Fill the stub in (written at 4.2, or already there before the
  //    import): re-read it under the write lock, so notes added while the
  //    import ran are kept, and write the full article over it.
  await setStage("writing");
  const reviewStatus = needsCheck ? `${UNREVIEWED_STATUS} (${needsCheck})` : undefined;
  const stub = existingStub!;
  const mdPath = await withArticleWriteLock(async () => {
    // Last line of defense against post-abort ghost writes: the job may have
    // been cancelled while queued behind this lock.
    signal?.throwIfAborted();
    const refreshed = await findExistingArticle(
      [job.url, meta.source_url, ...(stubSourceUrl ? [stubSourceUrl] : [])],
      signal,
    );
    if (!refreshed || refreshed.path !== stub.path || !refreshed.stubContent) {
      throw new Error(
        `The article stub changed or disappeared while importing: ${topFolder}${stub.path}. No changes were written; inspect the stub and retry.`,
      );
    }
    const parsed = parsePromotableArticleStub(
      refreshed.stubContent,
      `${topFolder}${refreshed.path}`,
    );
    const promotedBase = generateArticleMarkdown(
      meta,
      body,
      parsed.created || createdDate,
      {
        discussionBlocks: parsed.discussionBlocks,
        extraTags: parsed.extraTags,
      },
    );
    const promotedPath = `${topFolder}${refreshed.path}`;
    const promotedMd = reviewed
      ? generateArticleMarkdown(meta, body, parsed.created || createdDate, {
          discussionBlocks: parsed.discussionBlocks,
          extraTags: parsed.extraTags,
          review: {
            reviewed: createdDate,
            version: REVIEW_VERSION,
            model: reviewer.model,
            sourceFetched: evidence.manifest.fetched_at.slice(0, 10),
            sourceKind: evidence.manifest.source_kind,
          },
        })
      : reviewStatus
        ? generateArticleMarkdown(meta, body, parsed.created || createdDate, {
            discussionBlocks: parsed.discussionBlocks,
            extraTags: parsed.extraTags,
            reviewStatus,
          })
        : promotedBase;
    const finalValidationStarted = Date.now();
    const finalValidation = await validateArticleDraft(refreshed.path.replace(/^\//, ""), promotedMd, { signal, attachments, files: transcriptFiles });
    await reporter.validation("final", finalValidation, Date.now() - finalValidationStarted);
    assertArticleValid(finalValidation);
    await reporter.finalDocument(promotedMd);
    await createRelayDoc(promotedPath, promotedMd, signal);
    return promotedPath;
  });
  job.relay_url = editorOpenUrl(mdPath);
  job.relay_path = mdPath;
  job.updated_at = new Date().toISOString();
  console.log(
    `[add-article] Wrote ${mdPath} (via ${ex.via}, ${body.length} chars)`,
  );

  // 6. The "full article + lens" mode wraps the article so it can be dropped
  //    straight into a module. A lens failure must not fail the import — the
  //    article is already saved.
  if (behavior.createLens) {
    await setStage("creating-lens");
    try {
      const lensPath = await maybeCreateLens({
        docPath: mdPath,
        title: meta.title,
        segment: "Article",
      });
      console.log(
        lensPath
          ? `[add-article] Created lens ${lensPath}`
          : `[add-article] Lens already exists for ${mdPath}, skipped`,
      );
    } catch (err) {
      console.warn(`[add-article] Lens creation failed (article saved): ${err}`);
    }
  }
}
