import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { TimestampedWord, VideoPayload } from "./types";
import { extractWords, toPlainText, flattenToWords } from "./transcript";
import { alignWords } from "./alignment";
import {
  generateMarkdown,
  generateTimestampsJson,
  generateFilenameBase,
  isPrivateVideoMarkdown,
  withPrivateFlag,
} from "./export";
import { runClaude } from "./claude";
import { verifyCorrection } from "./verify";
import {
  createRelayDoc,
  editRelayDocTextById,
  upsertRelayDocReturningId,
  readRelayDocText,
  readRelayDocAtPath,
  replaceRelayBlob,
  relayTranscriptFolder,
  editorOpenUrl,
} from "./relay-docs";
import { maybeCreateLens } from "../lens-doc";
import { ARTICLE_DISCUSSION_PROMPT } from "../add-article/export";
import {
  parsePromotableStub,
  splitImportedDoc,
  VIDEO_STUB,
} from "../add-article/stub";

const WORK_BASE = "/tmp/transcripts";
const TIMEOUT_MS = 1_200_000; // 20 minutes
// Deadline for a whole video-import job (article queue): Claude's own 20-min
// ceiling above, plus the 8-min Claude-pool acquire timeout, plus margin for
// fetch + relay writes. Derived here so a TIMEOUT_MS change moves it too.
export const VIDEO_JOB_TIMEOUT_MS = TIMEOUT_MS + 15 * 60_000;

export interface VideoImportOptions {
  /** Also auto-create a lens wrapping the transcript (default true). */
  createLens?: boolean;
  /** Checked at stage boundaries so a cancelled job actually stops. */
  signal?: AbortSignal;
  /** Stage reporting for status UIs (article-queue jobs show job.stage). */
  onStage?: (stage: string) => void;
  /** Fired as soon as the transcript's editor URL is derived, before any
   *  writes -- the single source of the filename convention, so callers can
   *  surface a link without re-deriving the path. */
  onRelayUrl?: (relayUrl: string) => void;
  /** Re-import over the transcript already at this relay path ("Lens Edu/
   *  video_transcripts/x.md"): the document and its timestamps sidecar are
   *  replaced in place, and only once the cleanup and alignment have both
   *  succeeded. Unset for a first import. */
  replaceExisting?: { mdPath: string };
  /** Fill in the video stub at this relay path: the transcript is written
   *  under the notes people added to the stub, which are kept. */
  stubPath?: string;
  /** Mark the video private (`private: true` in its frontmatter). A file that
   *  is private already stays private whatever this says: neither a re-import
   *  nor filling in a stub ever takes the flag off. */
  private?: boolean;
}

/**
 * Core video import: raw transcript payload → formatted transcript +
 * timestamps + (optionally) a lens in the relay. Driven by the article
 * importer's YouTube-URL jobs (add-article/pipeline).
 */
export async function importVideo(
  jobId: string,
  payload: VideoPayload,
  createdAt: string,
  opts: VideoImportOptions = {},
): Promise<{ mdPath: string }> {
  const { createLens = true, signal, onStage, onRelayUrl, replaceExisting, stubPath } = opts;
  // Becomes true too when the stub or the transcript being replaced is private.
  let isPrivate = opts.private === true;
  const setStage = (stage: string) => {
    signal?.throwIfAborted();
    onStage?.(stage);
  };
  const workDir = path.join(WORK_BASE, jobId);
  const relayFolder = relayTranscriptFolder();
  // A re-import keeps the existing document's path (it may have been renamed
  // since): embeds and the lens resolve through it.
  const mdPath =
    replaceExisting?.mdPath ??
    stubPath ??
    `${relayFolder}/${generateFilenameBase(payload.channel, payload.title)}.md`;
  const jsonPath = mdPath.replace(/\.md$/i, ".timestamps.json");
  onRelayUrl?.(editorOpenUrl(mdPath));

  try {
    console.log(
      `[add-video] Processing "${payload.title}" (${payload.video_id})`,
    );
    // 1. Create work directory and write the plain-text transcript
    setStage("preparing");
    await fs.mkdir(workDir, { recursive: true });
    const plainText = toPlainText(payload.transcript_raw);
    await fs.writeFile(path.join(workDir, "raw.txt"), plainText);

    // Flatten multi-word entries (sentence-level) into individual words: these
    // carry the real caption timings and back both the phase-1 sidecar and the
    // phase-2 alignment.
    const originalWords = flattenToWords(extractWords(payload.transcript_raw));
    const publishedWords = plainText.trim().split(/\s+/);

    const hasTranscript = originalWords.length > 0;
    // The discussion area above the transcript; a stub's notes replace the
    // prompt when the transcript is filled in under them.
    let discussion: { discussionBlocks: string; tags?: string[] } = {
      discussionBlocks: ARTICLE_DISCUSSION_PROMPT,
    };
    const transcriptMarkdown = (body: string) =>
      generateMarkdown({
        title: payload.title,
        channel: payload.channel,
        url: payload.url,
        ...discussion,
        private: isPrivate,
        body: hasTranscript
          ? body
          : "*This video has no captions on YouTube, so no transcript could be imported.*",
      });
    // A file people may have edited since the importer wrote it, with its body
    // (the transcript) replaced: their frontmatter and %% notes stay.
    const withBody = (current: string, body: string): string | null => {
      const split = splitImportedDoc(current);
      if (!split) return null;
      const content = `${split.head}\n\n${body.trim()}\n`;
      return isPrivate ? withPrivateFlag(content) : content;
    };
    const sidecarJson = (words: TimestampedWord[]) =>
      JSON.stringify(generateTimestampsJson(words), null, 2);
    // Auto-create a lens wrapping the transcript (Asana 1215689584721257),
    // unless one exists. A lens failure must not fail the import, and this is
    // deliberately NOT an abort point: the transcript is already written.
    const createLensOnce = async (): Promise<void> => {
      onStage?.("creating-lens");
      try {
        const lensPath = await maybeCreateLens({
          docPath: mdPath,
          title: payload.title,
          segment: "Video",
        });
        console.log(
          lensPath
            ? `[add-video] Created lens ${lensPath}`
            : `[add-video] Lens already exists for ${mdPath}, skipped`,
        );
      } catch (lensErr) {
        console.warn(`[add-video] Lens creation failed (transcript saved): ${lensErr}`);
      }
    };
    // Human-written caption tracks already carry punctuation, casing and
    // correct spelling, so the cleanup pass has nothing to fix -- measured on
    // real videos it returned the input essentially unchanged. A video with
    // no captions has nothing to clean up either.
    const needsCleanup = hasTranscript && payload.transcript_type === "word_level";

    // The LLM cleanup and the re-alignment of the original timings to its
    // wording. Resolves to the cleaned text and its words, or to the reason
    // the cleanup was rejected; throws when Claude itself fails.
    const cleanUp = async (): Promise<
      { text: string; words: TimestampedWord[] } | { rejected: string }
    > => {
      setStage("polishing");
      console.log(
        `[add-video] Running Claude on ${publishedWords.length} words...`,
      );
      const result = await runClaude(workDir, TIMEOUT_MS, signal);
      if (result.exitCode !== 0) {
        throw new Error(
          `Claude exited with code ${result.exitCode}: ${result.stderr.slice(0, 500)}`,
        );
      }
      console.log(`[add-video] Claude finished (exit ${result.exitCode})`);

      const correctedText = await fs.readFile(
        path.join(workDir, "corrected.txt"),
        "utf-8",
      );
      const correctedWords = correctedText.trim().split(/\s+/);

      // Enforce what the prompt only asks for. A cleanup that paraphrases,
      // hallucinates or silently loses a chunk is worse than no cleanup.
      const verdict = verifyCorrection(publishedWords, correctedWords);
      if (!verdict.ok) return { rejected: verdict.reason ?? "verification failed" };

      setStage("aligning");
      return {
        text: correctedText.trim(),
        words: alignWords(originalWords, correctedWords),
      };
    };

    if (replaceExisting) {
      // RE-IMPORT. Nothing is written until the final text and its timings
      // are both known, so a failed or rejected cleanup leaves the existing
      // transcript exactly as it was.
      // No captions (removed by the uploader, or a degraded player response)
      // would replace a good transcript with the placeholder: refuse instead.
      if (!hasTranscript) {
        throw new Error(
          `YouTube returned no captions for this video, so nothing was changed: ${mdPath} still holds the previous transcript.`,
        );
      }
      let final = { text: plainText.trim(), words: originalWords };
      if (needsCleanup) {
        const cleaned = await cleanUp();
        if ("rejected" in cleaned) {
          throw new Error(
            `The cleanup was rejected (${cleaned.rejected}), so nothing was changed: ${mdPath} still holds the previous transcript.`,
          );
        }
        final = cleaned;
      }
      setStage("writing");
      // Notes people wrote above the old transcript survive the re-import:
      // read them only now, after the cleanup, so recent ones are kept too.
      let existing: string | null;
      try {
        existing = await readRelayDocAtPath(mdPath, signal);
      } catch (readErr) {
        throw new Error(
          `Could not read the existing transcript at ${mdPath}, so nothing was changed. Try again. (${readErr})`,
        );
      }
      if (existing && isPrivateVideoMarkdown(existing)) isPrivate = true;
      const content =
        (existing && splitImportedDoc(existing)?.hasComments && withBody(existing, final.text)) ||
        transcriptMarkdown(final.text);
      // Timings first, then the text. A failure between the two leaves the
      // timings describing text the document does not hold yet, so it is
      // reported as exactly that rather than as a generic failure.
      await replaceRelayBlob(jsonPath, sidecarJson(final.words), signal);
      try {
        await upsertRelayDocReturningId(mdPath, content, signal);
      } catch (writeErr) {
        throw new Error(
          `The timings in ${jsonPath} were replaced, but writing the transcript text to ${mdPath} failed, so the two no longer match. Re-import the video again to bring them back in step. (${writeErr})`,
        );
      }
      if (createLens) await createLensOnce();
      console.log(`[add-video] Re-imported "${payload.title}" over ${mdPath}`);
      return { mdPath };
    }

    // 2. PHASE 1 -- publish the transcript immediately.
    //    The text YouTube returns is already the real transcript, so there is
    //    no reason to make readers wait behind an LLM pass: the document and
    //    its lens land now, and the cleanup pass (if any) edits them
    //    afterwards.
    setStage("publishing");
    if (stubPath) {
      // Read the stub only now, so notes added while the transcript was
      // fetched are kept.
      const stub = await readRelayDocAtPath(mdPath, signal);
      if (stub === null) {
        throw new Error(
          `The video stub ${mdPath} disappeared while importing. Nothing was written; retry the import.`,
        );
      }
      if (isPrivateVideoMarkdown(stub)) isPrivate = true;
      const parsed = parsePromotableStub(stub, mdPath, VIDEO_STUB);
      discussion = {
        discussionBlocks: parsed.discussionBlocks || ARTICLE_DISCUSSION_PROMPT,
        tags: parsed.extraTags.length ? parsed.extraTags : undefined,
      };
    } else {
      // A file already at this path (the video-id lookup missed it, or
      // another upload has the same title) is written over: if it is private,
      // what replaces it is too.
      let there: string | null;
      try {
        there = await readRelayDocAtPath(mdPath, signal);
      } catch (readErr) {
        throw new Error(
          `Could not check whether ${mdPath} is already there, so nothing was written. Try again. (${readErr})`,
        );
      }
      if (there && isPrivateVideoMarkdown(there)) isPrivate = true;
    }
    // A video without captions still gets its document and lens: those are
    // what let it be referenced from course content, and neither depends on
    // having a transcript.
    const publishedContent = transcriptMarkdown(plainText.trim());
    const publishedDocId = await upsertRelayDocReturningId(
      mdPath,
      publishedContent,
      signal,
    );
    // The transcript in the relay is now complete and faithful. Everything
    // below is refinement: no later step may replace or invalidate it.

    // The timestamps sidecar is written exactly ONCE, at the very end, with
    // whatever wording the document finally holds. The relay stores .json
    // paths as blobs and blobs cannot be replaced -- a second POST /doc/upsert
    // answers 409 -- so writing it here as well as after the cleanup left the
    // sidecar describing the pre-cleanup wording while the document held the
    // cleaned text. That is exactly the desync the alignment step exists to
    // prevent, and it reached production before this was caught.
    const writeTimestamps = async (
      words: TimestampedWord[],
      sig?: AbortSignal,
    ): Promise<void> => {
      await createRelayDoc(jsonPath, sidecarJson(words), sig);
    };

    // 3. Auto-create a lens wrapping the transcript (Asana 1215689584721257).
    //    Opt out with createLens=false; a lens failure must not fail the import.
    //    Deliberately NOT an abort point: the transcript is complete, and a
    //    cancel arriving here must not route into the failure path.
    if (createLens) await createLensOnce();

    // 4. PHASE 2 -- clean up the auto-generated transcript. The job stays
    //    alive for this (it still holds its queue slot), but readers do not:
    //    the document above is already usable. Everything here is best-effort,
    //    so a failed or untrustworthy cleanup leaves the published transcript
    //    alone instead of failing the import.
    //
    //    Resolves to the re-aligned words when the cleanup actually replaced
    //    the document, and to null whenever the published transcript stands --
    //    which is what keeps the sidecar and the document describing the same
    //    text.
    const polish = async (): Promise<TimestampedWord[] | null> => {
      const cleaned = await cleanUp();
      if ("rejected" in cleaned) {
        console.warn(
          `[add-video] Cleanup rejected for "${payload.title}": ${cleaned.rejected} — keeping the published transcript`,
        );
        onStage?.("polish-rejected");
        return null;
      }
      const aligned = cleaned.words;

      // Readers can open and edit the transcript while the cleanup runs, and
      // a relay write replaces the whole document -- so only apply the cleanup
      // while the transcript itself is still exactly what we published. Edits
      // above it (frontmatter, %% notes) are kept: the cleaned transcript is
      // written under them.
      // One retry: a transient relay hiccup must not quietly downgrade this
      // guard into "overwrite and hope".
      let current: string | null = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          current = await readRelayDocText(publishedDocId, signal);
          break;
        } catch (readErr) {
          signal?.throwIfAborted();
          console.warn(
            `[add-video] Re-read attempt ${attempt}/2 for "${payload.title}" failed: ${readErr}`,
          );
        }
      }
      // Unreadable: skip the cleanup rather than write over notes we could
      // not see. The published transcript is complete without it.
      if (current === null) {
        console.warn(
          `[add-video] "${payload.title}" could not be re-read — keeping the published transcript`,
        );
        onStage?.("polish-skipped-doc-unreadable");
        return null;
      }
      const publishedBody = splitImportedDoc(publishedContent)?.body;
      const untouched = (text: string) => splitImportedDoc(text)?.body === publishedBody;
      const edited = () => {
        console.warn(
          `[add-video] "${payload.title}"'s transcript was edited while the cleanup ran — keeping the edited document`,
        );
        onStage?.("polish-skipped-doc-edited");
        return null;
      };
      if (!untouched(current)) return edited();

      setStage("writing");
      // In place, checked against the document as it is at the write: only
      // the transcript's span is sent, so an edit made meanwhile above it (a
      // note, `private: true`) merges instead of being written over.
      let applied = false;
      await editRelayDocTextById(publishedDocId, (live) => {
        if (!untouched(live)) return live;
        applied = true;
        return withBody(live, cleaned.text)!;
      }, signal);
      if (!applied) return edited();
      // Only past this point do the aligned timings describe what the
      // document actually says.
      return aligned;
    };

    let timestampWords = originalWords;
    // 5. Skip the cleanup where it has nothing to fix (see needsCleanup): the
    //    import is done, at a fraction of the latency and cost.
    if (needsCleanup) {
      try {
        timestampWords = (await polish()) ?? originalWords;
      } catch (polishErr) {
        if (signal?.aborted) {
          // A cancelled job still leaves the published document behind, and
          // the sidecar can only ever be written once -- so write the original
          // timings now rather than stranding that document without any. The
          // signal is deliberately not passed: it is already aborted.
          await writeTimestamps(originalWords).catch((err) =>
            // Nothing left to retry with: the document exists, so a resubmit
            // is deduped away, and this was the sidecar's only chance.
            console.error(
              `[add-video] "${payload.title}" was cancelled and its timestamps could not be written; the document has no word timings: ${err}`,
            ),
          );
          throw polishErr;
        }
        console.warn(
          `[add-video] Cleanup failed for "${payload.title}" (transcript published): ${polishErr}`,
        );
        onStage?.("polish-failed");
      }
    } else {
      console.log(
        `[add-video] "${payload.title}": ${
          hasTranscript ? "human captions" : "no captions"
        } — published as-is, skipping cleanup`,
      );
    }

    // 6. The single sidecar write. Skipped entirely when there are no captions,
    //    rather than writing an empty array.
    if (hasTranscript) {
      await writeTimestamps(timestampWords, signal);
    }
    // No catch: either the transcript was published (and must be left intact)
    // or no doc was ever written, in which case the old "processing failed"
    // placeholder would only be junk blocking a clean resubmit.
    return { mdPath };
  } finally {
    // Clean up work directory
    await fs.rm(workDir, { recursive: true }).catch(() => {});
  }
}
