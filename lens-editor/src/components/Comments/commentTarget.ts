import type { EditorState } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import type { SyntaxNode } from '@lezer/common';
import { criticMarkupField } from '../Editor/extensions/criticmarkup';
import { frontmatterField } from '../Editor/extensions/frontmatter';

/** Blocks a highlight's {== and ==} would show in raw, or break */
const NO_HIGHLIGHT_NODES = new Set(['FencedCode', 'CodeBlock', 'HTMLBlock', 'LensTag', 'HTMLTag', 'CommentBlock']);
/** Inline nodes a highlight may cover whole, but not start or end inside */
const WHOLE_ONLY_NODES = new Set(['Link', 'Image', 'Wikilink', 'Autolink', 'URL', 'InlineCode']);

/** A line's block markers (heading, quote, list, task), which stay outside a highlight */
const BLOCK_PREFIX = /^(?:\s*(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d{1,9}[.)]\s+(?:\[[ xX]\]\s+)?))*/;

/**
 * What a new comment is on: the selected text, which it highlights as Notion
 * does ({==text==}{>>comment<<}), or a point at the cursor when the selection
 * can't take a highlight: none, more than one line, in code, more than one
 * table cell, the frontmatter or other suggestion markup, or cutting through a
 * link. `range` stands for the selection when the text is selected elsewhere
 * (a table cell being edited: markdownTable.ts `tableCommentRange`).
 *
 * In a table, the comment stays inside a cell: a highlight within one cell, and
 * a point never before the row's first `|`, after its last, or on the `|---|`
 * line, where it would break the table.
 */
export function commentTarget(
  state: EditorState,
  range: { from: number; to: number; head?: number } = state.selection.main,
): { from: number; to: number } {
  const { from, to } = range;
  const head = range.head ?? to;
  const point = { from: tablePoint(state, head), to: tablePoint(state, head) };
  if (from === to) return point;

  const line = state.doc.lineAt(from);
  if (state.doc.lineAt(to).number !== line.number) return point;
  // Leave out the line's block markers and white space at either end
  let start = Math.max(from, line.from + (BLOCK_PREFIX.exec(line.text)?.[0].length ?? 0));
  let end = to;
  // and, in a table row, the | at the ends of the cell
  const edge = tableAt(state, start) ? /[\s|]/ : /\s/;
  while (start < end && edge.test(state.sliceDoc(start, start + 1))) start++;
  while (end > start && edge.test(state.sliceDoc(end - 1, end)) && state.sliceDoc(end - 2, end - 1) !== '\\') end--;
  if (start >= end) return point;

  const fm = state.field(frontmatterField, false)?.range;
  if (fm && start <= fm.to && end >= fm.from) return point;
  if (state.field(criticMarkupField, false)?.some((r) => r.from < end && r.to > start)) return point;

  const tree = syntaxTree(state);
  const cells: Array<number | null> = [];
  for (const [pos, side] of [[start, 1], [end, -1]] as const) {
    let cell: number | null = null;
    let inTable = false;
    for (let node: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (NO_HIGHLIGHT_NODES.has(node.name)) return point;
      if (WHOLE_ONLY_NODES.has(node.name) && (node.from < start || node.to > end)) return point;
      if (node.name === 'TableCell' && cell === null) cell = node.from;
      if (node.name === 'Table') inTable = true;
    }
    // In a table, both ends in one cell
    if (inTable && cell === null) return point;
    cells.push(inTable ? cell : -1);
  }
  if (cells[0] !== cells[1]) return point;
  let inside = false;
  tree.iterate({
    from: start,
    to: end,
    enter: (node) => {
      if (NO_HIGHLIGHT_NODES.has(node.name) || node.name === 'TableDelimiter') inside = true;
    },
  });
  return inside ? point : { from: start, to: end };
}

/** Whether `pos` is in a table (at a row's very end, the tree may resolve past it) */
function tableAt(state: EditorState, pos: number): boolean {
  return ([1, -1] as const).some((side) => {
    for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, side); node; node = node.parent) {
      if (node.name === 'Table') return true;
    }
    return false;
  });
}

/** `pos`, moved into a cell when it is on a table line but outside its cells */
function tablePoint(state: EditorState, pos: number): number {
  if (!tableAt(state, pos)) return pos;
  let line = state.doc.lineAt(pos);
  // The |---| line takes no comment: the header row's end does instead
  if (/^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(line.text) && line.number > 1) {
    line = state.doc.line(line.number - 1);
    pos = line.to;
  }
  if (!line.text.includes('|')) return pos;
  const first = line.from + line.text.indexOf('|');
  const last = line.from + line.text.lastIndexOf('|');
  if (pos <= first) return first + 1;
  // A row's trailing | ends it; with none, the row ends at the line's end
  if (pos > last && /\|\s*$/.test(line.text) && last > first) return last;
  return pos;
}
