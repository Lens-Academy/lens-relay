/**
 * A file dropped where nothing takes it must not open in the tab and replace
 * the editor. Bubble phase on the window, so the editor and the file tree see
 * every drop first; only a drop nobody handled is cancelled.
 */
function carriesFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

function overEditable(event: DragEvent): boolean {
  const target = event.target;
  return target instanceof Element && !!target.closest('[contenteditable="true"], input, textarea');
}

export function installFileDropGuard(win: Window = window): () => void {
  const onDragOver = (event: DragEvent) => {
    // Editable areas take drops natively (CodeMirror relies on that).
    if (event.defaultPrevented || !carriesFiles(event) || overEditable(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
  };
  const onDrop = (event: DragEvent) => {
    if (!event.defaultPrevented && carriesFiles(event)) event.preventDefault();
  };
  win.addEventListener('dragover', onDragOver);
  win.addEventListener('drop', onDrop);
  return () => {
    win.removeEventListener('dragover', onDragOver);
    win.removeEventListener('drop', onDrop);
  };
}
