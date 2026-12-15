import { parse, type CriticMarkupRange } from '../../../lib/criticmarkup-parser';

/**
 * Comments in a drawn table's cells (markdownTable.ts). A cell's Markdown may
 * hold comments and the highlights they are on, {==text==}{>>comment<<}; the
 * cell shows its text with the highlight marked and the comment's number, and
 * while edited, its text alone, written back around the markup it holds, which
 * an edit in the cell never changes (a comment is removed from its card).
 */

/** A piece of a cell's Markdown: its text, or markup the cell keeps as it is */
export type CellSegment =
  | { kind: 'text'; raw: string; highlight: boolean; commentFrom: number | null }
  | { kind: 'markup'; raw: string; commentFrom: number | null; onHighlight?: boolean };

/** What a cell needs to draw its comments: their numbers and the open thread */
export interface CellCommentInfo {
  /** By a comment's document position: its number, whether it starts its thread, and the thread's */
  badges: ReadonlyMap<number, { badgeNumber: number; isFirst: boolean; threadFrom: number }>;
  /** Document position → the page's offset (a section editor's differ) */
  translate: (pos: number) => number;
  /** The open thread's offset (focusedCommentField) */
  focused: number | null;
}

/** Whether a cell's Markdown holds markup (comments or highlights) */
export function hasCellMarkup(content: string): boolean {
  return content.includes('{>>') || content.includes('{==');
}

/**
 * A cell's Markdown in pieces, positions from `cellFrom`; null when it holds
 * markup other than comments and highlights (a suggestion), which a drawn
 * table does not show.
 */
export function cellSegments(content: string, cellFrom: number): CellSegment[] | null {
  const ranges = parse(content);
  if (ranges.some((r) => r.type !== 'comment' && r.type !== 'highlight')) return null;
  const segments: CellSegment[] = [];
  let pos = 0;
  // A text piece in every gap, empty or not, so the pieces keep their
  // indexes (the edited cell's data-seg) while text is typed and deleted
  const text = (to: number, highlight: boolean, commentFrom: number | null) => {
    segments.push({ kind: 'text', raw: content.slice(pos, to), highlight, commentFrom });
    pos = to;
  };
  ranges.forEach((r: CriticMarkupRange, i) => {
    text(r.from, false, null);
    if (r.type === 'comment') {
      const before = ranges[i - 1];
      const onHighlight = before?.type === 'highlight' && before.to === r.from;
      segments.push({ kind: 'markup', raw: content.slice(r.from, r.to), commentFrom: cellFrom + r.from, onHighlight });
      pos = r.to;
      return;
    }
    // A highlight: the text a comment just after it is on
    const next = ranges[i + 1];
    const on = next?.type === 'comment' && next.from === r.to ? cellFrom + next.from : null;
    segments.push({ kind: 'markup', raw: content.slice(r.from, r.contentFrom), commentFrom: null });
    pos = r.contentFrom;
    text(r.contentTo, true, on);
    segments.push({ kind: 'markup', raw: content.slice(r.contentTo, r.to), commentFrom: null });
    pos = r.to;
  });
  text(content.length, false, null);
  return segments;
}

/** The numbered badge of a comment that starts its thread, or null */
function badgeFor(info: CellCommentInfo, commentFrom: number, onHighlight: boolean): HTMLElement | null {
  const badge = info.badges.get(commentFrom);
  if (!badge?.isFirst) return null;
  const group = document.createElement('span');
  group.className = onHighlight ? 'cm-comment-badges is-on-highlight' : 'cm-comment-badges';
  group.contentEditable = 'false';
  const span = document.createElement('span');
  span.className = 'cm-comment-badge';
  span.textContent = String(badge.badgeNumber);
  const threadFrom = info.translate(badge.threadFrom);
  span.dataset.commentFrom = String(threadFrom);
  span.title = 'Comment';
  if (threadFrom === info.focused) span.dataset.commentFocused = '';
  group.appendChild(span);
  // A click on it opens the thread (criticmarkup.ts), without editing the cell
  group.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  return group;
}

function highlightSpan(info: CellCommentInfo, commentFrom: number | null): HTMLElement {
  const span = document.createElement('span');
  span.className = commentFrom == null ? 'cm-highlight' : 'cm-highlight cm-comment-target';
  if (commentFrom != null) {
    const key = info.translate(commentFrom);
    span.dataset.commentFrom = String(key);
    if (key === info.focused) span.dataset.commentFocused = '';
  }
  return span;
}

/**
 * Draw a cell holding comments: its text (each piece through `renderInline`,
 * the cell's inline Markdown), highlights and comment numbers.
 */
export function renderCellWithComments(
  el: HTMLElement,
  segments: CellSegment[],
  info: CellCommentInfo,
  renderInline: (target: HTMLElement, source: string) => void,
): void {
  el.replaceChildren();
  segments.forEach((seg, i) => {
    if (seg.kind === 'text') {
      const span = seg.highlight ? highlightSpan(info, seg.commentFrom) : document.createElement('span');
      // The cell's own ends are trimmed, as a cell without comments is
      const source = i === 0 ? seg.raw.trimStart() : i === segments.length - 1 ? seg.raw.trimEnd() : seg.raw;
      renderInline(span, source);
      span.dataset.seg = String(i);
      el.appendChild(span);
    } else if (seg.commentFrom != null) {
      const badge = badgeFor(info, seg.commentFrom, !!seg.onHighlight);
      if (badge) {
        badge.dataset.seg = String(i);
        el.appendChild(badge);
      }
    }
  });
}

/**
 * The cell as it is edited: each text piece as its Markdown, in a span of its
 * own (data-seg), so what is typed can be told apart piece by piece; the
 * comment numbers stay, not editable.
 */
export function renderCellForEditing(el: HTMLElement, segments: CellSegment[], info: CellCommentInfo): void {
  // Drawn by renderCellWithComments with the same pieces: change only the
  // pieces that show other than their Markdown (bold, a link), so the nodes a
  // click that focused the cell landed on stay, and the browser places the
  // caret or selects the word there
  const children = [...el.childNodes];
  const expected = segments.map((seg, i) => (seg.kind === 'text' || seg.commentFrom != null ? String(i) : null)).filter((k) => k != null);
  const same = children.length === expected.length
    && children.every((c, n) => c instanceof HTMLElement && c.dataset.seg === expected[n]);
  if (same) {
    children.forEach((child) => {
      const span = child as HTMLElement;
      const seg = segments[Number(span.dataset.seg)];
      if (seg.kind !== 'text') return;
      const plain = [...span.childNodes].every((n) => n.nodeType === Node.TEXT_NODE);
      if (!plain || span.textContent !== seg.raw) span.textContent = seg.raw;
    });
    return;
  }
  el.replaceChildren();
  segments.forEach((seg, i) => {
    if (seg.kind === 'text') {
      const span = seg.highlight ? highlightSpan(info, seg.commentFrom) : document.createElement('span');
      span.dataset.seg = String(i);
      span.textContent = seg.raw;
      el.appendChild(span);
    } else if (seg.commentFrom != null) {
      const badge = badgeFor(info, seg.commentFrom, !!seg.onHighlight);
      if (badge) {
        badge.dataset.seg = String(i);
        el.appendChild(badge);
      }
    }
  });
}

/**
 * The text of each piece as the cell now shows it, after the browser applied
 * an edit: text typed outside the pieces' spans (an emptied span the browser
 * dropped) goes with the piece before it, or the first.
 */
export function editedTexts(el: HTMLElement, segments: CellSegment[]): Map<number, string> {
  const texts = new Map<number, string>();
  const firstText = segments.findIndex((s) => s.kind === 'text');
  let last = firstText;
  const add = (i: number, s: string) => texts.set(i, (texts.get(i) ?? '') + s);
  el.childNodes.forEach((node) => {
    if (node instanceof HTMLElement && node.dataset.seg != null) {
      const i = Number(node.dataset.seg);
      if (segments[i]?.kind === 'text') {
        add(i, node.textContent ?? '');
        last = i;
      }
      return;
    }
    if (node instanceof HTMLElement && node.contentEditable === 'false') return;
    if (last >= 0) add(last, node.textContent ?? '');
  });
  return texts;
}

/**
 * The cell's new Markdown: each piece whose text changed written as typed
 * (through `escape`, as a cell's text is), every other piece and all the
 * markup as they were.
 */
export function editedMarkdown(el: HTMLElement, segments: CellSegment[], escape: (s: string) => string): string {
  const texts = editedTexts(el, segments);
  // A highlight whose text was all deleted goes, its delimiters too; its
  // comment stays, as a comment on a point
  const dropped = new Set<number>();
  segments.forEach((seg, i) => {
    if (seg.kind !== 'text' || !seg.highlight || seg.raw === '' || (texts.get(i) ?? '') !== '') return;
    if (segments[i - 1]?.kind === 'markup' && segments[i - 1].commentFrom == null) dropped.add(i - 1);
    if (segments[i + 1]?.kind === 'markup' && segments[i + 1].commentFrom == null) dropped.add(i + 1);
  });
  return segments.map((seg, i) => {
    if (dropped.has(i)) return '';
    if (seg.kind !== 'text') return seg.raw;
    const now = texts.get(i) ?? '';
    return now === seg.raw ? seg.raw : escape(now);
  }).join('');
}

/**
 * The offset in the cell's Markdown of a DOM position in a cell drawn by
 * renderCellForEditing, or null when it is not in a text piece.
 */
export function markdownOffset(
  el: HTMLElement,
  segments: CellSegment[],
  node: Node,
  offset: number,
  escape: (s: string) => string,
): number | null {
  const starts: number[] = [];
  let at = 0;
  for (const seg of segments) {
    starts.push(at);
    at += seg.raw.length;
  }
  // The piece it is in, or, between pieces, the one it is just before
  let piece: Element | null = node instanceof Element ? node : node.parentElement;
  while (piece && piece.parentElement !== el) piece = piece.parentElement;
  if (node === el) {
    const child = el.childNodes[offset] as Element | undefined;
    const i = child instanceof HTMLElement && child.dataset.seg != null ? Number(child.dataset.seg) : segments.length;
    return i < segments.length ? starts[i] : at;
  }
  if (!(piece instanceof HTMLElement) || piece.dataset.seg == null) return null;
  const i = Number(piece.dataset.seg);
  const seg = segments[i];
  if (seg?.kind !== 'text') return starts[i] ?? null;
  const before = document.createRange();
  before.selectNodeContents(piece);
  before.setEnd(node, offset);
  const typed = before.toString();
  const shown = piece.textContent ?? '';
  return starts[i] + (shown === seg.raw ? typed.length : escape(typed).length);
}

/**
 * Put the caret at an offset in the cell's Markdown, in a cell drawn by
 * renderCellForEditing: in the text piece that holds it (the last one that
 * starts at or before it).
 */
export function placeCaret(el: HTMLElement, segments: CellSegment[], offset: number): void {
  let at = 0;
  let target: { span: HTMLElement; at: number } | null = null;
  segments.forEach((seg, i) => {
    const span = el.querySelector<HTMLElement>(`[data-seg="${i}"]`);
    if (seg.kind === 'text' && span && at <= offset) target = { span, at: Math.min(offset - at, seg.raw.length) };
    at += seg.raw.length;
  });
  const sel = window.getSelection();
  const found = target as { span: HTMLElement; at: number } | null;
  if (!found || !sel) return;
  const node = found.span.firstChild ?? found.span;
  sel.collapse(node, node === found.span ? 0 : found.at);
}
