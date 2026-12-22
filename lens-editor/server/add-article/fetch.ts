import { assertPublicUrl, publicOnlyDispatcher, SsrfError } from "./ssrf";
import { fetchBytesWithTimeout } from "../fetch-timeout";

const FETCH_TIMEOUT_MS = 30_000;
const RENDER_TIMEOUT_MS = 60_000;
// Heavy interactive pages (e.g. distill.pub with inline assets) can be large.
const MAX_HTML_BYTES = 32 * 1024 * 1024; // 32MB
const MAX_REDIRECTS = 5;

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/**
 * Follow redirects manually (re-validating the SSRF guard on every hop —
 * `redirect: 'follow'` would let an allowed page bounce to an internal host
 * without re-validation) and return the final response's raw bytes + content
 * type. Shared by the HTML and PDF fetchers. Throws on non-OK or oversized
 * responses. `signal` is the per-job deadline/cancel signal.
 */
async function fetchFollowingRedirects(
  url: string,
  accept: string,
  signal?: AbortSignal,
  maxBytes: number = MAX_HTML_BYTES,
): Promise<{ bytes: ArrayBuffer; contentType: string; finalUrl: string }> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicUrl(current);
    const resp = await fetchBytesWithTimeout(current, {
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: accept,
        "Accept-Language": "en-US,en;q=0.9",
      },
      timeoutMs: FETCH_TIMEOUT_MS,
      signal,
      maxBytes,
      // Re-checks the address at connect time (DNS rebinding).
      dispatcher: publicOnlyDispatcher,
    }).catch((err: unknown) => {
      // A connect-time refusal arrives as fetch's TypeError("fetch failed")
      // with the SsrfError as its cause; surface the SsrfError so callers
      // (e.g. import_attachment's 400) recognise it.
      const cause = (err as { cause?: unknown } | null)?.cause;
      throw cause instanceof SsrfError ? cause : err;
    });

    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get("location");
      if (!location) {
        throw new Error(`Redirect ${resp.status} with no Location header`);
      }
      current = new URL(location, current).href; // resolve relative redirects
      continue;
    }

    if (!resp.ok) {
      throw new Error(`Fetch failed: ${resp.status} ${resp.statusText}`);
    }
    if (resp.bytes.byteLength > maxBytes) {
      throw new Error(`Page too large: ${resp.bytes.byteLength} bytes`);
    }
    return {
      bytes: resp.bytes,
      contentType: resp.headers.get("content-type") || "",
      finalUrl: current,
    };
  }
  throw new Error(`Too many redirects (>${MAX_REDIRECTS}) for ${url}`);
}

/** Fetch the raw HTML of an article page. */
export async function fetchRawHtml(
  url: string,
  signal?: AbortSignal,
): Promise<string> {
  const { bytes } = await fetchFollowingRedirects(
    url,
    "text/html,application/xhtml+xml",
    signal,
  );
  return new TextDecoder("utf-8").decode(bytes);
}

/** Fetch raw bytes + content type for a binary resource (e.g. a PDF), using the
 *  same SSRF/redirect/size guards as fetchRawHtml. */
export async function fetchRawBytes(
  url: string,
  signal?: AbortSignal,
  opts: { accept?: string; maxBytes?: number } = {},
): Promise<{ bytes: ArrayBuffer; contentType: string; finalUrl: string }> {
  // Prefer HTML (most single-candidate URLs are pages) but accept a PDF or
  // anything else — the caller sniffs the result and branches.
  return fetchFollowingRedirects(
    url,
    opts.accept ?? "text/html,application/xhtml+xml,application/pdf,*/*",
    signal,
    opts.maxBytes,
  );
}

/** Detect a PDF by response content type or a `%PDF-` header. Scans the first
 *  1KB because some files have whitespace/junk before the header. */
export function looksLikePdf(contentType: string, bytes: ArrayBuffer): boolean {
  if (/application\/pdf/i.test(contentType)) return true;
  const head = new TextDecoder("latin1").decode(new Uint8Array(bytes).slice(0, 1024));
  return head.includes("%PDF-");
}

// Bot-challenge / access-denied interstitials sometimes return HTTP 200 (or are
// returned by the render API for blocked sites). They must fail honestly, not
// be written as a fake article. High confidence = short body + a strong marker.
const BLOCK_PAGE_RE =
  /(performing security verification|verify you are (not )?a (human|bot)|checking your browser|just a moment|enable javascript and cookies to continue|access denied|attention required|error 101[0-9]|cf-browser-verification|please (verify|confirm) you are a human|requests from your browser)/i;

export function looksLikeBlockPage(body: string): boolean {
  return body.length < 2000 && BLOCK_PAGE_RE.test(body);
}

/** The shortest article the importer accepts, in characters: below this the
 *  extraction almost certainly failed (empty or wrong container). A fetched
 *  page with less visible text than this cannot hold an article. */
export const MIN_ARTICLE_CHARS = 200;

/** The visible text of an HTML page: no scripts, styles or tags. */
export function visibleText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]*>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Whether a fetched page is a bot wall rather than the article: a challenge or
 * access-denied interstitial, or a near-empty body. Sites answer such pages
 * with HTTP 200 (LessWrong sends ~100 chars to datacenter IPs), so a fetch that
 * "succeeded" must still be treated as failed and the next mirror tried.
 */
export function looksLikeBotWall(html: string): boolean {
  const text = visibleText(html);
  return text.length < MIN_ARTICLE_CHARS || looksLikeBlockPage(text);
}

/** Every fetch of the source returned a bot wall instead of the article. */
export class BotWallError extends Error {
  constructor(readonly urls: string[]) {
    super(
      `Source is bot-walled: ${urls.join(", ")} returned a bot-verification or near-empty page ` +
        "instead of the article. Try a mirror or an archived copy of it.",
    );
    this.name = "BotWallError";
  }
}

/**
 * Fetch the first candidate URL that returns usable HTML. Used with an
 * adapter's `resolveFetchUrls` (e.g. try arxiv.org/html, then ar5iv). A bot
 * wall (see `looksLikeBotWall`) counts as a failed candidate. Throws the last
 * error if every candidate fails.
 */
export async function fetchFirstHtml(
  urls: string[],
  signal?: AbortSignal,
): Promise<{ html: string; url: string }> {
  let lastErr: unknown = new Error("No candidate URLs to fetch");
  for (const u of urls) {
    try {
      const html = await fetchRawHtml(u, signal);
      if (looksLikeBotWall(html)) {
        lastErr = new BotWallError([u]);
        continue;
      }
      return { html, url: u };
    } catch (err) {
      lastErr = err;
      if (signal?.aborted) break; // job cancelled/timed out — stop trying mirrors
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/**
 * Fetch the *rendered* HTML of a page via the Jina Reader browser engine
 * (X-Return-Format: html). Used as the canonical input for every HTML import:
 * Jina renders the page (from its own network)
 * and returns the post-JS DOM, which we then run our deterministic extractor
 * over — "buy the rendering, own the extraction". SSRF: we still validate the
 * target is a public http(s) URL before handing it off.
 */
let warnedNoJinaKey = false;
let warnedJinaBalance = false;

export async function fetchRenderedHtml(
  url: string,
  signal?: AbortSignal,
): Promise<string> {
  await assertPublicUrl(url);
  const headers: Record<string, string> = {
    Accept: "text/html",
    "X-Return-Format": "html",
    "X-Timeout": "45",
  };
  if (process.env.JINA_API_KEY) {
    headers.Authorization = `Bearer ${process.env.JINA_API_KEY}`;
  } else if (!warnedNoJinaKey) {
    // Anonymous Jina requests hit a far lower rate limit and get queued/starved
    // under load — in production this manifested as bot-blocked sites hanging.
    warnedNoJinaKey = true;
    console.warn(
      "[add-article] JINA_API_KEY is not set — render-tier fetches run against " +
        "Jina's anonymous rate limit and may be throttled or starved. Set it in .env.",
    );
  }
  const endpoint = `https://r.jina.ai/${encodeURIComponent(url)}`;
  let usedAuthenticatedRequest = Boolean(process.env.JINA_API_KEY);
  let resp = await fetchBytesWithTimeout(endpoint, {
    headers,
    timeoutMs: RENDER_TIMEOUT_MS,
    signal,
    maxBytes: MAX_HTML_BYTES,
  });
  if (resp.status === 402 && usedAuthenticatedRequest) {
    if (!warnedJinaBalance) {
      warnedJinaBalance = true;
      console.warn(
        "[add-article] Jina API balance is exhausted (402); retrying through " +
          "the anonymous Jina Reader tier.",
      );
    }
    const anonymousHeaders = { ...headers };
    delete anonymousHeaders.Authorization;
    usedAuthenticatedRequest = false;
    resp = await fetchBytesWithTimeout(endpoint, {
      headers: anonymousHeaders,
      timeoutMs: RENDER_TIMEOUT_MS,
      signal,
      maxBytes: MAX_HTML_BYTES,
    });
  }
  if (resp.status === 429) {
    throw new Error(
      usedAuthenticatedRequest
        ? "Render fetch rate-limited by Jina (429) — retry later."
        : "Render fetch rate-limited by Jina (429) — set JINA_API_KEY to raise the limit.",
    );
  }
  if (!resp.ok) {
    throw new Error(`Render fetch failed: ${resp.status} ${resp.statusText}`);
  }
  if (resp.bytes.byteLength > MAX_HTML_BYTES) {
    throw new Error(`Rendered page too large: ${resp.bytes.byteLength} bytes`);
  }
  return new TextDecoder("utf-8").decode(resp.bytes);
}

export interface HtmlMeta {
  title: string;
  author: string[];
  published: string;
  description: string;
  /** Publication / site name (og:site_name, JSON-LD publisher) — author fallback */
  siteName: string;
  /** The page's own canonical URL (<link rel="canonical">), "" if absent. Lets
   *  a mirror/AMP/tracking-parameter URL resolve to the URL the site itself
   *  considers authoritative — used for source_url and duplicate detection. */
  canonicalUrl: string;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

/** Find <meta property|name="key" content="..."> regardless of attribute order */
function metaContent(html: string, key: string): string {
  return metaContentAll(html, key)[0] ?? "";
}

/** All values for a repeated meta tag (e.g. multiple citation_author tags),
 *  regardless of attribute order. */
function metaContentAll(html: string, key: string): string[] {
  // The value ends at its own kind of quote: an apostrophe is not the end of a
  // double-quoted name ("Aoife O'Brien").
  const value = `content=(?:"([^"]*)"|'([^']*)')`;
  const res = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${key}["'][^>]+${value}`, "gi"),
    new RegExp(`<meta[^>]+${value}[^>]+(?:property|name)=["']${key}["']`, "gi"),
  ];
  const out: string[] = [];
  for (const re of res) {
    for (const m of html.matchAll(re)) {
      const v = decodeEntities((m[1] ?? m[2] ?? "").trim());
      if (v) out.push(v);
    }
  }
  return out;
}

/** "Last, First" → "First Last" (citation_author convention); else unchanged. */
function flipCommaName(s: string): string {
  const m = s.match(/^([^,]+),\s*([^,]+)$/);
  return m ? `${m[2].trim()} ${m[1].trim()}` : s;
}

/** True if (year, month, day) strings form a REAL calendar date. Guards
 *  against URL/issue numbers and corrupt PDF dates producing invalid dates
 *  that land, unquoted, in the YAML frontmatter. Round-trips through Date
 *  because a range check alone accepts impossible days (Feb 30, Apr 31, Feb 29
 *  in non-leap years) — and YAML parsers silently roll those to the next month
 *  (2024-02-30 → 2024-03-01), so the stored and parsed dates disagree. */
export function isValidYmd(y: string, mo: string, d: string): boolean {
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (year < 1990 || year > 2100) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** "2020/12", "2024 Mar", "September, 2020" or a bare or seasonal year ("2024",
 *  "2024 Spring") at the precision it states: "2020-12", "2024-03", "2024". A
 *  day or month the source never gave would be a made-up date. "" when `s` is
 *  anything else. */
function partialDate(s: string): string {
  const numeric = s.match(/^(\d{4})(?:[-/](\d{1,2}))?(?:\s+(?:spring|summer|fall|autumn|winter))?$/i);
  if (numeric && isValidYmd(numeric[1], numeric[2] || "1", "1")) {
    return numeric[2] ? `${numeric[1]}-${numeric[2].padStart(2, "0")}` : numeric[1];
  }
  const named = s.match(/^(\d{4})\s+([a-z]{3,9})\.?$/i) ?? s.match(/^([a-z]{3,9})\.?[\s,]+(\d{4})$/i);
  if (!named) return "";
  const [year, word] = /^\d/.test(named[1]) ? [named[1], named[2]] : [named[2], named[1]];
  const month = MONTHS.findIndex((m) => m.startsWith(word.toLowerCase())) + 1;
  if (month === 0 || !isValidYmd(year, "1", "1")) return "";
  return `${year}-${String(month).padStart(2, "0")}`;
}

/** Normalize a date string to YYYY-MM-DD (ISO, slashed, or parseable text), or
 *  to YYYY-MM / YYYY when that is all the source states. */
export function normalizeDate(s: string): string {
  if (!s) return "";
  const m = s.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m && isValidYmd(m[1], m[2], m[3])) {
    return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
  }
  const partial = partialDate(s.trim());
  if (partial) return partial;
  // Textual dates ("January 1, 2024") via Date.parse — but only when the
  // string actually contains a 4-digit year (Date.parse("7") fabricates
  // 2001-06-30), and only if the result is a sane calendar date. Use LOCAL
  // components: date-only text parses as local midnight, so UTC components
  // would be off by one east of Greenwich.
  if (!/\b(19|20)\d{2}\b/.test(s)) return "";
  const t = Date.parse(s.replace(/\b(\d{1,2})(?:st|nd|rd|th)\b/i, "$1"));
  if (Number.isNaN(t)) return "";
  const d = new Date(t);
  const y = String(d.getFullYear());
  const mo = String(d.getMonth() + 1);
  const day = String(d.getDate());
  if (!isValidYmd(y, mo, day)) return "";
  return `${y}-${mo.padStart(2, "0")}-${day.padStart(2, "0")}`;
}

/** `date`, or "" when it is yesterday or later: more likely a page's clock, a
 *  file made on request or a coming event than the date of publication.
 *  Yesterday counts because the page may be in another time zone. */
export function settledDate(date: string, today = new Date()): string {
  return date < new Date(today.getTime() - 86_400_000).toISOString().slice(0, 10) ? date : "";
}

/** Date embedded in a URL path, e.g. /2017/02/14/ or /2016/09/. */
export function dateFromUrl(url: string): string {
  try {
    const m = new URL(url).pathname.match(
      /\/(\d{4})\/(\d{1,2})(?:\/(\d{1,2}))?(?=\/|$|[-_])/,
    );
    if (m && isValidYmd(m[1], m[2], m[3] || "01")) {
      return `${m[1]}-${m[2].padStart(2, "0")}-${(m[3] || "01").padStart(2, "0")}`;
    }
  } catch {
    /* ignore */
  }
  return "";
}

/** A standalone 4-digit year path segment (e.g. ".../paper/2017/file/...") →
 *  "YYYY-01-01". Weaker than a full date but a useful fallback for
 *  proceedings-style URLs whose only date hint is the publication year. */
export function yearFromUrl(url: string): string {
  try {
    const m = new URL(url).pathname.match(/\/((?:19|20)\d{2})(?=\/|$)/);
    if (m) return `${m[1]}-01-01`;
  } catch {
    /* ignore */
  }
  return "";
}

/**
 * Best-effort metadata extraction from HTML meta tags and JSON-LD.
 * Claude refines this later with full page context — this only seeds meta.json.
 */
/** href of `<link rel="canonical">` when it is an absolute http(s) URL. */
function canonicalFromHtml(html: string): string {
  const patterns = [
    /<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i,
    /<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i,
  ];
  for (const p of patterns) {
    const m = html.match(p);
    if (!m?.[1]) continue;
    try {
      const u = new URL(decodeEntities(m[1].trim()));
      if (u.protocol === "http:" || u.protocol === "https:") return u.href;
    } catch {
      /* relative or malformed canonical — ignore */
    }
  }
  return "";
}

/**
 * A paper's date from its citation tags. A journal's `citation_publication_date`
 * is the ISSUE ("2014/12" for a paper online since 2014-07-05), so an earlier
 * `citation_online_date` is the real one. Only an earlier one: on arXiv
 * `citation_online_date` is the latest revision and `citation_date` the original.
 */
function citationDate(html: string): string {
  const issue = normalizeDate(
    metaContent(html, "citation_publication_date") || metaContent(html, "citation_date"),
  );
  const online = normalizeDate(metaContent(html, "citation_online_date"));
  if (!online || !issue || issue.startsWith(online)) return issue;
  // An issue dated by year or month alone contains the online date: take the fuller one.
  return online < issue || online.startsWith(issue) ? online : issue;
}

export function extractHtmlMeta(html: string): HtmlMeta {
  const meta: HtmlMeta = {
    title: "",
    author: [],
    published: "",
    description: "",
    siteName: "",
    canonicalUrl: canonicalFromHtml(html),
  };

  meta.title =
    metaContent(html, "og:title") || metaContent(html, "twitter:title");
  if (!meta.title) {
    const m = html.match(/<title[^>]*>([^<]*)<\/title>/i);
    if (m) meta.title = decodeEntities(m[1].trim());
  }

  // Academic pages emit one <meta name="citation_author"> per author.
  const citationAuthors = metaContentAll(html, "citation_author").map(flipCommaName);
  if (citationAuthors.length > 0) {
    meta.author = citationAuthors;
  } else {
    const author =
      metaContent(html, "author") ||
      metaContent(html, "article:author") ||
      metaContent(html, "parsely-author");
    if (author && !author.startsWith("http")) {
      meta.author = author
        .split(/,| and |;/)
        .map((a) => a.trim())
        .filter(Boolean);
    }
  }

  // Publication-date tags only. article:modified_time / og:updated_time are
  // deliberately NOT in this chain — a modification date can trail publication
  // by years (a 2021 post edited in 2023 was imported as published 2023), and a
  // wrong year is worse than an empty date (which a curator can see and fill in).
  const published =
    metaContent(html, "article:published_time") ||
    metaContent(html, "datePublished") ||
    citationDate(html) ||
    metaContent(html, "parsely-pub-date") ||
    metaContent(html, "sailthru.date") ||
    metaContent(html, "dc.date.issued") ||
    metaContent(html, "dc.date") ||
    metaContent(html, "date");
  meta.published = normalizeDate(published);
  if (!meta.published) {
    // A bare <time datetime> is only trustworthy when it's the page's SINGLE
    // time element (a blog post's date line). On comment-bearing pages (forums,
    // mirrors) the first <time> is often a comment timestamp.
    const times = [...html.matchAll(/<time[^>]+datetime=["']([^"']+)["']/gi)];
    if (times.length === 1) meta.published = normalizeDate(times[0][1]);
  }

  meta.description =
    metaContent(html, "og:description") || metaContent(html, "description");

  meta.siteName =
    metaContent(html, "og:site_name") ||
    metaContent(html, "application-name");

  // JSON-LD often has the most reliable author/date info. Many sites describe
  // only the page, not an article; its date is used when nothing else has one.
  let pageDate = "";
  const jsonLdBlocks = html.matchAll(
    /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  );
  for (const block of jsonLdBlocks) {
    try {
      const data = JSON.parse(block[1]);
      const nodes = Array.isArray(data) ? data : data["@graph"] || [data];
      for (const node of nodes) {
        if (!node || typeof node !== "object") continue;
        const type = String(node["@type"] ?? "");
        // datePublished ONLY — dateModified is an edit stamp, and using it
        // reintroduces the wrong-year bug the meta-tag chain above documents
        // (a 2021 post edited in 2023 importing as published 2023).
        const ldDate = typeof node.datePublished === "string" ? normalizeDate(node.datePublished) : "";
        if (/Page\b/.test(type)) pageDate ||= ldDate;
        if (!/Article|BlogPosting|NewsArticle/i.test(type)) continue;
        if (meta.author.length === 0 && node.author) {
          const authors = Array.isArray(node.author)
            ? node.author
            : [node.author];
          meta.author = authors
            .map((a: unknown) =>
              typeof a === "string"
                ? a
                : ((a as { name?: string })?.name ?? ""),
            )
            .filter(Boolean);
        }
        meta.published ||= ldDate;
        if (!meta.siteName && node.publisher) {
          const pub =
            typeof node.publisher === "string"
              ? node.publisher
              : ((node.publisher as { name?: string })?.name ?? "");
          if (pub) meta.siteName = pub;
        }
        if (!meta.title && typeof node.headline === "string") {
          meta.title = node.headline;
        }
      }
    } catch {
      // ignore malformed JSON-LD
    }
  }
  meta.published ||= pageDate;

  return meta;
}
