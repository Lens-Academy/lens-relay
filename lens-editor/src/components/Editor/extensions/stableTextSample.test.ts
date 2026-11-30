import { describe, it, expect, afterEach } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { couldBeSample, stableTextSample } from './stableTextSample';

describe('stableTextSample', () => {
  let view: EditorView | null = null;
  afterEach(() => {
    view?.destroy();
    view = null;
  });

  it('counts lines of 1 to 20 characters as possible samples', () => {
    expect(couldBeSample(0)).toBe(false);
    expect(couldBeSample(1)).toBe(true);
    expect(couldBeSample(20)).toBe(true);
    expect(couldBeSample(21)).toBe(false);
  });

  it('wraps every short line in a mark, so CodeMirror cannot sample it', () => {
    const long = 'A line well over twenty characters long.';
    view = new EditorView({
      state: EditorState.create({ doc: [' ', 'Not now:', '', long, 'Total: __h'].join('\n'), extensions: [stableTextSample] }),
      parent: document.body,
    });
    const lines = [...view.contentDOM.querySelectorAll('.cm-line')];
    const marked = (i: number) => lines[i].querySelector('.cm-not-a-sample')?.textContent ?? null;
    expect(marked(0)).toBe(' ');
    expect(marked(1)).toBe('Not now:');
    expect(marked(2)).toBeNull();
    expect(marked(3)).toBeNull();
    expect(marked(4)).toBe('Total: __h');
  });

  it('follows edits', () => {
    view = new EditorView({
      state: EditorState.create({ doc: 'A line well over twenty characters long.', extensions: [stableTextSample] }),
      parent: document.body,
    });
    expect(view.contentDOM.querySelector('.cm-not-a-sample')).toBeNull();
    view.dispatch({ changes: { from: 5, to: view.state.doc.length, insert: '' } });
    expect(view.contentDOM.querySelector('.cm-not-a-sample')?.textContent).toBe('A lin');
  });
});
