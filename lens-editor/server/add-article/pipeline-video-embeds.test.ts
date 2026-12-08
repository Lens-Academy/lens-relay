import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMocks = vi.hoisted(() => ({
  fetchFirstHtml: vi.fn(),
  fetchRawHtml: vi.fn(),
  fetchRenderedHtml: vi.fn(),
  fetchRawBytes: vi.fn(),
  looksLikePdf: vi.fn(),
}));
const relayMocks = vi.hoisted(() => ({
  checkRelayArticleUrls: vi.fn(),
  checkRelayDocsExist: vi.fn(),
  createRelayDoc: vi.fn(),
  createRelayAttachment: vi.fn(),
  checkRelayVideoIds: vi.fn(),
  readRelayDocAtPath: vi.fn(),
  relayArticleFolder: () => "Lens Edu/articles",
  relayTranscriptFolder: () => "Lens Edu/video_transcripts",
  editorOpenUrl: (p: string) => `https://editor.lensacademy.org/open/${encodeURI(p)}`,
}));
const reviewMocks = vi.hoisted(() => ({
  buildSourceEvidence: vi.fn(),
  writeSourceEvidence: vi.fn(),
  validateArticleDraft: vi.fn(),
  reviewArticle: vi.fn(),
}));

vi.mock("./fetch", () => ({ ...fetchMocks, MIN_ARTICLE_CHARS: 200 }));
vi.mock("../add-video/relay-docs", () => relayMocks);
vi.mock("./meta-normalize", () => ({ normalizeMetaWithLlm: vi.fn() }));
vi.mock("./source-evidence", () => ({
  buildSourceEvidence: reviewMocks.buildSourceEvidence,
  writeSourceEvidence: reviewMocks.writeSourceEvidence,
}));
vi.mock("./platform-validation", () => ({
  validateArticleDraft: reviewMocks.validateArticleDraft,
  assertArticleValid: (result: { valid: boolean }) => { if (!result.valid) throw new Error("invalid"); },
}));
vi.mock("./claude", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./claude")>()),
  resolveArticleReviewerConfig: () => ({ provider: "claude", model: "sonnet" }),
  reviewArticle: reviewMocks.reviewArticle,
}));
import { processArticle } from "./pipeline";
import { installFakeRelay } from "./fake-relay.test-helper";

const meta = {
  title: "Why AI creates better weather forecasts",
  author: ["Jane Doe"],
  source_url: "https://example.com/graphcast",
  published: "2023-11-14",
  description: "Description.",
};
const valid = { valid: true, issues: [], truncated: false, counts: { errors: 0, warnings: 0 } };
const transcript = "---\ntitle: The video\n---\n\nSpoken words.\n";

// Prevents: every import with a video embed failing validation as
// article.video-import-not-found, because the platform never saw the
// transcript the <clip> tag references (GraphCast, 1 Dec).
describe("processArticle with a video embed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMocks.looksLikePdf.mockReturnValue(false);
    relayMocks.checkRelayArticleUrls.mockResolvedValue({ found: {}, stubs: {} });
    relayMocks.checkRelayDocsExist.mockResolvedValue({});
    relayMocks.createRelayDoc.mockResolvedValue(undefined);
    relayMocks.checkRelayVideoIds.mockResolvedValue({ abc123XYZ_1: "/video_transcripts/graphcast.md" });
    relayMocks.readRelayDocAtPath.mockImplementation(async (p: string) =>
      p === "Lens Edu/video_transcripts/graphcast.md" ? transcript : null);
    installFakeRelay(relayMocks);
    reviewMocks.buildSourceEvidence.mockResolvedValue({
      extraction: {
        meta,
        body: `${"Intro paragraph. ".repeat(20)}\n\n__lensvideo:https://www.youtube.com/watch?v=abc123XYZ_1__\n\nClosing paragraph.`,
        siteName: "Example",
        linkedOut: false,
        assessment: { flags: [] },
        via: "readability",
        images: [],
      },
      manifest: { fetched_at: "2026-12-01T00:00:00.000Z", source_kind: "live", media_type: "html" },
    });
    reviewMocks.validateArticleDraft.mockResolvedValue(valid);
    reviewMocks.reviewArticle.mockImplementation(async (_dir, markdown, reviewMeta) => ({
      review: { decision: "pass", reason: "" },
      markdown,
      meta: reviewMeta,
      reverted: [],
      model: "sonnet",
    }));
  });

  it("sends the referenced transcript with every validation of the draft", async () => {
    const now = new Date().toISOString();
    await processArticle({
      id: "graphcast",
      url: "https://example.com/graphcast",
      status: "processing",
      importMode: "article",
      created_at: now,
      updated_at: now,
    });

    const written = relayMocks.createRelayDoc.mock.calls.at(-1)![1];
    expect(written).toContain("<clip>[[../video_transcripts/graphcast]]</clip>");
    const calls = reviewMocks.validateArticleDraft.mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const [, , options] of calls) {
      expect(options.files).toEqual({ "video_transcripts/graphcast.md": transcript });
    }
  });
});
