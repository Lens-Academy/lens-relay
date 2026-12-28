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
}));
const reviewMocks = vi.hoisted(() => ({
  buildSourceEvidence: vi.fn(),
  writeSourceEvidence: vi.fn(),
  validateArticleDraft: vi.fn(),
  reviewArticle: vi.fn(),
}));

// A failed import leaves the stub it wrote first (with any notes) and nothing
// else; a retry fills it in.
function expectOnlyTheStub(): void {
  expect(relayMocks.createRelayDoc).toHaveBeenCalledOnce();
  expect(relayMocks.createRelayDoc.mock.calls[0][1]).toContain('"article-stub"');
}

vi.mock("./fetch", () => ({ ...fetchMocks, MIN_ARTICLE_CHARS: 200 }));
vi.mock("../add-video/relay-docs", () => relayMocks);
vi.mock("./extract", () => ({ extractArticle: extractionMocks.extractArticle }));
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
  buildMetadataNotice: (provenance: object) => JSON.stringify(provenance),
  ArticleReviewRejectedError: class ArticleReviewRejectedError extends Error {
    constructor(public readonly reason: string) { super(reason); }
  },
}));
import { processArticle } from "./pipeline";
import { installFakeRelay } from "./fake-relay.test-helper";

// A table whose third row has one cell too many: the reviewer never repairs
// it (as on arXiv 2512.22154 / 2607.18966), so only the last-resort pass can.
const body = [
  "Intro paragraph. ".repeat(20),
  "",
  "| Setting | Value |",
  "| --- | --- |",
  "| Rank | 32 |",
  "| Alpha | 32 | Tinker default |",
].join("\n");
const meta = {
  title: "Table paper",
  author: ["A. Writer"],
  source_url: "https://example.com/tables",
  published: "2026-01-02",
  description: "Description.",
};
const tableError = {
  code: "article.table-malformed",
  severity: "error",
  path: "articles/test.md",
  line: 30,
  message: "Table row has 3 cells; expected 2",
};
const otherError = { code: "article.math-empty", severity: "error", path: "articles/test.md", message: "Empty maths" };

function result(issues: object[]) {
  return { valid: issues.length === 0, issues, truncated: false, counts: { errors: issues.length, warnings: 0 } };
}

describe("processArticle table errors", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMocks.looksLikePdf.mockReturnValue(false);
    relayMocks.checkRelayArticleUrls.mockResolvedValue({ found: {}, stubs: {} });
    relayMocks.checkRelayDocsExist.mockResolvedValue({});
    relayMocks.createRelayDoc.mockResolvedValue(undefined);
    installFakeRelay(relayMocks);
    const extraction = {
      meta,
      body,
      siteName: "Example",
      linkedOut: false,
      assessment: { flags: [] },
      via: "readability",
      images: [],
    };
    reviewMocks.buildSourceEvidence.mockResolvedValue({
      extraction,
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
      id: "tables",
      url: "https://example.com/tables",
      status: "processing" as const,
      importMode: "article" as const,
      created_at: now,
      updated_at: now,
    };
  };

  const noticeOf = () => JSON.parse(reviewMocks.reviewArticle.mock.calls[0][8] as string);
  const manifest = { fetched_at: "2026-10-01T00:00:00.000Z", source_kind: "live", media_type: "html" };
  const extractionOf = (change: object, via = "defuddle") => ({
    meta: { ...meta, ...change },
    body: "Intro paragraph. ".repeat(20),
    siteName: "",
    linkedOut: false,
    assessment: { flags: [] },
    via,
    images: [],
  });

  it("tells the reviewer which metadata is missing or only a fallback", async () => {
    reviewMocks.validateArticleDraft.mockResolvedValue(result([]));
    reviewMocks.buildSourceEvidence.mockResolvedValue({
      extraction: extractionOf({ author: [], published: "" }),
      manifest,
    });
    await processArticle({ ...job(), url: "https://example.com/tables#theory-of-impact" });
    expect(noticeOf()).toEqual({
      dateMissing: true,
      authorIsFallback: true,
      forumAccounts: false,
      pdfProperties: false,
      urlFragment: "#theory-of-impact",
      title: meta.title,
    });
  });

  it("writes a blank date when nobody found one, never the import date", async () => {
    reviewMocks.validateArticleDraft.mockResolvedValue(result([]));
    reviewMocks.buildSourceEvidence.mockResolvedValue({ extraction: extractionOf({ published: "" }), manifest });
    await processArticle(job());
    // Every write: the stub that is there while the import runs, then the article.
    const written = relayMocks.createRelayDoc.mock.calls.map((call) => call[1] as string);
    expect(written.length).toBeGreaterThan(0);
    for (const markdown of written) expect(markdown).toMatch(/^published:$/m);
  });

  it("passes on a heading either candidate found", async () => {
    reviewMocks.validateArticleDraft.mockResolvedValue(result([]));
    reviewMocks.buildSourceEvidence.mockResolvedValue({
      extraction: { ...extractionOf({}), pageHeading: "Table paper, in full" },
      manifest,
    });
    await processArticle(job());
    expect(noticeOf()).toMatchObject({ pageHeading: "Table paper, in full", title: meta.title });
  });

  it("uses the date the other candidate found, and does not call metadata a fallback then", async () => {
    reviewMocks.validateArticleDraft.mockResolvedValue(result([]));
    const rendered = extractionOf({ author: [], published: "" });
    const unrendered = extractionOf({ published: "2020-05" });
    reviewMocks.buildSourceEvidence.mockResolvedValue({
      extraction: rendered,
      htmlCandidates: { rendered, unrendered },
      manifest,
    });
    reviewMocks.reviewArticle.mockImplementation(async (_dir, markdown, reviewMeta) => ({
      review: { decision: "pass", reason: "" },
      markdown,
      meta: { ...reviewMeta, author: ["A. Writer"] },
      reverted: [],
      model: "sonnet",
      selectedBase: "rendered",
      originalMarkdown: markdown,
    }));
    await processArticle(job());
    expect(noticeOf()).toMatchObject({ dateMissing: false, authorIsFallback: false });
    expect(relayMocks.createRelayDoc.mock.calls.at(-1)![1]).toMatch(/^published: 2020-05$/m);
  });

  it("flags forum accounts, PDF properties, and ignores a text-highlight link", async () => {
    reviewMocks.validateArticleDraft.mockResolvedValue(result([]));
    reviewMocks.buildSourceEvidence.mockResolvedValue({ extraction: extractionOf({}, "forum-adapter"), manifest });
    await processArticle({ ...job(), url: "https://example.com/tables#:~:text=theory" });
    expect(noticeOf()).toMatchObject({ forumAccounts: true, pdfProperties: false, urlFragment: "" });

    reviewMocks.reviewArticle.mockClear();
    relayMocks.createRelayDoc.mockClear();
    reviewMocks.buildSourceEvidence.mockResolvedValue({ extraction: extractionOf({ title: "Other paper", source_url: "https://example.com/other" }, "pdf-datalab"), manifest });
    await processArticle({ ...job(), id: "tables-pdf", url: "https://example.com/other.pdf" });
    expect(noticeOf()).toMatchObject({ forumAccounts: false, pdfProperties: true });
  });

  it("passes on, after the metadata, the headings a candidate lacks, each once", async () => {
    reviewMocks.validateArticleDraft.mockResolvedValue(result([]));
    const lacking = (missing: string[]) => ({
      ...extractionOf({}),
      assessment: { flags: ["missing-headings"], signals: { missingHeadings: missing } },
    });
    const rendered = lacking(["Which tasks will be automated next?"]);
    const unrendered = lacking(["Which tasks will be automated next?", "Concluding thoughts"]);
    reviewMocks.buildSourceEvidence.mockResolvedValue({ extraction: rendered, htmlCandidates: { rendered, unrendered }, manifest });
    reviewMocks.reviewArticle.mockImplementation(async (_dir, markdown, reviewMeta) => ({
      review: { decision: "pass", reason: "" },
      markdown,
      meta: reviewMeta,
      reverted: [],
      model: "sonnet",
      selectedBase: "rendered",
      originalMarkdown: markdown,
    }));
    await processArticle(job());
    const [metadata, lead] = (reviewMocks.reviewArticle.mock.calls[0][8] as string).split("\n\n");
    expect(JSON.parse(metadata)).toMatchObject({ title: meta.title });
    expect(lead.match(/^- .*/gm)).toEqual(['- "Which tasks will be automated next?"', '- "Concluding thoughts"']);
  });

  it("tells the reviewer which rows lost the colour the article's legend explains", async () => {
    reviewMocks.validateArticleDraft.mockResolvedValue(result([]));
    const legend = "Color scale: green = most credible, red = least";
    reviewMocks.buildSourceEvidence.mockResolvedValue({
      extraction: { ...extractionOf({}), body: `${body}\n\n${legend}` },
      rawHtml: `<table><tr><td style="background-color:#d9ead3">Rank</td><td>32</td></tr></table><p>${legend}</p>`,
      manifest,
    });
    await processArticle(job());
    expect(reviewMocks.reviewArticle.mock.calls[0][8]).toContain('- "Rank": #d9ead3');
  });

  it("writes the article with the row fixed and flagged when only table errors survive every round", async () => {
    reviewMocks.validateArticleDraft.mockImplementation(async (_path: string, draft: string) =>
      result(draft.includes("| Alpha | 32 | Tinker default |") ? [tableError] : []),
    );

    await processArticle(job());

    expect(reviewMocks.reviewArticle).toHaveBeenCalledTimes(3);
    // The stub first, then the article written over it.
    expect(relayMocks.createRelayDoc).toHaveBeenCalledTimes(2);
    const written: string = relayMocks.createRelayDoc.mock.calls.at(-1)![1];
    expect(written).toContain(
      "| Alpha | 32 \\| Tinker default {>>Importer: this row had 3 cells but the table has 2, so the last 2 were joined into this cell. Check it against the source.<<} |",
    );
    expect(written).toContain("| Rank | 32 |");
  });

  it("still discards the import when other errors remain beside the table", async () => {
    reviewMocks.validateArticleDraft.mockImplementation(async (_path: string, draft: string) =>
      result(draft.includes("| Alpha | 32 | Tinker default |") ? [tableError, otherError] : [otherError]),
    );

    await expect(processArticle(job())).rejects.toThrow("invalid");
    expectOnlyTheStub();
  });

  it("still discards the import when the forced table fails re-validation", async () => {
    reviewMocks.validateArticleDraft.mockImplementation(async () => result([tableError]));

    await expect(processArticle(job())).rejects.toThrow("invalid");
    expectOnlyTheStub();
    // Initial, after each of the three review passes, and after the forced repair.
    expect(reviewMocks.validateArticleDraft).toHaveBeenCalledTimes(5);
  });

  // Prevents: every import with an image failing as image-not-found (jobs
  // 2de42ab2, 933fbd9c), because validation was not told the image exists.
  it("tells every validation which images it uploaded", async () => {
    const sent: string[][] = [];
    reviewMocks.validateArticleDraft.mockImplementation(async (_path: string, _draft: string, options: { attachments?: Iterable<string> }) => {
      sent.push([...(options.attachments ?? [])]);
      return result([]);
    });
    reviewMocks.buildSourceEvidence.mockResolvedValue({
      extraction: {
        meta,
        body: `${"Intro paragraph. ".repeat(20)}\n\n![A figure](https://example.com/fig.png)`,
        siteName: "Example",
        linkedOut: false,
        assessment: { flags: [] },
        via: "readability",
        images: [],
      },
      manifest: { fetched_at: "2026-10-01T00:00:00.000Z", source_kind: "live", media_type: "html" },
    });
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");
    fetchMocks.fetchRawBytes.mockResolvedValue({ bytes: png, contentType: "image/png" });
    relayMocks.createRelayAttachment.mockResolvedValue({});

    await processArticle(job());

    const image = (relayMocks.createRelayAttachment.mock.calls[0][1] as string).replace(/^\//, "");
    expect(relayMocks.createRelayDoc.mock.calls.at(-1)![1]).toContain(`![[${image}|A figure]]`);
    expect(sent.length).toBeGreaterThan(0);
    for (const attachments of sent) expect(attachments).toEqual([image]);
  });
});
