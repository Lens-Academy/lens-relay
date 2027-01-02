import { EditorState, type StateCommand, type Transaction } from '@codemirror/state';
import { toggleBold, toggleItalic } from '../Editor/extensions/markdownFormatting';

const COMMANDS: Record<string, StateCommand> = { b: toggleBold, i: toggleItalic };

/** The editor's Ctrl/Cmd+B and +I, for a comment field; null for any other key. */
export function formatCommandFor(e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>): StateCommand | null {
  if (e.ctrlKey === e.metaKey || e.altKey || e.shiftKey) return null;
  return COMMANDS[e.key.toLowerCase()] ?? null;
}

/**
 * Runs an editor formatting command on a textarea. The change goes in as typed
 * text, so Ctrl+Z takes it back and React's onChange hears of it.
 */
export function formatTextarea(el: HTMLTextAreaElement, command: StateCommand): void {
  const state = EditorState.create({
    doc: el.value,
    selection: { anchor: el.selectionStart, head: el.selectionEnd },
  });
  let tr: Transaction | null = null;
  command({ state, dispatch: (t) => { tr = t; } });
  const done = tr as Transaction | null;
  if (!done) return;

  let from = Infinity, to = 0, newTo = 0;
  done.changes.iterChanges((fromA, toA, _fromB, toB) => {
    from = Math.min(from, fromA);
    to = Math.max(to, toA);
    newTo = Math.max(newTo, toB);
  });
  if (from === Infinity) return;
  const insert = done.newDoc.sliceString(from, newTo);
  el.setSelectionRange(from, to);
  const typed = insert
    ? document.execCommand?.('insertText', false, insert)
    : document.execCommand?.('delete');
  if (!typed) {
    // The prototype's setter: React overrides the element's own, and would not see the change
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, done.newDoc.toString());
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  const { from: start, to: end } = done.newSelection.main;
  el.setSelectionRange(start, end);
}
