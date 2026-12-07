import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMeetingDocPreview, meetingDocPath } from './meeting-doc-api';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('meetingDocPath', () => {
  it('gives the Lens Edu path of Markdown files under meetings/', () => {
    expect(meetingDocPath('/Lens Edu/meetings/Context Accelerator/Meeting 1.md')).toBe('meetings/Context Accelerator/Meeting 1.md');
    expect(meetingDocPath('Lens Edu/meetings/Meeting 1.md')).toBe('meetings/Meeting 1.md');
  });

  it('is null for everything else', () => {
    for (const path of [
      undefined,
      null,
      '',
      '/Lens Edu/Lenses/X.md',
      '/Lens Edu/meetings/X.html',
      '/Lens Edu/meetings/X.MD',
      '/Lens Edu/Meetings/X.md',
      '/Lens/meetings/X.md',
      '/Lens Edu/meetings/.md',
      '/Lens Edu/meetings/A/.md',
      '/Lens Edu/meetings',
      '/Lens Edu/notes/meetings/X.md',
    ]) {
      expect(meetingDocPath(path), String(path)).toBeNull();
    }
  });
});

describe('createMeetingDocPreview', () => {
  it('returns the document link', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ url: 'https://docs.google.com/document/d/abc/edit', document_id: 'abc' })));
    expect(await createMeetingDocPreview('meetings/X.md', 't')).toEqual({
      kind: 'ok', url: 'https://docs.google.com/document/d/abc/edit', documentId: 'abc',
    });
  });

  it('returns the server\'s messages, or the status when it has none', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ errors: ['a', 'b'] }, { status: 429 })));
    expect(await createMeetingDocPreview('meetings/X.md', 't')).toEqual({ kind: 'error', messages: ['a', 'b'] });

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Edit access required' }, { status: 403 })));
    expect(await createMeetingDocPreview('meetings/X.md', 't')).toEqual({ kind: 'error', messages: ['Edit access required'] });

    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>', { status: 502 })));
    expect(await createMeetingDocPreview('meetings/X.md', 't')).toEqual({ kind: 'error', messages: ['The editor server answered 502'] });
  });

  it('refuses a 200 without an https link (an old server answers the SPA shell)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<!doctype html>', { status: 200 })));
    expect((await createMeetingDocPreview('meetings/X.md', 't')).kind).toBe('error');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ url: 'javascript:alert(1)' })));
    expect((await createMeetingDocPreview('meetings/X.md', 't')).kind).toBe('error');
  });
});
