import { beforeEach, describe, expect, it, vi } from "vitest";
import { DuplicateDocumentError } from "./duplicate";

const relayMocks = vi.hoisted(() => {
  const mocks = {
    checkRelayArticleUrls: vi.fn(),
    checkRelayDocsExist: vi.fn(),
    createRelayDoc: vi.fn(),
    createRelayAttachment: vi.fn(),
    // The first file per video; checkRelayVideoFiles answers from it.
    checkRelayVideoIds: vi.fn(),
    checkRelayVideoFiles: vi.fn(),
    readRelayDocAtPath: vi.fn(),
    editRelayDocText: vi.fn(),
    relayTranscriptFolder: () => "Lens Edu/video_transcripts",
    editorOpenUrl: (p: string) => `https://editor.lensacademy.org/open/${encodeURI(p)}`,
  };
  mocks.checkRelayVideoFiles.mockImplementation(async (ids: string[]) => {
    const found: Record<string, string | null> = await mocks.checkRelayVideoIds(ids);
    return Object.fromEntries(Object.entries(found).map(([id, path]) => [id, path ? [path] : []]));
  });
  return mocks;
});
const videoMocks = vi.hoisted(() => ({
  importVideo: vi.fn(),
  fetchYouTubeTranscript: vi.fn(),
  fetchYouTubeVideoMeta: vi.fn(),
}));

vi.mock("../add-video/relay-docs", () => relayMocks);
vi.mock("../add-video/pipeline", () => ({ importVideo: videoMocks.importVideo }));
vi.mock("../add-video/fetch-transcript", () => ({
  fetchYouTubeTranscript: videoMocks.fetchYouTubeTranscript,
  fetchYouTubeVideoMeta: videoMocks.fetchYouTubeVideoMeta,
}));

import { NO_CAPTIONS_WARNING, processArticle } from "./pipeline";
import { extractVideoInput } from "../add-video/video-url";

const url = "https://www.youtube.com/watch?v=oH-txHzE4jA";
const job = (
  replaceExisting?: boolean,
  importMode: "stub" | "article" | "article-and-lens" = "article-and-lens",
  isPrivate?: boolean,
) => {
  const now = new Date().toISOString();
  return {
    id: "video",
    url,
    status: "processing" as const,
    importMode,
    video: extractVideoInput(url) ?? undefined,
    ...(replaceExisting ? { replaceExisting } : {}),
    ...(isPrivate ? { private: true } : {}),
    created_at: now,
    updated_at: now,
  };
};

describe("processArticle video re-import", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    videoMocks.fetchYouTubeTranscript.mockResolvedValue({ title: "Chess clip" });
    videoMocks.importVideo.mockResolvedValue({ mdPath: "x", hasTranscript: true });
    relayMocks.readRelayDocAtPath.mockResolvedValue(
      '---\ntitle: "Chess clip"\nurl: "https://www.youtube.com/watch?v=oH-txHzE4jA"\n---\n\nTranscript.\n',
    );
  });

  it("still skips an already-imported video without the flag", async () => {
    relayMocks.checkRelayVideoIds.mockResolvedValue({ "oH-txHzE4jA": "/video_transcripts/Chess.md" });

    const err = await processArticle(job()).catch((e) => e);
    expect(err).toBeInstanceOf(DuplicateDocumentError);
    expect(videoMocks.importVideo).not.toHaveBeenCalled();
  });

  it("re-imports over the existing transcript's path with the flag", async () => {
    relayMocks.checkRelayVideoIds.mockResolvedValue({ "oH-txHzE4jA": "/video_transcripts/Chess.md" });

    await processArticle(job(true));
    expect(videoMocks.importVideo).toHaveBeenCalledOnce();
    expect(videoMocks.importVideo.mock.calls[0][3]).toMatchObject({
      createLens: true,
      replaceExisting: { mdPath: "Lens Edu/video_transcripts/Chess.md" },
    });
  });

  it("imports normally when the flag is set but the video is not in the library yet", async () => {
    relayMocks.checkRelayVideoIds.mockResolvedValue({ "oH-txHzE4jA": null });

    await processArticle(job(true));
    expect(videoMocks.importVideo.mock.calls[0][3].replaceExisting).toBeUndefined();
  });

  it("records the document a full import wrote", async () => {
    relayMocks.checkRelayVideoIds.mockResolvedValue({ "oH-txHzE4jA": null });
    videoMocks.importVideo.mockResolvedValue({ mdPath: "Lens Edu/video_transcripts/chess-clip.md", hasTranscript: true });
    const j = job();

    await processArticle(j);
    expect(j).toMatchObject({ title: "Chess clip", relay_path: "Lens Edu/video_transcripts/chess-clip.md" });
    expect(j).not.toHaveProperty("warning");
  });

  it("warns that a video with no captions has no transcript yet", async () => {
    relayMocks.checkRelayVideoIds.mockResolvedValue({ "oH-txHzE4jA": null });
    videoMocks.importVideo.mockResolvedValue({ mdPath: "x", hasTranscript: false });
    const j = job();

    await processArticle(j);
    expect(j).toMatchObject({ warning: NO_CAPTIONS_WARNING });
  });

  it("names a skipped video after the document it found, with its full path", async () => {
    relayMocks.checkRelayVideoIds.mockResolvedValue({ "oH-txHzE4jA": "/video_transcripts/Chess.md" });
    const j = job();

    const err = await processArticle(j).catch((e) => e);
    expect(err.docPath).toBe("Lens Edu/video_transcripts/Chess.md");
    expect(j).toMatchObject({ title: "Chess clip" });
  });

  it("refuses to re-import when the existing transcript cannot be looked up", async () => {
    relayMocks.checkRelayVideoIds.mockRejectedValue(new Error("relay down"));

    await expect(processArticle(job(true))).rejects.toThrow(/nothing was re-imported/);
    expect(videoMocks.importVideo).not.toHaveBeenCalled();
  });
});

describe("processArticle video stubs", () => {
  const stub =
    '---\ntitle: "Chess clip"\nchannel: "Chess Channel"\nurl: "https://www.youtube.com/watch?v=oH-txHzE4jA"\n' +
    'tags:\n  - "video-stub"\n  - "validator-ignore"\n---\n\n%%\nA note.\n%%\n';

  beforeEach(() => {
    vi.clearAllMocks();
    videoMocks.fetchYouTubeTranscript.mockResolvedValue({ title: "Chess clip" });
    videoMocks.fetchYouTubeVideoMeta.mockResolvedValue({ title: "Chess clip", channel: "Chess Channel" });
    videoMocks.importVideo.mockResolvedValue({ mdPath: "x", hasTranscript: true });
    relayMocks.checkRelayDocsExist.mockResolvedValue({});
    relayMocks.createRelayDoc.mockResolvedValue(undefined);
  });

  it("writes a stub with the video's details and a discussion area, without the transcript", async () => {
    relayMocks.checkRelayVideoIds.mockResolvedValue({ "oH-txHzE4jA": null });
    const j = job(false, "stub");

    await processArticle(j);

    expect(videoMocks.fetchYouTubeTranscript).not.toHaveBeenCalled();
    expect(videoMocks.importVideo).not.toHaveBeenCalled();
    const [path, md] = relayMocks.createRelayDoc.mock.calls[0];
    expect(path).toBe("Lens Edu/video_transcripts/chess-channel-chess-clip.md");
    expect(md).toBe(
      '---\ntitle: "Chess clip"\nchannel: "Chess Channel"\nurl: "https://www.youtube.com/watch?v=oH-txHzE4jA"\n' +
        'tags:\n  - "video-stub"\n  - "validator-ignore"\n---\n\n%%\nAdd discussion note here:\n\n...\n\n%%\n',
    );
    expect(j).toMatchObject({
      title: "Chess clip",
      relay_path: path,
      relay_url: `https://editor.lensacademy.org/open/${encodeURI(path)}`,
    });
  });

  it("skips a video that already has a stub", async () => {
    relayMocks.checkRelayVideoIds.mockResolvedValue({ "oH-txHzE4jA": "/video_transcripts/Chess.md" });
    relayMocks.readRelayDocAtPath.mockResolvedValue(stub);

    const err = await processArticle(job(false, "stub")).catch((e) => e);
    expect(err).toBeInstanceOf(DuplicateDocumentError);
    expect(err.message).toMatch(/video stub already exists/);
    expect(relayMocks.createRelayDoc).not.toHaveBeenCalled();
  });

  it("fills an existing stub in instead of skipping the video", async () => {
    relayMocks.checkRelayVideoIds.mockResolvedValue({ "oH-txHzE4jA": "/video_transcripts/Chess.md" });
    relayMocks.readRelayDocAtPath.mockResolvedValue(stub);

    await processArticle(job());
    expect(relayMocks.readRelayDocAtPath).toHaveBeenCalledWith("Lens Edu/video_transcripts/Chess.md", undefined);
    expect(videoMocks.importVideo.mock.calls[0][3]).toMatchObject({
      stubPath: "Lens Edu/video_transcripts/Chess.md",
      replaceExisting: undefined,
    });
  });
});

// Prevents: a video licensed to course participants only staying public
// because the import that asked for it to be private found it in the library
// already, failed half way, or wrote it without the flag.
describe("processArticle private videos", () => {
  const transcript =
    '---\ntitle: "Chess clip"\nurl: "https://www.youtube.com/watch?v=oH-txHzE4jA"\n---\n\nTranscript.\n';
  const existing = { "oH-txHzE4jA": "/video_transcripts/Chess.md" };
  // The file as the in-place edit leaves it.
  let file: string;

  beforeEach(() => {
    vi.clearAllMocks();
    file = transcript;
    videoMocks.fetchYouTubeTranscript.mockResolvedValue({ title: "Chess clip" });
    videoMocks.fetchYouTubeVideoMeta.mockResolvedValue({ title: "Chess clip", channel: "Chess Channel" });
    videoMocks.importVideo.mockResolvedValue({ mdPath: "x" });
    relayMocks.checkRelayDocsExist.mockResolvedValue({});
    relayMocks.createRelayDoc.mockResolvedValue(undefined);
    relayMocks.readRelayDocAtPath.mockImplementation(async () => file);
    relayMocks.editRelayDocText.mockImplementation(async (_path: string, change: (t: string) => string) => {
      const before = file;
      file = change(file);
      return file !== before;
    });
  });

  it("asks importVideo for a private transcript", async () => {
    relayMocks.checkRelayVideoIds.mockResolvedValue({ "oH-txHzE4jA": null });
    await processArticle(job(false, "article-and-lens", true));
    expect(videoMocks.importVideo.mock.calls[0][3]).toMatchObject({ private: true });
  });

  it("writes a private stub", async () => {
    relayMocks.checkRelayVideoIds.mockResolvedValue({ "oH-txHzE4jA": null });
    await processArticle(job(false, "stub", true));
    expect(relayMocks.createRelayDoc.mock.calls[0][1]).toContain("\nprivate: true\n");
  });

  it("marks an already-imported video private in place and still skips it", async () => {
    relayMocks.checkRelayVideoIds.mockResolvedValue(existing);

    const err = await processArticle(job(false, "article-and-lens", true)).catch((e) => e);
    expect(err).toBeInstanceOf(DuplicateDocumentError);
    expect(err.message).toMatch(/Chess\.md\. It is now marked private\.$/);
    expect(relayMocks.editRelayDocText.mock.calls[0][0]).toBe("Lens Edu/video_transcripts/Chess.md");
    expect(file).toBe(transcript.replace('jA"\n', 'jA"\nprivate: true\n'));
    expect(videoMocks.importVideo).not.toHaveBeenCalled();
  });

  it("says nothing of marking a private duplicate, and stops when it cannot mark one", async () => {
    relayMocks.checkRelayVideoIds.mockResolvedValue(existing);
    file = transcript.replace("---\n\n", "private: true\n---\n\n");
    const skipped = await processArticle(job(false, "article-and-lens", true)).catch((e) => e);
    expect(skipped).toBeInstanceOf(DuplicateDocumentError);
    expect(skipped.message).not.toMatch(/marked private/);

    relayMocks.editRelayDocText.mockRejectedValue(new Error("relay down"));
    const failed = await processArticle(job(false, "article-and-lens", true)).catch((e) => e);
    expect(failed).not.toBeInstanceOf(DuplicateDocumentError);
    expect(failed.message).toMatch(/could not be marked private, so nothing was imported.*relay down/);
  });

  it("marks a video private whose stub is already there, when only a stub was asked for", async () => {
    relayMocks.checkRelayVideoIds.mockResolvedValue(existing);
    file = '---\ntitle: "Chess clip"\nurl: "u"\ntags:\n  - "video-stub"\n---\n\n%%\nA note.\n%%\n';

    const err = await processArticle(job(false, "stub", true)).catch((e) => e);
    expect(err.message).toMatch(/video stub already exists.*now marked private/);
    expect(file).toContain('  - "video-stub"\nprivate: true\n---');
  });

  // Filling a stub in, or re-importing, can fail after minutes of work: the
  // file is marked first, so it is private whether or not they finish.
  it.each([
    ["a stub fill", '---\ntitle: "Chess clip"\nurl: "u"\ntags:\n  - "video-stub"\n---\n', false],
    ["a re-import", transcript, true],
  ])("marks the file before %s, which then fails", async (_what, start, replaceExisting) => {
    relayMocks.checkRelayVideoIds.mockResolvedValue(existing);
    file = start;
    videoMocks.importVideo.mockRejectedValue(new Error("YouTube said no"));

    await expect(processArticle(job(replaceExisting, "article-and-lens", true))).rejects.toThrow("YouTube said no");
    expect(file).toContain("\nprivate: true\n");
  });

  // A library can hold two transcripts of one video: either would show it.
  it("marks every file that holds the video, and names them", async () => {
    const files: Record<string, string> = {
      "Lens Edu/video_transcripts/Chess.md": transcript,
      "Lens Edu/video_transcripts/chess-copy.md": transcript,
    };
    relayMocks.checkRelayVideoFiles.mockResolvedValueOnce({
      "oH-txHzE4jA": ["/video_transcripts/Chess.md", "/video_transcripts/chess-copy.md"],
    });
    relayMocks.editRelayDocText.mockImplementation(async (path: string, change: (t: string) => string) => {
      const before = files[path];
      files[path] = change(before);
      return files[path] !== before;
    });

    const err = await processArticle(job(false, "article-and-lens", true)).catch((e) => e);
    expect(err).toBeInstanceOf(DuplicateDocumentError);
    expect(err.message).toMatch(/now marked private, in all 2 files that hold it: .*Chess\.md, .*chess-copy\.md\.$/);
    for (const text of Object.values(files)) expect(text).toContain("\nprivate: true\n");
  });

  // Without the lookup any import could write a public second copy of a
  // private video, under a title that has changed since.
  it.each([
    ["a private import", true],
    ["a public import", false],
  ])("refuses %s when the library cannot be checked", async (_what, isPrivate) => {
    relayMocks.checkRelayVideoIds.mockRejectedValue(new Error("relay down"));
    await expect(processArticle(job(false, "article-and-lens", isPrivate))).rejects.toThrow(/nothing was imported.*relay down/);
    expect(videoMocks.importVideo).not.toHaveBeenCalled();
  });
});
