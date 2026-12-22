/**
 * Y.Text-direct comment operations, parallel to comment-utils.ts (which
 * operates through a CodeMirror EditorView). Used by the EduEditor's
 * comments sidebar where there is no single EditorView covering the doc.
 *
 * All ops dispatch through the Y.Doc transaction system so they sync over
 * relay-server like any other edit.
 */

import * as Y from 'yjs';
import { getCurrentAuthor } from '../components/Editor/extensions/criticmarkup';
import { withLinkedComments, type CriticMarkupRange } from './criticmarkup-parser';

/**
 * Encode user-supplied multi-line content for inline criticmarkup storage, so
 * decodeCommentContent round-trips it: on one line, and with `|` escaped, which
 * in a table row would end the cell.
 */
function encodeCommentContent(raw: string): string {
  return raw.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\|/g, '\\|');
}

function buildCommentMarkup(content: string): string {
  const author = getCurrentAuthor();
  const timestamp = Date.now();
  const meta = JSON.stringify({ author, timestamp });
  return `{>>${meta}@@${encodeCommentContent(content)}<<}`;
}

/**
 * Insert a new comment at `pos` in the Y.Text, as a thread of its own. With
 * `highlightFrom`, the text from there to `pos` is what the comment is on: it
 * is wrapped in a highlight the comment follows, {==text==}{>>comment<<}, as
 * a CriticMarkup comment on a span is written. Returns where the comment
 * starts (its thread's key).
 *
 * Comments that touch are one thread (parseThreads), so a new comment right
 * after or before another one is kept apart from it by a space; written
 * against it, it became a reply in that comment's thread. The space stays in
 * the text: with the comments hidden or stripped, `word{>>a<<} {>>b<<}.`
 * reads "word ." (there is no separator that threading by adjacency allows
 * and the text doesn't show).
 */
export function insertCommentInYText(ytext: Y.Text, content: string, pos: number, highlightFrom?: number): number {
  const markup = buildCommentMarkup(content);
  const text = ytext.toString();
  const after = text.slice(pos - 3, pos) === '<<}' ? ' ' : '';
  const before = text.slice(pos, pos + 3) === '{>>' ? ' ' : '';
  if (highlightFrom == null || highlightFrom >= pos) {
    ytext.insert(pos, `${after}${markup}${before}`);
    return pos + after.length;
  }
  const wrap = () => {
    ytext.insert(pos, `==}${markup}${before}`);
    ytext.insert(highlightFrom, '{==');
  };
  if (ytext.doc) ytext.doc.transact(wrap);
  else wrap();
  return pos + 6;
}

/**
 * Append a reply to a thread that ends at `threadEndPos`. The thread end
 * is the position just after the closing `<<}` of the last comment in the
 * thread, matching how parseThreads groups adjacent comments.
 */
export function replyInYText(ytext: Y.Text, content: string, threadEndPos: number): void {
  ytext.insert(threadEndPos, buildCommentMarkup(content));
}

/**
 * Delete a criticmarkup range entirely (all delimiters + content + metadata).
 * Used for "delete my own comment" — the caller is responsible for ownership
 * checks before invoking.
 */
export function deleteRangeInYText(ytext: Y.Text, range: CriticMarkupRange): void {
  ytext.doc!.transact(() => {
    ytext.delete(range.from, range.to - range.from);
  });
}

/**
 * Remove a comment thread (its `comments`, ranges of `ranges`, the Y.Text's
 * parse) and the highlight it is on, keeping the highlighted text: resolving
 * a comment, or deleting its last message (withLinkedComments).
 */
export function removeThreadInYText(ytext: Y.Text, ranges: CriticMarkupRange[], comments: CriticMarkupRange[]): void {
  const spans = withLinkedComments(ranges, comments).flatMap((r) =>
    r.type === 'highlight'
      ? [{ from: r.from, to: r.contentFrom }, { from: r.contentTo, to: r.to }]
      : [{ from: r.from, to: r.to }]);
  ytext.doc!.transact(() => {
    // Last first, so the earlier offsets still hold
    for (const span of spans.reverse()) ytext.delete(span.from, span.to - span.from);
  });
}

/**
 * Add `who`'s `emoji` reaction to a comment, or take it back if it is there.
 * Reactions live in the comment's metadata, {"author":…,"reactions":[["👍","Ann"]]},
 * which keeps one level of braces (the metadata pattern stops at the first `}`).
 * A comment without metadata takes none.
 */
export function toggleReactionInYText(ytext: Y.Text, range: CriticMarkupRange, emoji: string, who: string): void {
  const metaFrom = range.from + 3;
  const metaTo = range.contentFrom - 2;
  if (range.type !== 'comment' || metaTo <= metaFrom) return;
  let meta: Record<string, unknown>;
  try {
    meta = JSON.parse(ytext.toString().slice(metaFrom, metaTo));
  } catch {
    return;
  }
  const name = who.replace(/[{}"\\]/g, '').trim() || 'anonymous';
  const reactions = Array.isArray(meta.reactions) ? (meta.reactions as Array<[string, string]>) : [];
  const at = reactions.findIndex(([e, n]) => e === emoji && n === name);
  if (at >= 0) reactions.splice(at, 1);
  else reactions.push([emoji, name]);
  if (reactions.length > 0) meta.reactions = reactions;
  else delete meta.reactions;
  ytext.doc!.transact(() => {
    ytext.delete(metaFrom, metaTo - metaFrom);
    ytext.insert(metaFrom, JSON.stringify(meta));
  });
}

/**
 * Edit the content of an existing comment (or other criticmarkup range)
 * by replacing the inner content slice. Preserves metadata header and
 * delimiters.
 */
export function editRangeContentInYText(
  ytext: Y.Text,
  range: CriticMarkupRange,
  newContent: string
): void {
  // For comments, the stored content is escaped (same encoding rules).
  const encoded = range.type === 'comment' ? encodeCommentContent(newContent) : newContent;
  ytext.doc!.transact(() => {
    const existingLength = range.contentTo - range.contentFrom;
    ytext.delete(range.contentFrom, existingLength);
    ytext.insert(range.contentFrom, encoded);
  });
}

/**
 * Returns true iff the given range was authored by the current user
 * (best-effort by author name comparison).
 */
export function isOwnRange(range: CriticMarkupRange): boolean {
  return range.metadata?.author === getCurrentAuthor();
}
