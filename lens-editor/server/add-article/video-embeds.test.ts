import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  readTranscriptFiles,
  resolveVideoEmbeds,
  transcriptWikilinkTarget,
} from "./video-embeds";
import { checkRelayVideoIds, readRelayDocAtPath } from "../add-video/relay-docs";
import { fetchYouTubeTranscript } from "../add-video/fetch-transcript";
import { importVideo } from "../add-video/pipeline";

vi.mock("../add-video/relay-docs", () => ({
  checkRelayVideoIds: vi.fn(),
  readRelayDocAtPath: vi.fn(),
  relayArticleFolder: () => "Lens Edu/articles",
  relayTranscriptFolder: () => "Lens Edu/video_transcripts",
}));
vi.mock("../add-video/fetch-transcript", () => ({
  fetchYouTubeTranscript: vi.fn(),
}));
vi.mock("../add-video/pipeline", () => ({
  importVideo: vi.fn(),
}));

const mockCheck = vi.mocked(checkRelayVideoIds);
const mockFetch = vi.mocked(fetchYouTubeTranscript);
const mockImport = vi.mocked(importVideo);

const OPTS = { jobId: "job1", createdAt: "2026-08-30T00:00:00Z" };

beforeEach(() => {
  vi.clearAllMocks();
  mockCheck.mockResolvedValue({});
});

describe("transcriptWikilinkTarget", () => {
  it("builds the ../video_transcripts target relative to the articles folder", () => {
    expect(
      transcriptWikilinkTarget("Lens Edu/video_transcripts/some-video.md"),
    ).toBe("../video_transcripts/some-video");
  });
});

// Prevents: validation seeing the draft without the transcripts its <clip>
// tags reference, failing every video import as video-import-not-found.
describe("readTranscriptFiles", () => {
  it("reads each linked transcript once, keyed by its content path", async () => {
    const mockRead = vi.mocked(readRelayDocAtPath);
    mockRead.mockImplementation(async (p) => (p.endsWith("gone.md") ? null : `text of ${p}`));
    const files = await readTranscriptFiles([
      { url: "a", outcome: "imported", transcriptPath: "Lens Edu/video_transcripts/new.md" },
      { url: "b", outcome: "linked-existing", transcriptPath: "Lens Edu/video_transcripts/new.md" },
      { url: "c", outcome: "linked-existing", transcriptPath: "Lens Edu/video_transcripts/gone.md" },
      { url: "d", outcome: "external-link" },
    ]);
    expect(files).toEqual({
      "video_transcripts/new.md": "text of Lens Edu/video_transcripts/new.md",
    });
    expect(mockRead).toHaveBeenCalledTimes(2);
  });
});

describe("resolveVideoEmbeds", () => {
  it("returns bodies unchanged when there are no markers", async () => {
    const bodies = ["Just prose.", "More prose."];
    const result = await resolveVideoEmbeds(bodies, OPTS);
    expect(result.bodies).toEqual(bodies);
    expect(result.resolutions).toEqual([]);
    expect(mockCheck).not.toHaveBeenCalled();
  });

  it("links an existing transcript without importing", async () => {
    mockCheck.mockResolvedValue({ abc123XYZ_1: "/video_transcripts/existing-video.md" });
    const result = await resolveVideoEmbeds(
      ["Before\n\n__lensvideo:https://www.youtube.com/embed/abc123XYZ_1__\n\nAfter"],
      OPTS,
    );
    expect(result.bodies[0]).toBe(
      "Before\n\n<clip>[[../video_transcripts/existing-video]]</clip>\n\nAfter",
    );
    expect(result.resolutions).toEqual([
      {
        url: "https://www.youtube.com/embed/abc123XYZ_1",
        outcome: "linked-existing",
        transcriptPath: "Lens Edu/video_transcripts/existing-video.md",
      },
    ]);
    expect(mockImport).not.toHaveBeenCalled();
  });

  it("imports a missing YouTube video, then links it", async () => {
    const payload = { video_id: "abc123XYZ_1" };
    mockFetch.mockResolvedValue(payload as never);
    mockImport.mockResolvedValue({ mdPath: "Lens Edu/video_transcripts/fresh-video.md" });
    const result = await resolveVideoEmbeds(
      ["__lensvideo:https://www.youtube.com/watch?v=abc123XYZ_1__"],
      OPTS,
    );
    expect(result.bodies[0]).toBe("<clip>[[../video_transcripts/fresh-video]]</clip>");
    expect(result.resolutions[0]).toMatchObject({ outcome: "imported" });
    expect(mockImport).toHaveBeenCalledWith(
      "job1-video-abc123XYZ_1",
      payload,
      OPTS.createdAt,
      expect.objectContaining({ createLens: false }),
    );
  });

  it("imports a video shared by both candidates exactly once", async () => {
    mockFetch.mockResolvedValue({ video_id: "abc123XYZ_1" } as never);
    mockImport.mockResolvedValue({ mdPath: "Lens Edu/video_transcripts/shared.md" });
    const marker = "__lensvideo:https://www.youtube.com/watch?v=abc123XYZ_1__";
    // Same video, different URL shapes across candidates.
    const embedMarker = "__lensvideo:https://www.youtube.com/embed/abc123XYZ_1__";
    const result = await resolveVideoEmbeds([marker, embedMarker], OPTS);
    expect(mockImport).toHaveBeenCalledTimes(1);
    expect(result.bodies).toEqual([
      "<clip>[[../video_transcripts/shared]]</clip>",
      "<clip>[[../video_transcripts/shared]]</clip>",
    ]);
  });

  it("degrades a non-YouTube embed to a plain canonical link", async () => {
    const result = await resolveVideoEmbeds(
      ["__lensvideo:https://player.vimeo.com/video/12345__"],
      OPTS,
    );
    expect(result.bodies[0]).toBe("<https://vimeo.com/12345>");
    expect(result.resolutions[0]).toMatchObject({ outcome: "external-link" });
    expect(mockCheck).not.toHaveBeenCalled();
  });

  it("degrades to a watch-URL link when the import fails, without failing", async () => {
    mockFetch.mockRejectedValue(new Error("no captions endpoint"));
    const result = await resolveVideoEmbeds(
      ["__lensvideo:https://www.youtube.com/embed/abc123XYZ_1__"],
      OPTS,
    );
    expect(result.bodies[0]).toBe("<https://www.youtube.com/watch?v=abc123XYZ_1>");
    expect(result.resolutions[0]).toMatchObject({
      outcome: "import-failed",
      error: expect.stringContaining("no captions"),
    });
  });

  it("treats a failed dedupe check as not-found and still imports", async () => {
    mockCheck.mockRejectedValue(new Error("relay down"));
    mockFetch.mockResolvedValue({ video_id: "abc123XYZ_1" } as never);
    mockImport.mockResolvedValue({ mdPath: "Lens Edu/video_transcripts/v.md" });
    const result = await resolveVideoEmbeds(
      ["__lensvideo:https://www.youtube.com/watch?v=abc123XYZ_1__"],
      OPTS,
    );
    expect(result.bodies[0]).toBe("<clip>[[../video_transcripts/v]]</clip>");
  });

  it("keeps a video id containing double underscores intact", async () => {
    mockFetch.mockResolvedValue({ video_id: "ab__c123XYZ" } as never);
    mockImport.mockResolvedValue({ mdPath: "Lens Edu/video_transcripts/u.md" });
    const result = await resolveVideoEmbeds(
      ["__lensvideo:https://www.youtube.com/watch?v=ab__c123XYZ__"],
      OPTS,
    );
    expect(result.bodies[0]).toBe("<clip>[[../video_transcripts/u]]</clip>");
    expect(mockImport).toHaveBeenCalledWith(
      "job1-video-ab__c123XYZ",
      expect.anything(),
      OPTS.createdAt,
      expect.objectContaining({ createLens: false }),
    );
  });

  it("never leaks marker syntax", async () => {
    mockFetch.mockRejectedValue(new Error("x"));
    const bodies = [
      "A __lensvideo:https://www.youtube.com/watch?v=abc123XYZ_1__ B",
      "__lensvideo:not-a-url__",
    ];
    const result = await resolveVideoEmbeds(bodies, OPTS);
    for (const body of result.bodies) expect(body).not.toContain("__lensvideo:");
  });
});

describe("resolveVideoEmbeds — inline/footnote contexts", () => {
  it("degrades a marker inside a footnote definition to a plain link, without importing", async () => {
    const result = await resolveVideoEmbeds(
      [
        [
          "Prose[^note-3].",
          "",
          "[^note-3]: See the classic intro.",
          "",
          "    __lensvideo:https://youtu.be/JJSxe7ytfgY?t=4100__",
          "[^note-4]: Another note.",
        ].join("\n"),
      ],
      OPTS,
    );
    expect(result.bodies[0]).toContain("    <https://www.youtube.com/watch?v=JJSxe7ytfgY&t=4100>");
    expect(result.bodies[0]).not.toContain("<clip>");
    expect(result.resolutions[0]).toMatchObject({ outcome: "inline-link" });
    expect(mockImport).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("keeps the clip for a top-level occurrence while linking an indented one", async () => {
    mockFetch.mockResolvedValue({ video_id: "abc123XYZ_1" } as never);
    mockImport.mockResolvedValue({ mdPath: "Lens Edu/video_transcripts/v.md" });
    const result = await resolveVideoEmbeds(
      [
        [
          "__lensvideo:https://www.youtube.com/watch?v=abc123XYZ_1__",
          "",
          "[^note-1]: Cited again here.",
          "",
          "    __lensvideo:https://www.youtube.com/watch?v=abc123XYZ_1__",
        ].join("\n"),
      ],
      OPTS,
    );
    const lines = result.bodies[0].split("\n");
    expect(lines[0]).toBe("<clip>[[../video_transcripts/v]]</clip>");
    expect(lines[4]).toBe("    <https://www.youtube.com/watch?v=abc123XYZ_1>");
    expect(mockImport).toHaveBeenCalledTimes(1);
  });

  it("degrades a mid-line marker to a plain link", async () => {
    const result = await resolveVideoEmbeds(
      ["Watch __lensvideo:https://www.youtube.com/watch?v=abc123XYZ_1__ inline."],
      OPTS,
    );
    expect(result.bodies[0]).toBe(
      "Watch <https://www.youtube.com/watch?v=abc123XYZ_1> inline.",
    );
    expect(mockImport).not.toHaveBeenCalled();
  });
});
