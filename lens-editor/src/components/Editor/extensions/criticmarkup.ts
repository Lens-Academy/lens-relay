// src/components/Editor/extensions/criticmarkup.ts
import {
  Facet,
  StateField,
  StateEffect,
  RangeSetBuilder,
  EditorSelection,
  EditorState,
  Compartment,
  Transaction,
} from '@codemirror/state';
import type { ChangeSpec } from '@codemirror/state';
import {
  ViewPlugin,
  Decoration,
  EditorView,
  keymap,
  WidgetType,
} from '@codemirror/view';
import type { ViewUpdate, DecorationSet } from '@codemirror/view';
import { criticMarkupKeymap, acceptChangeAtCursor, rejectChangeAtCursor, bulkChangeCount } from './criticmarkup-commands';
import { parse, parseThreads, isAdjacentEditPair, type CriticMarkupRange } from '../../../lib/criticmarkup-parser';

export interface CriticMarkupCommentBadgeInfo {
  badgeNumber: number;
  isFirstInThread: boolean;
  absoluteFrom: number;
}

/** Facet controlling whether accept/reject buttons are shown. Defaults to true. */
export const canAcceptRejectFacet = Facet.define<boolean, boolean>({
  combine: (values) => values.length > 0 ? values[0] : true,
});

/**
 * Translates a local editor position (inside this CodeMirror view) to the
 * absolute Y.Text offset that CommentsLayer expects. The file editor uses
 * the identity function (its view IS the whole Y.Text). Section editors in
 * the course editor configure this to add their slice's base offset.
 */
export const commentOffsetTranslator = Facet.define<
  (local: number) => number,
  (local: number) => number
>({
  combine: (vals) => vals[0] ?? ((n) => n),
});

/**
 * Callbacks invoked when the user clicks a comment badge in this editor view.
 * Receives the absolute Y.Text offset (already passed through
 * commentOffsetTranslator). Unlike the other facets in this file, this one
 * defines no `combine` — the facet value is the array of all registrations
 * and each one is invoked. `fromText`: the click was on the text the comment
 * is on (its highlight), which also places the cursor, so it opens the thread
 * rather than toggling it.
 */
export const commentClickCallback = Facet.define<(absFrom: number, opts?: { fromText?: boolean }) => void>();

// Author context - can be set externally
let currentAuthor = 'anonymous';

/**
 * Set the current author for CriticMarkup metadata.
 * This is used when wrapping edits in suggestion mode.
 */
export function setCurrentAuthor(author: string) {
  currentAuthor = author;
}

/**
 * Get the current author for CriticMarkup metadata.
 */
export function getCurrentAuthor(): string {
  return currentAuthor;
}

// CSS class mapping for each CriticMarkup type
const TYPE_CLASSES: Record<CriticMarkupRange['type'], string> = {
  addition: 'cm-addition',
  deletion: 'cm-deletion',
  substitution: 'cm-substitution',
  comment: 'cm-comment',
  highlight: 'cm-highlight',
};

function typeClass(range: CriticMarkupRange): string {
  return range.type === 'substitution'
    ? `${TYPE_CLASSES[range.type]} cm-criticmarkup-no-strikethrough`
    : TYPE_CLASSES[range.type];
}

// Line-level CSS classes for blank lines within suggestions
const LINE_CLASSES: Partial<Record<CriticMarkupRange['type'], string>> = {
  addition: 'cm-addition-line',
  deletion: 'cm-deletion-line',
};

/**
 * StateEffect to toggle suggestion mode on/off.
 */
export const toggleSuggestionMode = StateEffect.define<boolean>();

export const setCommentBadgeMap = StateEffect.define<Map<number, CriticMarkupCommentBadgeInfo> | null>();

export const commentBadgeMapField = StateField.define<Map<number, CriticMarkupCommentBadgeInfo> | null>({
  create() { return null; },
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setCommentBadgeMap)) return e.value;
    }
    return value;
  },
});

/**
 * The open comment thread, by where its first comment starts (its
 * data-comment-from), or null. Its text and badge are drawn open
 * (data-comment-focused) by the decorations themselves, so they stay drawn
 * through anything that redraws them: a collaborator's keystroke or caret.
 * Set on the comments layer's open and close; kept on its thread through edits
 * by mapping, as the layer keeps it by the thread's root comment. A section
 * editor, whose offsets are not the page's, leaves it alone.
 */
export const setFocusedComment = StateEffect.define<number | null>();

export const focusedCommentField = StateField.define<number | null>({
  create() { return null; },
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setFocusedComment)) return e.value;
    }
    // Text typed just before the comment goes before it (assoc 1)
    return value != null && tr.docChanged ? tr.changes.mapPos(value, 1) : value;
  },
});

const focusChanged = (tr: Transaction) => tr.effects.some((e) => e.is(setFocusedComment));

// Superscript digit characters for badge numbers
const SUPERSCRIPT_DIGITS = ['\u2070', '\u00B9', '\u00B2', '\u00B3', '\u2074', '\u2075', '\u2076', '\u2077', '\u2078', '\u2079'];

function toSuperscript(n: number): string {
  return String(n).split('').map(d => SUPERSCRIPT_DIGITS[parseInt(d)]).join('');
}

/**
 * Widget that renders the numbered badges of the comment threads on a point
 * (no text highlighted) of one line: in the margin just right of the text
 * column, at its line, as Notion marks a block's comments (index.css). All of
 * a line's badges are one widget, side by side: drawn one each, they all took
 * the same place in the margin and only the last could be seen. A comment on
 * highlighted text gets its number in the text, just after the highlight
 * (`onHighlight`), so each card's number can be found in the text (Luc, 29 Nov
 * 2026).
 */
class CommentBadgesWidget extends WidgetType {
  constructor(
    private badges: readonly { number: number; threadFrom: number }[],
    private focused: number | null,
    private onHighlight = false,
  ) {
    super();
  }

  toDOM(): HTMLElement {
    const group = document.createElement('span');
    group.className = this.onHighlight ? 'cm-comment-badges is-on-highlight' : 'cm-comment-badges';
    for (const { number, threadFrom } of this.badges) {
      const span = document.createElement('span');
      span.className = 'cm-comment-badge';
      span.textContent = String(number);
      span.dataset.commentFrom = String(threadFrom);
      span.title = 'Comment';
      if (threadFrom === this.focused) span.dataset.commentFocused = '';
      group.appendChild(span);
    }
    return group;
  }

  eq(other: CommentBadgesWidget): boolean {
    return this.focused === other.focused
      && this.onHighlight === other.onHighlight
      && this.badges.length === other.badges.length
      && this.badges.every((b, i) => b.number === other.badges[i].number && b.threadFrom === other.badges[i].threadFrom);
  }

  ignoreEvent(): boolean {
    return false; // Allow click events
  }
}

/**
 * StateField that tracks whether suggestion mode is active.
 * When true, edits are wrapped in CriticMarkup instead of being applied directly.
 */
export const suggestionModeField = StateField.define<boolean>({
  create() {
    return false;
  },
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(toggleSuggestionMode)) {
        return effect.value;
      }
    }
    return value;
  },
});

/**
 * StateField that holds parsed CriticMarkup ranges from the document.
 * Ranges are re-parsed whenever the document changes.
 */
export const criticMarkupField = StateField.define<CriticMarkupRange[]>({
  create(state) {
    return parse(state.doc.toString());
  },
  update(ranges, transaction) {
    if (!transaction.docChanged) return ranges;
    return parse(transaction.state.doc.toString());
  },
});

/**
 * Helper function to check if the editor selection intersects a given range.
 */
function selectionIntersects(
  selection: EditorSelection,
  from: number,
  to: number
): boolean {
  return selection.ranges.some((range) => range.to >= from && range.from <= to);
}

/**
 * Widget that renders a zero-width space to give hidden-syntax-only lines
 * a proper line height so the cursor remains visible.
 */
class CursorAnchorWidget extends WidgetType {
  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.textContent = '\u200B'; // zero-width space
    span.className = 'cm-cursor-anchor';
    return span;
  }

  eq(): boolean {
    return true; // All instances are equivalent
  }
}

/**
 * Widget that renders accept (checkmark) and reject (X) buttons for CriticMarkup.
 * Appears at the end of markup content when cursor is inside.
 *
 * Uses data attributes for range identification - click handlers are
 * attached via event delegation in the ViewPlugin.
 */
class AcceptRejectWidget extends WidgetType {
  constructor(
    readonly rangeFrom: number,
    readonly rangeTo: number,
    readonly merged: boolean = false
  ) {
    super();
  }

  toDOM(): HTMLElement {
    const container = document.createElement('span');
    container.className = 'cm-criticmarkup-buttons';
    container.dataset.rangeFrom = String(this.rangeFrom);
    container.dataset.rangeTo = String(this.rangeTo);
    if (this.merged) container.dataset.merged = '1';

    const acceptBtn = document.createElement('button');
    acceptBtn.className = 'cm-criticmarkup-accept';
    acceptBtn.textContent = '\u2713'; // checkmark
    acceptBtn.title = 'Accept change (Ctrl+Enter)';
    acceptBtn.setAttribute('aria-label', 'Accept change');

    const rejectBtn = document.createElement('button');
    rejectBtn.className = 'cm-criticmarkup-reject';
    rejectBtn.textContent = '\u2717'; // X mark
    rejectBtn.title = 'Reject change (Ctrl+Backspace)';
    rejectBtn.setAttribute('aria-label', 'Reject change');

    container.appendChild(acceptBtn);
    container.appendChild(rejectBtn);

    return container;
  }

  eq(other: AcceptRejectWidget): boolean {
    return this.rangeFrom === other.rangeFrom && this.rangeTo === other.rangeTo && this.merged === other.merged;
  }

  ignoreEvent(): boolean {
    return false; // Allow click events
  }
}

/**
 * Widget that renders accept/reject buttons with a count badge for bulk operations.
 * Shown when a text selection spans multiple CriticMarkup ranges; the count is
 * of the suggestions among them (bulkChangeCount), which the buttons act on.
 */
class BulkAcceptRejectWidget extends WidgetType {
  constructor(readonly count: number) {
    super();
  }

  toDOM(): HTMLElement {
    const container = document.createElement('span');
    container.className = 'cm-criticmarkup-buttons cm-criticmarkup-bulk';
    const changes = this.count === 1 ? '1 change' : `${this.count} changes`;

    const acceptBtn = document.createElement('button');
    acceptBtn.className = 'cm-criticmarkup-accept';
    acceptBtn.textContent = `\u2713 ${this.count}`;
    acceptBtn.title = `Accept ${changes} (Ctrl+Enter)`;
    acceptBtn.setAttribute('aria-label', `Accept ${changes}`);

    const rejectBtn = document.createElement('button');
    rejectBtn.className = 'cm-criticmarkup-reject';
    rejectBtn.textContent = `\u2717 ${this.count}`;
    rejectBtn.title = `Reject ${changes} (Ctrl+Backspace)`;
    rejectBtn.setAttribute('aria-label', `Reject ${changes}`);

    container.appendChild(acceptBtn);
    container.appendChild(rejectBtn);

    return container;
  }

  eq(other: BulkAcceptRejectWidget): boolean {
    return this.count === other.count;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

/**
 * Runs the accept or reject button that `target` is (in) and returns true, or
 * returns false when it is not one. The change acted on is chosen by the
 * selection: `savedSelection` (a selection the button's mousedown would have
 * collapsed) is restored first, or for a merged deletion+addition pair the
 * selection spans both ranges. Afterwards the selection collapses to the cursor.
 */
function runButton(view: EditorView, target: HTMLElement, savedSelection: { from: number; to: number } | null): boolean {
  const accept = target.closest('.cm-criticmarkup-accept');
  if (!accept && !target.closest('.cm-criticmarkup-reject')) return false;
  const container = target.closest('.cm-criticmarkup-buttons') as HTMLElement | null;
  if (savedSelection) {
    view.dispatch({ selection: { anchor: savedSelection.from, head: savedSelection.to } });
  } else if (container?.dataset.merged) {
    const from = parseInt(container.dataset.rangeFrom!, 10);
    const to = parseInt(container.dataset.rangeTo!, 10);
    view.dispatch({ selection: { anchor: from, head: to } });
  }
  if (accept) acceptChangeAtCursor(view);
  else rejectChangeAtCursor(view);
  view.dispatch({ selection: { anchor: view.state.selection.main.head } });
  return true;
}

/**
 * ViewPlugin that applies decorations (CSS classes) to CriticMarkup ranges.
 * Decorations are rebuilt when the document changes, viewport changes, or selection changes.
 * Delimiters and metadata are always hidden; accept/reject buttons shown when cursor is inside.
 */
interface CommentBadge {
  badgeNumber: number;
  isFirst: boolean;
  threadFrom: number;
}

/**
 * Which comments show a badge, and its number. Section editors can provide a
 * badge map sliced from the full document, so an open field keeps the same
 * comment numbers as the course comments sidebar. Threads on highlighted text
 * ({==text==}{>>…<<}) are in onHighlight (by each comment's from): their
 * number goes just after the highlight, not in the margin.
 */
function commentBadges(state: EditorState, ranges: readonly CriticMarkupRange[]) {
  const threads = parseThreads([...ranges]);
  const commentBadgeMap = new Map<number, CommentBadge>();
  // Translator from local CM positions to absolute Y.Text offsets
  const translateOffset = state.facet(commentOffsetTranslator);
  const suppliedBadgeMap = state.field(commentBadgeMapField);
  if (suppliedBadgeMap) {
    for (const range of ranges) {
      if (range.type !== 'comment') continue;
      const supplied = suppliedBadgeMap.get(range.from);
      if (!supplied) continue;
      commentBadgeMap.set(range.from, {
        badgeNumber: supplied.badgeNumber,
        isFirst: supplied.isFirstInThread,
        threadFrom: range.from,
      });
    }
  } else {
    for (let ti = 0; ti < threads.length; ti++) {
      const thread = threads[ti];
      for (let ci = 0; ci < thread.comments.length; ci++) {
        commentBadgeMap.set(thread.comments[ci].from, {
          badgeNumber: ti + 1,
          isFirst: ci === 0,
          threadFrom: thread.from,
        });
      }
    }
  }

  const onHighlight = new Set<number>();
  for (const thread of threads) {
    const first = ranges.indexOf(thread.comments[0]);
    const before = ranges[first - 1];
    if (before?.type === 'highlight' && before.to === thread.from) {
      for (const comment of thread.comments) onHighlight.add(comment.from);
    }
  }
  return { commentBadgeMap, onHighlight, translateOffset };
}

/**
 * Comments, hidden whole, with their badge if they show one; those over
 * several lines with their line breaks, and one taking up whole lines with
 * the line break before it too, so no empty line is left where it was.
 *
 * In a state field, not the decorations plugin: CodeMirror estimates the
 * height of lines it has not drawn from their length, leaving out only text
 * a state field hides. Hidden by the plugin, a comment's text and metadata
 * counted, so a line with a long comment was guessed several rows tall and
 * drawn one, and lines hidden over several rows were squashed to no height
 * by CSS. CodeMirror kept re-measuring against its guesses ("Measure loop
 * restarted", "Viewport failed to stabilize"), could draw the page shorter
 * than it is, and scrolling and the outline's jumps went wrong. (Replacing
 * line breaks needs a state field too.)
 */
function buildHiddenComments(state: EditorState): DecorationSet {
  const ranges = state.field(criticMarkupField);
  const { commentBadgeMap, onHighlight, translateOffset } = commentBadges(state, ranges);
  const { doc } = state;
  const focused = state.field(focusedCommentField, false) ?? null;
  // The badges each line shows, drawn together at the first of them
  const lineBadges = new Map<number, { number: number; threadFrom: number }[]>();
  const badgeAt = (range: CriticMarkupRange) => {
    const badge = onHighlight.has(range.from) ? undefined : commentBadgeMap.get(range.from);
    return badge?.isFirst ? badge : undefined;
  };
  // A thread on highlighted text: its number just after the highlight
  const highlightBadgeAt = (range: CriticMarkupRange) => {
    const badge = onHighlight.has(range.from) ? commentBadgeMap.get(range.from) : undefined;
    return badge?.isFirst ? badge : undefined;
  };
  for (const range of ranges) {
    if (range.type !== 'comment') continue;
    const badge = badgeAt(range);
    if (!badge) continue;
    const line = doc.lineAt(range.from).number;
    const list = lineBadges.get(line) ?? [];
    if (list.length === 0) lineBadges.set(line, list);
    list.push({ number: badge.badgeNumber, threadFrom: translateOffset(badge.threadFrom) });
  }
  const builder = new RangeSetBuilder<Decoration>();
  let last = -1;
  for (const range of ranges) {
    if (range.type !== 'comment') continue;
    const start = doc.lineAt(range.from);
    const end = doc.lineAt(range.to);
    let from = range.from;
    let to = range.to;
    if (start.number !== end.number && range.from === start.from && range.to === end.to) {
      if (from > 0) from -= 1;
      else if (to < doc.length) to += 1;
    }
    if (from < last) from = last;
    if (from >= to) continue;
    const badges = badgeAt(range) ? lineBadges.get(start.number) : undefined;
    if (badges) lineBadges.delete(start.number);
    const onText = highlightBadgeAt(range);
    let widget: CommentBadgesWidget | undefined;
    if (badges) {
      widget = new CommentBadgesWidget(badges, badges.some((b) => b.threadFrom === focused) ? focused : null);
    } else if (onText) {
      const threadFrom = translateOffset(onText.threadFrom);
      widget = new CommentBadgesWidget(
        [{ number: onText.badgeNumber, threadFrom }],
        threadFrom === focused ? focused : null,
        true,
      );
    }
    builder.add(from, to, Decoration.replace({ widget }));
    last = to;
  }
  return builder.finish();
}

const hiddenComments = StateField.define<DecorationSet>({
  create: buildHiddenComments,
  update(value, tr) {
    if (
      tr.docChanged ||
      tr.effects.some((e) => e.is(setCommentBadgeMap)) ||
      focusChanged(tr) ||
      tr.startState.facet(commentOffsetTranslator) !== tr.state.facet(commentOffsetTranslator)
    ) {
      return buildHiddenComments(tr.state);
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/**
 * A CriticMarkup delimiter (with its metadata) leaves nothing on the page.
 * Replaced, not shrunk to font-size 0: a font-size-0 span still has a box of
 * no height, which CodeMirror's click-to-position scan takes for text below
 * the pointer, so a click in the text beside it (a comment's highlight) was
 * sometimes placed at the delimiter and became a drag selection
 * ("{==this p"), and the comment did not open. A plugin cannot replace a line
 * break, so a delimiter that spans one keeps the font-size-0 mark.
 */
const replacedDelimiter = Decoration.replace({});
const shrunkDelimiter = Decoration.mark({ class: 'cm-hidden-syntax' });
function hiddenDelimiter(state: EditorState, from: number, to: number): Decoration {
  return state.doc.sliceString(from, to).includes('\n') ? shrunkDelimiter : replacedDelimiter;
}

export const criticMarkupPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    // Saved selection from mousedown, used for bulk accept/reject
    // (clicking a button collapses the selection before the click handler fires)
    private savedSelection: { from: number; to: number } | null = null;

    constructor(view: EditorView) {
      this.decorations = this.buildDecorations(view);

      // Capture selection on mousedown before the browser collapses it
      view.contentDOM.addEventListener('mousedown', (e) => {
        const target = e.target as HTMLElement;
        if (target.classList.contains('cm-criticmarkup-accept') ||
            target.classList.contains('cm-criticmarkup-reject')) {
          const sel = view.state.selection.main;
          if (sel.from !== sel.to) {
            this.savedSelection = { from: sel.from, to: sel.to };
            e.preventDefault(); // Prevent selection collapse
          }
        }
      });

      // Event delegation for accept/reject button clicks and comment badge clicks
      view.contentDOM.addEventListener('click', (e) => {
        const target = e.target as HTMLElement;
        if (runButton(view, target, this.savedSelection)) {
          e.preventDefault();
          e.stopPropagation();
          this.savedSelection = null;
        } else if (target.classList.contains('cm-comment-badge')) {
          e.preventDefault();
          e.stopPropagation();
          const absFrom = parseInt(target.dataset.commentFrom ?? '', 10);
          if (!isNaN(absFrom)) {
            view.state.facet(commentClickCallback).forEach((cb) => cb(absFrom));
          }
        } else {
          // Text a comment is on opens its thread, as in Notion; the click
          // still places the cursor
          const commented = target.closest<HTMLElement>('.cm-comment-target');
          const absFrom = parseInt(commented?.dataset.commentFrom ?? '', 10);
          if (commented && !isNaN(absFrom) && view.state.selection.main.empty) {
            view.state.facet(commentClickCallback).forEach((cb) => cb(absFrom, { fromText: true }));
          }
        }
      });
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet) {
        this.decorations = this.buildDecorations(update.view);
        return;
      }
      for (const tr of update.transactions) {
        for (const e of tr.effects) {
          if (e.is(setCommentBadgeMap) || e.is(setFocusedComment)) {
            this.decorations = this.buildDecorations(update.view);
            return;
          }
        }
      }
    }

    buildDecorations(view: EditorView): DecorationSet {
      const builder = new RangeSetBuilder<Decoration>();
      const ranges = view.state.field(criticMarkupField);
      const selection = view.state.selection;

      // Collect all decorations to sort before adding
      const decorations: Array<{ from: number; to: number; deco: Decoration }> = [];
      // Line decorations are added separately (must not be mixed into mark sort)
      const lineDecos: Array<{ from: number; deco: Decoration }> = [];

      // Translator from local CM positions to absolute Y.Text offsets
      const translateOffset = view.state.facet(commentOffsetTranslator);
      const focusedComment = view.state.field(focusedCommentField, false) ?? null;

      // Detect bulk selection: if selection spans multiple markup ranges,
      // show a single bulk widget for the suggestions among them instead of
      // per-range accept/reject buttons (none when they are all comments and highlights)
      const sel = selection.main;
      const bulkCount = bulkChangeCount(view);
      const isBulkSelection = bulkCount !== null;
      const canAcceptReject = view.state.facet(canAcceptRejectFacet);

      if (bulkCount && canAcceptReject) {
        decorations.push({
          from: sel.to,
          to: sel.to,
          deco: Decoration.widget({
            widget: new BulkAcceptRejectWidget(bulkCount),
            side: 1,
          }),
        });
      }

      // Pre-compute adjacent deletion+addition pairs for merged accept/reject buttons.
      // When a deletion ends exactly where an addition begins, they form a logical
      // substitution that should have a single button covering both ranges.
      const adjacentPairEnd = new Set<number>();   // indices of additions that are part of a pair
      const adjacentPairStart = new Set<number>(); // indices of deletions that are part of a pair
      for (let i = 0; i < ranges.length - 1; i++) {
        if (isAdjacentEditPair(ranges[i], ranges[i + 1])) {
          adjacentPairStart.add(i);
          adjacentPairEnd.add(i + 1);
        }
      }

      for (let ri = 0; ri < ranges.length; ri++) {
        const range = ranges[ri];
        const className = typeClass(range);
        const cursorInside = selectionIntersects(selection, range.from, range.to);

        // Comments are hidden, with their badge, by hiddenComments (a state
        // field, so CodeMirror's height estimates leave their text out)
        if (range.type === 'comment') continue;

        // Non-comment ranges: standard three-decoration pattern
        // Always hide delimiters and metadata, only show colored content
        // Opening delimiter + metadata (everything before content)
        decorations.push({
          from: range.from,
          to: range.contentFrom,
          deco: hiddenDelimiter(view.state, range.from, range.contentFrom),
        });

        // Content (between delimiters). A highlight a comment follows,
        // {==text==}{>>comment<<}, is the text the comment is on: Notion's
        // comment marking, which opens and lights up with its thread (the
        // comments layer sets data-comment-focused on data-comment-from)
        const next = ranges[ri + 1];
        const commentOn = range.type === 'highlight' && next?.type === 'comment' && next.from === range.to;
        decorations.push({
          from: range.contentFrom,
          to: range.contentTo,
          deco: commentOn
            ? Decoration.mark({
              class: `${className} cm-comment-target`,
              attributes: {
                'data-comment-from': String(translateOffset(next.from)),
                ...(translateOffset(next.from) === focusedComment && { 'data-comment-focused': '' }),
              },
            })
            : Decoration.mark({ class: className }),
        });

        // Closing delimiter
        decorations.push({
          from: range.contentTo,
          to: range.to,
          deco: hiddenDelimiter(view.state, range.contentTo, range.to),
        });

        // Add colored left border on lines within additions/deletions that have
        // no visible content (blank lines, or lines where all text is hidden syntax)
        const lineClass = LINE_CLASSES[range.type];
        if (lineClass) {
          const doc = view.state.doc;
          // Iterate ALL lines in the markup range (including delimiter lines)
          const startLine = doc.lineAt(range.from).number;
          const endLine = doc.lineAt(range.to).number;
          for (let ln = startLine; ln <= endLine; ln++) {
            const line = doc.line(ln);
            // Check if this line has any visible suggestion content
            const visibleFrom = Math.max(line.from, range.contentFrom);
            const visibleTo = Math.min(line.to, range.contentTo);
            if (visibleFrom >= visibleTo || doc.sliceString(visibleFrom, visibleTo).trim() === '') {
              lineDecos.push({
                from: line.from,
                deco: Decoration.line({ class: lineClass }),
              });
            }
          }
        }

        // When cursor is inside, show accept/reject buttons and ensure cursor visibility
        // Skip per-range buttons when bulk widget is shown or accept/reject is disabled
        if (cursorInside && !isBulkSelection && canAcceptReject) {
          // Adjacent deletion+addition pairs: show a single merged button.
          // The deletion (pair start) suppresses its button; the addition (pair end)
          // shows a button spanning both ranges. If cursor is in the deletion,
          // we also need to show the merged button on the addition.
          const isPairStart = adjacentPairStart.has(ri);
          const isPairEnd = adjacentPairEnd.has(ri);

          if (commentOn) {
            // The text a comment is on: its card resolves it, so no ✓ / ✗ here
          } else if (!isPairStart) {
            // Normal range or pair-end addition: show button here
            const widgetFrom = isPairEnd ? ranges[ri - 1].from : range.from;
            decorations.push({
              from: range.contentTo,
              to: range.contentTo,
              deco: Decoration.widget({
                widget: new AcceptRejectWidget(widgetFrom, range.to, isPairEnd),
                side: 1, // After the content
              }),
            });
          } else {
            // Pair-start deletion with cursor inside: show merged button at the
            // end of the paired addition (next range)
            const pairedAddition = ranges[ri + 1];
            decorations.push({
              from: pairedAddition.contentTo,
              to: pairedAddition.contentTo,
              deco: Decoration.widget({
                widget: new AcceptRejectWidget(range.from, pairedAddition.to, true),
                side: 1,
              }),
            });
          }

          // If cursor is on a line where all text is hidden syntax (delimiter lines),
          // add a zero-width space widget so the cursor has proper height
          const cursorHead = view.state.selection.main.head;
          const cursorLine = view.state.doc.lineAt(cursorHead);
          const visFrom = Math.max(cursorLine.from, range.contentFrom);
          const visTo = Math.min(cursorLine.to, range.contentTo);
          const lineIsAllHidden = visFrom >= visTo || view.state.doc.sliceString(visFrom, visTo).trim() === '';
          if (lineIsAllHidden && cursorHead >= range.from && cursorHead <= range.to) {
            decorations.push({
              from: cursorHead,
              to: cursorHead,
              deco: Decoration.widget({
                widget: new CursorAnchorWidget(),
                side: 0,
              }),
            });
          }
        }
      }

      // Merge line decorations into the main array
      for (const ld of lineDecos) {
        decorations.push({ from: ld.from, to: ld.from, deco: ld.deco });
      }

      // Sort by position and startSide (required for RangeSetBuilder)
      // Line decos have startSide -200, marks -1, widgets vary
      decorations.sort((a, b) => {
        if (a.from !== b.from) return a.from - b.from;
        const aSide = (a.deco as any).startSide ?? 0;
        const bSide = (b.deco as any).startSide ?? 0;
        if (aSide !== bSide) return aSide - bSide;
        return a.to - b.to;
      });

      for (const d of decorations) {
        builder.add(d.from, d.to, d.deco);
      }

      return builder.finish();
    }
  },
  {
    decorations: (v) => v.decorations,
  }
);

/**
 * ViewPlugin for source mode - applies color classes to entire CriticMarkup ranges
 * without hiding any syntax. Shows raw markup with color coding.
 * Accept/reject buttons appear when cursor is inside a range.
 */
export const criticMarkupSourcePlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    private savedSelection: { from: number; to: number } | null = null;

    constructor(view: EditorView) {
      this.decorations = this.buildDecorations(view);

      // Capture selection on mousedown before the browser collapses it
      view.contentDOM.addEventListener('mousedown', (e) => {
        const target = e.target as HTMLElement;
        if (target.classList.contains('cm-criticmarkup-accept') ||
            target.classList.contains('cm-criticmarkup-reject')) {
          const sel = view.state.selection.main;
          if (sel.from !== sel.to) {
            this.savedSelection = { from: sel.from, to: sel.to };
            e.preventDefault();
          }
        }
      });

      // Event delegation for accept/reject button clicks
      view.contentDOM.addEventListener('click', (e) => {
        if (runButton(view, e.target as HTMLElement, this.savedSelection)) {
          e.preventDefault();
          e.stopPropagation();
          this.savedSelection = null;
        }
      });
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet) {
        this.decorations = this.buildDecorations(update.view);
      }
    }

    buildDecorations(view: EditorView): DecorationSet {
      const builder = new RangeSetBuilder<Decoration>();
      const ranges = view.state.field(criticMarkupField);
      const selection = view.state.selection;

      const decorations: Array<{ from: number; to: number; deco: Decoration }> = [];

      // Detect bulk selection
      const sel = selection.main;
      const bulkCount = bulkChangeCount(view);
      const isBulkSelection = bulkCount !== null;
      const canAcceptReject = view.state.facet(canAcceptRejectFacet);

      if (bulkCount && canAcceptReject) {
        decorations.push({
          from: sel.to,
          to: sel.to,
          deco: Decoration.widget({
            widget: new BulkAcceptRejectWidget(bulkCount),
            side: 1,
          }),
        });
      }

      for (const range of ranges) {
        // Only decorate the content, not the delimiters/metadata
        decorations.push({
          from: range.contentFrom,
          to: range.contentTo,
          deco: Decoration.mark({ class: typeClass(range) }),
        });

        if (selectionIntersects(selection, range.from, range.to) && !isBulkSelection && canAcceptReject) {
          decorations.push({
            from: range.contentTo,
            to: range.contentTo,
            deco: Decoration.widget({
              widget: new AcceptRejectWidget(range.from, range.to),
              side: 1,
            }),
          });
        }
      }

      decorations.sort((a, b) => {
        if (a.from !== b.from) return a.from - b.from;
        if (a.to !== b.to) return a.to - b.to;
        const aIsWidget = a.from === a.to;
        const bIsWidget = b.from === b.to;
        if (aIsWidget !== bIsWidget) return aIsWidget ? 1 : -1;
        return 0;
      });

      for (const d of decorations) {
        builder.add(d.from, d.to, d.deco);
      }

      return builder.finish();
    }
  },
  {
    decorations: (v) => v.decorations,
  }
);

type ButtonsWidget = AcceptRejectWidget | BulkAcceptRejectWidget;
type StickyPlacement = { widget: ButtonsWidget; left: number; top: number; covered: number } | null;

function sameWidget(a: ButtonsWidget | null, b: ButtonsWidget) {
  return a !== null && a.constructor === b.constructor && a.eq(b as never);
}

/**
 * Keeps the accept/reject buttons reachable when their place is off screen.
 *
 * The buttons sit at the end of the change (or of the selection, for bulk).
 * When the change starts on screen but its end is below the visible part of
 * the editor (Ctrl+A, a suggestion taller than the screen), this shows a
 * floating copy of the same buttons at the bottom of the visible area: in the
 * empty margin right of the text when there is room for it (desktop), else
 * over the bottom right of the text, moved up out of the cursor's way, with a
 * scroll margin so typing never lands under it.
 */
const stickyButtonsPlugin = ViewPlugin.fromClass(
  class {
    readonly dom: HTMLElement;
    /** The widget shown in the text, from the decorations plugin. */
    private active: { widget: ButtonsWidget; pos: number; start: number } | null = null;
    /** The widget whose copy is in `dom`. */
    private widget: ButtonsWidget | null = null;
    /** Height to keep clear at the bottom while the floating buttons cover text. */
    coveredHeight = 0;
    private readonly schedule = () => this.view.requestMeasure({
      key: this,
      read: (view) => this.measure(view),
      write: (pos) => this.place(pos),
    });
    /** The editor's wrapper in Editor.tsx, which also holds its floating labels. */
    private wrapper: HTMLElement | null = null;
    /** Re-places the buttons when a floating label (the word count) comes or goes. */
    private readonly labels = new MutationObserver(() => {
      if (this.active) this.schedule();
    });
    /** Scrolling only matters while a change is selected. */
    private readonly onScroll = () => {
      if (this.active) this.schedule();
    };

    constructor(readonly view: EditorView) {
      this.dom = document.createElement('div');
      this.dom.className = 'cm-criticmarkup-sticky';
      this.dom.style.visibility = 'hidden';
      // Keep the selection and focus: bulk accept needs the selection intact.
      this.dom.addEventListener('mousedown', (e) => e.preventDefault());
      this.dom.addEventListener('click', (e) => this.click(e));
      view.dom.appendChild(this.dom);
      this.active = this.activeWidget(view);
      // The word count is a sibling of the editor's container, drawn by React
      // after the selection changed, so this measure may come before it.
      this.wrapper = view.dom.parentElement?.parentElement ?? null;
      if (this.wrapper) this.labels.observe(this.wrapper, { childList: true });
      window.addEventListener('scroll', this.onScroll, { capture: true, passive: true });
      window.addEventListener('resize', this.onScroll);
      window.visualViewport?.addEventListener('resize', this.onScroll);
      window.visualViewport?.addEventListener('scroll', this.onScroll);
      this.schedule();
    }

    update(update: ViewUpdate) {
      this.active = this.activeWidget(update.view);
      this.schedule();
    }

    destroy() {
      this.dom.remove();
      this.labels.disconnect();
      window.removeEventListener('scroll', this.onScroll, { capture: true });
      window.removeEventListener('resize', this.onScroll);
      window.visualViewport?.removeEventListener('resize', this.onScroll);
      window.visualViewport?.removeEventListener('scroll', this.onScroll);
    }

    /** The accept/reject widget currently shown in the text, and where. */
    private activeWidget(view: EditorView) {
      const plugin = view.plugin(criticMarkupPlugin) ?? view.plugin(criticMarkupSourcePlugin);
      if (!plugin) return null;
      let found: { widget: ButtonsWidget; pos: number; start: number } | null = null;
      plugin.decorations.between(0, view.state.doc.length, (from, _to, deco) => {
        const widget = deco.spec.widget;
        if (widget instanceof BulkAcceptRejectWidget) {
          found = { widget, pos: from, start: view.state.selection.main.from };
          return false;
        }
        if (widget instanceof AcceptRejectWidget) {
          // With several cursors, follow the change at the main one: that is
          // the one accept/reject acts on.
          const head = view.state.selection.main.head;
          const atHead = widget.rangeFrom <= head && head <= widget.rangeTo;
          if (!found || atHead) found = { widget, pos: from, start: widget.rangeFrom };
          if (atHead) return false;
        }
      });
      return found as { widget: ButtonsWidget; pos: number; start: number } | null;
    }

    /** Screen top and bottom of a document position, rendered or not. */
    private screenY(view: EditorView, pos: number) {
      const coords = view.coordsAtPos(pos);
      if (coords) return { top: coords.top, bottom: coords.bottom };
      const block = view.lineBlockAt(pos);
      return { top: view.documentTop + block.top, bottom: view.documentTop + block.bottom };
    }

    /** The part of the editor that is actually on screen. */
    private visibleRect(view: EditorView) {
      const r = view.dom.getBoundingClientRect();
      let top = r.top, bottom = r.bottom;
      for (let el: HTMLElement | null = view.scrollDOM; el && el !== document.body; el = el.parentElement) {
        const style = getComputedStyle(el);
        if (style.overflowY === 'visible' && style.overflowX === 'visible') continue;
        const er = el.getBoundingClientRect();
        top = Math.max(top, er.top);
        bottom = Math.min(bottom, er.bottom);
      }
      const vv = window.visualViewport;
      top = Math.max(top, vv ? vv.offsetTop : 0);
      bottom = Math.min(bottom, vv ? vv.offsetTop + vv.height : window.innerHeight);
      return { top, bottom };
    }

    /**
     * The bottom of the visible area at column x, above anything floating
     * over the editor there (the phone toolbar is fixed over its bottom).
     */
    private uncoveredBottom(view: EditorView, x: number, vis: { top: number; bottom: number }) {
      for (let y = vis.bottom - 1; y > vis.top + 40; y -= 4) {
        const hit = document.elementFromPoint(x, y);
        if (!hit || view.dom.contains(hit)) return y + 1;
      }
      return vis.bottom;
    }

    private measure(view: EditorView): StickyPlacement {
      const active = this.active;
      if (!active) return null;
      const vis = this.visibleRect(view);
      const end = this.screenY(view, active.pos);
      const start = this.screenY(view, active.start);
      // Only when the change runs off the bottom: its end is below the visible
      // area while its start is above that edge (on screen or scrolled past).
      if (end.bottom <= vis.bottom || start.top >= vis.bottom || vis.bottom - vis.top < 80) return null;

      const editor = view.dom.getBoundingClientRect();
      const content = view.contentDOM.getBoundingClientRect();
      const textRight = content.right - parseFloat(getComputedStyle(view.contentDOM).paddingRight);
      const width = sameWidget(this.widget, active.widget) ? this.dom.offsetWidth : 0;
      const height = this.dom.offsetHeight || 32;
      const gap = 8;
      const inMargin = width > 0 && editor.right - textRight >= width + 2 * gap;
      let left = inMargin ? textRight + gap : Math.min(textRight, editor.right - gap) - width;
      left = Math.max(left, editor.left + gap);
      let top = this.uncoveredBottom(view, left + width / 2, vis) - height - gap;
      top = this.aboveFloatingLabels(left, width, top, height, gap);
      const covered = inMargin ? 0 : Math.max(height + 2 * gap, vis.bottom - top);
      if (!inMargin) {
        // Over the text: never cover the cursor.
        const head = view.coordsAtPos(view.state.selection.main.head);
        if (head && head.bottom > top && head.top < top + height && head.right > left && head.left < left + width) {
          top = head.top - height - gap / 2;
        }
      }
      return {
        widget: active.widget,
        left: left - editor.left,
        top: top - editor.top,
        covered,
      };
    }

    /**
     * Move the buttons up above any label floating over the editor's bottom
     * (the selected word count). Those labels let clicks through, so
     * `uncoveredBottom`'s hit test cannot see them; they say so with
     * `data-floats-over-editor` instead.
     */
    private aboveFloatingLabels(left: number, width: number, top: number, height: number, gap: number) {
      if (!this.wrapper) return top;
      const labels = Array.from(this.wrapper.querySelectorAll<HTMLElement>('[data-floats-over-editor]'))
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.height > 0)
        .sort((a, b) => b.bottom - a.bottom);
      for (const r of labels) {
        const overlaps = r.left < left + width + gap && r.right > left - gap && r.top < top + height + gap && r.bottom > top - gap;
        if (overlaps) top = r.top - height - gap;
      }
      return top;
    }

    private place(pos: StickyPlacement) {
      if (!pos) {
        this.dom.style.visibility = 'hidden';
        this.coveredHeight = 0;
        return;
      }
      if (!sameWidget(this.widget, pos.widget)) {
        this.widget = pos.widget;
        this.dom.replaceChildren(pos.widget.toDOM());
        // Width changed: measure again before showing it in the right place.
        this.dom.style.visibility = 'hidden';
        this.schedule();
        return;
      }
      this.dom.style.left = `${pos.left}px`;
      this.dom.style.top = `${pos.top}px`;
      this.dom.style.visibility = 'visible';
      this.coveredHeight = pos.covered;
    }

    private click(e: MouseEvent) {
      // mousedown is prevented, so the selection is still the one to act on.
      if (runButton(this.view, e.target as HTMLElement, null)) {
        e.preventDefault();
        e.stopPropagation();
      }
    }
  },
  {
    provide: (plugin) => EditorView.scrollMargins.of((view) => {
      const covered = view.plugin(plugin)?.coveredHeight ?? 0;
      return covered ? { bottom: covered } : null;
    }),
  }
);

/**
 * Transaction filter that wraps insertions in CriticMarkup when suggestion mode is ON.
 * Insertions are wrapped in {++metadata@@content++} format.
 *
 * Continuous typing optimization: If cursor is inside an existing addition by the same
 * author, let the edit through without wrapping to avoid per-character markup.
 */
const suggestionModeFilter = EditorState.transactionFilter.of((tr: Transaction) => {
  // Only process document changes
  if (!tr.docChanged) return tr;

  // Only wrap when suggestion mode is ON
  if (!tr.startState.field(suggestionModeField)) return tr;

  // Only wrap user-initiated edits (typing, paste, delete).
  // Remote sync (y-codemirror.next) and programmatic dispatches don't set userEvent.
  if (!tr.annotation(Transaction.userEvent)) return tr;

  const cursorPos = tr.startState.selection.main.head;
  const ranges = tr.startState.field(criticMarkupField);

  // Check if cursor is inside an existing addition by the same author
  const ownAddition = ranges.find(
    (r) =>
      r.type === 'addition' &&
      r.metadata?.author === currentAuthor &&
      cursorPos > r.from &&
      cursorPos < r.to
  );

  // If inside own addition, let the edit through — unless it empties the content
  // or escapes the content boundaries (e.g. backspace at left edge). An edit
  // that changes nothing inside it (Ctrl+Enter adds its line at the line's end,
  // Tab its indent at the start; inserting right beside it counts as outside)
  // is suggested below, as anywhere else.
  if (ownAddition && tr.changes.touchesRange(ownAddition.from + 1, ownAddition.to - 1)) {
    let wouldEmpty = false;
    let escapesLeft = false;
    let escapesRight = false;
    tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      const added = inserted.toString();
      if (fromA < ownAddition.contentFrom) {
        escapesLeft = true;
        return;
      }
      if (toA > ownAddition.contentTo) {
        escapesRight = true;
        return;
      }
      if (!added) {
        const contentBefore = tr.startState.doc.sliceString(ownAddition.contentFrom, fromA);
        const contentAfter = tr.startState.doc.sliceString(toA, ownAddition.contentTo);
        if (!contentBefore && !contentAfter) {
          wouldEmpty = true;
        }
      }
    });

    if (wouldEmpty) {
      return {
        changes: [{ from: ownAddition.from, to: ownAddition.to, insert: '' }],
        selection: EditorSelection.cursor(ownAddition.from),
        effects: tr.effects,
      };
    }

    if (escapesLeft && ownAddition.from > 0) {
      // Backspace at left edge of content: create deletion for char before the wrapper
      const timestamp = Date.now();
      const meta = JSON.stringify({ author: currentAuthor, timestamp });
      const charBefore = tr.startState.doc.sliceString(ownAddition.from - 1, ownAddition.from);
      const delInsert = `{--${meta}@@${charBefore}--}`;
      return {
        changes: [{ from: ownAddition.from - 1, to: ownAddition.from, insert: delInsert }],
        selection: EditorSelection.cursor(ownAddition.from - 1),
        effects: tr.effects,
      };
    }

    if (escapesRight && ownAddition.to < tr.startState.doc.length) {
      // Forward-delete at right edge: create deletion for char after the wrapper
      const timestamp = Date.now();
      const meta = JSON.stringify({ author: currentAuthor, timestamp });
      const charAfter = tr.startState.doc.sliceString(ownAddition.to, ownAddition.to + 1);
      const delInsert = `{--${meta}@@${charAfter}--}`;
      return {
        changes: [{ from: ownAddition.to, to: ownAddition.to + 1, insert: delInsert }],
        selection: EditorSelection.cursor(ownAddition.to + delInsert.length),
        effects: tr.effects,
      };
    }

    return tr;
  }

  // Keep subsequent typing in the replacement half of a substitution. The
  // first replacement transaction positions the cursor immediately before
  // the closing delimiter, which is also the end of `newContent`.
  const ownSubstitutions = ranges.filter(
    (r) => r.type === 'substitution' && r.metadata?.author === currentAuthor
  );

  for (const ownSubstitution of ownSubstitutions) {
    const newContentFrom = ownSubstitution.contentTo - (ownSubstitution.newContent?.length ?? 0);
    let changesStayInNewContent = true;
    let newContentLength = ownSubstitution.newContent?.length ?? 0;
    tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      if (fromA < newContentFrom || toA > ownSubstitution.contentTo) {
        changesStayInNewContent = false;
      }
      newContentLength += inserted.length - (toA - fromA);
    });
    if (!changesStayInNewContent) continue;

    if (newContentLength === 0) {
      const metadataPrefix = tr.startState.doc.sliceString(
        ownSubstitution.from + 3,
        ownSubstitution.contentFrom,
      );
      const deletion = `{--${metadataPrefix}${ownSubstitution.oldContent ?? ''}--}`;
      return {
        changes: { from: ownSubstitution.from, to: ownSubstitution.to, insert: deletion },
        selection: EditorSelection.cursor(ownSubstitution.from),
        effects: tr.effects,
      };
    }

    return tr;
  }

  // Check if cursor is inside an existing deletion by the same author
  const ownDeletion = ranges.find(
    (r) =>
      r.type === 'deletion' &&
      r.metadata?.author === currentAuthor &&
      cursorPos > r.from &&
      cursorPos < r.to
  );

  if (ownDeletion) {
    // Intercept edits inside own deletion to extend it
    const extChanges: ChangeSpec[] = [];
    let extCursorPos: number | undefined;

    tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      const deleted = tr.startState.doc.sliceString(fromA, toA);
      const added = inserted.toString();

      if (deleted && !added) {
        const isForwardDelete = fromA >= cursorPos;

        if (!isForwardDelete && ownDeletion.from > 0) {
          // Backspace: grab text from before the block and prepend to content
          const grabLen = Math.min(toA - fromA, ownDeletion.from);
          const grabbed = tr.startState.doc.sliceString(
            ownDeletion.from - grabLen,
            ownDeletion.from
          );
          extChanges.push({ from: ownDeletion.from - grabLen, to: ownDeletion.from, insert: '' });
          extChanges.push({
            from: ownDeletion.contentFrom,
            to: ownDeletion.contentFrom,
            insert: grabbed,
          });
          extCursorPos = ownDeletion.contentFrom - grabLen;
        } else if (isForwardDelete && ownDeletion.to < tr.startState.doc.length) {
          // Forward delete: grab text from after the block and append to content
          const grabLen = Math.min(
            toA - fromA,
            tr.startState.doc.length - ownDeletion.to
          );
          const grabbed = tr.startState.doc.sliceString(
            ownDeletion.to,
            ownDeletion.to + grabLen
          );
          extChanges.push({
            from: ownDeletion.contentTo,
            to: ownDeletion.contentTo,
            insert: grabbed,
          });
          extChanges.push({ from: ownDeletion.to, to: ownDeletion.to + grabLen, insert: '' });
          // Cursor to the RIGHT of the appended char
          extCursorPos = ownDeletion.contentTo + grabLen;
        }
      } else if (added && !deleted) {
        // Typing inside deletion: create addition before the deletion block
        const ts = Date.now();
        const addMeta = JSON.stringify({ author: currentAuthor, timestamp: ts });
        const ins = `{++${addMeta}@@${added}++}`;
        extChanges.push({ from: ownDeletion.from, to: ownDeletion.from, insert: ins });
        extCursorPos = ownDeletion.from + ins.length - 3;
      }
    });

    if (extChanges.length > 0) {
      return {
        changes: extChanges,
        selection: extCursorPos !== undefined
          ? EditorSelection.cursor(extCursorPos)
          : tr.selection,
        effects: tr.effects,
      };
    }
    // Fall through for unhandled cases
  }

  const timestamp = Date.now();
  const meta = JSON.stringify({ author: currentAuthor, timestamp });

  const newChanges: ChangeSpec[] = [];
  let newCursorPos: number | undefined;

  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const deleted = tr.startState.doc.sliceString(fromA, toA);
    const added = inserted.toString();

    if (deleted && added) {
      // Replacement -> substitution
      const replacement = `{~~${meta}@@${deleted}~>${added}~~}`;
      newChanges.push({
        from: fromA,
        to: toA,
        insert: replacement,
      });
      // Keep the cursor in the visible replacement text so the next input
      // extends this substitution instead of creating an adjacent addition.
      newCursorPos = fromA + replacement.length - 3;
    } else if (deleted) {
      // Check for adjacent own deletion to extend (sequential backspace)
      const adjacentAfter = ranges.find(
        (r) =>
          r.type === 'deletion' &&
          r.metadata?.author === currentAuthor &&
          toA === r.from
      );

      if (adjacentAfter) {
        // Extend existing deletion by prepending deleted text
        newChanges.push({ from: fromA, to: toA, insert: '' });
        newChanges.push({
          from: adjacentAfter.contentFrom,
          to: adjacentAfter.contentFrom,
          insert: deleted,
        });
        // Cursor inside content (contentFrom shifted left by deleted chars)
        newCursorPos = adjacentAfter.contentFrom - deleted.length;
      } else {
        // Check for adjacent own deletion before (sequential forward-delete)
        const adjacentBefore = ranges.find(
          (r) =>
            r.type === 'deletion' &&
            r.metadata?.author === currentAuthor &&
            fromA === r.to
        );

        if (adjacentBefore) {
          // Extend existing deletion by appending deleted text
          newChanges.push({
            from: adjacentBefore.contentTo,
            to: adjacentBefore.contentTo,
            insert: deleted,
          });
          newChanges.push({ from: fromA, to: toA, insert: '' });
          // Cursor to the RIGHT of the appended char
          newCursorPos = adjacentBefore.contentTo + deleted.length;
        } else {
          // New deletion wrapper
          const delInsert = `{--${meta}@@${deleted}--}`;
          newChanges.push({
            from: fromA,
            to: toA,
            insert: delInsert,
          });
          // Position cursor inside the deletion content
          const contentStart = fromA + delInsert.indexOf('@@') + 2;
          const isForwardDel = cursorPos <= fromA;
          newCursorPos = isForwardDel
            ? contentStart + deleted.length  // RIGHT of deleted text
            : contentStart;                  // LEFT of deleted text
        }
      }
    } else if (added) {
      // Pure insertion
      newChanges.push({
        from: fromA,
        to: fromA,
        insert: `{++${meta}@@${added}++}`,
      });
      // Position cursor before ++} (inside the addition content)
      const change = newChanges[newChanges.length - 1] as {
        from: number;
        insert: string;
      };
      newCursorPos = change.from + change.insert.length - 3;
    }
  });

  if (newChanges.length === 0) return tr;

  return {
    changes: newChanges,
    selection:
      newCursorPos !== undefined
        ? EditorSelection.cursor(newCursorPos)
        : tr.selection,
    effects: tr.effects,
  };
});

/**
 * Compartment for toggling CriticMarkup decorations on/off (source mode toggle).
 * When source mode is ON, this compartment is emptied to show raw markup.
 */
export const criticMarkupCompartment = new Compartment();

/**
 * Extension that provides CriticMarkup parsing and decoration support.
 * Includes keyboard shortcuts:
 * - Mod-Enter: Accept change at cursor
 * - Mod-Backspace: Reject change at cursor
 */
interface CriticMarkupOptions {
  canAcceptReject?: boolean;
  commentBadgeMap?: Map<number, CriticMarkupCommentBadgeInfo>;
}

/** CriticMarkup in live preview: the decorations plugin and the hidden comments */
export const criticMarkupLivePreview = [criticMarkupPlugin, hiddenComments];

export function criticMarkupExtension(options: CriticMarkupOptions = {}) {
  const { canAcceptReject = true, commentBadgeMap = null } = options;
  return [
    canAcceptRejectFacet.of(canAcceptReject),
    criticMarkupField,
    commentBadgeMapField.init(() => commentBadgeMap),
    focusedCommentField,
    suggestionModeField,
    suggestionModeFilter,
    criticMarkupCompartment.of(criticMarkupLivePreview),
    stickyButtonsPlugin,
    keymap.of(criticMarkupKeymap),
  ];
}
