import { afterEach, describe, it, expect, vi } from "vitest";
import {
  extractHtmlMeta,
  dateFromUrl,
  yearFromUrl,
  looksLikePdf,
  isValidYmd,
  fetchRenderedHtml,
  fetchFirstHtml,
  looksLikeBotWall,
} from "./fetch";

vi.mock("./ssrf", () => ({ assertPublicUrl: vi.fn(), publicOnlyDispatcher: undefined, SsrfError: class SsrfError extends Error {} }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const buf = (s: string): ArrayBuffer => new TextEncoder().encode(s).buffer;

describe("dateFromUrl", () => {
  it("extracts a real date embedded in the URL path", () => {
    expect(dateFromUrl("https://site.com/2017/02/14/post")).toBe("2017-02-14");
    expect(dateFromUrl("https://site.com/2016/09/post")).toBe("2016-09-01");
  });

  it("rejects path segments that aren't valid months/days (issue/volume numbers)", () => {
    expect(dateFromUrl("https://site.com/2020/45/thing")).toBe("");
    expect(dateFromUrl("https://site.com/2020/13/article")).toBe("");
    expect(dateFromUrl("https://site.com/no/date/here")).toBe("");
  });
});

describe("yearFromUrl", () => {
  it("extracts a standalone year path segment (proceedings-style URLs)", () => {
    expect(
      yearFromUrl(
        "https://proceedings.neurips.cc/paper_files/paper/2017/file/abc-Paper.pdf",
      ),
    ).toBe("2017-01-01");
    expect(yearFromUrl("https://x.org/reports/2021")).toBe("2021-01-01");
  });

  it("does not match year-like substrings that aren't standalone segments", () => {
    expect(yearFromUrl("https://x.org/files/v2017final.pdf")).toBe("");
    expect(yearFromUrl("https://x.org/paper/12345/file.pdf")).toBe("");
    expect(yearFromUrl("https://x.org/no/year/here")).toBe("");
  });
});

describe("extractHtmlMeta", () => {
  it("extracts og:title, author, published date, and description", () => {
    const html = `<html><head>
      <title>Fallback Title - Site</title>
      <meta property="og:title" content="Real Title" />
      <meta name="author" content="Jane Doe" />
      <meta property="article:published_time" content="2020-01-15T08:00:00Z" />
      <meta property="og:description" content="A description." />
    </head><body></body></html>`;

    const meta = extractHtmlMeta(html);
    expect(meta.title).toBe("Real Title");
    expect(meta.author).toEqual(["Jane Doe"]);
    expect(meta.published).toBe("2020-01-15");
    expect(meta.description).toBe("A description.");
  });

  it("falls back to <title> tag and handles reversed attribute order", () => {
    const html = `<head>
      <title>Only Title</title>
      <meta content="2021-03-01" property="article:published_time">
    </head>`;
    const meta = extractHtmlMeta(html);
    expect(meta.title).toBe("Only Title");
    expect(meta.published).toBe("2021-03-01");
  });

  it("reads repeated citation_author tags in either attribute order", () => {
    const html = `<head>
      <meta name="citation_author" content="Doe, Jane">
      <meta content="Smith, John" name="citation_author">
    </head>`;
    // "Last, First" is flipped; content-first attribute order must not be dropped.
    expect(extractHtmlMeta(html).author).toEqual(["Jane Doe", "John Smith"]);
  });

  it("reads author and date from JSON-LD", () => {
    const html = `<head><script type="application/ld+json">
      {"@type": "BlogPosting", "headline": "LD Title",
       "author": [{"@type": "Person", "name": "Alice"}, {"@type": "Person", "name": "Bob"}],
       "datePublished": "2019-06-01T00:00:00Z"}
    </script></head>`;
    const meta = extractHtmlMeta(html);
    expect(meta.title).toBe("LD Title");
    expect(meta.author).toEqual(["Alice", "Bob"]);
    expect(meta.published).toBe("2019-06-01");
  });

  // Prevents: empty author on org pages — grab publication name for fallback
  it("extracts site name from og:site_name and JSON-LD publisher", () => {
    expect(
      extractHtmlMeta('<meta property="og:site_name" content="BlueDot Impact">')
        .siteName,
    ).toBe("BlueDot Impact");
    const ld = `<script type="application/ld+json">{"@type":"NewsArticle","publisher":{"@type":"Organization","name":"The Verge"}}</script>`;
    expect(extractHtmlMeta(ld).siteName).toBe("The Verge");
  });

  // Prevents: wrong publication YEAR from edit timestamps — a 2021 post edited
  // in 2023 was imported as published 2023-05-31. Modified time is a
  // modification date, not a publication date; leave published empty instead
  // (a curator can see that and fill it in).
  it("does NOT use modified time as the published date", () => {
    expect(
      extractHtmlMeta(
        '<meta property="article:modified_time" content="2022-05-09T10:00:00Z">',
      ).published,
    ).toBe("");
  });

  // Prevents: comment timestamps read as the publish date — a bare <time> is
  // only trusted when it's the page's single time element.
  it("uses a lone <time datetime> but not one among many", () => {
    expect(
      extractHtmlMeta('<time datetime="2021-04-07T20:12:00Z">7 Apr</time>')
        .published,
    ).toBe("2021-04-07");
    expect(
      extractHtmlMeta(
        '<time datetime="2021-04-07T20:12:00Z">post</time>' +
          '<time datetime="2023-05-31T00:00:00Z">comment</time>',
      ).published,
    ).toBe("");
  });

  // Prevents: mirror/AMP/tracking URLs cited as source_url — the page's own
  // canonical link is recovered for citation + duplicate detection.
  it("extracts the canonical URL when absolute", () => {
    expect(
      extractHtmlMeta(
        '<link rel="canonical" href="https://example.com/posts/abc" />',
      ).canonicalUrl,
    ).toBe("https://example.com/posts/abc");
    expect(
      extractHtmlMeta('<link href="https://example.com/x" rel="canonical">')
        .canonicalUrl,
    ).toBe("https://example.com/x");
    // relative canonicals are ignored (can't be trusted without a base URL)
    expect(
      extractHtmlMeta('<link rel="canonical" href="/posts/abc">').canonicalUrl,
    ).toBe("");
  });

  // Prevents: author field set to a URL (common with article:author pointing at a profile)
  it("ignores author values that are URLs", () => {
    const html = `<meta property="article:author" content="https://facebook.com/someone">`;
    expect(extractHtmlMeta(html).author).toEqual([]);
  });

  // Prevents: crash on malformed JSON-LD blocks
  it("survives malformed JSON-LD", () => {
    const html = `<script type="application/ld+json">{not json</script><title>T</title>`;
    expect(extractHtmlMeta(html).title).toBe("T");
  });

  it("decodes HTML entities in extracted values", () => {
    const html = `<meta property="og:title" content="Tom &amp; Jerry&#39;s Guide" />`;
    expect(extractHtmlMeta(html).title).toBe("Tom & Jerry's Guide");
  });
});

describe("looksLikePdf", () => {
  it("detects via content-type", () => {
    expect(looksLikePdf("application/pdf", buf("anything"))).toBe(true);
    expect(looksLikePdf("application/pdf; charset=binary", buf("x"))).toBe(true);
  });
  it("detects the %PDF- header, including a few junk bytes before it", () => {
    expect(looksLikePdf("", buf("%PDF-1.7\n…"))).toBe(true);
    expect(looksLikePdf("application/octet-stream", buf("\n\n %PDF-1.4"))).toBe(true);
  });
  it("is false for HTML / non-PDF content", () => {
    expect(looksLikePdf("text/html", buf("<!doctype html><html>…"))).toBe(false);
    expect(looksLikePdf("", buf("Just some text"))).toBe(false);
  });
});

describe("fetchRenderedHtml", () => {
  it("falls back to anonymous Jina when the authenticated balance is exhausted", async () => {
    vi.stubEnv("JINA_API_KEY", "depleted-key");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("insufficient balance", { status: 402 }))
      .mockResolvedValueOnce(new Response("<html>rendered</html>", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchRenderedHtml("https://example.com/article")).resolves.toBe("<html>rendered</html>");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer depleted-key");
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBeUndefined();
  });
});

describe("meta tag values", () => {
  // Prevents: a value ending at the first apostrophe ("Aoife O"), which a page
  // served through a renderer or the HTML serializer shows on every such name.
  it("ends a value at its own kind of quote", () => {
    const html = `<meta name="citation_author" content="O'Brien, Aoife">
      <meta name="citation_author" content="Priya D'Souza">
      <meta property="og:description" content="This post isn't short.">
      <meta content="It's a title" property="og:title">
      <meta name="author" content='Said "hello"'>`;
    const meta = extractHtmlMeta(html);
    expect(meta.author).toEqual(["Aoife O'Brien", "Priya D'Souza"]);
    expect(meta.description).toBe("This post isn't short.");
    expect(meta.title).toBe("It's a title");
    expect(extractHtmlMeta(`<meta name="author" content='Said "hello"'>`).author).toEqual(['Said "hello"']);
  });

  it("reads a non-breaking space in a value as a space", () => {
    expect(extractHtmlMeta(`<meta property="og:description" content="one&nbsp;two">`).description).toBe("one two");
  });
});

describe("normalizeDate hardening", () => {
  // Prevents: junk meta values fabricating plausible dates ("7" → 2001-06-30).
  it("rejects values without an explicit 4-digit year", () => {
    expect(extractHtmlMeta('<meta name="date" content="7">').published).toBe("");
    expect(extractHtmlMeta('<meta name="date" content="99">').published).toBe("");
    expect(extractHtmlMeta('<meta name="date" content="0">').published).toBe("");
  });

  it("still parses textual dates with a real year", () => {
    expect(
      extractHtmlMeta('<meta name="date" content="January 5, 2024">').published,
    ).toBe("2024-01-05");
  });

  // Prevents: JSON-LD dateModified reintroducing the wrong-year bug the
  // meta-tag chain already guards against.
  // Prevents: a Springer paper online since 2014-07-05 importing as 2014-12-01,
  // its journal issue with a made-up day.
  it("prefers an earlier online date over the journal issue date", () => {
    const html = `<meta name="citation_publication_date" content="2014/12">
      <meta name="citation_online_date" content="2014/07/05">`;
    expect(extractHtmlMeta(html).published).toBe("2014-07-05");
    expect(
      extractHtmlMeta(`<meta name="citation_publication_date" content="2014">
        <meta name="citation_online_date" content="2014/07/05">`).published,
    ).toBe("2014-07-05");
  });

  // arXiv's citation_online_date is the latest revision, years after the paper.
  it("keeps the original date when the online date is a later revision", () => {
    const html = `<meta name="citation_date" content="2017/06/12">
      <meta name="citation_online_date" content="2023/02/01">`;
    expect(extractHtmlMeta(html).published).toBe("2017-06-12");
  });

  it("does not use an online date alone, since it may be a revision", () => {
    expect(extractHtmlMeta('<meta name="citation_online_date" content="2019/03/04">').published).toBe("");
  });

  it("keeps the fuller date when both name the same month", () => {
    const html = `<meta name="citation_publication_date" content="2014/12/15">
      <meta name="citation_online_date" content="2014/12">`;
    expect(extractHtmlMeta(html).published).toBe("2014-12-15");
  });

  // Prevents: "2024 Spring" being dropped and "2020/12" gaining a
  // day the source never stated.
  it("keeps a partial date at the precision the source states", () => {
    const published = (content: string) =>
      extractHtmlMeta(`<meta name="citation_publication_date" content="${content}">`).published;
    expect(published("2020/12")).toBe("2020-12");
    expect(published("2020-3")).toBe("2020-03");
    expect(published("1998")).toBe("1998");
    expect(published("2024 Spring")).toBe("2024");
    expect(published("2024 Mar")).toBe("2024-03");
    expect(published("September, 2020")).toBe("2020-09");
    expect(published("March 2021")).toBe("2021-03");
  });

  it("does not read a partial date out of nonsense", () => {
    const published = (content: string) =>
      extractHtmlMeta(`<meta name="citation_publication_date" content="${content}">`).published;
    expect(published("2020/13")).toBe("");
    expect(published("1066")).toBe("");
  });

  it("ignores JSON-LD dateModified as a published date", () => {
    const ld = `<script type="application/ld+json">{"@type":"BlogPosting","dateModified":"2023-05-31"}</script>`;
    expect(extractHtmlMeta(ld).published).toBe("");
    const ld2 = `<script type="application/ld+json">{"@type":"BlogPosting","datePublished":"2021-04-07"}</script>`;
    expect(extractHtmlMeta(ld2).published).toBe("2021-04-07");
  });

  it("uses the date of a JSON-LD page only when no article has one", () => {
    const page = '{"@type":["WebPage","FAQPage"],"datePublished":"2024-12-17T16:00:05+00:00"}';
    const ld = (nodes: string) => `<script type="application/ld+json">{"@graph":[${nodes}]}</script>`;
    expect(extractHtmlMeta(ld(page)).published).toBe("2024-12-17");
    expect(extractHtmlMeta(ld(`${page},{"@type":"Article","datePublished":"2021-04-07"}`)).published).toBe("2021-04-07");
    expect(extractHtmlMeta(ld('{"@type":"Event","datePublished":"2024-12-17"}')).published).toBe("");
  });
});

describe("isValidYmd — real-calendar validation (adversarial probe)", () => {
  // Prevents: Feb 30 / Apr 31 landing UNQUOTED in YAML frontmatter, where
  // parsers silently roll them to the next month (2024-02-30 → 2024-03-01).
  it("rejects impossible days of month", () => {
    expect(isValidYmd("2024", "02", "30")).toBe(false);
    expect(isValidYmd("2024", "04", "31")).toBe(false);
    expect(isValidYmd("2021", "02", "31")).toBe(false);
    expect(isValidYmd("2023", "02", "29")).toBe(false); // non-leap year
  });
  it("still accepts real dates including leap days", () => {
    expect(isValidYmd("2024", "02", "29")).toBe(true); // leap year
    expect(isValidYmd("2024", "12", "31")).toBe(true);
    expect(isValidYmd("1990", "01", "01")).toBe(true);
  });
});

describe("looksLikeBotWall", () => {
  it("flags challenge interstitials and near-empty pages", () => {
    expect(looksLikeBotWall("<html><head><title>Just a moment...</title></head><body>Verifying you are human.</body></html>")).toBe(true);
    expect(looksLikeBotWall('<html><body><div id="root"></div><script>' + "x".repeat(5000) + "</script></body></html>")).toBe(true);
  });

  it("passes a page with real text, even one that mentions access denial", () => {
    const article = `<html><body><article><h1>Access denied: why APIs refuse</h1><p>${"Real article prose. ".repeat(150)}</p></article></body></html>`;
    expect(looksLikeBotWall(article)).toBe(false);
  });
});

describe("fetchFirstHtml", () => {
  const page = (body: string) => new Response(body, { status: 200, headers: { "content-type": "text/html" } });
  const article = `<html><body><article>${"Mirror article text. ".repeat(50)}</article></body></html>`;

  it("treats a 200 bot wall as a failed candidate and tries the next one", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url.includes("lesswrong") ? page("<html><body>Just a moment... checking your browser</body></html>") : page(article),
    );
    vi.stubGlobal("fetch", fetchMock);

    const got = await fetchFirstHtml(["https://www.lesswrong.com/posts/x/y", "https://www.greaterwrong.com/posts/x/y"]);
    expect(got.url).toBe("https://www.greaterwrong.com/posts/x/y");
    expect(got.html).toBe(article);
  });

  it("reports the source as bot-walled when every candidate is walled", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => page("<html><body>Just a moment...</body></html>")));
    await expect(fetchFirstHtml(["https://www.lesswrong.com/posts/x/y"])).rejects.toThrow(/bot-walled.*try a mirror/i);
  });
});
