import { describe, it, expect, vi, beforeEach } from 'vitest';
import { importVideo } from './pipeline';
import type { VideoPayload } from './types';
import * as fs from 'node:fs/promises';
import * as claude from './claude';
import * as relayDocs from './relay-docs';

vi.mock('node:fs/promises', () => ({
  mkdir: vi.fn(),
  writeFile: vi.fn(),
  readFile: vi.fn(),
  rm: vi.fn(),
}));
vi.mock('./claude');
vi.mock('./relay-docs');

const mockFs = vi.mocked(fs);
const mockClaude = vi.mocked(claude);
const mockRelayDocs = vi.mocked(relayDocs);

const makePayload = (): VideoPayload => ({
  video_id: 'abc123',
  title: 'Test Video',
  channel: 'TestChannel',
  url: 'https://www.youtube.com/watch?v=abc123',
  transcript_type: 'word_level',
  transcript_raw: {
    events: [
      {
        tStartMs: 0,
        dDurationMs: 1000,
        segs: [{ utf8: 'hello' }, { utf8: ' world', tOffsetMs: 500 }],
      },
    ],
  },
});

const runImport = () =>
  importVideo('test-job', makePayload(), new Date().toISOString(), {
    createLens: false,
  });

describe('importVideo', () => {
  // What the cleanup wrote, in order.
  let cleanupWrites: string[] = [];
  beforeEach(() => {
    vi.resetAllMocks();
    mockFs.mkdir.mockResolvedValue(undefined);
    mockFs.writeFile.mockResolvedValue(undefined);
    mockFs.readFile.mockResolvedValue('Hello world.');
    mockFs.rm.mockResolvedValue(undefined);
    mockClaude.runClaude.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
    mockRelayDocs.createRelayDoc.mockResolvedValue(undefined);
    mockRelayDocs.updateRelayDoc.mockResolvedValue(undefined);
    // Model the real round-trip: what we publish is what reads back, so the
    // cleanup's "was this edited?" guard sees an untouched document.
    let published = '';
    mockRelayDocs.upsertRelayDocReturningId.mockImplementation(
      async (_path: string, content: string) => {
        published = content;
        return 'doc-1';
      }
    );
    mockRelayDocs.readRelayDocText.mockImplementation(async () => published);
    // The cleanup's in-place edit, made to the document as it reads back.
    cleanupWrites = [];
    mockRelayDocs.editRelayDocTextById.mockImplementation(
      async (docId: string, change: (text: string) => string) => {
        const before = await mockRelayDocs.readRelayDocText(docId);
        const after = change(before);
        if (after !== before) cleanupWrites.push(after);
        return after !== before;
      }
    );
    mockRelayDocs.relayTranscriptFolder.mockReturnValue(
      'Lens Edu/video_transcripts'
    );
    mockRelayDocs.editorOpenUrl.mockImplementation(
      (p: string) => `https://editor.lensacademy.org/open/${encodeURI(p)}`
    );
  });

  it('creates work directory and writes the plain-text transcript', async () => {
    await runImport();

    expect(mockFs.mkdir).toHaveBeenCalledWith(
      expect.stringContaining('test-job'),
      { recursive: true }
    );
    expect(mockFs.writeFile).toHaveBeenCalledWith(
      expect.stringContaining('raw.txt'),
      expect.any(String)
    );
  });

  // The reader gets a usable transcript immediately; the cleanup pass edits it
  // afterwards. Publishing must not wait behind the LLM.
  it('publishes the real transcript before running cleanup', async () => {
    const callOrder: string[] = [];
    mockRelayDocs.createRelayDoc.mockImplementation(async (p: string) => {
      callOrder.push(`create:${p.endsWith('.json') ? 'timestamps' : 'md'}`);
    });
    mockRelayDocs.upsertRelayDocReturningId.mockImplementation(async () => {
      callOrder.push('create:md');
      return 'doc-1';
    });
    mockClaude.runClaude.mockImplementation(async () => {
      callOrder.push('claude');
      return { exitCode: 0, stdout: '', stderr: '' };
    });

    await runImport();

    expect(mockRelayDocs.upsertRelayDocReturningId).toHaveBeenCalledWith(
      expect.stringContaining('Lens Edu/video_transcripts/'),
      expect.stringContaining('hello world'),
      undefined
    );
    // The document lands before Claude is ever invoked. The sidecar cannot:
    // it has to describe whichever wording the document ends up with, and the
    // relay only lets it be written once.
    expect(callOrder.indexOf('create:md')).toBeLessThan(
      callOrder.indexOf('claude')
    );
    expect(callOrder.indexOf('create:timestamps')).toBeGreaterThan(
      callOrder.indexOf('claude')
    );
  });

  // The relay stores .json paths as blobs, and blobs cannot be replaced -- a
  // second upsert answers 409. Writing the sidecar twice therefore left the
  // document cleaned and its timings describing the pre-cleanup wording.
  const timestampWrites = () =>
    mockRelayDocs.createRelayDoc.mock.calls.filter(([p]) =>
      String(p).endsWith('.timestamps.json')
    );

  it('writes the timestamps sidecar exactly once', async () => {
    await runImport();

    expect(timestampWrites()).toHaveLength(1);
    expect(
      mockRelayDocs.updateRelayDoc.mock.calls.filter(([p]) =>
        String(p).endsWith('.timestamps.json')
      )
    ).toHaveLength(0);
  });

  // The whole point of aligning: the sidecar must describe the words the
  // document actually contains.
  it('writes the aligned words when the cleanup is applied', async () => {
    await runImport();

    const [, json] = timestampWrites()[0];
    expect(JSON.parse(String(json))).toEqual([
      { text: 'Hello', start: expect.any(String) },
      { text: 'world.', start: expect.any(String) },
    ]);
  });

  it('writes the original words when the cleanup is rejected', async () => {
    // Half the transcript missing: truncation, not a cleanup.
    mockFs.readFile.mockResolvedValue('Hello');

    await runImport();

    expect(cleanupWrites).toHaveLength(0);
    const [, json] = timestampWrites()[0];
    expect(JSON.parse(String(json)).map((w: { text: string }) => w.text)).toEqual(
      ['hello', 'world']
    );
  });

  it('writes the original words when the cleanup fails outright', async () => {
    mockClaude.runClaude.mockRejectedValue(new Error('claude exploded'));

    await runImport();

    const [, json] = timestampWrites()[0];
    expect(JSON.parse(String(json)).map((w: { text: string }) => w.text)).toEqual(
      ['hello', 'world']
    );
  });

  // Human-written captions already have punctuation and casing, so the cleanup
  // pass costs latency and money to change essentially nothing.
  it('skips the cleanup pass entirely for human-written captions', async () => {
    await importVideo(
      'test-job',
      { ...makePayload(), transcript_type: 'sentence_level' },
      new Date().toISOString(),
      { createLens: false }
    );

    expect(mockClaude.runClaude).not.toHaveBeenCalled();
    expect(mockRelayDocs.upsertRelayDocReturningId).toHaveBeenCalledWith(
      expect.stringContaining('.md'),
      expect.stringContaining('hello world'),
      undefined
    );
  });

  it('invokes claude on the work directory', async () => {
    await runImport();

    expect(mockClaude.runClaude).toHaveBeenCalledWith(
      expect.stringContaining('test-job'),
      expect.any(Number),
      undefined
    );
  });

  it('updates relay doc with final content after processing', async () => {
    await runImport();

    expect(cleanupWrites).toHaveLength(1);
  });

  it('cleans up work directory after processing', async () => {
    await runImport();

    expect(mockFs.rm).toHaveBeenCalledWith(
      expect.stringContaining('test-job'),
      { recursive: true }
    );
  });

  // A failed cleanup is not a failed import: the published transcript is
  // already faithful, so the job succeeds and the doc is left untouched.
  it('keeps the published transcript when cleanup fails', async () => {
    mockClaude.runClaude.mockResolvedValue({ exitCode: 1, stdout: '', stderr: 'failed' });

    await expect(runImport()).resolves.toEqual({ mdPath: expect.any(String), hasTranscript: true });

    expect(mockRelayDocs.upsertRelayDocReturningId).toHaveBeenCalledWith(
      expect.stringContaining('.md'),
      expect.stringContaining('hello world'),
      undefined
    );
    expect(cleanupWrites).toHaveLength(0);
  });

  // Readers can edit the transcript while the cleanup is still running, and a
  // relay write replaces the whole document -- so the cleanup must yield.
  it('does not overwrite a transcript that was edited while cleanup ran', async () => {
    mockRelayDocs.readRelayDocText.mockResolvedValue(
      '# Someone edited this by hand'
    );

    await expect(runImport()).resolves.toEqual({ mdPath: expect.any(String), hasTranscript: true });

    expect(cleanupWrites).toHaveLength(0);
  });

  it('gives a new transcript a discussion area above the text', async () => {
    await runImport();

    const published = mockRelayDocs.upsertRelayDocReturningId.mock.calls[0][1];
    expect(published).toMatch(/---\n\n%%\nAdd discussion note here:[\s\S]*%%\n\nhello world/);
  });

  // Prevents: notes typed into the transcript's %% area while the cleanup ran
  // (minutes) costing the cleanup, or the cleanup costing the notes.
  it('writes the cleaned transcript under notes added while the cleanup ran', async () => {
    let published = '';
    mockRelayDocs.upsertRelayDocReturningId.mockImplementation(
      async (_path: string, content: string) => {
        published = content;
        return 'doc-1';
      }
    );
    mockRelayDocs.readRelayDocText.mockImplementation(async () =>
      published.replace('Add discussion note here:\n\n...', 'Luc: worth a lens?')
    );

    await runImport();

    const finalMd = cleanupWrites[0];
    expect(finalMd).toContain('%%\nLuc: worth a lens?\n\n%%');
    expect(finalMd).toContain('Hello world.');
    expect(finalMd).not.toContain('hello world');
  });

  // Prevents: `private: true`, added by a private import of the same video
  // while the cleanup ran, being written over by the cleanup.
  it('keeps an edit made above the transcript between the check and the write', async () => {
    let published = '';
    let reads = 0;
    mockRelayDocs.upsertRelayDocReturningId.mockImplementation(
      async (_path: string, content: string) => {
        published = content;
        return 'doc-1';
      }
    );
    mockRelayDocs.readRelayDocText.mockImplementation(async () =>
      ++reads === 1 ? published : published.replace('\n---\n', '\nprivate: true\n---\n')
    );

    await runImport();

    expect(cleanupWrites[0]).toContain('\nprivate: true\n---\n');
    expect(cleanupWrites[0]).toContain('Hello world.');
  });

  // The transcript has a notes area people write in while the cleanup runs,
  // so a document we cannot read is not written over: losing the polish is
  // the lesser loss. The original timings still go out with it.
  it('skips the cleanup when the document cannot be re-read', async () => {
    mockRelayDocs.readRelayDocText.mockRejectedValue(new Error('relay down'));

    await expect(runImport()).resolves.toEqual({ mdPath: expect.any(String), hasTranscript: true });

    expect(cleanupWrites).toHaveLength(0);
    const json = mockRelayDocs.createRelayDoc.mock.calls[0][1];
    expect(JSON.parse(json).map((w: { text: string }) => w.text)).toEqual(['hello', 'world']);
  });

  // Prevents: a video licensed to course participants only losing its flag
  // when the cleanup rewrites the transcript.
  it('writes a private video private, and keeps it so through the cleanup', async () => {
    await importVideo('test-job', makePayload(), new Date().toISOString(), {
      createLens: false,
      private: true,
    });

    const published = mockRelayDocs.upsertRelayDocReturningId.mock.calls[0][1];
    expect(published).toContain('url: "https://www.youtube.com/watch?v=abc123"\nprivate: true\n');
    const cleaned = cleanupWrites[0];
    expect(cleaned).toContain('\nprivate: true\n');
    expect(cleaned).toContain('Hello world.');
  });

  // Prevents: a plain import that missed the existing file (its video-id
  // lookup failed, or another upload has the same title) writing over a
  // private one without the flag.
  it('keeps a private file private when a fresh import writes over it', async () => {
    mockRelayDocs.readRelayDocAtPath.mockResolvedValue('---\ntitle: "Old"\nprivate: true\n---\n\nOld.\n');

    await importVideo('test-job', makePayload(), new Date().toISOString(), { createLens: false });

    expect(mockRelayDocs.upsertRelayDocReturningId.mock.calls[0][1]).toContain('\nprivate: true\n');
  });

  // Prevents a regression to the old "Transcript processing failed" doc, which
  // both destroyed a usable transcript and (when it carried a watch?v= url)
  // tripped the relay's video-id dedup scan, blocking every resubmission.
  it('never replaces the transcript with a failure doc', async () => {
    mockClaude.runClaude.mockRejectedValue(new Error('claude exploded'));

    await expect(runImport()).resolves.toEqual({ mdPath: expect.any(String), hasTranscript: true });

    const wrote = [
      ...mockRelayDocs.createRelayDoc.mock.calls,
      ...mockRelayDocs.upsertRelayDocReturningId.mock.calls,
    ].map((c) => String(c[c.length - 2])).concat(cleanupWrites);
    expect(wrote.some((c) => c.includes('processing failed'))).toBe(false);
  });
});

describe('importVideo without captions', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockFs.mkdir.mockResolvedValue(undefined);
    mockFs.writeFile.mockResolvedValue(undefined);
    mockFs.rm.mockResolvedValue(undefined);
    mockRelayDocs.createRelayDoc.mockResolvedValue(undefined);
    mockRelayDocs.updateRelayDoc.mockResolvedValue(undefined);
    // Model the real round-trip: what we publish is what reads back, so the
    // cleanup's "was this edited?" guard sees an untouched document.
    let published = '';
    mockRelayDocs.upsertRelayDocReturningId.mockImplementation(
      async (_path: string, content: string) => {
        published = content;
        return 'doc-1';
      }
    );
    mockRelayDocs.readRelayDocText.mockImplementation(async () => published);
    mockRelayDocs.relayTranscriptFolder.mockReturnValue(
      'Lens Edu/video_transcripts'
    );
    mockRelayDocs.editorOpenUrl.mockImplementation((p: string) => `url:${p}`);
  });

  // A caption-less video used to fail outright and write nothing. The document
  // and lens are what let a video be referenced from course content, so they
  // must exist even with no transcript. Its body stays empty (no placeholder
  // posing as a transcript), and the caller is told there is none.
  it('creates the document with no transcript text and reports hasTranscript false', async () => {
    const payload = {
      video_id: 'nocaps',
      title: 'Silent Video',
      channel: 'TestChannel',
      url: 'https://www.youtube.com/watch?v=nocaps',
      transcript_type: 'sentence_level' as const,
      transcript_raw: { events: [] },
    };

    await expect(
      importVideo('nocaps-job', payload, new Date().toISOString(), {
        createLens: false,
      })
    ).resolves.toEqual({ mdPath: expect.any(String), hasTranscript: false });

    expect(mockRelayDocs.upsertRelayDocReturningId).toHaveBeenCalledWith(
      expect.stringContaining('.md'),
      expect.any(String),
      undefined
    );
    const written = mockRelayDocs.upsertRelayDocReturningId.mock.calls[0][1];
    expect(written).not.toMatch(/no captions/);
    expect(written.trimEnd().endsWith('%%')).toBe(true);
    const paths = mockRelayDocs.createRelayDoc.mock.calls.map(([p]) => p);
    expect(paths.some((p) => p.endsWith('.timestamps.json'))).toBe(false);
    expect(mockClaude.runClaude).not.toHaveBeenCalled();
  });
});

// Re-importing a video that is already in the library (Asana 1217874433567752):
// the existing transcript and its timings are replaced in place, and only once
// the cleanup and the alignment have both succeeded.
describe('importVideo with replaceExisting', () => {
  const existing = 'Lens Edu/video_transcripts/renamed/Old Name.md';
  const reimport = () =>
    importVideo('test-job', makePayload(), new Date().toISOString(), {
      createLens: false,
      replaceExisting: { mdPath: existing },
    });

  beforeEach(() => {
    vi.resetAllMocks();
    mockFs.mkdir.mockResolvedValue(undefined);
    mockFs.writeFile.mockResolvedValue(undefined);
    mockFs.readFile.mockResolvedValue('Hello world.');
    mockFs.rm.mockResolvedValue(undefined);
    mockClaude.runClaude.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
    mockRelayDocs.upsertRelayDocReturningId.mockResolvedValue('doc-1');
    mockRelayDocs.replaceRelayBlob.mockResolvedValue(undefined);
    mockRelayDocs.readRelayDocAtPath.mockResolvedValue(
      '---\ntitle: "Old"\n---\n\nOld transcript.\n'
    );
    mockRelayDocs.relayTranscriptFolder.mockReturnValue('Lens Edu/video_transcripts');
    mockRelayDocs.editorOpenUrl.mockImplementation(
      (p: string) => `https://editor.lensacademy.org/open/${encodeURI(p)}`
    );
  });

  it('writes the timings first, then the cleaned text, at the existing path', async () => {
    const order: string[] = [];
    mockClaude.runClaude.mockImplementation(async () => {
      order.push('claude');
      return { exitCode: 0, stdout: '', stderr: '' };
    });
    mockRelayDocs.replaceRelayBlob.mockImplementation(async () => {
      order.push('timestamps');
    });
    mockRelayDocs.upsertRelayDocReturningId.mockImplementation(async () => {
      order.push('md');
      return 'doc-1';
    });

    const { mdPath } = await reimport();

    expect(mdPath).toBe(existing);
    expect(order).toEqual(['claude', 'timestamps', 'md']);
    const [jsonPath, json] = mockRelayDocs.replaceRelayBlob.mock.calls[0];
    expect(jsonPath).toBe('Lens Edu/video_transcripts/renamed/Old Name.timestamps.json');
    expect(JSON.parse(json).map((w: { text: string }) => w.text)).toEqual(['Hello', 'world.']);
    const [docPath, md] = mockRelayDocs.upsertRelayDocReturningId.mock.calls[0];
    expect(docPath).toBe(existing);
    expect(md).toContain('Hello world.');
    // Never the create-only paths a first import uses.
    expect(mockRelayDocs.createRelayDoc).not.toHaveBeenCalled();
    expect(mockRelayDocs.updateRelayDoc).not.toHaveBeenCalled();
  });

  it('changes nothing when the cleanup is rejected', async () => {
    mockFs.readFile.mockResolvedValue('Hello');

    await expect(reimport()).rejects.toThrow(/nothing was changed/);
    expect(mockRelayDocs.replaceRelayBlob).not.toHaveBeenCalled();
    expect(mockRelayDocs.upsertRelayDocReturningId).not.toHaveBeenCalled();
  });

  it('changes nothing when Claude fails', async () => {
    mockClaude.runClaude.mockResolvedValue({ exitCode: 1, stdout: '', stderr: 'boom' });

    await expect(reimport()).rejects.toThrow(/Claude exited with code 1/);
    expect(mockRelayDocs.replaceRelayBlob).not.toHaveBeenCalled();
    expect(mockRelayDocs.upsertRelayDocReturningId).not.toHaveBeenCalled();
  });

  it('says plainly that text and timings disagree when the text write fails', async () => {
    mockRelayDocs.upsertRelayDocReturningId.mockRejectedValue(new Error('relay 500'));

    await expect(reimport()).rejects.toThrow(
      /timings .* were replaced, but writing the transcript text .* failed.*Re-import the video again.*relay 500/
    );
    expect(mockRelayDocs.replaceRelayBlob).toHaveBeenCalledOnce();
  });

  // Captions removed by the uploader (or a degraded player response) must not
  // replace a good transcript with the "no captions" placeholder.
  it('changes nothing when YouTube returns no captions', async () => {
    await expect(
      importVideo(
        'test-job',
        { ...makePayload(), transcript_raw: { events: [] } },
        new Date().toISOString(),
        { createLens: true, replaceExisting: { mdPath: existing } }
      )
    ).rejects.toThrow(/no captions for this video, so nothing was changed/);
    expect(mockRelayDocs.replaceRelayBlob).not.toHaveBeenCalled();
    expect(mockRelayDocs.upsertRelayDocReturningId).not.toHaveBeenCalled();
    expect(mockClaude.runClaude).not.toHaveBeenCalled();
  });

  it('keeps the notes above the old transcript', async () => {
    mockRelayDocs.readRelayDocAtPath.mockResolvedValue(
      '---\ntitle: "Old"\nfrom: "1:00"\n---\n\n%%\nLuc: keep this\n%%\n\nOld transcript.\n'
    );

    await reimport();

    const md = mockRelayDocs.upsertRelayDocReturningId.mock.calls[0][1];
    expect(md).toBe('---\ntitle: "Old"\nfrom: "1:00"\n---\n\n%%\nLuc: keep this\n%%\n\nHello world.\n');
  });

  // Prevents: a re-import making a private video public again by writing a
  // fresh frontmatter without the flag.
  it('keeps a private transcript private, with or without notes, and can make one private', async () => {
    mockRelayDocs.readRelayDocAtPath.mockResolvedValue('---\ntitle: "Old"\nprivate: true\n---\n\nOld transcript.\n');
    await reimport();
    expect(mockRelayDocs.upsertRelayDocReturningId.mock.calls[0][1]).toContain('\nprivate: true\n');

    mockRelayDocs.readRelayDocAtPath.mockResolvedValue(
      '---\ntitle: "Old"\nprivate: true\n---\n\n%%\nkeep\n%%\n\nOld transcript.\n'
    );
    await reimport();
    expect(mockRelayDocs.upsertRelayDocReturningId.mock.calls[1][1]).toBe(
      '---\ntitle: "Old"\nprivate: true\n---\n\n%%\nkeep\n%%\n\nHello world.\n'
    );

    mockRelayDocs.readRelayDocAtPath.mockResolvedValue('---\ntitle: "Old"\n---\n\n%%\nkeep\n%%\n\nOld transcript.\n');
    await importVideo('test-job', makePayload(), new Date().toISOString(), {
      createLens: false,
      replaceExisting: { mdPath: existing },
      private: true,
    });
    expect(mockRelayDocs.upsertRelayDocReturningId.mock.calls[2][1]).toBe(
      '---\ntitle: "Old"\nprivate: true\n---\n\n%%\nkeep\n%%\n\nHello world.\n'
    );
  });

  it('uses the human captions as they are, without a cleanup pass', async () => {
    await importVideo(
      'test-job',
      { ...makePayload(), transcript_type: 'sentence_level' } as VideoPayload,
      new Date().toISOString(),
      { createLens: false, replaceExisting: { mdPath: existing } }
    );

    expect(mockClaude.runClaude).not.toHaveBeenCalled();
    expect(mockRelayDocs.replaceRelayBlob).toHaveBeenCalledOnce();
    expect(mockRelayDocs.upsertRelayDocReturningId.mock.calls[0][1]).toContain('hello world');
  });
});

describe('importVideo over a video stub', () => {
  const stubPath = 'Lens Edu/video_transcripts/testchannel-test-video.md';
  const stub =
    '---\ntitle: "Test Video"\nchannel: "TestChannel"\nurl: "https://www.youtube.com/watch?v=abc123"\n' +
    'tags:\n  - "video-stub"\n  - "validator-ignore"\n  - "curated"\n---\n\n%%\nLuc: use the first ten minutes\n%%\n';

  beforeEach(() => {
    vi.resetAllMocks();
    mockFs.mkdir.mockResolvedValue(undefined);
    mockFs.writeFile.mockResolvedValue(undefined);
    mockFs.readFile.mockResolvedValue('Hello world.');
    mockFs.rm.mockResolvedValue(undefined);
    mockClaude.runClaude.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
    mockRelayDocs.upsertRelayDocReturningId.mockResolvedValue('doc-1');
    mockRelayDocs.readRelayDocText.mockImplementation(
      async () => mockRelayDocs.upsertRelayDocReturningId.mock.calls.at(-1)![1]
    );
    mockRelayDocs.relayTranscriptFolder.mockReturnValue('Lens Edu/video_transcripts');
    mockRelayDocs.editorOpenUrl.mockImplementation((p: string) => `https://x/open/${p}`);
  });

  it('fills the transcript in under the stub notes, keeping its own tags', async () => {
    mockRelayDocs.readRelayDocAtPath.mockResolvedValue(stub);

    const { mdPath } = await importVideo('test-job', makePayload(), new Date().toISOString(), {
      createLens: false,
      stubPath,
    });

    expect(mdPath).toBe(stubPath);
    const [path, md] = mockRelayDocs.upsertRelayDocReturningId.mock.calls[0];
    expect(path).toBe(stubPath);
    expect(md).toContain('%%\nLuc: use the first ten minutes\n%%\n\nhello world');
    expect(md).toContain('  - "curated"');
    expect(md).not.toContain('video-stub');
    expect(md).not.toContain('Add discussion note here');
  });

  // Prevents: filling in a private stub writing the transcript public.
  it('keeps a private stub private when the transcript is filled in', async () => {
    mockRelayDocs.readRelayDocAtPath.mockResolvedValue(
      stub.replace('url: "https://www.youtube.com/watch?v=abc123"\n', '$&private: true\n')
    );

    await importVideo('test-job', makePayload(), new Date().toISOString(), { createLens: false, stubPath });

    for (const [, md] of mockRelayDocs.upsertRelayDocReturningId.mock.calls) {
      expect(md).toContain('\nprivate: true\n');
    }
  });

  it('writes nothing when the stub gained text outside its notes', async () => {
    mockRelayDocs.readRelayDocAtPath.mockResolvedValue(stub + '\nMy own summary.\n');

    await expect(
      importVideo('test-job', makePayload(), new Date().toISOString(), { createLens: false, stubPath })
    ).rejects.toThrow(/non-comment content.*before importing the transcript/);
    expect(mockRelayDocs.upsertRelayDocReturningId).not.toHaveBeenCalled();
  });
});
