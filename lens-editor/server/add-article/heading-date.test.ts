import { describe, it, expect } from "vitest";
import { extractArticle } from "./extract";
import { dateBesideHeading } from "./heading-date";

const URL_ = "https://example.org/post";
const TODAY = new Date("2026-12-22T12:00:00Z");
const page = (main: string, head = "") =>
  `<!doctype html><html><head><title>T</title>${head}</head><body><main>${main}</main></body></html>`;
const BODY = `<article>${"<p>Real article body, with enough words to count as an article. </p>".repeat(200)}</article>`;
const beside = (main: string) => dateBesideHeading(page(main), TODAY);

// The markup around the headings of four articles imported with the import
// date (22 Dec 2026), cut down. OpenAI's pages carry the date in no tag;
// Anthropic's gained one after that import.
const OPENAI_HERO = `<div class="flex justify-center"><p class="text-meta text-primary-100">April 15, 2025</p>
  <a href="/research/index/publication/">Publication</a><a href="/news/safety-alignment/">Safety and Alignment</a></div>
  <div class=""><h1 data-article-hero-copy-region="headline">Our updated Preparedness Framework</h1></div>`;
const OPENAI_MESH_HERO = `<div data-cloud-mesh-copy="true"><p class="mb-6 text-meta">August 26, 2026</p>
  <h1 data-cloud-mesh-title="true">The Hugging Face incident and the road ahead</h1></div>
  <div class="chart"><time datetime="2026-05-12">May 12</time><time datetime="2026-06-26">2026-06-26</time></div>`;
const ANTHROPIC_OLD_HERO = `<div class="PostDetail__header"><div class="PostDetail__subjects"><span>Announcements</span></div>
  <h1 class="headline-1">Core Views on AI Safety: When, Why, What, and How</h1><div class="body-3 agate">Mar 8, 2023</div></div>`;
const ANTHROPIC_TAG = `<meta property="article:published_time" content="2023-03-08T00:00:00.000Z"/><meta property="article:modified_time" content="2026-10-09T04:43:59.000Z"/>`;

// These go through extractArticle, because the extractors it uses make their own
// guess at a date.
describe("the date of an imported page", () => {
  const published = async (html: string, url: string) => (await extractArticle(html, url)).meta.published;

  it("OpenAI: the date above the heading", async () => {
    expect(await published(page(OPENAI_HERO + BODY), "https://openai.com/index/updating-our-preparedness-framework/")).toBe("2025-04-15");
    expect(await published(page(OPENAI_HERO.replace("April 15, 2025", "December 20, 2024") + BODY), "https://openai.com/index/deliberative-alignment/")).toBe("2024-12-20");
  });

  it("OpenAI: not a date in a chart below the heading", async () => {
    const far = `<p>${"Words between the heading and the chart. ".repeat(20)}</p>`;
    const html = page(OPENAI_MESH_HERO.replace('<div class="chart">', `${far}<div class="chart">`) + BODY);
    expect(await published(html, "https://openai.com/index/hugging-face-incident-and-the-road-ahead/")).toBe("2026-08-26");
  });

  it("Anthropic: from the page's tag, and from beside the heading before it had one", async () => {
    const url = "https://www.anthropic.com/news/core-views-on-ai-safety";
    expect(await published(page(`<h1>Core views</h1>${BODY}`, ANTHROPIC_TAG), url)).toBe("2023-03-08");
    expect(await published(page(ANTHROPIC_OLD_HERO + BODY), url)).toBe("2023-03-08");
  });

  it("a tag wins over the date beside the heading", async () => {
    expect(await published(page(OPENAI_HERO + BODY, ANTHROPIC_TAG), URL_)).toBe("2023-03-08");
  });

  // Prevents: an undated page imported as published today
  it("is blank when the page states none", async () => {
    expect(await published(page(`<h1>Principal Doctrines</h1>${BODY}`), "https://classics.example.org/princdoc.html")).toBe("");
  });

  it("is blank when the only dates are of something else", async () => {
    const comments = '<div><time datetime="2024-03-01">March 1</time> A comment.</div><div><time datetime="2024-03-02">March 2</time> A comment.</div>';
    for (const main of [
      `<h1>T</h1>${BODY}${comments}`,
      `<h1>T</h1><p>On October 7, 2023 it broke.</p>${BODY}`,
      `<h1>T</h1><p>Updated on: August 26, 2026</p>${BODY}`,
      `<h1>T</h1><a href="/other"><span>August 26, 2026</span></a>${BODY}`,
    ]) {
      expect(await published(page(main), URL_), main.slice(0, 60)).toBe("");
    }
  });

  // Prevents: the import date again, from a masthead that prints today
  it("does not take today's date from the page", async () => {
    const today = new Date().toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
    const html = page(`<div>${today}</div><h1>T</h1>${BODY}`);
    expect(await published(html, URL_)).toBe("");
    expect(await published(html, "https://example.org/2017/02/14/post")).toBe("2017-02-14");
    expect(await published(html.replace("</h1>", "</h1><p>May 4, 2025</p>"), URL_)).toBe("2025-05-04");
  });
});

describe("dateBesideHeading", () => {
  it("reads the usual ways of writing a full date", () => {
    for (const text of ["26 August 2026", "Aug. 26, 2026", "Published on August 26th, 2026", "2026-08-26", "Posted: 26 Aug 2026", "August 26, 2026 · Safety"]) {
      expect(beside(`<h1>T</h1><span>${text}</span>`), text).toBe("2026-08-26");
    }
  });

  it("ignores a date that is part of a sentence, linked, or far from the heading", () => {
    expect(beside("<h1>T</h1><p>On August 26, 2026 it broke.</p>")).toBe("");
    expect(beside('<h1>T</h1><a href="/other"><span>August 26, 2026</span></a>')).toBe("");
    expect(beside(`<h1>T</h1><p>${"word ".repeat(150)}</p><p>August 26, 2026</p>`)).toBe("");
  });

  it("ignores a date labelled as another kind, but not for a word in the heading", () => {
    for (const label of ["Last updated", "Updated on: ", "Last update:", "Due date:", "Event date"]) {
      expect(beside(`<h1>T</h1><span>${label}</span> <time>August 26, 2026</time>`), label).toBe("");
    }
    expect(beside("<h1>How the World Ends</h1><p>August 26, 2026</p>")).toBe("2026-08-26");
    expect(beside("<h1>T</h1><dl><dt>When</dt><dd>August 26, 2026</dd></dl>")).toBe("");
  });

  it("ignores a date from yesterday on: a clock, a time zone ahead, or an event", () => {
    for (const date of ["December 21, 2026", "December 22, 2026", "December 23, 2026", "May 4, 2027"]) {
      expect(beside(`<h1>T</h1><p>${date}</p>`), date).toBe("");
    }
    expect(beside("<h1>T</h1><p>December 20, 2026</p>")).toBe("2026-12-20");
  });

  // Prevents: a plain page of <br>-broken lines blocking the server for seconds
  it("reads a long page quickly", () => {
    const start = performance.now();
    expect(beside(`<div>${"A line of an old plain page.<br>".repeat(10_000)}</div><h1>T</h1><p>May 4, 2025</p>`)).toBe("2025-05-04");
    expect(performance.now() - start).toBeLessThan(5_000);
  });

  it("does not choose between two dates, or between two headings", () => {
    expect(beside("<h1>T</h1><p>August 26, 2026</p><p>August 27, 2026</p>")).toBe("");
    expect(beside("<h1>T</h1><p>August 26, 2026</p><h1>U</h1>")).toBe("");
  });
});
