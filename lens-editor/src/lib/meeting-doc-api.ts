import { relayHeaders } from './relay-api';
import { editorPathToPromotionPath } from './promotion-paths';

/**
 * Client of the editor server's POST /api/meeting-doc-preview, which forwards
 * to the platform's POST /api/content/meeting-doc-preview
 * (server/meeting-doc/routes.ts): the platform renders a meeting doc's text
 * into a new Google Doc.
 */

/**
 * The path the platform knows a meeting doc by (`meetings/.../X.md`, inside
 * the Lens Edu folder), or null when the editor path is not a meeting doc.
 * The same rule as the server's `isMeetingDocPath`.
 */
export function meetingDocPath(editorPath: string | null | undefined): string | null {
  const path = editorPathToPromotionPath(editorPath);
  if (!path || !path.startsWith('meetings/') || !path.endsWith('.md')) return null;
  const parts = path.split('/');
  if (parts.some(part => part === '' || part === '.' || part === '..')) return null;
  return parts.length >= 2 && parts[parts.length - 1] !== '.md' ? path : null;
}

export type MeetingDocResult =
  | { kind: 'ok'; url: string; documentId: string }
  | { kind: 'error'; messages: string[] };

/** Never throws: whatever goes wrong is an error result with messages to show. */
export async function createMeetingDocPreview(path: string, text: string, signal?: AbortSignal): Promise<MeetingDocResult> {
  let response: Response;
  try {
    response = await fetch('/api/meeting-doc-preview', {
      method: 'POST',
      headers: relayHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ path, text }),
      signal,
    });
  } catch (error) {
    return { kind: 'error', messages: [`Could not reach the editor server: ${error instanceof Error ? error.message : String(error)}`] };
  }
  const body: unknown = await response.json().catch(() => undefined);
  const fields = typeof body === 'object' && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : {};
  if (response.ok) {
    if (typeof fields.url === 'string' && fields.url.startsWith('https://')) {
      return { kind: 'ok', url: fields.url, documentId: typeof fields.document_id === 'string' ? fields.document_id : '' };
    }
    return { kind: 'error', messages: ['The editor server answered without a link to the document'] };
  }
  const messages = Array.isArray(fields.errors)
    ? fields.errors.filter((e): e is string => typeof e === 'string')
    : typeof fields.error === 'string' ? [fields.error] : [];
  return { kind: 'error', messages: messages.length ? messages : [`The editor server answered ${response.status}`] };
}
