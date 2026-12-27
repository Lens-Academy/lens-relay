import { EditorView, Decoration, WidgetType, keymap, runScopeHandlers } from '@codemirror/view';
import type { DecorationSet, KeyBinding } from '@codemirror/view';
import { Compartment, Prec, StateField, RangeSetBuilder, Transaction } from '@codemirror/state';
import type { ChangeDesc, EditorState, Extension, Text } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import type { SyntaxNode } from '@lezer/common';
import { GFM, parser } from '@lezer/markdown';
import { createLinkElement } from './linkElement';
import { linkMarkup, pastedUrl } from './pasteLink';
import { createWikilinkElement, getWikilinkContext, linksCreate, splitWikilink } from './wikilinkElement';
import { WikilinkExtension } from './wikilinkParser';
import { wikilinkMetadataChanged } from './wikilinkEffects';
import { wikilinkEnd } from './wikilinkTable';
import { parse as parseCriticMarkup, type CriticMarkupRange } from '../../../lib/criticmarkup-parser';
import { suggestionModeField } from './suggestionMode';
import { commentBadges, commentClickCallback, focusedCommentField, setCommentBadgeMap, setFocusedComment } from './criticmarkup';
import {
  cellSegments, editedMarkdown, hasCellMarkup, markdownOffset, placeCaret, renderCellForEditing, renderCellWithComments,
  type CellCommentInfo, type CellSegment,
} from './tableCellComments';

// The document's CriticMarkup, per document (the table view rebuilds on every
// selection change, not only on edits): a table is drawn as cells only while
// what it holds is comments and their highlights, each inside one cell
const tableBlockingMarkup = new WeakMap<Text, CriticMarkupRange[]>();
function blockingMarkup(state: EditorState): CriticMarkupRange[] {
  let ranges = tableBlockingMarkup.get(state.doc);
  if (!ranges) {
    ranges = parseCriticMarkup(state.doc.toString());
    tableBlockingMarkup.set(state.doc, ranges);
  }
  return ranges;
}

type Align = 'left' | 'center' | 'right';

interface CellInfo {
  from: number;
  to: number;
  content: string;
  align: Align;
}

interface TableWidgetData {
  headers: CellInfo[];
  rows: CellInfo[][];
  nodeFrom: number;
  nodeTo: number;
  /** linkEpochField when built: cells draw their wikilinks again when it changes */
  linkEpoch: number;
  /** For the comments in its cells: their numbers and the open thread */
  comments: CellCommentInfo;
  /** Those numbers and the open thread, as text, so a change redraws the cells */
  commentKey: string;
}

// A cell is edited as its Markdown, so what it holds is written back as it is,
// except a `|` that is not escaped yet: escaped with a backslash, since it
// would split the row into a new column on the next reparse. Escapes already
// there (`\|`, `\\`, `\*`) are kept, so writing a cell's text again never
// adds backslashes. A trailing backslash is doubled, so it cannot escape the
// cell's closing `|`. A wikilink is left as it is: our table parser keeps the
// `|` of [[note|alias]] in the cell, and the platform reads that form but not
// Obsidian's [[note\|alias]] (which GitHub needs, and which the editor and
// the relay's link index read too).
function escapeForCell(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const linkEnd = wikilinkEnd(s, i);
    if (linkEnd > -1) {
      out += s.slice(i, linkEnd);
      i = linkEnd - 1;
    } else if (s[i] === '\\') {
      out += i + 1 < s.length ? s[i] + s[i + 1] : '\\\\';
      i++;
    } else {
      out += s[i] === '|' ? '\\|' : s[i];
    }
  }
  return out;
}

function unescapeFromCell(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && i + 1 < s.length) {
      out += s[i + 1];
      i++;
    } else {
      out += s[i];
    }
  }
  return out;
}

// Cell content is inline Markdown. Parse it with the GFM parser the editor uses,
// with every block parser removed so that "# x" or "- x" stay one paragraph.
const cellParser = parser.configure([
  GFM,
  WikilinkExtension,
  {
    remove: [
      'SetextHeading', 'FencedCode', 'Blockquote', 'HorizontalRule', 'BulletList', 'OrderedList',
      'ATXHeading', 'HTMLBlock', 'LinkReference', 'IndentedCode', 'Table',
    ],
  },
]);

/** The text between a node's opening and closing marks, rendered as inline content. */
function renderBetweenMarks(target: Node, source: string, node: SyntaxNode, markName: string): void {
  const marks = node.getChildren(markName);
  const from = marks.length ? marks[0].to : node.from;
  const to = marks.length > 1 ? marks[marks.length - 1].from : node.to;
  renderInlineRange(target, source, node, from, to);
}

/** Render the children of `parent` within [from, to), with the text between them. */
function renderInlineRange(target: Node, source: string, parent: SyntaxNode, from: number, to: number): void {
  let pos = from;
  for (let child = parent.firstChild; child; child = child.nextSibling) {
    if (child.to <= from || child.from >= to) continue;
    if (child.from > pos) target.appendChild(document.createTextNode(source.slice(pos, child.from)));
    renderInlineNode(target, source, child);
    pos = child.to;
  }
  if (pos < to) target.appendChild(document.createTextNode(source.slice(pos, to)));
}

function renderInlineNode(target: Node, source: string, node: SyntaxNode): void {
  const raw = source.slice(node.from, node.to);
  switch (node.name) {
    case 'Escape':
      target.appendChild(document.createTextNode(raw.slice(1)));
      return;
    case 'Emphasis':
    case 'StrongEmphasis': {
      const mark = document.createElement(node.name === 'Emphasis' ? 'em' : 'strong');
      renderBetweenMarks(mark, source, node, 'EmphasisMark');
      target.appendChild(mark);
      return;
    }
    case 'InlineCode': {
      const code = document.createElement('code');
      const marks = node.getChildren('CodeMark');
      code.textContent = unescapeFromCell(
        source.slice(marks[0]?.to ?? node.from, marks[1]?.from ?? node.to),
      );
      target.appendChild(code);
      return;
    }
    case 'Link':
    case 'Autolink':
    case 'URL': {
      const urlNode = node.name === 'URL' ? node : node.getChild('URL');
      if (!urlNode) break; // reference-style [text][ref]: no URL to open
      // The destination of [text](<url>) keeps its angle brackets in the URL node
      const url = unescapeFromCell(source.slice(urlNode.from, urlNode.to).replace(/^<(.*)>$/, '$1'));
      const label = document.createDocumentFragment();
      if (node.name === 'Link') {
        const marks = node.getChildren('LinkMark');
        renderInlineRange(label, source, node, marks[0]?.to ?? node.from, marks[1]?.from ?? node.to);
      } else {
        label.appendChild(document.createTextNode(url));
      }
      const link = createLinkElement(label, url, node.name === 'Link');
      // Refused schemes come back as plain text, which should still edit the cell
      if (link.classList.contains('cm-link-widget')) {
        // Keep the press from focusing the cell, which would swap the rendered
        // cell for its Markdown source before the click reaches the link.
        link.addEventListener('mousedown', e => e.preventDefault());
      }
      target.appendChild(link);
      return;
    }
    case 'Wikilink': {
      const contentNode = node.getChild('WikilinkContent');
      if (!contentNode || raw.startsWith('!')) break; // ![[embed]] shows its source
      // [[note|alias]] shows the alias; a blank alias falls back to the note
      const { target: page, alias } = splitWikilink(source.slice(contentNode.from, contentNode.to));
      const resolved = getWikilinkContext()?.isResolved(page) ?? true;
      // Asked on the click: the cell is drawn before it is in the editor
      const link = createWikilinkElement(page, alias.trim() ? alias : page, resolved, () => {
        const editor = link.closest<HTMLElement>('.cm-editor');
        const view = editor && EditorView.findFromDOM(editor);
        return view ? linksCreate(view) : false;
      });
      // As for links: keep the press from swapping the cell for its source
      link.addEventListener('mousedown', e => e.preventDefault());
      target.appendChild(link);
      return;
    }
  }
  // Anything else (strikethrough, images, HTML, ...) shows its source text,
  // with the inline nodes inside it still rendered.
  renderInlineRange(target, source, node, node.from, node.to);
}

/** Render a cell's inline Markdown: emphasis, code and links. */
function renderInlineCell(el: HTMLElement, source: string): void {
  el.replaceChildren();
  const paragraph = cellParser.parse(source).topNode.firstChild;
  if (!paragraph) {
    el.textContent = source;
    return;
  }
  renderInlineRange(el, source, paragraph, 0, source.length);
}

// The comment numbers a cell draws with, kept for its focus and blur handlers,
// which outlive the widget that made them
const cellCommentInfo = new WeakMap<HTMLElement, CellCommentInfo>();
// The pieces of the cell being edited, when it holds comments (tableCellComments.ts)
const editedSegments = new WeakMap<HTMLElement, CellSegment[]>();

function updateCellDisplay(el: HTMLElement, markdown: string, comments?: CellCommentInfo): void {
  const source = markdown.trim();
  el.dataset.cellMarkdown = source;
  if (comments) cellCommentInfo.set(el, comments);
  const info = cellCommentInfo.get(el);
  const segments = info && hasCellMarkup(source) ? cellSegments(source, parseInt(el.dataset.cellFrom ?? '0')) : null;
  if (info && segments) renderCellWithComments(el, segments, info, renderInlineCell);
  else renderInlineCell(el, source);
}

// ---------------------------------------------------------------------------
// Comments on a cell
// ---------------------------------------------------------------------------
// A cell is edited in its own contenteditable, so the editor's selection is not
// where the person is. What they selected in a cell, or where the caret was, is
// kept per view for the comment they may add next (the Add comment button takes
// the focus from the cell before it asks), until they move the editor's own
// selection.
const cellSelections = new WeakMap<EditorView, { from: number; to: number; head: number }>();

/** The document range of the selection in a cell being edited, if it is in `el` */
function cellSelectionRange(view: EditorView, el: HTMLElement): { from: number; to: number; head: number } | null {
  const sel = window.getSelection();
  if (!sel?.rangeCount || el.dataset.cellFrom == null) return null;
  const range = sel.getRangeAt(0);
  if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) return null;
  const offsetOf = (node: Node, offset: number) => {
    const before = document.createRange();
    before.selectNodeContents(el);
    before.setEnd(node, offset);
    return before.toString().length;
  };
  const backward = sel.anchorNode === range.endContainer && sel.anchorOffset === range.endOffset && !range.collapsed;
  const cellFrom = parseInt(el.dataset.cellFrom);
  const cellTo = parseInt(el.dataset.cellTo ?? el.dataset.cellFrom);
  const segments = editedSegments.get(el);
  if (segments) {
    const start = markdownOffset(el, segments, range.startContainer, range.startOffset, escapeForCell);
    const end = markdownOffset(el, segments, range.endContainer, range.endOffset, escapeForCell);
    if (start == null || end == null) return null;
    const from = Math.min(cellTo, cellFrom + start);
    const to = Math.min(cellTo, cellFrom + end);
    return { from, to, head: backward ? from : to };
  }
  const text = el.textContent ?? '';
  // The cell shows its Markdown while edited; typed text is written escaped
  const same = view.state.sliceDoc(cellFrom, cellTo) === text;
  const toDoc = (n: number) => Math.min(cellTo, cellFrom + (same ? n : escapeForCell(text.slice(0, n)).length));
  const from = toDoc(offsetOf(range.startContainer, range.startOffset));
  const to = toDoc(offsetOf(range.endContainer, range.endOffset));
  return { from, to, head: backward ? from : to };
}

function caretAtPoint(x: number, y: number): { node: Node; offset: number } | null {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  const position = doc.caretPositionFromPoint?.(x, y);
  if (position) return { node: position.offsetNode, offset: position.offset };
  const range = doc.caretRangeFromPoint?.(x, y);
  return range ? { node: range.startContainer, offset: range.startOffset } : null;
}

function rememberCellSelection(view: EditorView, el: HTMLElement): void {
  if (document.activeElement !== el) return;
  const range = cellSelectionRange(view, el);
  if (range) cellSelections.set(view, range);
}

/**
 * Where a comment added now goes when the person is in a table cell: the
 * cell `target` is in (a right-click: its selection when it is the cell being
 * edited, else the cell's end), the cell being edited, or the one they last
 * were in. Null when the editor's own selection is theirs (commentTarget).
 */
export function tableCommentRange(
  view: EditorView,
  target?: EventTarget | null,
): { from: number; to: number; head: number } | null {
  const clicked = target instanceof Element ? target.closest<HTMLElement>('.cm-md-table [data-cell-from]') : null;
  const active = document.activeElement instanceof HTMLElement
    && document.activeElement.matches('.cm-md-table [data-cell-from]')
    && view.dom.contains(document.activeElement)
    ? document.activeElement
    : null;
  const cell = clicked && view.dom.contains(clicked) ? clicked : active;
  if (cell) {
    const range = cell === active ? cellSelectionRange(view, cell) : null;
    if (range) return range;
    const end = parseInt(cell.dataset.cellTo ?? cell.dataset.cellFrom!);
    return { from: end, to: end, head: end };
  }
  return cellSelections.get(view) ?? null;
}

/** Keeps `range` as where the next comment goes (a right-click's Add Comment) */
export function keepTableCommentRange(view: EditorView, range: { from: number; to: number; head: number }): void {
  cellSelections.set(view, range);
}

// The remembered cell selection follows edits, and is dropped when the
// editor's own selection moves or the table is drawn as Markdown
const cellSelectionTracker = EditorView.updateListener.of((update) => {
  const kept = cellSelections.get(update.view);
  if (!kept) return;
  // Not while a cell has the focus: its caret is the person's then
  const inCell = document.activeElement?.closest('.cm-md-table') != null;
  if (!inCell && (update.selectionSet || (update.focusChanged && update.view.hasFocus))) {
    cellSelections.delete(update.view);
  } else if (update.docChanged) {
    const { changes } = update;
    cellSelections.set(update.view, {
      from: changes.mapPos(kept.from, -1),
      to: changes.mapPos(kept.to, 1),
      head: changes.mapPos(kept.head, kept.head === kept.from ? -1 : 1),
    });
  }
});

function parseAlignments(delimText: string): Align[] {
  const parts = delimText.split('|');
  return parts.slice(1, parts.length - 1).map(cell => {
    const t = cell.trim();
    if (t.startsWith(':') && t.endsWith(':')) return 'center';
    if (t.endsWith(':')) return 'right';
    return 'left';
  });
}

/** The height a table was last drawn at, in px (0 before it was); shared by the widgets that draw the same table */
interface DrawnHeight { px: number }

const drawnHeights = new WeakMap<Element, DrawnHeight>();
const heightObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver((entries) => {
  for (const { target } of entries) {
    const height = drawnHeights.get(target);
    const px = target.getBoundingClientRect().height;
    // 0 is a table taken out of the page: its last height still holds
    if (height && px > 0) height.px = px;
  }
});

class TableWidget extends WidgetType {
  constructor(private readonly data: TableWidgetData, readonly height: DrawnHeight = { px: 0 }) {
    super();
  }

  // An edit in a cell replaces the widget of its table and of every table below.
  // CM6 forgets a replaced widget's height until it measures again, in the next
  // frame. A second update before that (the next key, a paste, a collaborator)
  // would find the tables one line high, take a place further down the page for
  // the one at the top of the screen, and scroll there, away from the cell.
  get estimatedHeight(): number {
    // Not drawn yet: one text line per row (the theme's 20px line, padding and border)
    return this.height.px || (this.data.rows.length + 1) * 35 + 13;
  }

  eq(other: TableWidget): boolean {
    return (
      this.data.nodeFrom === other.data.nodeFrom &&
      this.data.nodeTo === other.data.nodeTo &&
      this.data.linkEpoch === other.data.linkEpoch &&
      this.data.commentKey === other.data.commentKey &&
      this.data.headers.length === other.data.headers.length &&
      this.data.rows.length === other.data.rows.length &&
      this.data.headers.every((h, i) => h.content === other.data.headers[i]?.content) &&
      this.data.rows.every((row, ri) =>
        row.every((cell, ci) => cell.content === other.data.rows[ri]?.[ci]?.content),
      )
    );
  }

  // Called when eq() returns false — patch the existing DOM instead of recreating it.
  // Returning true tells CM6 to keep the DOM node, preserving focus in the active cell.
  updateDOM(dom: HTMLElement): boolean {
    const thead = dom.querySelector('thead');
    const tbody = dom.querySelector('tbody');
    if (!thead || !tbody) return false;

    const thCells = thead.querySelectorAll('th');
    const tbodyRows = tbody.querySelectorAll('tr');

    // Structural change (different row/col count) → recreate
    if (thCells.length !== this.data.headers.length) return false;
    if (tbodyRows.length !== this.data.rows.length) return false;

    drawnHeights.set(dom, this.height);

    // Update position attributes and content for all cells.
    // Skip textContent update for the actively focused cell to avoid interrupting the user.
    this.data.headers.forEach((cell, ci) => {
      const el = thCells[ci] as HTMLElement | undefined;
      if (!el) return;
      el.dataset.cellFrom = String(cell.from);
      el.dataset.cellTo = String(cell.to);
      if (document.activeElement !== el && !editedSegments.has(el)) updateCellDisplay(el, cell.content, this.data.comments);
      else cellCommentInfo.set(el, this.data.comments);
    });

    this.data.rows.forEach((row, ri) => {
      const tr = tbodyRows[ri];
      if (!tr) return;
      const tds = tr.querySelectorAll('td');
      row.forEach((cell, ci) => {
        const el = tds[ci] as HTMLElement | undefined;
        if (!el) return;
        el.dataset.cellFrom = String(cell.from);
        el.dataset.cellTo = String(cell.to);
        if (document.activeElement !== el && !editedSegments.has(el)) updateCellDisplay(el, cell.content, this.data.comments);
        else cellCommentInfo.set(el, this.data.comments);
      });
    });

    return true;
  }

  toDOM(view: EditorView): HTMLElement {
    // The widget root carries the vertical spacing as padding, not margin:
    // CM6 measures block widgets with getBoundingClientRect(), which excludes
    // margins, so a margin here would skew the height map and make mouse
    // selection drift downward below each table.
    const outer = document.createElement('div');
    outer.className = 'cm-md-table-outer';

    const wrapper = document.createElement('div');
    wrapper.className = 'cm-md-table-wrapper';
    // Used by addRow() to find this widget's DOM after a transaction
    wrapper.dataset.tableFrom = String(this.data.nodeFrom);

    const table = document.createElement('table');
    table.className = 'cm-md-table';

    const thead = table.createTHead();
    const headerTr = thead.insertRow();
    this.data.headers.forEach((cell, ci) => {
      const th = document.createElement('th');
      th.contentEditable = 'true';
      th.dataset.cellFrom = String(cell.from);
      th.dataset.cellTo = String(cell.to);
      updateCellDisplay(th, cell.content, this.data.comments);
      th.style.textAlign = cell.align;
      th.dataset.colIndex = String(ci);
      this.attachCellHandlers(th, view);
      headerTr.appendChild(th);
    });

    const tbody = table.createTBody();
    this.data.rows.forEach((row) => {
      const tr = tbody.insertRow();
      this.data.headers.forEach((_, ci) => {
        const cell = row[ci];
        const td = tr.insertCell();
        // Rows with fewer cells than the header (malformed markdown) get
        // non-editable placeholders. Editing those would have nowhere safe
        // to insert into and would corrupt the table.
        if (!cell) {
          td.dataset.colIndex = String(ci);
          return;
        }
        td.contentEditable = 'true';
        td.dataset.cellFrom = String(cell.from);
        td.dataset.cellTo = String(cell.to);
        updateCellDisplay(td, cell.content, this.data.comments);
        td.style.textAlign = cell.align;
        td.dataset.colIndex = String(ci);
        this.attachCellHandlers(td, view);
      });
    });

    wrapper.appendChild(table);
    outer.appendChild(wrapper);
    drawnHeights.set(outer, this.height);
    heightObserver?.observe(outer);
    return outer;
  }

  destroy(dom: HTMLElement): void {
    heightObserver?.unobserve(dom);
  }

  private attachCellHandlers(el: HTMLElement, view: EditorView) {
    // Stop CM6 from stealing mouse events (which would blur the contenteditable)
    el.addEventListener('mousedown', e => e.stopPropagation());

    // Text a comment is on opens its thread, as outside tables. The cell is
    // drawn again for editing as it takes focus, so the clicked text is
    // remembered on mousedown and the thread opened on mouseup, unless text
    // was selected meanwhile.
    let pressedComment: number | null = null;
    el.addEventListener('mousedown', e => {
      const target = e.target instanceof Element ? e.target.closest<HTMLElement>('.cm-comment-target') : null;
      const absFrom = parseInt(target?.dataset.commentFrom ?? '', 10);
      pressedComment = target && !isNaN(absFrom) ? absFrom : null;
    });
    el.addEventListener('mouseup', e => {
      const absFrom = pressedComment;
      pressedComment = null;
      const sel = window.getSelection();
      // A cell with comments is drawn again for editing as it takes focus, and
      // the browser then may not place the caret, as the node clicked is gone:
      // place it at the point clicked
      if (sel && document.activeElement === el && !(sel.rangeCount && el.contains(sel.anchorNode))) {
        const at = caretAtPoint(e.clientX, e.clientY);
        if (at && el.contains(at.node)) sel.collapse(at.node, at.offset);
      }
      if (absFrom == null || !sel?.isCollapsed || !sel.rangeCount) return;
      // Opening the thread updates the editor, which puts the page's caret
      // back where the editor's own cursor is (outside the table): keep it in
      // the cell, where the click put it
      const caret = sel.getRangeAt(0).cloneRange();
      const keepCaret = () => {
        const now = window.getSelection();
        if (document.activeElement !== el || !now || !el.contains(caret.startContainer)) return;
        if (now.rangeCount && el.contains(now.anchorNode)) return;
        now.removeAllRanges();
        now.addRange(caret);
      };
      view.state.facet(commentClickCallback).forEach((cb) => cb(absFrom, { fromText: true }));
      keepCaret();
      requestAnimationFrame(() => { keepCaret(); requestAnimationFrame(keepCaret); });
    });

    // Editing remains plain Markdown so the inline delimiters survive round trips
    // through contenteditable. The idle cell is rendered again when focus leaves.
    el.addEventListener('focus', () => {
      // A cell holding comments is edited piece by piece, its markup kept
      const source = el.dataset.cellMarkdown ?? '';
      const info = cellCommentInfo.get(el);
      const segments = info && hasCellMarkup(source) ? cellSegments(source, parseInt(el.dataset.cellFrom!)) : null;
      if (info && segments) {
        editedSegments.set(el, segments);
        renderCellForEditing(el, segments, info);
      } else {
        editedSegments.delete(el);
        // Left as it is when it already shows its Markdown, so the browser
        // keeps the caret or the word selected where the click landed
        const plain = [...el.childNodes].every((n) => n.nodeType === Node.TEXT_NODE);
        if (!plain || el.textContent !== source) el.textContent = source;
      }
    });
    el.addEventListener('blur', () => {
      if (editedSegments.has(el)) {
        editedSegments.delete(el);
        updateCellDisplay(el, view.state.sliceDoc(parseInt(el.dataset.cellFrom!), parseInt(el.dataset.cellTo!)));
      } else {
        updateCellDisplay(el, el.textContent ?? '');
      }
    });
    // Where a comment added from here goes (tableCommentRange)
    for (const type of ['focus', 'keyup', 'mouseup', 'input']) {
      el.addEventListener(type, () => rememberCellSelection(view, el));
    }

    // Plain-text paste only; newlines collapse to spaces so the paste
    // doesn't split the markdown row across multiple lines. Pipes and
    // backslashes are handled by the input handler's escapeForCell.
    // A URL pasted over selected text links that text (a markdown link,
    // even to a doc).
    el.addEventListener('paste', e => {
      e.preventDefault();
      const pasted = e.clipboardData?.getData('text/plain') ?? '';
      const sel = window.getSelection();
      if (!sel?.rangeCount) return;
      const range = sel.getRangeAt(0);
      let text = pasted.replace(/\r?\n/g, ' ');
      const url = pastedUrl(pasted);
      if (url && !range.collapsed) {
        const [, lead, selected, trail] = range.toString().match(/^(\s*)([\s\S]*?)(\s*)$/)!;
        const markup = linkMarkup(selected, url);
        if (markup) text = lead + markup.before + selected + markup.after + trail;
      }
      range.deleteContents();
      range.insertNode(document.createTextNode(text));
      sel.collapseToEnd();
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Sync contenteditable → CM6 document on every change. The DOM holds the
    // user-visible text; the doc holds the GFM-escaped form. Every dispatch
    // converts DOM → doc by escaping `|` and `\`.
    el.addEventListener('input', () => {
      const from = parseInt(el.dataset.cellFrom!);
      const to = parseInt(el.dataset.cellTo!);
      const segments = editedSegments.get(el);
      if (segments) {
        // Only what changed, so the comments in the cell are left as they are
        const old = view.state.sliceDoc(from, to);
        const next = editedMarkdown(el, segments, escapeForCell);
        let start = 0;
        while (start < old.length && start < next.length && old[start] === next[start]) start++;
        let end = 0;
        while (end < old.length - start && end < next.length - start && old[old.length - 1 - end] === next[next.length - 1 - end]) end++;
        if (start < old.length - end || start < next.length - end) {
          view.dispatch({ changes: { from: from + start, to: to - end, insert: next.slice(start, next.length - end) } });
        }
        el.dataset.cellTo = String(from + next.length);
        const nextSegments = cellSegments(next, from) ?? segments;
        editedSegments.set(el, nextSegments);
        const info = cellCommentInfo.get(el);
        if (nextSegments.length !== segments.length && info) {
          // Markup went (an emptied highlight): draw the pieces again
          renderCellForEditing(el, nextSegments, info);
          placeCaret(el, nextSegments, start);
        }
        rememberCellSelection(view, el);
        return;
      }
      const docContent = escapeForCell(el.textContent ?? '');
      view.dispatch({
        changes: { from, to, insert: docContent },
      });
      // Optimistically update cellTo so the next input event uses the right range.
      // updateDOM() will overwrite this with the authoritative value after the transaction.
      el.dataset.cellTo = String(from + docContent.length);
      rememberCellSelection(view, el);
    });

    // Keyboard navigation
    el.addEventListener('keydown', e => {
      const colIdx = parseInt(el.dataset.colIndex ?? '0');

      if (e.key === 'Tab') {
        e.preventDefault();
        e.stopPropagation();
        this.navigateFlat(el, e.shiftKey ? -1 : 1, colIdx, view);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        this.navigateColumn(el, colIdx, 1, view);
      } else if (e.key === 'Escape') {
        e.stopPropagation();
        el.blur();
        view.focus();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        this.navigateColumn(el, colIdx, -1, view);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        this.navigateColumn(el, colIdx, 1, view);
      } else if ((e.key === 'Home' || e.key === 'End') && !e.ctrlKey && !e.metaKey && !e.altKey && editedSegments.has(el)) {
        // In a cell with comments the browser's own Home/End can carry the
        // caret past a comment number and out of the cell: move it here
        e.preventDefault();
        e.stopPropagation();
        const pieces = el.querySelectorAll<HTMLElement>('[data-seg]:not([contenteditable="false"])');
        const piece = e.key === 'Home' ? pieces[0] : pieces[pieces.length - 1];
        const sel = window.getSelection();
        if (piece && sel) {
          const node = piece.firstChild ?? piece;
          const offset = e.key === 'Home' ? 0 : (node.nodeType === Node.TEXT_NODE ? (node.textContent ?? '').length : node.childNodes.length);
          if (e.shiftKey && sel.rangeCount) sel.extend(node, offset);
          else sel.collapse(node, offset);
          rememberCellSelection(view, el);
        }
      } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && editedSegments.has(el)) {
        // Nor do the arrows leave a cell with comments at its ends
        e.stopPropagation();
        const range = cellSelectionRange(view, el);
        const from = parseInt(el.dataset.cellFrom!);
        const to = parseInt(el.dataset.cellTo!);
        if (range && range.from === range.to && (e.key === 'ArrowLeft' ? range.from <= from : range.to >= to)) e.preventDefault();
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'm') {
        // Add comment (Editor.tsx): on what is selected in this cell
        e.preventDefault();
        e.stopPropagation();
        rememberCellSelection(view, el);
        runScopeHandlers(view, e, 'editor');
      } else {
        // Prevent CM6 keymaps (e.g. bold, italic shortcuts) from firing while editing a cell
        e.stopPropagation();
      }
    });
  }

  private allCells(el: HTMLElement): HTMLElement[] {
    return Array.from(
      el.closest('table')?.querySelectorAll('[contenteditable]') ?? [],
    ) as HTMLElement[];
  }

  private navigateFlat(current: HTMLElement, delta: number, colIdx: number, view: EditorView) {
    const cells = this.allCells(current);
    const idx = cells.indexOf(current);
    const next = cells[idx + delta];
    if (next) {
      this.focusCell(next);
    } else if (delta > 0) {
      this.addRow(current, view, colIdx);
    }
  }

  private navigateColumn(current: HTMLElement, colIdx: number, delta: number, view: EditorView) {
    const colCells = (Array.from(
      current.closest('table')?.querySelectorAll(`[data-col-index="${colIdx}"]`) ?? [],
    ) as HTMLElement[]);
    const pos = colCells.indexOf(current);
    const target = colCells[pos + delta];
    if (target) {
      this.focusCell(target);
    } else if (delta > 0) {
      this.addRow(current, view, colIdx);
    }
  }

  private focusCell(el: HTMLElement) {
    el.focus();
    // Position cursor at end of content
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  }

  private addRow(currentCell: HTMLElement, view: EditorView, focusColIdx = 0) {
    const numCols = this.data.headers.length;
    const emptyRow = '\n| ' + Array(numCols).fill('').join(' | ') + ' |';

    // Recompute the table's true end from the current state. `this.data.nodeTo`
    // is captured at widget construction and goes stale across cell edits
    // (because handlers survive updateDOM-only rebuilds with their original
    // closure). The cell's dataset.cellFrom is kept fresh by updateDOM, so we
    // use it as a stable anchor INTO the current table.
    const cellFrom = parseInt(currentCell.dataset.cellFrom ?? '0');
    const tableNode = findTableAt(view.state, cellFrom);
    if (!tableNode) return;

    const { toLine } = tableLineRange(view.state, tableNode);
    const insertPos = view.state.doc.line(toLine).to;
    // Capture the table's start before dispatch so we can find its (rebuilt) wrapper.
    // Inserting at end-of-table doesn't shift the table's start, so this remains valid.
    const tableFrom = tableNode.from;

    view.dispatch({
      changes: { from: insertPos, to: insertPos, insert: emptyRow },
    });

    // After the dispatch, find the (possibly rebuilt) wrapper by its tracked
    // start position and focus the new row's first cell.
    requestAnimationFrame(() => {
      if (!view.dom.isConnected) return;
      const wrapper = view.dom.querySelector(`.cm-md-table-wrapper[data-table-from="${tableFrom}"]`);
      const rows = wrapper?.querySelectorAll('tbody tr');
      if (!rows?.length) return;
      const newRow = rows[rows.length - 1];
      const cell = newRow?.querySelectorAll('td')[focusColIdx] as HTMLElement | undefined;
      if (cell) this.focusCell(cell);
    });
  }

  // Tell CM6 to leave all events inside the widget to the DOM; prevents CM6 keymaps
  // from firing and avoids CM6 repositioning its cursor on click.
  ignoreEvent(): boolean {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Decorations (StateField — block decorations are not allowed via ViewPlugin)
// ---------------------------------------------------------------------------

function findTableAt(state: EditorState, pos: number): SyntaxNode | null {
  let found: SyntaxNode | null = null;
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name === 'Table' && node.from <= pos && pos <= node.to) {
        found = node.node;
        return false;
      }
    },
  });
  return found;
}

// Lezer omits TableCell nodes for whitespace-only cells (`|  |  |` parses with
// only TableDelimiter children, no cells). Walk the row's delimiters and
// synthesize cell info for the gaps between them so empty cells have a real
// document range to write into when the user types.
function extractRowCells(state: EditorState, row: SyntaxNode): CellInfo[] {
  const delims: Array<{ from: number; to: number }> = [];
  const cells: Array<{ from: number; to: number; content: string }> = [];
  for (let c = row.firstChild; c; c = c.nextSibling) {
    if (c.name === 'TableDelimiter') delims.push({ from: c.from, to: c.to });
    else if (c.name === 'TableCell') cells.push({ from: c.from, to: c.to, content: state.sliceDoc(c.from, c.to) });
  }
  const out: CellInfo[] = [];
  for (let i = 0; i < delims.length - 1; i++) {
    const gapStart = delims[i].to;
    const gapEnd = delims[i + 1].from;
    const cell = cells.find(c => c.from >= gapStart && c.to <= gapEnd);
    if (cell) {
      out.push({ ...cell, align: 'left' });
    } else {
      // Empty cell — span the whole gap so typing replaces it cleanly
      out.push({ from: gapStart, to: gapEnd, content: state.sliceDoc(gapStart, gapEnd), align: 'left' });
    }
  }
  return out;
}

// Lezer's GFM Table parsing is "loose": it greedily includes trailing non-pipe
// lines as TableRow children even when they aren't real rows. Filter those out
// by requiring the row's text to contain a `|`.
function tableLineRange(state: EditorState, node: SyntaxNode) {
  const fromLine = state.doc.lineAt(node.from).number;
  let lastContentTo = node.from;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (
      (child.name === 'TableHeader' || child.name === 'TableDelimiter' || child.name === 'TableRow') &&
      state.sliceDoc(child.from, child.to).includes('|')
    ) {
      lastContentTo = child.to;
    }
  }
  const toLine = state.doc.lineAt(lastContentTo).number;
  return { fromLine, toLine };
}

/** The comment numbers and open thread a table's cells draw with */
function tableComments(
  state: EditorState,
  badges: () => ReturnType<typeof commentBadges>,
  inTable: CriticMarkupRange[],
): { comments: CellCommentInfo; commentKey: string } {
  if (!inTable.some(r => r.type === 'comment')) {
    return { comments: { badges: new Map(), translate: (pos) => pos, focused: null }, commentKey: '' };
  }
  const { commentBadgeMap, translateOffset } = badges();
  const focused = state.field(focusedCommentField, false) ?? null;
  const key = inTable
    .filter(r => r.type === 'comment')
    .map(r => { const b = commentBadgeMap.get(r.from); return `${r.from}:${b?.badgeNumber}:${b?.isFirst}:${b?.threadFrom}`; })
    .join(',');
  return { comments: { badges: commentBadgeMap, translate: translateOffset, focused }, commentKey: `${key}|${focused}` };
}

/** `previous`: the tables drawn before and the changes since, so the new widgets keep their heights */
function buildTableDecorations(state: EditorState, previous?: { tables: DecorationSet; changes: ChangeDesc }): DecorationSet {
  const heights = new Map<number, DrawnHeight>();
  if (previous) {
    for (const cursor = previous.tables.iter(); cursor.value; cursor.next()) {
      // Text added right before a table moves the table (hence 1)
      heights.set(previous.changes.mapPos(cursor.from, 1), (cursor.value.spec.widget as TableWidget).height);
    }
  }
  const builder = new RangeSetBuilder<Decoration>();
  const { selection } = state;
  const widgets: Array<{ from: number; to: number; deco: Decoration }> = [];
  // The page's comment numbers, worked out once, for the first table that has comments
  let pageBadges: ReturnType<typeof commentBadges> | null = null;
  const badges = () => (pageBadges ??= commentBadges(state, blockingMarkup(state)));

  syntaxTree(state).iterate({
    enter(node) {
      if (node.name !== 'Table') return;

      // While the cursor is on any line the table occupies, show raw markdown
      // so the user can type freely. Character-position checks aren't enough
      // because lezer's TableDelimiter ends before trailing whitespace, so a
      // cursor in the trailing space would fall outside node.to even though
      // the user is still mid-row. Line-number comparison avoids that.
      // Skip this check until the user has actually interacted with the editor
      // (otherwise the default cursor at position 0 on doc load reads as
      // "user is editing the table at the top of the doc").
      const userInteracted = state.field(userInteractedField, false);
      const { fromLine: tableFromLine, toLine: tableToLine } = tableLineRange(state, node.node);
      const cursorInside = userInteracted && selection.ranges.some(r => {
        const cursorFromLine = state.doc.lineAt(r.from).number;
        const cursorToLine = state.doc.lineAt(r.to).number;
        return cursorToLine >= tableFromLine && cursorFromLine <= tableToLine;
      });
      if (cursorInside) return false;

      // The cells write straight into the doc, one cell at a time, and show
      // CriticMarkup as raw text. So a table stays Markdown in suggestion mode
      // (cell typing would skip it), and while it holds any CriticMarkup:
      // there it shows with its accept/reject and comment controls, and no
      // cell edit can cut it in two and leave half behind.
      if (state.field(suggestionModeField, false)) return false;
      const markup = blockingMarkup(state);
      const tableFrom = state.doc.line(tableFromLine).from;
      const tableTo = state.doc.line(tableToLine).to;
      const inTable = markup.filter(r => r.from < tableTo && r.to > tableFrom);

      const headers: CellInfo[] = [];
      const rows: CellInfo[][] = [];
      let aligns: Align[] = [];

      for (let child = node.node.firstChild; child; child = child.nextSibling) {
        if (child.name === 'TableHeader') {
          headers.push(...extractRowCells(state, child.node));
        } else if (child.name === 'TableDelimiter' && aligns.length === 0) {
          // First top-level TableDelimiter is the separator row (|---|---|)
          aligns = parseAlignments(state.sliceDoc(child.from, child.to));
        } else if (child.name === 'TableRow' && state.sliceDoc(child.from, child.to).includes('|')) {
          rows.push(extractRowCells(state, child.node));
        }
      }

      // Comments and their highlights are drawn in their cells; anything else
      // (a suggestion), or markup across cells, shows the table as Markdown
      if (inTable.length) {
        const cells = [...headers, ...rows.flat()];
        const drawable = inTable.every(r =>
          (r.type === 'comment' || r.type === 'highlight') && cells.some(c => c.from <= r.from && r.to <= c.to));
        if (!drawable) return false;
      }

      headers.forEach((h, i) => { h.align = aligns[i] ?? 'left'; });
      rows.forEach(row => row.forEach((cell, i) => { cell.align = aligns[i] ?? 'left'; }));

      const firstLine = state.doc.line(tableFromLine);
      const lastLine = state.doc.line(tableToLine);
      widgets.push({
        from: firstLine.from,
        to: lastLine.to,
        deco: Decoration.replace({
          widget: new TableWidget({
            headers, rows, nodeFrom: node.from, nodeTo: node.to, linkEpoch: state.field(linkEpochField, false) ?? 0,
            ...tableComments(state, badges, inTable),
          }, heights.get(firstLine.from)),
          block: true,
        }),
      });

      return false;
    },
  });

  widgets.sort((a, b) => a.from - b.from);
  for (const { from, to, deco } of widgets) {
    builder.add(from, to, deco);
  }
  return builder.finish();
}

// Tracks whether the user has actually interacted with the editor (typed,
// clicked, used a keymap, etc.). Until they have, we skip the "cursor on a
// table line → show raw" rule — otherwise an opened doc that happens to start
// with a table renders as raw markdown because the default cursor position
// (0) lies on the table's first line.
const userInteractedField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    if (value) return true; // sticky once set
    return tr.annotation(Transaction.userEvent) !== undefined;
  },
});

// Counts wikilinkMetadataChanged effects. Which notes exist is not in the doc,
// so without it a table drawn before the folder's file list arrived would keep
// showing its links as missing notes.
const linkEpochField = StateField.define<number>({
  create: () => 0,
  update: (value, tr) => (tr.effects.some(e => e.is(wikilinkMetadataChanged)) ? value + 1 : value),
});

const tableField = StateField.define<DecorationSet>({
  create(state) {
    return buildTableDecorations(state);
  },
  update(value, tr) {
    // The tree check catches background parsing: a long document is parsed
    // past the viewport only after load, and tables in the newly parsed part
    // must render then, not on the next click (which made the page jump).
    if (
      tr.docChanged || tr.selection || tr.annotation(Transaction.userEvent) !== undefined ||
      syntaxTree(tr.startState) !== syntaxTree(tr.state) ||
      tr.state.field(linkEpochField, false) !== tr.startState.field(linkEpochField, false) ||
      tr.state.field(suggestionModeField, false) !== tr.startState.field(suggestionModeField, false) ||
      tr.effects.some(e => e.is(setFocusedComment) || e.is(setCommentBadgeMap))
    ) {
      return buildTableDecorations(tr.state, { tables: value, changes: tr.changes });
    }
    return value;
  },
  // Provide the same range set as both decorations AND atomic ranges. Atomic
  // makes arrow-key navigation skip over the widget instead of landing inside
  // it — predictable and matches Obsidian Live Preview. The ranges only exist
  // when the widget is rendered (cursor not on a table line), so the typing
  // flow that creates a table from raw markdown is unaffected.
  provide: f => [
    EditorView.decorations.from(f),
    EditorView.atomicRanges.of(view => view.state.field(f)),
  ],
});

// ---------------------------------------------------------------------------
// Escape keymap — moves the text cursor past the table to trigger rendering
// ---------------------------------------------------------------------------

export const tableEscapeKeymap: KeyBinding[] = [{
  key: 'Escape',
  run(view: EditorView): boolean {
    const { state } = view;
    const cursorLine = state.doc.lineAt(state.selection.main.from).number;
    let handled = false;

    syntaxTree(state).iterate({
      enter(node) {
        if (node.name !== 'Table') return;
        const { fromLine: tableFromLine, toLine: tableToLine } = tableLineRange(state, node.node);
        if (cursorLine < tableFromLine || cursorLine > tableToLine) return;

        // Text cursor is on a table line — jump it to the line after the table.
        if (tableToLine < state.doc.lines) {
          const nextLine = state.doc.line(tableToLine + 1);
          view.dispatch({ selection: { anchor: nextLine.from } });
        } else {
          // Table ends at the last line of the doc — append a blank line first.
          const tableEnd = state.doc.line(tableToLine).to;
          view.dispatch({
            changes: { from: tableEnd, to: tableEnd, insert: '\n' },
            selection: { anchor: tableEnd + 1 },
          });
        }
        handled = true;
        return false;
      },
    });

    return handled;
  },
}];

export const markdownTableCompartment = new Compartment();

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

const tableTheme = EditorView.theme({
  // Query the actual editor pane rather than the viewport so a wide table
  // never grows underneath adjacent sidebars.
  '.cm-scroller': {
    containerType: 'inline-size',
  },
  // Vertical spacing lives on the outer element as padding, never margin —
  // CM6's height map measures block widgets via getBoundingClientRect(),
  // which excludes margins, and the resulting drift breaks posAtCoords
  // (mouse selection lands lines below the pointer under each table).
  '.cm-md-table-outer': {
    padding: '6px 0',
    // Zero out the widget's intrinsic width contribution. Without this, the
    // wrapper's capped max-content width (pane minus 32px) propagates into
    // .cm-content's automatic minimum size, and content padding (48px) then
    // makes .cm-content 16px wider than the scroller — a permanent horizontal
    // scrollbar. Inline-axis only, so widget height measurement is unaffected.
    contain: 'inline-size',
  },
  '.cm-md-table-wrapper': {
    display: 'block',
    position: 'relative',
    left: '50%',
    transform: 'translateX(-50%)',
    // max-content (not fit-content): the wrapper prefers the table's
    // unwrapped width so wide tables can use the full pane (up to maxWidth)
    // before cell text starts wrapping; fit-content would clamp at the
    // reading column and wrap too early.
    width: 'max-content',
    minWidth: '100%',
    maxWidth: 'calc(100cqi - 32px)',
    overflowX: 'auto',
    // Notion's simple table: square corners, warm grey borders, 14px text on
    // a 20px line, cells padded 7px 9px (colours are index.css tokens, for dark mode)
    border: '1px solid var(--lens-table-border)',
  },
  '.cm-md-table': {
    borderCollapse: 'collapse',
    width: '100%',
    fontSize: '14px',
    lineHeight: '20px',
  },
  // Each column is bounded on both sides:
  //  - minimum: 8em. The explicit minWidth is the only floor Chrome honors —
  //    it folds overflowWrap break opportunities into table min-content, so
  //    word length alone doesn't stop columns from being crushed to slivers.
  //    When the minimums don't fit the pane, the wrapper scrolls horizontally
  //    instead of wrapping further.
  //  - maximum: 30em. Under the wrapper's max-content width Chrome honors
  //    cell max-width in intrinsic sizing, so one long-prose column wraps at
  //    the cap instead of stretching the table across the whole pane; a
  //    longer unbreakable token (URL) breaks at the cap via overflowWrap
  //    rather than spilling out of the cell.
  // whiteSpace/overflowWrap are set explicitly because cells inherit
  // pre-wrap/anywhere from .cm-content and .cm-lineWrapping.
  '.cm-md-table th, .cm-md-table td': {
    padding: '7px 9px',
    borderRight: '1px solid var(--lens-table-border)',
    borderBottom: '1px solid var(--lens-table-border)',
    whiteSpace: 'normal',
    overflowWrap: 'break-word',
    verticalAlign: 'top',
    outline: 'none',
    minWidth: '8em',
    maxWidth: '30em',
  },
  // Force a line-box of full text height in every cell so empty cells don't
  // collapse below the height of filled rows. The pseudo has zero width and
  // is invisible, so it doesn't affect cell content or cursor positioning.
  '.cm-md-table th::before, .cm-md-table td::before': {
    content: '""',
    display: 'inline-block',
    width: '0',
    height: '20px',
    verticalAlign: 'middle',
  },
  '.cm-md-table th:last-child, .cm-md-table td:last-child': {
    borderRight: 'none',
  },
  '.cm-md-table tbody tr:last-child td': {
    borderBottom: 'none',
  },
  '.cm-md-table thead tr': {
    borderBottom: '1px solid var(--lens-table-border)',
  },
  '.cm-md-table th': {
    background: 'var(--lens-table-header-bg)',
    fontWeight: '500',
    color: 'var(--lens-text)',
  },
  '.cm-md-table td': {
    color: 'var(--lens-text)',
    background: 'var(--lens-page-bg)',
  },
  '.cm-md-table th:focus, .cm-md-table td:focus': {
    background: 'var(--lens-bg-blue)',
    boxShadow: 'inset 0 0 0 2px var(--lens-blue)',
    borderRadius: '2px',
  },
});

export function markdownTableExtension(): Extension {
  return [userInteractedField, linkEpochField, tableField, Prec.highest(keymap.of(tableEscapeKeymap)), tableTheme, cellSelectionTracker];
}
