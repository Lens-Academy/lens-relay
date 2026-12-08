import { afterEach, describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { Request as UndiciRequest } from 'undici';
import { createMeetingDocRoutes, isMeetingDocPath, loadMeetingDocConfig, MAX_TEXT_CHARS, type MeetingDocConfig } from './routes';
import { signShareToken, type ShareTokenPayload } from '../share-token';

const EDU_FOLDER = 'ea4015da-24af-4d9d-ac49-8c902cb17121';
const ALL_FOLDERS = '00000000-0000-0000-0000-000000000000';
const OTHER_FOLDER = 'fbd5eb54-73cc-41b0-ac28-2b93d3b4244e';
const PATH = 'meetings/Context Accelerator/Meeting 1.md';
const TEXT = '---\ntitle: Meeting 1\n---\n# Agenda\n{++new++}\n';
const DOC = { url: 'https://docs.google.com/document/d/abc/edit', document_id: 'abc' };

function token(overrides: Partial<ShareTokenPayload> = {}): string {
  return signShareToken({
    purpose: 'share',
    role: 'edit',
    folder: EDU_FOLDER,
    expiry: Math.floor(Date.now() / 1000) + 3600,
    ...overrides,
  });
}

/** The route, with `platform` as the global fetch it reaches the platform through. */
function mount(
  config: Partial<MeetingDocConfig> = {},
  platform = vi.fn<typeof fetch>(async () => Response.json(DOC)),
) {
  vi.stubGlobal('fetch', platform);
  const app = new Hono();
  app.route('/api/meeting-doc-preview', createMeetingDocRoutes({
    platformUrl: 'https://platform.test/',
    secret: 'sek',
    ...config,
  }));
  return { app, platform };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function post(app: Hono, body: unknown, headers: Record<string, string> = { 'X-Share-Token': token() }) {
  return app.request('/api/meeting-doc-preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

describe('meeting doc preview route', () => {
  it('reads the platform URL and key from the env the other platform calls use', () => {
    expect(loadMeetingDocConfig({ LENS_PLATFORM_URL: ' https://staging.lensacademy.org ', ADHOC_VALIDATION_SECRET: 'k' }))
      .toEqual({ platformUrl: 'https://staging.lensacademy.org', secret: 'k' });
    expect(loadMeetingDocConfig({})).toEqual({ platformUrl: undefined, secret: undefined });
  });

  it('forwards the path and text with the validation key and returns the document link', async () => {
    const { app, platform } = mount();

    const resp = await post(app, { path: PATH, text: TEXT });

    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual(DOC);
    expect(platform).toHaveBeenCalledTimes(1);
    const [url, init] = platform.mock.calls[0];
    expect(url).toBe('https://platform.test/api/content/meeting-doc-preview');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({ 'X-Validation-Key': 'sek', 'Content-Type': 'application/json' });
    expect(JSON.parse(String(init?.body))).toEqual({ path: PATH, text: TEXT });
  });

  it('lets edit and admin links to Lens Edu (or all folders) in, and nobody else', async () => {
    const { app, platform } = mount();
    for (const role of ['edit', 'admin'] as const) {
      expect((await post(app, { path: PATH, text: TEXT }, { 'X-Share-Token': token({ role }) })).status, role).toBe(200);
    }
    expect((await post(app, { path: PATH, text: TEXT }, { Authorization: `Bearer ${token({ folder: ALL_FOLDERS })}` })).status).toBe(200);
    platform.mockClear();

    for (const role of ['view', 'suggest'] as const) {
      expect((await post(app, { path: PATH, text: TEXT }, { 'X-Share-Token': token({ role }) })).status, role).toBe(403);
    }
    expect((await post(app, { path: PATH, text: TEXT }, { 'X-Share-Token': token({ folder: OTHER_FOLDER }) })).status).toBe(403);
    expect((await post(app, { path: PATH, text: TEXT }, { 'X-Share-Token': token({ purpose: 'add-video' }) })).status).toBe(403);
    expect((await post(app, { path: PATH, text: TEXT }, {})).status).toBe(401);
    expect((await post(app, { path: PATH, text: TEXT }, { 'X-Share-Token': 'forged' })).status).toBe(401);
    expect(platform).not.toHaveBeenCalled();
  });

  it('refuses anything but a meeting doc path and a text, without asking the platform', async () => {
    const { app, platform } = mount();
    for (const path of ['Lenses/X.md', 'meetings/X.html', 'meetings/../Lenses/X.md', '/meetings/X.md', 'meetings//X.md', 'meetings/.md', 42]) {
      const resp = await post(app, { path, text: TEXT });
      expect(resp.status, String(path)).toBe(400);
      expect((await resp.json()).errors[0]).toMatch(/meetings\//);
    }
    expect((await post(app, { path: PATH })).status).toBe(400);
    expect((await post(app, 'not an object')).status).toBe(400);
    expect((await post(app, { path: PATH, text: 'x'.repeat(MAX_TEXT_CHARS + 1) })).status).toBe(413);
    expect(platform).not.toHaveBeenCalled();
  });

  it('says so when the server has no platform URL or key', async () => {
    const { app, platform } = mount({ secret: undefined });
    const resp = await post(app, { path: PATH, text: TEXT });
    expect(resp.status).toBe(503);
    expect((await resp.json()).errors[0]).toMatch(/not configured/);
    expect(platform).not.toHaveBeenCalled();
  });

  it.each([422, 429, 503])('passes the platform\'s %i and its messages on', async status => {
    const { app } = mount({}, vi.fn<typeof fetch>(async () => Response.json(
      { errors: ['Line 3: unknown section', 'Missing title'] },
      { status, headers: status === 422 ? {} : { 'Retry-After': '30' } },
    )));
    const resp = await post(app, { path: PATH, text: TEXT });
    expect(resp.status).toBe(status);
    expect(await resp.json()).toEqual({ errors: ['Line 3: unknown section', 'Missing title'] });
    expect(resp.headers.get('Retry-After')).toBe(status === 422 ? null : '30');
  });

  it('gives a message of its own when the platform\'s 4xx/503 has none', async () => {
    const { app } = mount({}, vi.fn<typeof fetch>(async () => new Response('Service Unavailable', { status: 503 })));
    const resp = await post(app, { path: PATH, text: TEXT });
    expect(resp.status).toBe(503);
    expect((await resp.json()).errors).toEqual(['The platform cannot create Google Docs right now. Try again later.']);

    const detail = mount({}, vi.fn<typeof fetch>(async () => Response.json({ detail: 'Rate limited' }, { status: 429 })));
    expect((await (await post(detail.app, { path: PATH, text: TEXT })).json()).errors).toEqual(['Rate limited']);
  });

  it('answers 502 for any other platform answer, and for a 200 without an https link', async () => {
    const missing = mount({}, vi.fn<typeof fetch>(async () => Response.json({ detail: 'Not Found' }, { status: 404 })));
    let resp = await post(missing.app, { path: PATH, text: TEXT });
    expect(resp.status).toBe(502);
    expect((await resp.json()).errors).toEqual(['The platform does not offer Google Doc previews yet']);

    const wrongKey = mount({}, vi.fn<typeof fetch>(async () => Response.json({ detail: 'bad key' }, { status: 401 })));
    resp = await post(wrongKey.app, { path: PATH, text: TEXT });
    expect(resp.status).toBe(502);
    expect((await resp.json()).errors).toEqual(['The platform answered 401']);

    for (const body of [{ document_id: 'abc' }, { url: 'javascript:alert(1)' }, { url: 'http://docs.google.com/x' }]) {
      const bad = mount({}, vi.fn<typeof fetch>(async () => Response.json(body)));
      resp = await post(bad.app, { path: PATH, text: TEXT });
      expect(resp.status, JSON.stringify(body)).toBe(502);
    }
  });

  it('answers 504 when the platform does not answer in time', async () => {
    const hang = vi.fn<typeof fetch>((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    }));
    const { app } = mount({ timeoutMs: 20 }, hang);
    const resp = await post(app, { path: PATH, text: TEXT });
    expect(resp.status).toBe(504);
    expect((await resp.json()).errors[0]).toMatch(/did not answer/);
  });
});

describe('meeting doc preview route, failures before an answer', () => {
  it('answers 502 at once when the platform cannot be reached', async () => {
    const refused = vi.fn<typeof fetch>(async () => { throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') }); });
    const { app } = mount({}, refused);
    const resp = await post(app, { path: PATH, text: TEXT });
    expect(resp.status).toBe(502);
    expect((await resp.json()).errors).toEqual(['Could not reach the platform. Try again later.']);
  });

  it('refuses a body above the cap unread', async () => {
    const { app, platform } = mount();
    const body = JSON.stringify({ path: PATH, text: 'x'.repeat(9 * 1024 * 1024) });
    // undici's Request is what @hono/node-server hands the app in production;
    // vitest's global Request drops Content-Length (as in attachments/routes.test.ts).
    const request = new UndiciRequest('http://editor.test/api/meeting-doc-preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(body.length), 'X-Share-Token': token() },
      body,
    }) as unknown as Request;
    const resp = await app.fetch(request);
    expect(resp.status).toBe(413);
    // bodyLimit's answer, not the handler's text-length check after reading it all.
    expect((await resp.json()).errors[0]).toMatch(/request is too large/);
    expect(platform).not.toHaveBeenCalled();
  });
});

describe('isMeetingDocPath', () => {
  it('takes Markdown files under meetings/ only', () => {
    expect(isMeetingDocPath(PATH)).toBe(true);
    expect(isMeetingDocPath('meetings/Meeting 1.md')).toBe(true);
    expect(isMeetingDocPath('meetings/Meeting 1.MD')).toBe(false);
    expect(isMeetingDocPath('Meetings/Meeting 1.md')).toBe(false);
    expect(isMeetingDocPath('meetings/')).toBe(false);
    expect(isMeetingDocPath('meetings/A/.md')).toBe(false);
  });
});
