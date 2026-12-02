import * as Y from 'yjs';
import { RELAY_ID } from '../App';
import type { FileMetadata } from '../hooks/useFolderMetadata';
import { generateUUID, createDocumentOnServer, relayHeaders } from './relay-api';
import { sanitizeSvg } from '../../shared/sanitize-svg';
import limits from '../../shared/attachment-limits.json';

const LENS_EDITOR_ORIGIN = 'lens-editor';

/**
 * Folder path where pasted/dropped attachments are stored.
 *
 * Hardcoded to `/attachments` for now. The Obsidian Relay plugin honors each
 * vault's "Files & Links → Default location for new attachments" setting, but
 * that lives in `obsidian-settings.json` (outside the Y.Doc) and isn't reachable
 * from the web client. All Lens Academy vaults use `attachments/`, so this is
 * safe today; revisit if a user configures a different attachment location.
 */
export const ATTACHMENTS_FOLDER_PATH = '/attachments';

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/avif': 'avif',
  'image/heic': 'heic',
};

export async function sha256Hex(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(hashBuffer))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Strip folder prefix and extension from a doc path to get a bare name. */
export function sanitizeDocName(filePath: string): string {
  const basename = filePath.split('/').filter(Boolean).pop() ?? filePath;
  const withoutExt = basename.replace(/\.[^.]+$/, '');
  return withoutExt.replace(/\//g, '-');
}

/**
 * Pick the attachment filename.
 * - Named file (drop): `{docName}-{originalName}`
 * - Unnamed (clipboard paste): `{docName}-{timestamp}.{ext}`
 */
export function pickFilename(
  file: File,
  docName: string,
  timestamp: number,
): string {
  if (file.name && file.name !== 'image.png' && file.name !== 'blob') {
    const safeName = file.name.replace(/[\\/:*?"<>|]/g, '-');
    return `${docName}-${safeName}`;
  }
  const ext = MIME_TO_EXT[file.type] ?? 'png';
  return `${docName}-${timestamp}.${ext}`;
}

/** Kebab-case stem for a hosted image, from the doc it was dropped into. */
export function stemFromDocPath(filePath: string): string {
  return sanitizeDocName(filePath)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '') || 'image';
}

/**
 * Host an image through the server's `/api/attachments/import` (the route
 * behind the relay MCP import_attachment): it sniffs the bytes, dedups, names
 * the file `/attachments/<stem>-<hash>.<ext>` and returns the public URL the
 * course site loads, or null when the folder is not published.
 */
export async function importAttachment({
  folderName,
  currentFilePath,
  file,
}: { folderName: string; currentFilePath: string; file: File }): Promise<{ path: string; publicUrl: string | null }> {
  if (file.size > limits.max_bytes) {
    throw new Error(`The image is over ${limits.max_bytes / (1024 * 1024)} MiB; downscale it`);
  }
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the file'));
    reader.readAsDataURL(file);
  });
  const res = await fetch('/api/attachments/import', {
    method: 'POST',
    headers: relayHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      folder: folderName,
      content_base64: dataUrl.slice(dataUrl.indexOf(',') + 1),
      stem: stemFromDocPath(currentFilePath),
      ...(file.type ? { mimetype: file.type } : {}),
    }),
  });
  const body = await res.json().catch(() => ({})) as { path?: string; public_url?: string | null; error?: string };
  if (!res.ok || !body.path) {
    throw new Error(body.error ?? `Image upload failed: ${res.status}`);
  }
  return { path: body.path, publicUrl: body.public_url ?? null };
}

export interface UploadAttachmentOptions {
  folderDoc: Y.Doc;
  currentFilePath: string;
  file: File;
  timestamp?: number;
}

export interface UploadAttachmentResult {
  /** Full folder-relative path, e.g. `/attachments/MyDoc-1234567890.png` */
  path: string;
}

/**
 * Upload an image blob as an attachment and register it in the folder doc's
 * filemeta_v0 / docs Y.Maps so Obsidian and the relay server both recognize it.
 *
 * Returns the path to embed, e.g. `attachments/MyDoc-1234567890.png`.
 */
export async function uploadAttachment({
  folderDoc,
  currentFilePath,
  file,
  timestamp = Date.now(),
}: UploadAttachmentOptions): Promise<UploadAttachmentResult> {
  if (file.type === 'image/svg+xml' || /\.svg$/i.test(file.name)) {
    const clean = sanitizeSvg(await file.text(), window);
    if (!clean) throw new Error('The SVG has no <svg> element left after sanitizing');
    file = new File([clean], file.name, { type: 'image/svg+xml' });
  }
  const docName = sanitizeDocName(currentFilePath);
  const filename = pickFilename(file, docName, timestamp);
  const attachmentPath = `${ATTACHMENTS_FOLDER_PATH}/${filename}`;

  const hash = await sha256Hex(file);
  const id = generateUUID();
  const compoundDocId = `${RELAY_ID}-${id}`;

  await createDocumentOnServer(compoundDocId);

  // Get a pre-signed upload URL for the blob (scoped to the attachment doc, not the folder doc)
  const urlParams = new URLSearchParams({
    hash,
    content_type: file.type,
    content_length: String(file.size),
  });
  const uploadUrlPath = `/api/relay/f/${compoundDocId}/upload-url?${urlParams}`;
  const uploadUrlRes = await fetch(uploadUrlPath, { method: 'POST', headers: relayHeaders() });
  if (!uploadUrlRes.ok) {
    const body = await uploadUrlRes.text().catch(() => '(could not read body)');
    console.error('[uploadAttachment] upload-url failed', {
      status: uploadUrlRes.status,
      url: uploadUrlPath,
      body,
    });
    throw new Error(
      `Failed to get upload URL: ${uploadUrlRes.status} — ${body || uploadUrlRes.statusText}`,
    );
  }
  const { uploadUrl } = await uploadUrlRes.json() as { uploadUrl: string };

  // Route the upload through the server-side proxy to avoid CORS.
  // - Absolute R2 URLs: POST to /api/blob-upload?url=... (server PUTs to R2)
  // - Relative URLs (local filesystem dev): PUT via /api/relay proxy with auth token
  let putRes: Response;
  if (uploadUrl.startsWith('http')) {
    putRes = await fetch(`/api/blob-upload?url=${encodeURIComponent(uploadUrl)}`, {
      method: 'POST',
      headers: { 'Content-Type': file.type },
      body: file,
    });
  } else {
    putRes = await fetch(`/api/relay${uploadUrl}`, {
      method: 'PUT',
      headers: { 'Content-Type': file.type, ...relayHeaders() },
      body: file,
    });
  }
  if (!putRes.ok) {
    const body = await putRes.text().catch(() => '(could not read body)');
    console.error('[uploadAttachment] blob PUT failed', { status: putRes.status, body });
    throw new Error(`Blob upload failed: ${putRes.status} — ${body || putRes.statusText}`);
  }

  // Register the attachment in the folder doc's filemeta_v0 Y.Map.
  // Images must NOT be written to the legacy `docs` map — Obsidian's SyncStore
  // treats that map as authoritative for markdown documents, so an image entry
  // there can be misread as a phantom markdown doc.
  const filemeta = folderDoc.getMap<FileMetadata>('filemeta_v0');

  const meta: FileMetadata = {
    id,
    type: 'image',
    mimetype: file.type,
    hash,
    synctime: Date.now(),
    version: 0,
  };

  folderDoc.transact(() => {
    // Ensure the attachments folder entry exists. Obsidian creates this entry
    // when the folder first appears; without it, the first paste from
    // lens-editor produces a state Obsidian normalizes against, causing churn.
    if (!filemeta.has(ATTACHMENTS_FOLDER_PATH)) {
      filemeta.set(ATTACHMENTS_FOLDER_PATH, {
        id: generateUUID(),
        type: 'folder',
        version: 0,
      });
    }
    filemeta.set(attachmentPath, meta);
  }, LENS_EDITOR_ORIGIN);

  return { path: attachmentPath };
}
