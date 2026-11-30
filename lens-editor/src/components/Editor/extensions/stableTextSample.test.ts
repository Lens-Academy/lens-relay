import { describe, it, expect, afterEach } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { shortLineStarts, stableTextSample } from './stableTextSample';

const LONG = 'A line well over twenty characters long.';

describe('stableTextSample', () => {
  let view: EditorView | null = null;
  afterEach(() => {
    view?.destroy();
    view = null;
  });

  it('wraps every short line in a mark, so CodeMirror cannot sample it', () => {
    view = new EditorView({
      state: EditorState.create({ doc: [' ', 'Not now:', '', LONG, '20 characters, exact'].join('\n'), extensions: [stableTextSample] }),
      parent: document.body,
    });
    const lines = [...view.contentDOM.querySelectorAll('.cm-line')];
    const marked = (i: number) => lines[i].querySelector('.cm-not-a-sample')?.textContent ?? null;
    expect(marked(0)).toBe(' ');
    expect(marked(1)).toBe('Not now:');
    expect(marked(2)).toBeNull();
    expect(marked(3)).toBeNull();
    expect(marked(4)).toBe('20 characters, exact');
  });

  it('follows edits', () => {
    view = new EditorView({
      state: EditorState.create({ doc: LONG, extensions: [stableTextSample] }),
      parent: document.body,
    });
    expect(view.contentDOM.querySelector('.cm-not-a-sample')).toBeNull();
    view.dispatch({ changes: { from: 5, to: view.state.doc.length, insert: '' } });
    expect(view.contentDOM.querySelector('.cm-not-a-sample')?.textContent).toBe('A lin');
  });

  it('also marks the short lines of the selection outside the viewport, which CodeMirror draws too', () => {
    const doc = ['Not now:', LONG, LONG, 'Total: __h', LONG].join('\n');
    const head = doc.indexOf('Total');
    const state = EditorState.create({ doc, selection: EditorSelection.range(0, head) });
    // A viewport holding only the long lines in between
    const from = doc.indexOf(LONG);
    const to = from + 2 * LONG.length + 1;
    expect(shortLineStarts(state, [{ from, to }])).toEqual([0, head]);
    expect(shortLineStarts(state.update({ selection: EditorSelection.cursor(from) }).state, [{ from, to }])).toEqual([]);
  });
});
