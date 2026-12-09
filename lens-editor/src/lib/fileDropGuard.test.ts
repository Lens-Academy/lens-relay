/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it } from 'vitest';
import { installFileDropGuard } from './fileDropGuard';

function dragEvent(type: string, types: string[], cancelFirst = false): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: { types, dropEffect: 'copy' } });
  if (cancelFirst) event.preventDefault();
  return event;
}

describe('installFileDropGuard', () => {
  let uninstall: (() => void) | null = null;
  afterEach(() => {
    uninstall?.();
    document.body.innerHTML = '';
  });

  it('cancels a file drop nobody handled, so the file does not open in the tab', () => {
    uninstall = installFileDropGuard(window);
    const div = document.body.appendChild(document.createElement('div'));
    const over = dragEvent('dragover', ['Files']);
    const drop = dragEvent('drop', ['Files']);
    div.dispatchEvent(over);
    div.dispatchEvent(drop);
    expect(over.defaultPrevented).toBe(true);
    expect(drop.defaultPrevented).toBe(true);
  });

  it('leaves a file dragged over an editable area to the browser and the editor', () => {
    uninstall = installFileDropGuard(window);
    const editor = document.body.appendChild(document.createElement('div'));
    editor.setAttribute('contenteditable', 'true');
    const line = editor.appendChild(document.createElement('div'));
    const over = dragEvent('dragover', ['Files']);
    line.dispatchEvent(over);
    expect(over.defaultPrevented).toBe(false);
  });

  it('ignores drags that carry no files', () => {
    uninstall = installFileDropGuard(window);
    const div = document.body.appendChild(document.createElement('div'));
    const drop = dragEvent('drop', ['text/plain']);
    div.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(false);
  });
});
