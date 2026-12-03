import { EditorView } from '@codemirror/view';
import { Prec, type Extension } from '@codemirror/state';
import type * as Y from 'yjs';
import { importAttachment, uploadAttachment } from '../../../lib/uploadAttachment';
import { DEFAULT_PUBLIC_URLS, parsePublicUrlMap } from '../../../../shared/attachment-public-url';

export interface ImagePasteOptions {
  getFolderDoc: () => Y.Doc | null;
  getCurrentFilePath: () => string | null;
}

const IMAGE_NAME = /\.(png|jpe?g|gif|webp|svg|bmp|tiff?|avif|heic)$/i;

/** An image by MIME type, or by name when the browser gave no type. */
export function isImageFile(file: File): boolean {
  return file.type.startsWith('image/') || (!file.type && IMAGE_NAME.test(file.name));
}

export function imagePasteExtension(options: ImagePasteOptions): Extension {
  return Prec.high(EditorView.domEventHandlers({
    paste(event, view) {
      const files = Array.from(event.clipboardData?.items ?? [])
        .filter(item => item.kind === 'file')
        .map(item => item.getAsFile())
        .filter((f): f is File => f !== null && isImageFile(f));

      if (files.length === 0) return false;

      event.preventDefault();
      files.forEach(file => scheduleUpload(view, file, options));
      return true;
    },

    dragover(event) {
      // While dragging, a file's name is hidden and its type may be empty.
      const mayBeImage = Array.from(event.dataTransfer?.items ?? [])
        .some(item => item.kind === 'file' && (item.type === '' || item.type.startsWith('image/')));
      if (mayBeImage) event.preventDefault();
      return false;
    },

    drop(event, view) {
      const files = Array.from(event.dataTransfer?.files ?? []).filter(isImageFile);

      if (files.length === 0) return false;

      event.preventDefault();
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.doc.length;
      files.forEach(file => scheduleUpload(view, file, options, pos));
      return true;
    },
  }));
}

/** The markdown to embed a hosted image: a plain image link when the folder
 *  is published (the course site renders only those), else an Obsidian embed. */
export function imageMarkdown(path: string, publicUrl: string | null): string {
  if (publicUrl) return `![](${publicUrl})`;
  return `![[${path.startsWith('/') ? path.slice(1) : path}]]`;
}

async function upload(file: File, folderName: string, currentFilePath: string, getFolderDoc: () => Y.Doc | null): Promise<string> {
  if (parsePublicUrlMap(DEFAULT_PUBLIC_URLS).has(folderName)) {
    const { path, publicUrl } = await importAttachment({ folderName, currentFilePath, file });
    return imageMarkdown(path, publicUrl);
  }
  const folderDoc = getFolderDoc();
  if (!folderDoc) throw new Error('The folder is not loaded yet; try again in a moment');
  const { path } = await uploadAttachment({ folderDoc, currentFilePath, file });
  return imageMarkdown(path, null);
}

function scheduleUpload(
  view: EditorView,
  file: File,
  { getFolderDoc, getCurrentFilePath }: ImagePasteOptions,
  insertPos?: number,
): void {
  const currentFilePath = getCurrentFilePath();
  const folderName = currentFilePath?.split('/').filter(Boolean)[0];
  const shortId = Math.random().toString(36).slice(2, 8);
  const placeholder = `![[uploading-${shortId}...]]`;
  const pos = insertPos ?? view.state.selection.main.from;

  view.dispatch({
    changes: { from: pos, insert: placeholder + '\n' },
    selection: { anchor: pos + placeholder.length + 1 },
  });

  const done = currentFilePath && folderName
    ? upload(file, folderName, currentFilePath, getFolderDoc)
    : Promise.reject(new Error('The file is still loading; try again in a moment'));

  done
    .then((markdown) => replacePlaceholder(view, placeholder, markdown))
    .catch((err: Error) => {
      console.error('[imagePaste] upload failed', err);
      replacePlaceholder(view, placeholder, `<!-- upload failed: ${err.message} -->`);
    });
}

function replacePlaceholder(view: EditorView, placeholder: string, replacement: string): void {
  const content = view.state.doc.toString();
  const idx = content.indexOf(placeholder);
  if (idx === -1) return;
  view.dispatch({
    changes: { from: idx, to: idx + placeholder.length, insert: replacement },
  });
}
