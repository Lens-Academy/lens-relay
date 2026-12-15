import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { visibleLineRanges } from './visibleLines';

/** A view stand-in with these visible ranges */
function view(doc: string, ranges: Array<[number, number]>): EditorView {
  return { state: EditorState.create({ doc }), visibleRanges: ranges.map(([from, to]) => ({ from, to })) } as unknown as EditorView;
}

describe('visibleLineRanges', () => {
  it('makes one range of a line that comment badges cut in pieces', () => {
    // `## Title {>>a<<}{>>b<<} {>>c<<}`: each comment is replaced inline
    const doc = '## Title {>>a<<}{>>b<<} {>>c<<}\n| a | b |';
    expect(visibleLineRanges(view(doc, [[0, 9], [23, 24], [31, doc.length]]))).toEqual([{ from: 0, to: doc.length }]);
  });

  it('keeps ranges apart across hidden whole lines (a fold)', () => {
    const doc = 'one\ntwo\nthree\nfour';
    // `two` and `three` folded away
    expect(visibleLineRanges(view(doc, [[0, 3], [14, 18]]))).toEqual([{ from: 0, to: 3 }, { from: 14, to: 18 }]);
  });

  it('widens a range that starts or ends inside a line to the whole line', () => {
    const doc = 'one\ntwo\nthree';
    expect(visibleLineRanges(view(doc, [[5, 9]]))).toEqual([{ from: 4, to: 13 }]);
  });
});
