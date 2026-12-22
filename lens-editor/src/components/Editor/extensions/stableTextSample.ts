// Keep the page from jumping while scrolling: give CodeMirror one stable
// text-size sample.
//
// With line wrapping, CodeMirror estimates the height of every line it has
// not drawn from a character width measured on a sample: the first drawn
// line of at most 20 characters that is plain text only, else a dummy line
// of its own ("abc def ghi jkl mno pqr stu"). (Read in @codemirror/view
// 6.40.0, `DocView.measureTextSize`; check it again on an upgrade.) Which line
// that is depends on the viewport, and with a proportional font two short
// lines give different widths: a line of one space gave 4.5px, "Not now:"
// 7.9px, "Total: __h" 6.9px. A width change of more than 0.1px makes
// CodeMirror re-estimate every line (`HeightOracle.refresh`), the viewport
// moves, the next sample differs again, and the measure loop flips between
// estimates until it gives up ("Measure loop restarted more than 5 times")
// without correcting the scroll position. On the weekly meeting note the text
// jumped by 600 to 1200px while scrolling.
//
// A mark decoration over every short line CodeMirror draws makes its content
// a mark, not plain text, so no line qualifies and CodeMirror always measures
// its own dummy line: the same sample everywhere on the page. The mark has no
// style. CodeMirror draws the lines of the selection's anchor and head even
// when they are far outside the viewport, so those are marked too.

import { Decoration, ViewPlugin } from '@codemirror/view';
import type { DecorationSet, EditorView, ViewUpdate } from '@codemirror/view';
import type { EditorState, Range } from '@codemirror/state';

/** CodeMirror samples only lines of at most this many characters. */
const SAMPLE_MAX_LENGTH = 20;

const notASample = Decoration.mark({ class: 'cm-not-a-sample' });

/**
 * Starts of the lines to mark: the short lines in `ranges` (the drawn
 * viewport) and at the main selection's anchor and head.
 */
export function shortLineStarts(state: EditorState, ranges: readonly { from: number; to: number }[]): number[] {
  const starts = new Set<number>();
  const consider = (pos: number) => {
    const line = state.doc.lineAt(pos);
    if (line.length > 0 && line.length <= SAMPLE_MAX_LENGTH) starts.add(line.from);
    return line.to + 1;
  };
  for (const { from, to } of ranges) {
    for (let pos = from; pos <= to; ) pos = consider(pos);
  }
  consider(state.selection.main.anchor);
  consider(state.selection.main.head);
  return [...starts].sort((a, b) => a - b);
}

function build(view: EditorView): DecorationSet {
  const { doc } = view.state;
  const ranges: Range<Decoration>[] = shortLineStarts(view.state, view.visibleRanges)
    .map((from) => notASample.range(from, doc.lineAt(from).to));
  return Decoration.set(ranges);
}

export const stableTextSample = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = build(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged || update.selectionSet) this.decorations = build(update.view);
    }
  },
  { decorations: (v) => v.decorations },
);
