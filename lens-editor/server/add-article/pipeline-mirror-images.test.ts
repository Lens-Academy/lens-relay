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
  relayTranscriptFolder: () => "Lens Edu/video_transcripts",
  editorOpenUrl: (p: string) =>
    `https://editor.lensacademy.org/open/${encodeURI(p)}`,
}));
const extractionMocks = vi.hoisted(() => ({
  extractArticle: vi.fn(),
  normalizeMetaWithLlm: vi.fn(),
}));
const reviewMocks = vi.hoisted(() => ({
  buildSourceEvidence: vi.fn(),
  writeSourceEvidence: vi.fn(),
  validateArticleDraft: vi.fn(),
  reviewArticle: vi.fn(),
}));

vi.mock("./fetch", () => ({ ...fetchMocks, MIN_ARTICLE_CHARS: 200 }));
vi.mock("../add-video/relay-docs", () => relayMocks);
vi.mock("./extract", () => ({ extractArticle: extractionMocks.extractArticle }));
vi.mock("./meta-normalize", () => ({
  normalizeMetaWithLlm: extractionMocks.normalizeMetaWithLlm,
}));
vi.mock("./source-evidence", () => ({
  buildSourceEvidence: reviewMocks.buildSourceEvidence,
  writeSourceEvidence: reviewMocks.writeSourceEvidence,
}));
vi.mock("./platform-validation", () => ({
  validateArticleDraft: reviewMocks.validateArticleDraft,
  assertArticleValid: (result: { valid: boolean }) => { if (!result.valid) throw new Error("invalid"); },
}));
vi.mock("./claude", () => ({
  MAX_REVIEW_ROUNDS: 3,
  REVIEW_MODEL: "sonnet",
  REVIEW_VERSION: "article-qc-v1",
  resolveArticleReviewerConfig: () => ({ provider: "claude", model: "sonnet" }),
  reviewArticle: reviewMocks.reviewArticle,
  buildRevertNotice: (reverts: { detail: string }[]) => reverts.map((r) => r.detail).join("; "),
  buildMetadataNotice: () => "",
  ArticleReviewRejectedError: class ArticleReviewRejectedError extends Error {
    constructor(public readonly reason: string) { super(reason); }
  },
}));
import { processArticle } from "./pipeline";
import { installFakeRelay } from "./fake-relay.test-helper";


// GreaterWrong serves post images as /proxy-assets/ links that do not load;
// before images are hosted the importer swaps them for the forum API's.
const PROXY = "https://www.greaterwrong.com/proxy-assets/2EQFM1L3IVNH0KE7H7M46P8PB9";
const REAL = "https://res.cloudinary.com/lesswrong-2-0/image/upload/v1/mirroredImages/6pDMLYr7my2QMTz3s/fig";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).buffer;
const meta = {
  title: "Broad Timelines",
  author: ["Toby Ord"],
  source_url: "https://www.lesswrong.com/posts/6pDMLYr7my2QMTz3s/broad-timelines",
  published: "2026-03-19",
  description: "Description.",
};
const apiAnswer = JSON.stringify({
  data: { post: { result: { title: "Broad Timelines", user: { displayName: "Toby_Ord" }, contents: { html: `<p>x</p><img src="${REAL}">` } } } },
});

describe("processArticle GreaterWrong proxy images", () => {
  let files: Map<string, string>;
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMocks.looksLikePdf.mockReturnValue(false);
    files = installFakeRelay(relayMocks);
    relayMocks.createRelayAttachment.mockResolvedValue(undefined);
    reviewMocks.validateArticleDraft.mockResolvedValue({ valid: true, issues: [], truncated: false, counts: { errors: 0, warnings: 0 } });
    reviewMocks.buildSourceEvidence.mockResolvedValue({
      extraction: {
        meta,
        body: "Intro paragraph. ".repeat(20) + `\n\nHere's mine:\n\n![](${PROXY})\n`,
        siteName: "",
        linkedOut: false,
        assessment: { flags: [] },
        via: "forum-adapter",
        images: [],
      },
      manifest: { fetched_at: "2026-10-01T00:00:00.000Z", source_kind: "live", media_type: "html" },
    });
    reviewMocks.reviewArticle.mockImplementation(async (_dir, markdown, reviewMeta) => ({
      review: { decision: "pass", reason: "" },
      markdown,
      meta: reviewMeta,
      reverted: [],
      model: "sonnet",
    }));
  });

  const job = () => {
    const now = new Date().toISOString();
    return {
      id: "gw-images",
      url: meta.source_url,
      status: "processing" as const,
      importMode: "article" as const,
      created_at: now,
      updated_at: now,
    };
  };
  const article = () => [...files.entries()].find(([p]) => p.startsWith("Lens Edu/articles/"))![1];
  const lead = () => reviewMocks.reviewArticle.mock.calls[0][8] as string;

  // Prevents: Broad Timelines and 12 more articles written with blank images
  // (found 2026-12-19).
  it("hosts the post's real image in place of the proxy link", async () => {
    fetchMocks.fetchRawBytes.mockImplementation(async (url: string) => {
      if (url.startsWith("https://www.lesswrong.com/graphql")) {
        return { bytes: new TextEncoder().encode(apiAnswer).buffer, contentType: "application/json", finalUrl: url };
      }
      if (url === REAL) return { bytes: PNG, contentType: "image/png", finalUrl: url };
      throw new Error(`unexpected fetch ${url}`);
    });
    await processArticle(job());
    expect(article()).toMatch(/!\[\[attachments\/[^\]]*img1-[0-9a-f]{8}\.png\]\]/);
    expect(article()).not.toContain("proxy-assets");
    expect(lead()).not.toContain("proxy-assets");
  });

  it("asks the review to flag a proxy image it could not replace", async () => {
    fetchMocks.fetchRawBytes.mockRejectedValue(new Error("timed out"));
    await processArticle(job());
    expect(article()).toContain(PROXY);
    expect(lead()).toContain(`GreaterWrong /proxy-assets/ image links`);
    expect(lead()).toContain(`- ${PROXY}`);
  });
});
