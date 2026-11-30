// Keep the page from jumping while scrolling: give CodeMirror one stable
// text-size sample.
//
// With line wrapping, CodeMirror estimates the height of every line it has
// not drawn from a character width measured on a sample: the first line in
// the viewport of at most 20 characters that is plain text only
// (`DocView.measureTextSize`), else a dummy line of its own ("abc def ghi
// jkl mno pqr stu"). Which line that is depends on the viewport, and with a
// proportional font two short lines give different widths: a line of one
// space gave 4.5px, "Not now:" 7.9px, "Total: __h" 6.9px. A width change of
// more than 0.1px makes CodeMirror re-estimate every line (`HeightOracle
// .refresh`), the viewport moves, the next sample differs again, and the
// measure loop flips between estimates until it gives up ("Measure loop
// restarted more than 5 times") without correcting the scroll position. On
// the weekly meeting note the text jumped by 600 to 1200px while scrolling.
//
// A mark decoration over every short line makes its content a mark, not
// plain text, so no line qualifies and CodeMirror always measures its own
// dummy line: the same sample everywhere on the page. The mark has no style.

import { Decoration, ViewPlugin } from '@codemirror/view';
import type { DecorationSet, EditorView, ViewUpdate } from '@codemirror/view';
import type { Range } from '@codemirror/state';

/** CodeMirror samples only lines of at most this many characters. */
const SAMPLE_MAX_LENGTH = 20;

const notASample = Decoration.mark({ class: 'cm-not-a-sample' });

/** Whether CodeMirror could take a line of this length as its text-size sample. */
export function couldBeSample(length: number): boolean {
  return length > 0 && length <= SAMPLE_MAX_LENGTH;
}

function build(view: EditorView): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to; ) {
      const line = view.state.doc.lineAt(pos);
      if (couldBeSample(line.length)) ranges.push(notASample.range(line.from, line.to));
      pos = line.to + 1;
    }
  }
  return Decoration.set(ranges);
}

export const stableTextSample = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = build(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) this.decorations = build(update.view);
    }
  },
  { decorations: (v) => v.decorations },
);
