import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { requireEduShareToken } from '../edit-share-auth.ts';
import { bytesToText, fetchBytesWithTimeout, type FetchBytesResult } from '../fetch-timeout.ts';

/**
 * POST /api/meeting-doc-preview for the editor's "Create Google Doc" button
 * (src/components/MeetingDocButton). The browser sends a meeting doc's path
 * and its current text; the editor server forwards them to the platform's
 * POST /api/content/meeting-doc-preview with the shared validation key
 * (the key and URL the relay's validate_content tool uses), so the browser
 * never holds the key. The platform renders the text into a new Google Doc.
 *
 * Edit links to the Lens Edu folder only: the platform creates a document
 * for every request, and a meeting doc is Lens Edu content.
 *
 * Answers: 200 `{url, document_id}`; otherwise `{errors: [...]}`, with the
 * platform's own 422/429/503 passed on as they are (Retry-After included)
 * and anything else as 502 (or 504 when the platform does not answer).
 */

export interface MeetingDocConfig {
  platformUrl?: string;
  secret?: string;
  /** How long the platform may take; it renders for up to ~60 s. */
  timeoutMs?: number;
}

export function loadMeetingDocConfig(env: NodeJS.ProcessEnv = process.env): MeetingDocConfig {
  return {
    platformUrl: env.LENS_PLATFORM_URL?.trim() || undefined,
    secret: env.ADHOC_VALIDATION_SECRET?.trim() || undefined,
  };
}

const DEFAULT_TIMEOUT_MS = 90_000;
/** A meeting doc is a few pages; this is far above any real one. */
export const MAX_TEXT_CHARS = 1_000_000;
const MAX_ANSWER_BYTES = 1_000_000;
/** MAX_TEXT_CHARS in UTF-8 and JSON escapes, with room: a body above it is refused unread. */
const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** Statuses whose `errors` are the platform's words for the author. */
const PASSED_ON = new Set([422, 429, 503]);
const MEETINGS_PREFIX = 'meetings/';

export function createMeetingDocRoutes(config: MeetingDocConfig = loadMeetingDocConfig()): Hono {
  const app = new Hono();

  app.use('*', requireEduShareToken({ minRole: 'edit' }));
  app.use('*', bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: c => c.json({ errors: [`The file is too long to render (more than ${MAX_TEXT_CHARS} characters)`] }, 413),
  }));

  app.post('/', async c => {
    const body: unknown = await c.req.json().catch((error: unknown) => {
      // A streamed body over the cap surfaces here: bodyLimit answers 413.
      if (error instanceof Error && error.name === 'BodyLimitError') throw error;
      return undefined;
    });
    const fields = isRecord(body) ? body : {};
    const { path, text } = fields;
    if (typeof path !== 'string' || !isMeetingDocPath(path)) {
      return c.json({ errors: ['path must be a Markdown file under meetings/ in the Lens Edu folder, like meetings/X/Meeting 1.md'] }, 400);
    }
    if (typeof text !== 'string') {
      return c.json({ errors: ['text must be the file\'s text'] }, 400);
    }
    if (text.length > MAX_TEXT_CHARS) {
      return c.json({ errors: [`The file is too long to render (more than ${MAX_TEXT_CHARS} characters)`] }, 413);
    }
    if (!config.platformUrl || !config.secret) {
      return c.json(
        { errors: ['Google Doc previews are not configured on the editor server (LENS_PLATFORM_URL and ADHOC_VALIDATION_SECRET are required)'] },
        503,
      );
    }

    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const url = `${config.platformUrl.replace(/\/$/, '')}/api/content/meeting-doc-preview`;
    let answer: FetchBytesResult;
    try {
      answer = await fetchBytesWithTimeout(url, {
        method: 'POST',
        headers: { 'X-Validation-Key': config.secret, 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, text }),
        timeoutMs,
        maxBytes: MAX_ANSWER_BYTES,
      });
    } catch (error) {
      // fetch's own message is "fetch failed"; the reason is in its cause.
      const message = error instanceof Error ? error.message : String(error);
      const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : '';
      console.warn(`Meeting doc preview: the platform did not answer (${message}${cause})`);
      if (message.startsWith('Request timed out')) {
        return c.json({ errors: [`The platform did not answer within ${Math.round(timeoutMs / 1000)} s. Try again in a minute.`] }, 504);
      }
      return c.json({ errors: ['Could not reach the platform. Try again later.'] }, 502);
    }

    const answerText = bytesToText(answer.bytes);
    const parsed = parseJson(answerText);
    if (answer.status === 200) {
      const docUrl = isRecord(parsed) ? parsed.url : undefined;
      const documentId = isRecord(parsed) ? parsed.document_id : undefined;
      if (typeof docUrl !== 'string' || !isHttpsUrl(docUrl)) {
        console.warn(`Meeting doc preview: the platform answered 200 without a usable url: ${answerText.slice(0, 200)}`);
        return c.json({ errors: ['The platform answered without a link to the document'] }, 502);
      }
      return c.json({ url: docUrl, document_id: typeof documentId === 'string' ? documentId : '' });
    }

    if (PASSED_ON.has(answer.status)) {
      const errors = errorsOf(parsed);
      if (answer.status !== 422) {
        console.warn(`Meeting doc preview: the platform answered ${answer.status}: ${answerText.slice(0, 200)}`);
      }
      const retryAfter = answer.headers.get('Retry-After');
      if (retryAfter) c.header('Retry-After', retryAfter);
      const fallback = answer.status === 422
        ? 'The platform could not render this file'
        : answer.status === 429
          ? 'Too many Google Docs created just now. Try again in a minute.'
          : 'The platform cannot create Google Docs right now. Try again later.';
      return c.json({ errors: errors.length ? errors : [fallback] }, answer.status as 422 | 429 | 503);
    }

    console.warn(`Meeting doc preview: the platform answered ${answer.status}: ${answerText.slice(0, 200)}`);
    const message = answer.status === 404
      ? 'The platform does not offer Google Doc previews yet'
      : `The platform answered ${answer.status}`;
    return c.json({ errors: [message] }, 502);
  });

  app.all('*', c => c.json({ errors: ['Meeting doc preview route not found'] }, 404));
  return app;
}

/**
 * `meetings/<...>.md` inside the Lens Edu folder: relative, no `.`/`..` or
 * empty parts, and a file name besides `.md`. The same rule as the button's
 * (src/lib/meeting-doc-api.ts) and the relay's `meeting_doc_preview`.
 */
export function isMeetingDocPath(path: string): boolean {
  return path.startsWith(MEETINGS_PREFIX)
    && path.endsWith('.md')
    && path.length > MEETINGS_PREFIX.length + '.md'.length
    && path.length <= 1024
    && !path.includes('\\')
    && !path.includes('\0')
    && path.split('/').every(part => part !== '' && part !== '.' && part !== '..' && part !== '.md');
}

/** The platform's messages: `{"errors": [...]}`, or FastAPI's `{"detail": "..."}`. */
function errorsOf(body: unknown): string[] {
  if (!isRecord(body)) return [];
  if (Array.isArray(body.errors)) {
    return body.errors.filter((e): e is string => typeof e === 'string' && e.trim() !== '').slice(0, 50);
  }
  return typeof body.detail === 'string' && body.detail.trim() !== '' ? [body.detail] : [];
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
