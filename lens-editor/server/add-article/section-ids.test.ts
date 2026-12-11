// @vitest-environment node -- production runs without a global DOM; the config's environmentMatchGlobs is ignored by vitest 4, so server tests otherwise run in happy-dom.
import { describe, it, expect } from "vitest";
import { Defuddle } from "defuddle/node";
import { extractArticle } from "./extract";
import { assessExtraction, missingHeadings, missingHeadingsLead } from "./confidence";
import { defuddleDocument, unmaskSectionWrapperIds } from "./section-ids";

const URL_ = "https://epoch.ai/gradient-updates/moravec-s-paradox";

const para = (topic: string) =>
  `<p>${`This paragraph is about ${topic} and carries ordinary article prose for the extractor to keep. `.repeat(6)}</p>`;

/** One section the way Epoch AI renders it: a wrapper named `section-<heading slug>`. */
const epochSection = (heading: string, slug: string, wrapperId = `section-${slug}`, paragraphs = 2) =>
  `<mdx-section depth="2" id="${wrapperId}"><h2 id="${slug}">${heading}</h2>${para(slug).repeat(paragraphs)}</mdx-section>`;

/**
 * An Epoch-shaped page whose third section's heading slug contains Defuddle's
 * `next-` pattern. That section is short enough that losing it leaves Defuddle's
 * body within the length margin where the importer still prefers Defuddle over
 * Readability, as on the real page (11,861 vs ~14,600 chars).
 */
const epochPage = (thirdWrapperId?: string) => `<!doctype html><html><head>
  <title>Moravec's paradox and its implications | Epoch AI</title>
  <meta property="og:site_name" content="Epoch AI" />
</head><body>
  <nav class="site-nav"><a href="/latest">Latest</a> <a href="/data">Data</a> <a href="/about">About</a></nav>
  <main><article>
    <h1>Moravec's paradox and its implications</h1>
    ${para("the introduction")}
    ${epochSection("How does the brain work?", "how-does-the-brain-work")}
    ${epochSection(
      "What explains performance differences between AIs and the human brain?",
      "what-explains-performance-differences-between-ais-and-the-human-brain",
    )}
    ${epochSection(
      "Which tasks will be automated next according to this picture?",
      "which-tasks-will-be-automated-next-according-to-this-picture",
      thirdWrapperId,
      1,
    )}
    ${epochSection("Concluding thoughts", "concluding-thoughts")}
  </article></main>
  <footer class="site-footer"><a href="/newsletter">Newsletter</a></footer>
</body></html>`;

/** The ids left in `html` once the pre-pass has run. */
const idsAfter = (html: string) => {
  const doc = defuddleDocument(html, URL_);
  unmaskSectionWrapperIds(doc);
  return Array.from(doc.querySelectorAll("[id]"), (el) => el.id);
};

describe("unmaskSectionWrapperIds", () => {
  it("removes the ids of wrappers named after their own heading by a shared scheme, and nothing else", () => {
    const html = epochPage();
    const doc = defuddleDocument(html, URL_);
    expect(unmaskSectionWrapperIds(doc)).toBe(4);
    // Headings keep theirs: in-article links resolve against heading ids.
    const expected = defuddleDocument(html.replace(/ id="section-[^"]*"/g, ""), URL_);
    expect(doc.documentElement.outerHTML).toBe(expected.documentElement.outerHTML);
  });

  it("hands Defuddle the page it would have parsed from the string itself", async () => {
    // Misnested and stray markup is where two parsers would disagree.
    const html = `<body><article><h1>T</h1><p><i>(A!</p><p>B</p><p>C)</i></p>
      <p><center><IMG SRC="https://x.org/x.png"></p><p><i>D</i></center></p>
      <table>stray<tr><td>x</table>${para("the body")}</article></body>`;
    const fromString = await Defuddle(html, URL_, { markdown: false });
    const fromDocument = await Defuddle(defuddleDocument(html, URL_), URL_, { markdown: false });
    expect(fromDocument.content).toBe(fromString.content);
  });

  it("matches the heading's text when the heading has no id, and tolerates counters in the affix", () => {
    expect(
      idsAfter(`<body>
        <section id="sec-1-next-steps"><h2>Next steps</h2><p>a</p></section>
        <section id="sec-2-related-work"><div><h2>Related work</h2></div><p>b</p></section>
      </body>`),
    ).toEqual([]);
  });

  it("keeps the id of a one-off box named after its title", () => {
    expect(
      idsAfter(`<body>
        <section id="section-intro"><h2 id="intro">Intro</h2><p>a</p></section>
        <section id="section-method"><h2 id="method">Method</h2><p>b</p></section>
        <div id="related-posts"><h3>Related posts</h3><a href="/x">x</a></div>
      </body>`),
    ).toEqual(["intro", "method", "related-posts"]);
  });

  it("keeps bare-slug ids unless the sections share a class", () => {
    // Two boxes called by their titles are no scheme: Defuddle must still see `comments`.
    expect(
      idsAfter(`<body>
        <div id="comments"><h2>Comments</h2><p>Nice post!</p></div>
        <div id="further-reading"><h3>Further reading</h3><a href="/x">x</a></div>
      </body>`),
    ).toEqual(["comments", "further-reading"]);
    // Pandoc and Quarto: `<section id="<slug>" class="level2">`.
    expect(
      idsAfter(`<body>
        <section id="method" class="level2"><h2>Method</h2><p>a</p></section>
        <section id="next-steps" class="level2"><h2>Next steps</h2><p>b</p></section>
      </body>`),
    ).toEqual([]);
  });

  it("keeps the ids of link boxes, however they are named", () => {
    expect(
      idsAfter(`<body>
        <div id="nav-previous"><h4>Previous</h4><a href="/a">The previous article's title</a></div>
        <div id="nav-next"><h4>Next</h4><a href="/b">The next article's title</a></div>
      </body>`),
    ).toEqual(["nav-previous", "nav-next"]);
  });

  it("reads Quarto's data-anchor-id and steps over an empty anchor before the heading", () => {
    expect(
      idsAfter(`<body>
        <section id="gpt-4.5-and-next-gen-models" class="level2">
          <h2 class="anchored" data-anchor-id="gpt-4.5-and-next-gen-models">GPT-4.5 and next-gen models</h2><p>a</p>
        </section>
        <section id="results" class="level2"><h2 class="anchored" data-anchor-id="results">Results</h2><p>a</p></section>
        <section id="section-next-steps"><a class="anchor"></a><h2>Next steps</h2><p>b</p></section>
        <section id="section-method"><h2>Method</h2><p>c</p></section>
      </body>`),
    ).toEqual([]);
  });

  it("keeps ids that are not built from the wrapper's opening heading", () => {
    expect(
      idsAfter(`<body>
        <div id="next-steps-a">Text first<h2>Next steps a</h2></div>
        <div id="next-steps-b">Text first<h2>Next steps b</h2></div>
        <div id="post-1"><h2>Alpha</h2></div>
        <div id="post-2"><h2>Beta</h2></div>
      </body>`),
    ).toEqual(["next-steps-a", "next-steps-b", "post-1", "post-2"]);
  });

  it("leaves a page without wrappers alone", () => {
    const html = `<!doctype html><html><body><article><h2 id="a">A heading</h2><p>Text &amp; more</p></article></body></html>`;
    expect(unmaskSectionWrapperIds(defuddleDocument(html, URL_))).toBe(0);
  });
});

describe("extractArticle on a page whose section wrapper id contains a clutter pattern", () => {
  it("keeps the section (Defuddle used to drop it for `next-`)", async () => {
    const ex = await extractArticle(epochPage(), URL_);
    expect(ex.via).toBe("defuddle");
    expect(ex.body).toContain("## Which tasks will be automated next according to this picture?");
    expect(ex.body).toContain("which-tasks-will-be-automated-next-according-to-this-picture and carries");
    expect(ex.body.indexOf("## Which tasks")).toBeLessThan(ex.body.indexOf("## Concluding thoughts"));
    expect(ex.assessment.flags).not.toContain("missing-headings");
  });

  it("flags the heading for the reviewer when Defuddle still drops a section", async () => {
    // A one-off wrapper id is no naming scheme, so it is left for Defuddle to judge.
    const ex = await extractArticle(epochPage("next-box"), URL_);
    expect(ex.body).not.toContain("## Which tasks");
    expect(ex.assessment.flags).toContain("missing-headings");
    expect(ex.assessment.signals.missingHeadings).toEqual([
      "Which tasks will be automated next according to this picture?",
    ]);
  });
});

describe("missingHeadings", () => {
  it("lists headings of the other body that no line of the chosen body matches", () => {
    const other = "## Kept\n\ntext\n\n### Dropped *section*\n\nmore\n\n## Also kept\n";
    const chosen = "## Kept\n\ntext\n\n**Also kept**\n";
    expect(missingHeadings(chosen, other)).toEqual(["Dropped *section*"]);
  });

  it("does not count a heading's words inside a sentence as its section", () => {
    const other = "## Method\n\na\n\n## Results\n\nb\n\n## Conclusion\n\nc\n";
    const chosen = "## Method\n\nResults follow below, and so does our conclusion.\n";
    expect(missingHeadings(chosen, other)).toEqual(["Results", "Conclusion"]);
  });

  it("matches across links, punctuation and section numbers, and ignores tiny headings", () => {
    const other = "## What is [jaggedness](https://x.org)?\n\n## Q&\n\n## Introduction\n\n### 4. Prerequisites\n";
    expect(missingHeadings("## What is jaggedness\n\n## 1.1 Introduction\n\n### 1.1.1 Prerequisites\n", other)).toEqual([]);
  });

  it("skips the page title, which Readability often keeps as a heading", () => {
    // Readability glues the footnote number on: `Grace<sup>1</sup>` becomes `Grace1`.
    const other = "## Machines of Loving Grace1\n\n## Basic assumptions\n\n## Introduction\n";
    const chosen = "## Basic assumptions\n";
    expect(missingHeadings(chosen, other, "Dario Amodei — Machines of Loving Grace")).toEqual(["Introduction"]);
    expect(missingHeadings(chosen, "## Machines of Loving Grace[^1]\n", "Machines of Loving Grace")).toEqual([]);
    // A short section heading that merely occurs in the title is still reported.
    expect(missingHeadings(chosen, other, "An Introduction to Mechanistic Interpretability")).toEqual([
      "Machines of Loving Grace1",
      "Introduction",
    ]);
  });

  it("reports a second section under the same heading, short CJK headings, and levels 5 and 6", () => {
    expect(missingHeadings("## Next steps\n\na\n", "## Next steps\n\na\n\n## Next steps\n\nb\n")).toEqual(["Next steps"]);
    expect(missingHeadings("## 方法\n", "## 方法\n\n## 讨论\n")).toEqual(["讨论"]);
    expect(missingHeadings("", "##### Recommendations for funders\n")).toEqual(["Recommendations for funders"]);
  });

  it("does not take a heading for the title just because it starts with a one-word title", () => {
    expect(missingHeadings("", "## Scaling laws: next steps\n", "Scaling")).toEqual(["Scaling laws: next steps"]);
    expect(missingHeadings("", "## Taking Jaggedness Seriously: a talk\n", "Taking Jaggedness Seriously")).toEqual([]);
  });

  it("checks against both extractors, so a Readability pick is checked too", () => {
    const meta = { title: "T", author: ["A"], source_url: URL_, published: "2026-01-01" };
    const readabilityBody = "## Method\n\na\n";
    const { flags, signals } = assessExtraction({
      chosenBody: readabilityBody,
      defuddleBody: "## Method\n\na\n\n## Appendix\n\nb\n",
      readabilityBody,
      html: "",
      meta,
      siteName: "",
    });
    expect(flags).toContain("missing-headings");
    expect(signals.missingHeadings).toEqual(["Appendix"]);
  });

  it("builds no lead when nothing is missing, and caps a long list", () => {
    expect(missingHeadingsLead([])).toBe("");
    expect(missingHeadingsLead(["Next steps"])).toContain('- "Next steps"');
    const lead = missingHeadingsLead(Array.from({ length: 25 }, (_, i) => `Heading ${i}`));
    expect(lead).toContain('- "Heading 19"');
    expect(lead).not.toContain('"Heading 20"');
    expect(lead).toContain("- …and 5 more");
  });
});
