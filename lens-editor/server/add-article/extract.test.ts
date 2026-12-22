import { describe, it, expect } from "vitest";
import { extractArticle, keepBlankInlineSpaces, sectionHeadingCount } from "./extract";

const FORUM_SHELL = (body: string, authorHref: string, authorText: string) => `
<!doctype html><html><head>
  <title>Test Post — AI Alignment Forum</title>
  <meta property="og:description" content="A test description." />
  <meta property="og:site_name" content="AI Alignment Forum" />
</head><body>
  <span>new comments since: <time datetime="2026-06-18T03:15:00Z">Today at 3:15 AM</time></span>
  <h1 class="PostsPageTitle-link">Test Post</h1>
  <span class="PostsAuthors-root">by <a class="UsersNameDisplay-noColor" href="${authorHref}">${authorText}</a></span>
  <span class="PostsPageDate-date"><time datetime="2021-04-28T00:00:00Z">28th Apr 2021</time></span>
  <div class="PostsPage-postContent instapaper_body ContentStyles-base content ContentStyles-postBody">
    ${body}
  </div>
  <div class="CommentBody-root ContentStyles-commentBody">
    A comment by <a class="UsersNameDisplay-noColor" href="/users/someone_else">someone_else</a>.
  </div>
</body></html>`;

describe("extractArticle — ForumMagnum adapter", () => {
  it("normalizes underscore handles in the author byline", async () => {
    const html = FORUM_SHELL(
      "<p>" + "Real article body. ".repeat(40) + "</p>",
      "/users/joe_carlsmith?from=post_header",
      "Joe_Carlsmith",
    );
    const ex = await extractArticle(html, "https://forum.effectivealtruism.org/posts/x/y");
    expect(ex.via).toBe("forum-adapter");
    expect(ex.meta.author).toEqual(["Joe Carlsmith"]); // underscore -> space
  });

  it("scopes author to the post header and excludes commenters", async () => {
    const html = FORUM_SHELL(
      "<p>" + "Body text here. ".repeat(40) + "</p>",
      "/users/eliezer_yudkowsky?from=post_header",
      "Eliezer Yudkowsky",
    );
    const ex = await extractArticle(html, "https://www.lesswrong.com/posts/x/y");
    expect(ex.meta.author).toEqual(["Eliezer Yudkowsky"]);
    expect(ex.body).not.toContain("someone_else");
    expect(ex.meta.published).toBe("2021-04-28");
    const revised = html.replace(/<time datetime="2021[^>]*>(.*?)<\/time>/, "<span>$1</span>");
    expect((await extractArticle(revised, "https://www.lesswrong.com/posts/x/y")).meta.published).toBe("2021-04-28");
  });

  it("converts MathJax aria-label to LaTeX and markdown-it footnotes to [^n]", async () => {
    const body = `
      <p>Inline math <span class="mjpage"><span class="mjx-chtml"><span class="mjx-math" aria-label="x^2 + 1"><span class="mjx-mrow" aria-hidden="true">x2+1</span></span></span></span> here.<sup class="footnote-ref"><a href="#fn-abc-1" id="fnref-abc-1">[1]</a></sup></p>
      <p>${"More body text to clear the length floor. ".repeat(20)}</p>
      <section class="footnotes"><ol class="footnotes-list">
        <li class="footnote-item" id="fn-abc-1"><p>The footnote text. <a class="footnote-backref" href="#fnref-abc-1">↩</a></p></li>
      </ol></section>`;
    const html = FORUM_SHELL(body, "/users/a?from=post_header", "Author A");
    const ex = await extractArticle(html, "https://www.alignmentforum.org/posts/x/y");
    expect(ex.body).toContain("$x^2 + 1$");
    expect(ex.body).toMatch(/\[\^1\]/); // inline ref
    expect(ex.body).toMatch(/^\[\^1\]:/m); // definition
    expect(ex.body).not.toContain("↩");
  });

  it("escapes raw < in prose so placeholders survive the platform's rehype-raw", async () => {
    const body = `
      <p>Train a 'brain embeddings to &lt;behavior&gt;' model. ${"Padding text. ".repeat(40)}</p>
      <p>Comparison 1 &lt; 2 stays plain, code stays raw: <code>&lt;script&gt;x&lt;/script&gt;</code>.</p>`;
    const html = FORUM_SHELL(body, "/users/a?from=post_header", "Author A");
    const ex = await extractArticle(html, "https://www.alignmentforum.org/posts/x/y");
    expect(ex.body).toContain("brain embeddings to \\<behavior>'");
    expect(ex.body).toContain("1 < 2"); // not tag-like — left alone
    expect(ex.body).toContain("`<script>x</script>`"); // code spans untouched
  });

  it("escapes markdown syntax in image alt text (attribute, not a text node)", async () => {
    const body = `
      <p>${"Padding text to clear the length floor. ".repeat(40)}</p>
      <p><img src="https://example.com/fig.png" alt="the <behavior> [labeled] figure"></p>`;
    const html = FORUM_SHELL(body, "/users/a?from=post_header", "Author A");
    const ex = await extractArticle(html, "https://www.alignmentforum.org/posts/x/y");
    expect(ex.body).toContain(
      "![the \\<behavior> \\[labeled\\] figure](https://example.com/fig.png)",
    );
  });
});

describe("extractArticle — link-out detection", () => {
  it("flags a short announcement that links out to a Google Doc", async () => {
    const body =
      "<p>I've written a draft report, viewable as a public google doc " +
      '<a href="https://docs.google.com/document/d/abc/edit">here</a>. Feedback welcome.</p>';
    const html = FORUM_SHELL(body, "/users/a?from=post_header", "Author A");
    const ex = await extractArticle(html, "https://forum.effectivealtruism.org/posts/x/y");
    expect(ex.linkedOut).toBe(true);
  });

  it("flags a short post that is only a caption around an arXiv link", async () => {
    const body =
      "<p>New paper from our team, with Jane Doe and John Roe:</p>" +
      '<p><a href="https://arxiv.org/abs/2501.00001">Scalable Oversight via Recursive Critique</a></p>' +
      "<p>Comments and questions welcome!</p>";
    const html = FORUM_SHELL(body, "/users/a?from=post_header", "Author A");
    const ex = await extractArticle(html, "https://www.lesswrong.com/posts/x/y");
    expect(ex.linkedOut).toBe(true);
  });

  // Prevents: a two-paragraph LessWrong comment rejected as a link-out
  // because it cites one paper in passing.
  it("does not flag a short comment that argues in its own words and cites a paper", async () => {
    const body =
      "<p>I buy that AI control can let an AU lab detect real incidents internally and thus hide the " +
      "effects outside the lab. Outside view is then a green checkbox \u201csystems worked as designed\u201d, " +
      "But AI control is often understood as measuring whether a protocol still holds under intentional " +
      "subversion (control evals, remaining capability gap), which your story does not cover. AI control " +
      "used by external auditors would have different effects.</p>" +
      '<p>Also, how has your <a href="https://arxiv.org/abs/2501.16946">Gradual Disempowerment</a> argument ' +
      "changed your view? Is AI control more or less important when the process is gradual? Or do you " +
      "see these as strictly independent?</p>";
    const html = FORUM_SHELL(body, "/users/a?from=post_header", "Author A");
    const ex = await extractArticle(html, "https://www.lesswrong.com/posts/x/y");
    expect(ex.body).toContain("arxiv.org/abs/2501.16946");
    expect(ex.linkedOut).toBe(false);
  });

  it("does not flag a normal full-length article", async () => {
    const body = "<p>" + "This is a genuine, full-length article body. ".repeat(60) + "</p>";
    const html = FORUM_SHELL(body, "/users/a?from=post_header", "Author A");
    const ex = await extractArticle(html, "https://www.lesswrong.com/posts/x/y");
    expect(ex.linkedOut).toBe(false);
  });

  it("does not flag an arXiv page as a link-out when it links to its own PDF", async () => {
    const body =
      "<article><p>" +
      "This paper studies debate and amplification as scalable oversight methods. ".repeat(11) +
      'The full version is available as a PDF at <a href="https://arxiv.org/pdf/2210.01241">the PDF</a>.</p></article>';
    const html = `<!doctype html><html><head><title>A Paper - arXiv</title></head><body>${body}</body></html>`;
    const ex = await extractArticle(html, "https://arxiv.org/abs/2210.01241");
    expect(ex.linkedOut).toBe(false); // arxiv→pdf is the same doc, not a link-out
  });
});

describe("extractArticle — Wikipedia adapter", () => {
  it("takes the whole .mw-parser-output and strips refs/nav/editsection", async () => {
    const html = `<!doctype html><html><head><title>Test Topic - Wikipedia</title></head><body>
      <h1 id="firstHeading">Test Topic</h1>
      <div class="mw-parser-output">
        <p>${"The first section of the article body has plenty of real prose. ".repeat(8)}</p>
        <h2>Second section<span class="mw-editsection">[edit]</span></h2>
        <p>Second section content here.<sup class="reference"><a href="#c1">[1]</a></sup></p>
        <div class="reflist">REFERENCES_LIST_SHOULD_BE_DROPPED</div>
        <div class="navbox">NAVBOX_JUNK_SHOULD_BE_DROPPED</div>
      </div>
    </body></html>`;
    const ex = await extractArticle(html, "https://en.wikipedia.org/wiki/Test_Topic");
    expect(ex.via).toBe("wikipedia");
    expect(ex.meta.title).toBe("Test Topic");
    expect(ex.body).toContain("first section of the article body");
    expect(ex.body).toContain("Second section content");
    expect(ex.body).not.toContain("REFERENCES_LIST_SHOULD_BE_DROPPED");
    expect(ex.body).not.toContain("NAVBOX_JUNK_SHOULD_BE_DROPPED");
    expect(ex.body).not.toContain("[edit]");
  });
});

describe("extractArticle — robustness", () => {
  it("falls back to generic extractors when the Wikipedia adapter mis-fires", async () => {
    // .mw-parser-output exists but contains only stripped chrome → adapter
    // yields ~nothing; the real body lives in <article> and must be recovered.
    const html = `<!doctype html><html><head><title>Topic - Wikipedia</title></head><body>
      <h1 id="firstHeading">Topic</h1>
      <div class="mw-parser-output"><div class="navbox">nav junk that gets stripped</div></div>
      <article><p>${"Real fallback body content that should be recovered. ".repeat(30)}</p></article>
    </body></html>`;
    const ex = await extractArticle(html, "https://en.wikipedia.org/wiki/Topic");
    expect(ex.via).not.toBe("wikipedia");
    expect(ex.body).toContain("Real fallback body content");
  });

  it("rejects a bot-verification / challenge page instead of writing a stub", async () => {
    const html = `<!doctype html><html><head><title>Just a moment...</title></head><body><article>
      <p>Performing security verification. This website uses a security service to protect against malicious bots. ${"Please wait. ".repeat(10)}</p>
    </article></body></html>`;
    await expect(
      extractArticle(html, "https://www.example.com/blocked"),
    ).rejects.toThrow(/bot-verification|access-denied|article/i);
  });
});

describe("extractArticle — AI Safety Atlas adapter", () => {
  const ATLAS = (footnotes: boolean) => `<!doctype html><html><head>
    <title>Compute Governance - Chapter 4 - AI Safety Atlas</title>
    <meta property="og:title" content="Compute Governance - Chapter 4" />
  </head><body>
    <!-- AI Safety Atlas — the open textbook for AI Safety. This page: Chapter 4 — Compute Governance
         Authors: Markov Grey, Charbel-Raphaël Segerie  Version: v1 -->
    <div class="download-menu">
      <a href="/chapters/v1/governance.md">Download chapter as markdown</a>
      <a href="https://atlas.foreviewusercontent.com/pdf/atlas-chapter4-testhash.pdf">Download chapter PDF</a>
    </div>
    <main id="reader-content">
      <header><h1 class="mt-2 text-4xl font-display">Compute Governance</h1></header>
      <article class="prose prose-a:text-brand-600">
        <h1 id="notebox-title"></h1>
        <h2 id="supply-chain" class="group">Supply chain
          <a href="#supply-chain" class="opacity-0 group-hover:opacity-100" aria-label="Link to section">#</a></h2>
        <p>${"Compute governance is the practice of steering AI development through hardware. ".repeat(8)}${
          footnotes
            ? '<sup class="footnote-ref -ml-1"><a href="#fn-1" id="fnref-1" data-footnote-ref="1">[1]</a></sup>'
            : ""
        }</p>
        <p><a href="false"></a>${"It rests on the physical chokepoints of the compute supply chain. ".repeat(8)}</p>
        <figure><img src="/_astro/x.webp" alt="chip" />
          <figcaption><strong>Figure 4.6</strong> - An NVIDIA accelerator</figcaption></figure>
        <figure><iframe src="https://www.youtube-nocookie.com/embed/kK3NmQT241w" allowfullscreen></iframe>
          <figcaption><strong>Video 1.2</strong> - A short talk</figcaption></figure>
        <div class="notebox-wrapper">
          <a class="notebox-trigger"><span class="font-bold">Optional hardware detail</span><span>Optional • 1 min read</span></a>
          <div class="notebox-content" data-notebox-title="Optional hardware detail" data-notebox-time="1 min">
            <p>Specialized accelerators are an optional example.</p>
            <figure><img src="/_astro/optional.webp" alt="optional diagram" />
              <figcaption><strong>Figure 4.7</strong> - An optional accelerator diagram</figcaption></figure>
          </div>
        </div>
        <h2 id="export-controls">Export controls</h2>
        <h3 id="acknowledgements">Acknowledgements</h3>
        <p>We thank Jane Doe and John Roe for their valuable feedback and contributions.</p>
        ${
          footnotes
            ? `<section id="footnotes" class="mt-12"><h2 class="sr-only">Footnotes</h2>
                 <ol class="list-decimal"><li id="fn-1"><p>Decentralized training is an exception.
                   <a href="#fnref-1" class="..." aria-label="Back to content">↩</a></p></li></ol></section>`
            : ""
        }
        <div id="feedback-form" data-storage-key="feedback-v1-4-1"><h3>Was this section useful?</h3>
          <button>Submit Feedback</button></div>
        <div id="feedback-success" class="hidden"><h3>Thank you for your feedback</h3>
          <p>Your input helps improve the Atlas.</p></div>
        <nav><a href="/chapters/v1/x/next">Next</a></nav>
      </article>
    </main>
  </body></html>`;

  // When the .md fetch fails the adapter falls back to converting the HTML page;
  // these two tests exercise that fallback path (rejecting fetchText).
  const offline = { fetchText: () => Promise.reject(new Error("offline")) };

  it("uses the prose article, clean h1 title, and the credited authors from the metadata comment", async () => {
    const ex = await extractArticle(
      ATLAS(false),
      "https://ai-safety-atlas.com/chapters/v1/governance/compute-governance",
      offline,
    );
    expect(ex.via).toBe("ai-safety-atlas");
    expect(ex.meta.title).toBe("Compute Governance"); // h1, not the empty #notebox-title
    // Real authors parsed from the machine-readable comment, not the site name.
    expect(ex.meta.author).toEqual(["Markov Grey", "Charbel-Raphaël Segerie"]);
    expect(ex.siteName).toBe("AI Safety Atlas");
    expect(ex.body).toContain("Compute governance is the practice");
    expect(ex.body).toMatch(
      /^\*Chapter files: \[View Markdown\]\(https:\/\/ai-safety-atlas\.com\/chapters\/v1\/governance\.md\) · \[Download PDF\]\(https:\/\/atlas\.foreviewusercontent\.com\/pdf\/atlas-chapter4-testhash\.pdf\)\*\n\n/,
    );
    expect(ex.requiredBodyPrefixMarkdown).toBe(ex.body.split("\n\n", 1)[0]);
  });

  it("strips feedback widget, chapter nav, heading self-links and dead links, and converts GFM footnotes", async () => {
    const ex = await extractArticle(
      ATLAS(true),
      "https://ai-safety-atlas.com/chapters/v1/governance/compute-governance",
      offline,
    );
    // GFM/remark footnote convention (data-footnote-ref + <li id="fn-1">).
    expect(ex.body).toMatch(/\[\^1\]/);
    expect(ex.body).toMatch(/^\[\^1\]: Decentralized training is an exception\./m);
    expect(ex.body).not.toContain("↩");
    // In-article chrome must be gone.
    expect(ex.body).not.toMatch(/Was this section useful/i);
    expect(ex.body).not.toMatch(/Thank you for your feedback/i);
    expect(ex.body).not.toMatch(/Submit Feedback/i);
    expect(ex.body).not.toMatch(/^Next$/m);
    // Heading self-link (`[#](#supply-chain)`) and dead link (`[](false)`) cruft removed.
    expect(ex.body).toContain("## Supply chain");
    expect(ex.body).not.toContain("[#]");
    expect(ex.body).not.toContain("(false)");
    expect(ex.body).not.toMatch(/\[\]\(/);
  });

  it("uses the native .md export verbatim when fetched (markdown-passthrough mode)", async () => {
    const md = `# Compute Governance

Only a handful of companies make the chips needed to build advanced AI.

[Read online](https://aisafetytextbook.com/chapters/v1/governance/compute-governance)

---

## Supply chain

${"Hardware is the chokepoint of the AI compute supply chain, and a small number of firms control the critical steps. ".repeat(6)}[^1]

> Compute is the new oil
> — Some Analyst

${"Export controls and on-chip mechanisms are two of the main levers available to governments today. ".repeat(4)}

[^1]: Decentralized training is an exception.`;
    const ex = await extractArticle(
      md,
      "https://ai-safety-atlas.com/chapters/v1/governance/compute-governance.md",
      { sourceUrl: "https://ai-safety-atlas.com/chapters/v1/governance/compute-governance" },
    );
    expect(ex.via).toBe("ai-safety-atlas");
    expect(ex.meta.title).toBe("Compute Governance");
    expect(ex.meta.author).toEqual(["Markov Grey", "Charbel-Raphaël Segerie"]);
    // source_url stays the canonical page, not the .md.
    expect(ex.meta.source_url).toBe(
      "https://ai-safety-atlas.com/chapters/v1/governance/compute-governance",
    );
    // Native markdown preserved verbatim (blockquote attribution + footnotes),
    // with only the leading title and the self-referential link removed.
    expect(ex.body).not.toMatch(/^#\s+Compute Governance/);
    expect(ex.body).not.toContain("[Read online]");
    expect(ex.body).toContain("Only a handful of companies");
    expect(ex.body).toContain("## Supply chain");
    expect(ex.body).toContain("> — Some Analyst");
    expect(ex.body).toMatch(/^\[\^1\]: Decentralized training is an exception\./m);
  });

  it("drops the leading `---` divider on chapters that have no intro paragraph", async () => {
    const md = `# Long-Term Questions

[Read online](https://aisafetytextbook.com/chapters/v1/strategies/appendix-long-term-questions)

---

${"This appendix opens directly into its body with no standalone intro paragraph. ".repeat(8)}`;
    const ex = await extractArticle(
      md,
      "https://ai-safety-atlas.com/chapters/v1/strategies/appendix-long-term-questions.md",
    );
    expect(ex.via).toBe("ai-safety-atlas");
    expect(ex.body).not.toMatch(/^---/); // no stray divider at the top of the body
    expect(ex.body).toMatch(/^This appendix opens directly/);
  });

  it("primary path: native .md body with the page's figure images injected + per-chapter authors", async () => {
    const md = `# Compute Governance

${"Compute governance steers AI development through hardware controls and supply-chain chokepoints. ".repeat(8)}

[Read online](https://aisafetytextbook.com/chapters/v1/governance/compute-governance)

---

*Figure 4.6: An NVIDIA accelerator ([NVIDIA, 2025](https://resources.nvidia.com/x))*

${"Export controls and on-chip mechanisms are the main levers available to governments. ".repeat(4)}`;
    const ex = await extractArticle(
      ATLAS(false),
      "https://ai-safety-atlas.com/chapters/v1/governance/compute-governance",
      {
        sourceUrl: "https://ai-safety-atlas.com/chapters/v1/governance/compute-governance",
        fetchText: async () => md, // the native .md export
      },
    );
    expect(ex.via).toBe("ai-safety-atlas");
    // Per-chapter authors from the HTML comment (not the .md, which has none).
    expect(ex.meta.author).toEqual(["Markov Grey", "Charbel-Raphaël Segerie"]);
    // The .md body is used (not the HTML fixture body).
    expect(ex.body).toContain("Compute governance steers AI development");
    expect(ex.body).not.toContain("[Read online]");
    // The HTML page's figure image is injected above the matching .md caption.
    expect(ex.body).toMatch(
      /!\[Figure 4\.6\]\(https:\/\/ai-safety-atlas\.com\/_astro\/x\.webp\)\n\n\*Figure 4\.6:/,
    );
  });

  it("injects each figure once, and never above a prose mention of it", async () => {
    const md = `# Compute Governance

${"Compute governance steers AI development through hardware controls. ".repeat(8)}

Figure 4.6 illustrates a modern accelerator, which we discuss below.

[Read online](https://aisafetytextbook.com/x)

---

*Figure 4.6: An NVIDIA accelerator ([NVIDIA, 2025](https://x))*`;
    const ex = await extractArticle(
      ATLAS(false),
      "https://ai-safety-atlas.com/chapters/v1/governance/compute-governance",
      { fetchText: async () => md },
    );
    // Exactly one image embed — on the caption, not the prose mention.
    expect((ex.body.match(/!\[Figure 4\.6\]/g) || []).length).toBe(1);
    expect(ex.body).toContain("Figure 4.6 illustrates a modern accelerator");
    expect(ex.body).not.toMatch(/!\[Figure 4\.6\][^\n]*\n\nFigure 4\.6 illustrates/);
  });

  it("injects the page's YouTube embed above the matching .md video caption", async () => {
    const md = `# Compute Governance

${"Compute governance steers AI development through hardware controls. ".repeat(8)}

*Video 1.2: A short talk*`;
    const ex = await extractArticle(
      ATLAS(false),
      "https://ai-safety-atlas.com/chapters/v1/governance/compute-governance",
      { fetchText: async () => md },
    );
    expect(ex.body).toMatch(
      /__lensvideo:https:\/\/www\.youtube-nocookie\.com\/embed\/kK3NmQT241w__\n\n\*Video 1\.2:/,
    );
  });

  it("restores Atlas optional noteboxes as closed Lens callouts", async () => {
    const md = `# Compute Governance

${"Compute governance steers AI development through hardware controls. ".repeat(8)}

**Optional hardware detail**

Specialized accelerators are an optional example.

*Figure 4.7: An optional accelerator diagram*

## Export controls

Export controls are a central policy lever.`;
    const ex = await extractArticle(
      ATLAS(false),
      "https://ai-safety-atlas.com/chapters/v1/governance/compute-governance",
      { fetchText: async () => md },
    );
    expect(ex.body).toContain(
      '<callout title="Optional hardware detail — Optional · 1 min read" tone="neutral" collapse="closed">',
    );
    expect(ex.body).toMatch(
      /<callout [^\n]*>\n\nSpecialized accelerators[\s\S]*!\[Figure 4\.7\]\(https:\/\/ai-safety-atlas\.com\/_astro\/optional\.webp\)[\s\S]*\n<\/callout>\n\n## Export controls/,
    );
    expect(ex.body).not.toContain("**Optional hardware detail**");
  });

  it("appends the page's Acknowledgements to the .md body (the .md export drops it)", async () => {
    const md = `# Compute Governance

${"Compute governance steers AI development through hardware controls. ".repeat(8)}`;
    const ex = await extractArticle(
      ATLAS(false),
      "https://ai-safety-atlas.com/chapters/v1/governance/compute-governance",
      { fetchText: async () => md }, // native .md export, which has no acknowledgements
    );
    // Pulled from the HTML page so contributors keep their attribution.
    // `###` to match the source h3 + the HTML-fallback path (level consistency).
    expect(ex.body).toContain("### Acknowledgements");
    expect(ex.body).toContain("We thank Jane Doe and John Roe");
  });

  it("relocates space-inside-bold lead-ins from the .md export so the bold binds", async () => {
    const md = `# Compute Governance

${"Compute governance steers AI development through hardware controls. ".repeat(8)}

**Are LLMs robust to distributional shifts? **While it is true that AI has not yet achieved maximal robustness, there has been progress.

- **Reflexion. **The Reflexion technique enhances the model.

These are **selection inference** and **chain of thought** methods.`;
    const ex = await extractArticle(
      ATLAS(false),
      "https://ai-safety-atlas.com/chapters/v1/governance/compute-governance",
      { fetchText: async () => md },
    );
    // Inner edge-space relocated OUTSIDE the `**` so the emphasis binds.
    expect(ex.body).toContain(
      "**Are LLMs robust to distributional shifts?** While it is true",
    );
    expect(ex.body).toContain("- **Reflexion.** The Reflexion technique");
    // The specific space-inside-bold artifacts are gone (substring checks avoid
    // false-matching the legitimate `** and **` gap between adjacent spans).
    expect(ex.body).not.toContain("shifts? **");
    expect(ex.body).not.toContain("Reflexion. **");
    // Over-correction guard: legitimate adjacent bold is untouched.
    expect(ex.body).toContain("**selection inference** and **chain of thought**");
  });

  it("does not corrupt a ***bold-italic*** run when tidying bold edges", async () => {
    const md = `# T

${"Body text long enough to clear the adapter minimum length. ".repeat(8)}

This point is ***very important*** to note.`;
    const ex = await extractArticle(
      ATLAS(false),
      "https://ai-safety-atlas.com/chapters/v1/governance/compute-governance",
      { fetchText: async () => md },
    );
    expect(ex.body).toContain("***very important***");
  });

  it("preserves the YouTube embed marker when falling back to HTML conversion", async () => {
    const ex = await extractArticle(
      ATLAS(false),
      "https://ai-safety-atlas.com/chapters/v1/governance/compute-governance",
      offline, // .md fetch fails → HTML conversion path
    );
    expect(ex.body).toContain(
      "__lensvideo:https://www.youtube-nocookie.com/embed/kK3NmQT241w__",
    );
    // Same Acknowledgements heading level as the .md-primary path (### , not ##).
    expect(ex.body).toContain("### Acknowledgements");
  });

  it("fails closed when an official chapter download is missing", async () => {
    await expect(
      extractArticle(
        ATLAS(false).replace(
          '<a href="/chapters/v1/governance.md">Download chapter as markdown</a>',
          "",
        ),
        "https://ai-safety-atlas.com/chapters/v1/governance/compute-governance",
        offline,
      ),
    ).rejects.toThrow(/missing.*Markdown or PDF/i);
  });

  it("rejects mismatched or unsafe official download targets", async () => {
    await expect(
      extractArticle(
        ATLAS(false).replace(
          "/chapters/v1/governance.md",
          "/chapters/v1/risks.md",
        ),
        "https://ai-safety-atlas.com/chapters/v1/governance/compute-governance",
        offline,
      ),
    ).rejects.toThrow(/mismatched.*Markdown/i);
    await expect(
      extractArticle(
        ATLAS(false).replace(
          "https://atlas.foreviewusercontent.com/pdf/atlas-chapter4-testhash.pdf",
          "https://atlas.foreviewusercontent.com.evil.example/pdf/chapter.pdf",
        ),
        "https://ai-safety-atlas.com/chapters/v1/governance/compute-governance",
        offline,
      ),
    ).rejects.toThrow(/Unsafe.*PDF/i);
  });
});

describe("extractArticle — video embeds (generic path)", () => {
  it("marks a YouTube embed for resolution and drops a non-video iframe", async () => {
    const html = `<!doctype html><html><head><title>Post</title></head><body><article>
      <h1>Post</h1>
      <p>${"Genuine article prose so the generic extractor keeps the content cleanly. ".repeat(25)}</p>
      <p><iframe src="https://www.youtube.com/embed/abc123XYZ" allowfullscreen></iframe></p>
      <p><iframe src="https://ads.example.net/banner"></iframe></p>
      <p>${"More prose after the embedded talk to keep the body substantial. ".repeat(15)}</p>
    </article></body></html>`;
    const ex = await extractArticle(html, "https://example.com/post");
    expect(ex.body).toContain("__lensvideo:https://www.youtube.com/embed/abc123XYZ__");
    expect(ex.body).not.toContain("<iframe");
    expect(ex.body).not.toContain("ads.example.net");
  });
});

describe("extractArticle — arXiv (ar5iv / LaTeXML) adapter", () => {
  const AR5IV = `<!doctype html><html><head><title>[1805.00899] AI safety via debate</title></head>
  <body><div class="ltx_page_main"><div class="ltx_page_content"><article class="ltx_document">
    <h1 class="ltx_title ltx_title_document">AI safety via debate</h1>
    <div class="ltx_authors">
      <span class="ltx_creator ltx_role_author"><span class="ltx_personname">Geoffrey Irving
        </span><span class="ltx_author_notes">Corresponding author: irving@openai.com</span></span>
      <span class="ltx_creator ltx_role_author"><span class="ltx_personname">Paul Christiano
        <br class="ltx_break"><br class="ltx_break">OpenAI</span></span>
      <span class="ltx_creator ltx_role_author"><span class="ltx_personname">Dario Amodei</span></span>
    </div>
    <div class="ltx_abstract"><h6 class="ltx_title">Abstract</h6>
      <p class="ltx_p">${"We propose training agents via self play on a debate game. ".repeat(12)}</p></div>
    <section class="ltx_section"><h2 class="ltx_title">1 Introduction</h2>
      <p class="ltx_p">Debate is in the complexity class <math display="inline" alttext="\\PSPACE"><mi>P</mi></math>
        and equals <math display="inline" alttext="\\NP"><mi>N</mi></math> under assumptions.
        ${"This sentence pads the body comfortably past the adapter length floor. ".repeat(10)}</p></section>
  </article></div></div></body></html>`;

  it("redirected ar5iv fetch: full body, clean authors (name before <br>), MathML, citing arXiv", async () => {
    const ex = await extractArticle(
      AR5IV,
      "https://ar5iv.labs.arxiv.org/html/1805.00899",
      { sourceUrl: "https://arxiv.org/abs/1805.00899" },
    );
    expect(ex.via).toBe("arxiv");
    expect(ex.meta.title).toBe("AI safety via debate");
    // Affiliation after the <br> ("OpenAI") and the email note must not pollute names.
    expect(ex.meta.author).toEqual(["Geoffrey Irving", "Paul Christiano", "Dario Amodei"]);
    // source_url stays the canonical arxiv.org page even though we fetched ar5iv.
    expect(ex.meta.source_url).toBe("https://arxiv.org/abs/1805.00899");
    // MathML alttext → LaTeX; no raw presentation-MathML leakage.
    expect(ex.body).toContain("$\\PSPACE$");
    expect(ex.body).toContain("$\\NP$");
    // Abstract body present; author block not duplicated as prose.
    expect(ex.body).toContain("debate game");
    expect(ex.body).not.toContain("Corresponding author");
  });

  // Prevents: all authors fused into one string ("Ryan Greenblatt∗ Buck
  // Shlegeris Kshitij Sachan Fabien Roger") when LaTeX \and renders several
  // authors inside a SINGLE .ltx_personname, separated only by wide spaces,
  // with footnote markers glued on (arxiv.org/html/2312.06942).
  it("splits multiple authors sharing one personname and drops footnote markers", async () => {
    const html = `<!doctype html><html><head><title>[2312.06942] AI Control</title></head>
    <body><div class="ltx_page_main"><div class="ltx_page_content"><article class="ltx_document">
      <h1 class="ltx_title ltx_title_document">AI Control: Improving Safety Despite Intentional Subversion</h1>
      <div class="ltx_authors">
        <span class="ltx_creator ltx_role_author"><span class="ltx_personname"><span class="ltx_text ltx_font_bold">Ryan Greenblatt<sup class="ltx_sup"><span class="ltx_text ltx_font_medium">∗</span></sup>      Buck Shlegeris      Kshitij Sachan      Fabien Roger</span></span></span>
      </div>
      <section class="ltx_section"><h2 class="ltx_title">1 Introduction</h2>
        <p class="ltx_p">${"Enough body text to clear the adapter minimum comfortably. ".repeat(15)}</p></section>
    </article></div></div></body></html>`;
    const ex = await extractArticle(html, "https://arxiv.org/html/2312.06942", {
      sourceUrl: "https://arxiv.org/abs/2312.06942",
    });
    expect(ex.via).toBe("arxiv");
    expect(ex.meta.author).toEqual([
      "Ryan Greenblatt",
      "Buck Shlegeris",
      "Kshitij Sachan",
      "Fabien Roger",
    ]);
  });

  // Prevents: the blind eval's #1 arXiv structure defect — display equations
  // wrapped in <table class="ltx_equation"> dumped as raw MathML/HTML blobs
  // (13/13 arXiv items flagged; one paper emitted 70 unreadable equations).
  it("converts ltx_equation display tables to $$LaTeX$$ blocks", async () => {
    const html = `<!doctype html><html><head><title>[9999.00001] Eq Test</title></head>
    <body><article class="ltx_document">
      <h1 class="ltx_title ltx_title_document">Eq Test</h1>
      <section class="ltx_section">
        <p class="ltx_p">${"Body text long enough for the adapter floor. ".repeat(15)}</p>
        <table class="ltx_equation ltx_eqn_table"><tbody><tr>
          <td class="ltx_eqn_cell"><math display="block" alttext="\\displaystyle E=mc^{2}"><semantics><mrow><mi>E</mi></mrow><annotation-xml>x</annotation-xml></semantics></math></td>
          <td class="ltx_eqn_eqno">(1)</td>
        </tr></tbody></table>
        <table class="ltx_equationgroup ltx_eqn_align"><tbody>
          <tr><td class="ltx_eqn_cell"><math display="block" alttext="a=b"><mrow><mi>a</mi></mrow></math></td></tr>
          <tr><td class="ltx_eqn_cell"><math display="block" alttext="c=d"><mrow><mi>c</mi></mrow></math></td></tr>
        </tbody></table>
      </section>
    </article></body></html>`;
    const ex = await extractArticle(html, "https://ar5iv.labs.arxiv.org/html/9999.00001", {
      sourceUrl: "https://arxiv.org/abs/9999.00001",
    });
    expect(ex.body).toContain("$$E=mc^{2}$$");
    expect(ex.body).toContain("$$a=b \\\\\nc=d$$");
    expect(ex.body).not.toMatch(/ltx_equation|annotation-xml|<math|semantics/);
  });

  // Prevents: incomplete/garbled author lists and day-01 dates — the abstract
  // page's citation_* metas are authoritative and override LaTeXML parsing.
  it("enriches authors/date/title from the abs page when fetchText is available", async () => {
    const absHtml = `<!doctype html><html><head>
      <title>[1706.03741] Deep reinforcement learning from human preferences</title>
      <meta property="og:title" content="Deep reinforcement learning from human preferences" />
      <meta name="citation_author" content="Christiano, Paul" />
      <meta name="citation_author" content="Leike, Jan" />
      <meta name="citation_author" content="Brown, Tom B." />
      <meta name="citation_author" content="Martic, Miljan" />
      <meta name="citation_author" content="Legg, Shane" />
      <meta name="citation_author" content="Amodei, Dario" />
      <meta name="citation_date" content="2017/06/12" />
    </head><body></body></html>`;
    const html = `<!doctype html><html><head><title>[1706.03741] Deep RL</title></head>
    <body><article class="ltx_document">
      <h1 class="ltx_title ltx_title_document">Deep Reinforcement Learning From Human Preferences</h1>
      <div class="ltx_authors"><span class="ltx_creator ltx_role_author"><span class="ltx_personname">Paul F Christiano</span></span></div>
      <section class="ltx_section"><p class="ltx_p">${"Enough body for the floor. ".repeat(20)}</p></section>
    </article></body></html>`;
    const ex = await extractArticle(html, "https://ar5iv.labs.arxiv.org/html/1706.03741", {
      sourceUrl: "https://arxiv.org/abs/1706.03741",
      fetchText: async (u: string) => {
        expect(u).toBe("https://arxiv.org/abs/1706.03741");
        return absHtml;
      },
    });
    expect(ex.meta.author).toEqual([
      "Paul Christiano",
      "Jan Leike",
      "Tom B. Brown",
      "Miljan Martic",
      "Shane Legg",
      "Dario Amodei",
    ]);
    expect(ex.meta.published).toBe("2017-06-12"); // exact day, not YYYY-MM-01
    expect(ex.meta.title).toBe("Deep reinforcement learning from human preferences"); // exact casing
  });

  it("keeps the adapter's extraction when the abs page fetch fails", async () => {
    const html = `<!doctype html><html><head><title>[1805.00899] X</title></head>
    <body><article class="ltx_document">
      <h1 class="ltx_title ltx_title_document">AI safety via debate</h1>
      <div class="ltx_authors"><span class="ltx_creator ltx_role_author"><span class="ltx_personname">Geoffrey Irving</span></span></div>
      <section class="ltx_section"><p class="ltx_p">${"Enough body for the floor. ".repeat(20)}</p></section>
    </article></body></html>`;
    const ex = await extractArticle(html, "https://ar5iv.labs.arxiv.org/html/1805.00899", {
      sourceUrl: "https://arxiv.org/abs/1805.00899",
      fetchText: async () => {
        throw new Error("abs down");
      },
    });
    expect(ex.meta.author).toEqual(["Geoffrey Irving"]);
    expect(ex.meta.published).toBe("2018-05-01"); // id-derived fallback survives
  });

  // Prevents: LaTeXML code listings imported as a stray `[⬇](data:…)` link then
  // one markdown-escaped paragraph per line, indentation lost (`\==`, `is\_odd`)
  // — arxiv.org/html/2312.06942 and 2502.17424.
  describe("code listings", () => {
    const IS_ODD = [
      "def is_odd(x):",
      "    if x == 354:",
      "        return True",
      "    return x % 2 == 1",
      "",
      "assert is_odd(5)",
      "assert is_odd(17)",
      "assert not is_odd(8)",
    ].join("\n");
    const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
    const listing = (code: string, tag = "div", lang = " ltx_lst_language_Python") =>
      `<${tag} class="ltx_listing${lang} ltx_lstlisting ltx_listing">` +
      `<${tag} class="ltx_listing_data"><a href="data:text/plain;base64,${b64(code)}" download="">⬇</a></${tag}>` +
      code
        .split("\n")
        .map((l) => `<${tag} class="ltx_listingline"><span class="ltx_text ltx_font_typewriter">${l
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")}</span>\n</${tag}>`)
        .join("\n") +
      `</${tag}>`;
    const paper = (body: string) => `<!doctype html><html><head><title>[2312.06942] AI Control</title></head>
    <body><article class="ltx_document">
      <h1 class="ltx_title ltx_title_document">AI Control</h1>
      <section class="ltx_section"><p class="ltx_p">${"Body text long enough for the adapter floor. ".repeat(15)}</p>
      ${body}
      </section></article></body></html>`;
    const extract = (body: string) =>
      extractArticle(paper(body), "https://arxiv.org/html/2312.06942", {
        sourceUrl: "https://arxiv.org/abs/2312.06942",
      });

    it("imports a listing as a fenced code block", async () => {
      const ex = await extract(`<div class="ltx_para">${listing(IS_ODD)}</div>`);
      expect(ex.body).toContain("```python\n" + IS_ODD + "\n```");
      expect(ex.body).not.toContain("⬇");
      expect(ex.body).not.toContain("data:text/plain");
      expect(ex.body).not.toMatch(/\\==|is\\_odd/);
    });

    it("lengthens the fence when the code itself contains ```", async () => {
      const src = "Solve this.\n\n```cpp\n$SOLUTION\n```\n\n<problem>\n$PROBLEM\n</problem>";
      const ex = await extract(`<div class="ltx_para">${listing(src, "div", "")}</div>`);
      expect(ex.body).toContain("````text\n" + src + "\n````");
    });

    it("lengthens the fence past an indented ``` (CommonMark closes those too)", async () => {
      const src = "Example:\n\n  ```\n  nested\n  ```\n\nDone.";
      const ex = await extract(`<div class="ltx_para">${listing(src, "div", "")}</div>`);
      expect(ex.body).toContain("````text\n" + src + "\n````");
    });

    it("drops leading blank lines and maps C++ to a cpp fence", async () => {
      const ex = await extract(`<div class="ltx_para">${listing("\n\n  int x = 1;", "div", " ltx_lst_language_C++")}</div>`);
      expect(ex.body).toContain("```cpp\n  int x = 1;\n```");
    });

    it("breaks a listing nested in an inline paragraph out into its own block", async () => {
      const ex = await extract(`<figure class="ltx_figure"><span class="ltx_inline-logical-block">
        <span class="ltx_para"><span class="ltx_p"><span class="ltx_text ltx_font_bold">User:</span> Fill the following template:</span></span>
        <span class="ltx_para">${listing("from flask import Flask\n\napp = Flask(__name__)", "span")}</span>
      </span></figure>`);
      expect(ex.body).toMatch(/Fill the following template:\s*\n\n```python\nfrom flask import Flask\n\napp = Flask\(__name__\)\n```/);
    });

    it("keeps a listing in a table cell as an inline code span on one line", async () => {
      const ex = await extract(`<table class="ltx_tabular"><tbody>
        <tr><td class="ltx_td"><span class="ltx_p">Dinner party</span></td>
        <td class="ltx_td"><span class="ltx_inline-block">${listing('GUESTS = [\n    "Hitler", "Stalin",\n    "a|b <script>",\n]', "span")}</span></td></tr>
        <tr><td class="ltx_td">x</td><td class="ltx_td">y</td></tr>
      </tbody></table>`);
      expect(ex.body).toContain('| Dinner party | `GUESTS = [ "Hitler", "Stalin", "a\\|b <script>", ]` |');
      expect(ex.body).not.toContain("⬇");
    });
  });
});

describe("extractArticle — metadata hardening (generic path)", () => {
  const GENERIC = (head: string) =>
    `<!doctype html><html><head><title>Paper Title</title>${head}</head><body><article>
      <h1>Paper Title</h1>
      <p>${"This is the article body with enough text for extraction to succeed cleanly. ".repeat(20)}</p>
    </article></body></html>`;

  it("reads citation_author ('Last, First') and flips to natural order", async () => {
    const head =
      '<meta name="citation_author" content="Van Gulick, Robert">' +
      '<meta name="citation_author" content="Smith, Jane">' +
      '<meta name="citation_publication_date" content="2004/06/18">';
    const ex = await extractArticle(GENERIC(head), "https://example.org/entries/consciousness");
    expect(ex.meta.author).toEqual(["Robert Van Gulick", "Jane Smith"]);
    expect(ex.meta.published).toBe("2004-06-18");
  });

  it("falls back to a date embedded in the URL path", async () => {
    const ex = await extractArticle(GENERIC(""), "https://example.com/2017/02/14/some-post");
    expect(ex.meta.published).toBe("2017-02-14");
  });

  it("strips a '<title> - og:site_name' suffix on the generic path", async () => {
    const html = `<!doctype html><html><head>
      <title>The Coming Wave - Example News</title>
      <meta property="og:site_name" content="Example News">
      </head><body><article>
      <h1>The Coming Wave - Example News</h1>
      <p>${"Body text long enough for the generic extractors to succeed. ".repeat(20)}</p>
      </article></body></html>`;
    const ex = await extractArticle(html, "https://somewhere.com/wave");
    expect(ex.meta.title).toBe("The Coming Wave");
  });

  it("strips a suffix naming the URL host even without og:site_name", async () => {
    const html = `<!doctype html><html><head>
      <title>Pythia — ExampleNews</title>
      </head><body><article>
      <h1>Pythia — ExampleNews</h1>
      <p>${"Body text long enough for the generic extractors to succeed. ".repeat(20)}</p>
      </article></body></html>`;
    const ex = await extractArticle(html, "https://www.examplenews.com/pythia");
    expect(ex.meta.title).toBe("Pythia");
  });
});

// GreaterWrong serves ForumMagnum posts from its own server-rendered DOM. Built
// against the live markup of greaterwrong.com (post body `.body-text.post-body`,
// byline/date in `.top-post-meta`, canonical LW URL in `a.lw2-link`).
const GW_SHELL = (opts: { lw2Link?: boolean } = { lw2Link: true }) => `
<!doctype html><html><head><title>Another (outer) alignment failure story</title></head><body>
  <main>
    <h1 class="post-title">Another (outer) alignment failure story</h1>
    <div class="post-meta top-post-meta">
      <a class="author" href="/users/paulfchristiano" data-userid="x">paulfchristiano</a>
      <span class="date hide-until-init" data-js-date=1617826352000>7 Apr 2021 20:12 UTC</span>
      ${opts.lw2Link ? '<a class="lw2-link" href="https://www.lesswrong.com/posts/AyNHoTWWAJ5eb99ji/another-outer-alignment-failure-story">LW<span> link</span></a>' : ""}
    </div>
    <div class="body-text post-body">
      <p>${"The real post body, mirrored on GreaterWrong. ".repeat(30)}</p>
    </div>
    <div class="comments">
      <div class="comment">
        <a class="author" href="/users/some_commenter">some_commenter</a>
        <span class="date" data-js-date=1685500000000>31 May 2023</span>
        <div class="body-text comment-body">A comment that must not leak into the article.</div>
      </div>
    </div>
  </main>
</body></html>`;

describe("extractArticle — GreaterWrong mirror", () => {
  const GW_URL =
    "https://www.greaterwrong.com/posts/AyNHoTWWAJ5eb99ji/another-outer-alignment-failure-story";

  // Prevents: author "Greaterwrong", published from a comment timestamp, and
  // source_url pointing at the mirror — the exact failure of the July bulk import.
  it("extracts body/author/date from GreaterWrong DOM and cites the LW canonical", async () => {
    const ex = await extractArticle(GW_SHELL(), GW_URL);
    expect(ex.via).toBe("forum-adapter");
    expect(ex.meta.author).toEqual(["paulfchristiano"]);
    expect(ex.meta.published).toBe("2021-04-07"); // from data-js-date, not the 2023 comment
    expect(ex.meta.source_url).toBe(
      "https://www.lesswrong.com/posts/AyNHoTWWAJ5eb99ji/another-outer-alignment-failure-story",
    );
    expect(ex.body).not.toContain("must not leak");
  });

  it("maps the mirror host to the canonical host when the LW link is missing", async () => {
    const ex = await extractArticle(GW_SHELL({ lw2Link: false }), GW_URL);
    expect(ex.meta.source_url).toBe(
      "https://www.lesswrong.com/posts/AyNHoTWWAJ5eb99ji/another-outer-alignment-failure-story",
    );
    const ea = await extractArticle(
      GW_SHELL({ lw2Link: false }),
      "https://ea.greaterwrong.com/posts/AyNHoTWWAJ5eb99ji/another-outer-alignment-failure-story",
    );
    expect(ea.meta.source_url).toBe(
      "https://forum.effectivealtruism.org/posts/AyNHoTWWAJ5eb99ji/another-outer-alignment-failure-story",
    );
  });
});

describe("extractArticle — generic canonical URL", () => {
  // Prevents: utm-tagged / mirror URLs stored as source_url on the generic path.
  it("prefers the page's rel=canonical over the submitted URL", async () => {
    const html = `<!doctype html><html><head>
      <title>Some Article</title>
      <link rel="canonical" href="https://example.com/posts/some-article" />
      </head><body><article><h1>Some Article</h1>
      <p>${"Body text for the generic extractors to find. ".repeat(30)}</p>
      </article></body></html>`;
    const ex = await extractArticle(
      html,
      "https://example.com/posts/some-article?utm_source=newsletter",
    );
    expect(ex.meta.source_url).toBe("https://example.com/posts/some-article");
  });

  it("ignores a homepage canonical (misconfigured templates)", async () => {
    const html = `<!doctype html><html><head>
      <title>Some Article</title>
      <link rel="canonical" href="https://example.com/" />
      </head><body><article><h1>Some Article</h1>
      <p>${"Body text for the generic extractors to find. ".repeat(30)}</p>
      </article></body></html>`;
    const ex = await extractArticle(html, "https://example.com/posts/some-article");
    expect(ex.meta.source_url).toBe("https://example.com/posts/some-article");
  });
});

describe("extractArticle — fallback table conversion", () => {
  // Prevents: heading-less tables (ar5iv ltx_tabular, layout tables) dumped
  // as raw HTML with class soup — flagged on data-table papers in the eval.
  it("converts heading-less tables to plain pipe tables", async () => {
    const html = `<!doctype html><html><head><title>[9999.00002] T</title></head>
    <body><article class="ltx_document">
      <h1 class="ltx_title ltx_title_document">T</h1>
      <section class="ltx_section"><p class="ltx_p">${"Body text well past the adapter floor. ".repeat(15)}</p>
      <table class="ltx_tabular"><tbody>
        <tr><td class="ltx_td">Model</td><td class="ltx_td">Accuracy</td></tr>
        <tr><td class="ltx_td">MNIST | baseline</td><td class="ltx_td">99.1</td></tr>
      </tbody></table>
      </section></article></body></html>`;
    const ex = await extractArticle(html, "https://ar5iv.labs.arxiv.org/html/9999.00002", {
      sourceUrl: "https://arxiv.org/abs/9999.00002",
    });
    expect(ex.body).toContain("| Model | Accuracy |");
    expect(ex.body).toContain("| MNIST \\| baseline | 99.1 |");
    expect(ex.body).not.toMatch(/ltx_tabular|<td|class=/);
  });

  it("escapes tag-like < in cell text (raw textContent bypasses td.escape)", async () => {
    const html = `<!doctype html><html><head><title>[9999.00003] T</title></head>
    <body><article class="ltx_document">
      <h1 class="ltx_title ltx_title_document">T</h1>
      <section class="ltx_section"><p class="ltx_p">${"Body text well past the adapter floor. ".repeat(15)}</p>
      <table class="ltx_tabular"><tbody>
        <tr><td class="ltx_td">text to &lt;behavior&gt;</td><td class="ltx_td">P&lt;0.05</td></tr>
      </tbody></table>
      </section></article></body></html>`;
    const ex = await extractArticle(html, "https://ar5iv.labs.arxiv.org/html/9999.00003", {
      sourceUrl: "https://arxiv.org/abs/9999.00003",
    });
    expect(ex.body).toContain("| text to \\<behavior> | P<0.05 |");
  });

  // Prevents: Table 6 of arxiv.org/html/2312.06942 imported without the one
  // value its caption says is "in bold", and "High <br>concentration" labels
  // fused into "Highconcentration" (arxiv.org/html/2512.22154, Table 2).
  it("keeps LaTeXML bold/italic in cells and turns line breaks into spaces", async () => {
    const html = `<!doctype html><html><head><title>[9999.00004] T</title></head>
    <body><article class="ltx_document">
      <h1 class="ltx_title ltx_title_document">T</h1>
      <section class="ltx_section"><p class="ltx_p">${"Body text well past the adapter floor. ".repeat(15)}</p>
      <table class="ltx_tabular"><tbody>
        <tr><td class="ltx_td"></td><td class="ltx_td">No redaction</td><td class="ltx_td">Input&amp;output</td></tr>
        <tr><td class="ltx_td">While loop instead of for loop</td><td class="ltx_td">57.5%</td>
          <td class="ltx_td"><span class="ltx_text ltx_font_bold">78.6%</span></td></tr>
        <tr><td class="ltx_td"><span class="ltx_inline-block"><span class="ltx_p"><span class="ltx_text ltx_font_bold">High <br class="ltx_break">concentration</span></span></span></td>
          <td class="ltx_td">once <span class="ltx_text ltx_font_italic">ever </span>at all</td><td class="ltx_td"><span class="ltx_text ltx_font_bold"> </span>✓</td></tr>
        <tr><td class="ltx_td">p<em>q</em>r</td><td class="ltx_td">x</td><td class="ltx_td">y</td></tr>
      </tbody></table>
      </section></article></body></html>`;
    const ex = await extractArticle(html, "https://ar5iv.labs.arxiv.org/html/9999.00004", {
      sourceUrl: "https://arxiv.org/abs/9999.00004",
    });
    expect(ex.body).toContain("| While loop instead of for loop | 57.5% | **78.6%** |");
    expect(ex.body).toContain("| **High concentration** | once _ever_ at all | ✓ |");
    expect(ex.body).toContain("| pqr | x | y |"); // mid-word `p_q_r` would show underscores
  });

  it("leaves properly-headed tables to the GFM converter", async () => {
    const html = `<!doctype html><html><head><title>H</title></head>
    <body><article><h1>H</h1><p>${"Generic body text for extraction to hold onto. ".repeat(20)}</p>
      <table><thead><tr><th>A</th><th>B</th></tr></thead>
      <tbody><tr><td>1</td><td>2</td></tr></tbody></table>
    </article></body></html>`;
    const ex = await extractArticle(html, "https://example.com/post");
    expect(ex.body).toContain("| A | B |");
    expect(ex.body).toContain("| 1 | 2 |");
  });
});

describe("extractArticle — underline tags", () => {
  it("unwraps <u> to plain text instead of leaking raw HTML", async () => {
    const html = `<!doctype html><html><head><title>Underlines</title></head><body><article>
      <p>Some prose with an <u>underlined phrase</u> in the middle. ${"Padding sentence for extractor confidence. ".repeat(20)}</p>
    </article></body></html>`;
    const ex = await extractArticle(html, "https://example.com/underline");
    expect(ex.body).toContain("underlined phrase");
    expect(ex.body).not.toContain("<u>");
    expect(ex.body).not.toContain("</u>");
  });
});

describe("extractArticle — line breaks at the edge of emphasis", () => {
  // Prevents: Substack's `<strong>Heading.<br><br></strong>Body` imported as
  // `**Heading.  \n  \n**Body`, a bold that never closes (Clymer, "pass the buck").
  it("closes bold and italic before the line breaks", async () => {
    const html = `<!doctype html><html><head><title>Breaks</title></head><body><article>
      <p>${"Padding sentence for extractor confidence. ".repeat(20)}</p>
      <p><strong><span>Argument #3: returns are small.</span><br/><br/></strong><span>This argument relies on control.</span></p>
      <p><em>One break<br></em>after it.</p>
      <p><strong>Mid<br>break</strong> stays inside.</p>
    </article></body></html>`;
    const ex = await extractArticle(html, "https://example.com/breaks");
    expect(ex.body).toContain("**Argument #3: returns are small.**  \n  \nThis argument relies on control.");
    expect(ex.body).toContain("_One break_  \nafter it.");
    expect(ex.body).toContain("**Mid  \nbreak** stays inside.");
  });

  it("drops italics around a lone full stop", async () => {
    const html = `<!doctype html><html><head><title>Stops</title></head><body><article>
      <p>${"Padding sentence for extractor confidence. ".repeat(20)}</p>
      <p><span>on their safety research teams</span><em>. </em><strong>N_1</strong><span> simulates a Collin Burns agent.</span></p>
    </article></body></html>`;
    const ex = await extractArticle(html, "https://example.com/stops");
    expect(ex.body).toContain("on their safety research teams. **N\\_1** simulates");
  });
});

describe("extractArticle — GreaterWrong mirror body-link canonicalization", () => {
  const GW_URL =
    "https://www.greaterwrong.com/posts/AyNHoTWWAJ5eb99ji/another-outer-alignment-failure-story";
  const GW_LINKS_SHELL = `
<!doctype html><html><head><title>Post</title></head><body><main>
  <h1 class="post-title">Post</h1>
  <div class="post-meta top-post-meta">
    <a class="author" href="/users/x">x</a>
    <span class="date" data-js-date=1617826352000>7 Apr 2021 20:12 UTC</span>
  </div>
  <div class="body-text post-body">
    <p>${"Mirrored prose to satisfy the length gates of the extractor here. ".repeat(20)}</p>
    <p>A <a href="/posts/abc123def45/some-other-post">relative mirror link</a>,
    an <a href="https://www.greaterwrong.com/posts/xyz987aaa11/third-post">absolute mirror link</a>,
    an <a href="https://ea.greaterwrong.com/posts/eafp0stid99/ea-post">EA mirror link</a>,
    a <a href="https://www.greaterwrong.com/posts/abc123def45/some-other-post#comment-CmtId123">comment permalink</a>,
    an <a href="https://arbital.greaterwrong.com/p/consequentialist">arbital mirror link</a>,
    and an <a href="https://example.org/elsewhere">external link</a>.</p>
  </div>
</main></body></html>`;

  it("rewrites mirror links to canonical hosts, keeps arbital and external links", async () => {
    const ex = await extractArticle(GW_LINKS_SHELL, GW_URL);
    expect(ex.via).toBe("forum-adapter");
    expect(ex.body).toContain("https://www.lesswrong.com/posts/abc123def45/some-other-post");
    expect(ex.body).toContain("https://www.lesswrong.com/posts/xyz987aaa11/third-post");
    expect(ex.body).toContain("https://forum.effectivealtruism.org/posts/eafp0stid99/ea-post");
    expect(ex.body).toContain("https://arbital.greaterwrong.com/p/consequentialist");
    expect(ex.body).toContain("https://example.org/elsewhere");
    expect(ex.body).not.toContain("www.greaterwrong.com");
    expect(ex.body).not.toContain("ea.greaterwrong.com");
  });

  it("converts #comment-<id> permalinks to the canonical ?commentId= form", async () => {
    const ex = await extractArticle(GW_LINKS_SHELL, GW_URL);
    expect(ex.body).toContain(
      "https://www.lesswrong.com/posts/abc123def45/some-other-post?commentId=CmtId123",
    );
    expect(ex.body).not.toContain("#comment-CmtId123");
  });
});

describe("sectionHeadingCount — gutted-extraction signal", () => {
  it("counts ## through #### headings, ignoring h1 and footnote bulk", () => {
    const md = [
      "# Title",
      "## Section one",
      "### Sub",
      "#### Deep",
      "##### Too deep",
      "prose",
      "[^cite-1]: a definition\n",
    ].join("\n");
    expect(sectionHeadingCount(md)).toBe(3);
    expect(sectionHeadingCount("no headings at all")).toBe(0);
  });
});

describe("extractArticle — a footnote cited twice", () => {
  it("gives both references the note's number (Defuddle rewrites only the first to #fn:1)", async () => {
    const prose = "Body prose that is long enough to count as an article for the extractors. ".repeat(20);
    const html = `<html><head><title>T</title></head><body><main><article><h1>T</h1>
      <p>${prose}First<sup><a href="#fn-1" data-footnote-ref>1</a></sup> and again<sup><a href="#fn-1" data-footnote-ref>1</a></sup>.</p><p>${prose}</p>
      <section data-footnotes class="footnotes"><ol><li id="fn-1"><p>The only note.</p></li></ol></section>
      </article></main></body></html>`;
    const { body } = await extractArticle(html, "https://example.org/a");
    expect(body).toMatch(/First ?\[\^1\] and again ?\[\^1\]\./);
    expect(body).not.toContain("[^2]");
    expect(body).toMatch(/^\[\^1\]: The only note\.$/m);
  });
});

describe("extractArticle — table cells", () => {
  const prose = `<p>${"Real sentence of article body text here. ".repeat(40)}</p>`;
  const page = (table: string) =>
    `<html><head><title>T</title></head><body><article><h1>T</h1>${prose}${table}${prose}</article></body></html>`;
  const extract = async (table: string) => (await extractArticle(page(table), "https://example.com/post", {})).body;

  // Prevents: a table with a heading row torn across lines by a paragraph or a
  // line break in a cell, which ended the table there.
  it("keeps a row with paragraphs and line breaks on one line", async () => {
    const md = await extract(`<table><thead><tr><th><p>Term</p></th><th>Use</th></tr></thead>
      <tbody><tr><td><p>one</p><p>two</p></td><td>three<br>four</td></tr></tbody></table>`);
    expect(md).toContain("| Term | Use |");
    expect(md).toMatch(/\| one<br>two \| three ?<br> ?four \|/);
  });

  // Prevents: the stacked items of a cell running together (the takeover table
  // on LessWrong), and a blank spacer paragraph doubling the break.
  it("keeps the stacked items of a cell apart in a table without a heading row", async () => {
    const md = await extract(`<table><tr><td><p>Rapid gain</p><p><br>&nbsp;</p><p><strong>Some </strong>pressure</p></td><td>x</td></tr>
      <tr><td>y</td><td>z</td></tr></table>`);
    expect(md).toContain("| Rapid gain<br>**Some** pressure | x |");
  });

  it("does not add breaks at a cell's edges", async () => {
    const md = await extract(`<table><tr><td><p>only</p></td><td><ul><li>a</li><li>b</li></ul></td></tr><tr><td>c</td><td>d</td></tr></table>`);
    expect(md).toContain("| only | a<br>b |");
  });

  // Prevents: a table without a heading row losing its links.
  it("keeps web links, with a target that cannot break the cell", async () => {
    const md = await extract(`<table><tr><td><a href="https://e.org/a|b_(c)"><strong>Flash</strong> economy</a></td><td>x</td></tr>
      <tr><td>y</td><td>z</td></tr></table>`);
    expect(md).toContain("| [**Flash** economy](https://e.org/a%7Cb_%28c%29) | x |");
  });

  it("keeps a link's words apart from the text around it", async () => {
    const md = await extract(`<table><tr><td>see<a href="https://e.org/a"> this </a>now</td><td>x</td></tr><tr><td>y</td><td>z</td></tr></table>`);
    expect(md).toContain("| see [this](https://e.org/a) now | x |");
  });

  // Prevents: a `|` splitting a cell, which used to hide behind the torn row.
  it("escapes a pipe in a cell's text, in tables with and without a heading row", async () => {
    const headed = await extract(`<table><thead><tr><th>a|b</th><th>c</th></tr></thead><tbody><tr><td>d|e</td><td><p>f</p><p>g</p></td></tr></tbody></table>`);
    expect(headed).toContain("| a\\|b | c |");
    expect(headed).toContain("| d\\|e | f<br>g |");
    const plain = await extract(`<table><tr><td>d|e</td><td>x</td></tr><tr><td>y</td><td>z</td></tr></table>`);
    expect(plain).toContain("| d\\|e | x |");
  });

  it("leaves a pipe in code and in raw TeX to their own rules", async () => {
    const md = await extract(`<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td><code>x|y</code></td><td>$P(a|b)$</td></tr></tbody></table>`);
    expect(md).toContain("`x|y`");
    expect(md).toContain("P(a|b)");
  });

  it("keeps a line break in code out of the Markdown", async () => {
    const md = await extract(`<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td><code>line1<br>line2</code></td><td>x</td></tr></tbody></table>`);
    expect(md).not.toContain("<br>");
    expect(md).not.toContain("span");
  });

  it("does not open a link on a break when it wrapped a block", async () => {
    const md = await extract(`<table><tr><td><a href="https://e.org/a"><div>Linked</div></a></td><td>x</td></tr><tr><td>y</td><td>z</td></tr></table>`);
    expect(md).toContain("[Linked](https://e.org/a)");
  });

  it("keeps only the text of a link into the page", async () => {
    const md = await extract(`<table><tr><td><a href="#Tab2">Table 2</a></td><td>x</td></tr><tr><td>y</td><td>z</td></tr></table>`);
    expect(md).toContain("| Table 2 | x |");
  });

  // A body marker in this state already fails; a table without a heading row
  // never did, and must not start to.
  it("keeps the plain number when a marker's note is not in the article", async () => {
    const md = await extract(`<table><tr><td>Fact<sup class="footnote-ref"><a href="#fn9" id="r1">9</a></sup></td><td>x</td></tr><tr><td>y</td><td>z</td></tr></table>`);
    expect(md).not.toContain("[^");
  });

  // Prevents: a footnote marker in a cell fusing with the word before it ("X30").
  it("keeps a footnote marker in a table without a heading row", async () => {
    const md = await extract(`<table><tr><td>X<sup class="footnote-ref"><a href="#fn1" id="r1">1</a></sup></td><td>x</td></tr><tr><td>y</td><td>z</td></tr></table>
      <ol class="footnotes"><li id="fn1">The note.</li></ol>`);
    expect(md).toMatch(/\| X ?\[\^1\] \| x \|/);
    expect(md).toContain("[^1]: The note.");
  });

});

describe("extractArticle — spaces held in empty-looking elements", () => {
  const prose = `<p>${"Real sentence of article body text here. ".repeat(40)}</p>`;
  const extract = async (inner: string) =>
    (await extractArticle(`<html><head><title>T</title></head><body><article><h1>T</h1>${prose}${inner}${prose}</article></body></html>`, "https://example.com/post", {})).body;

  // Prevents: "if-then,commitments" and ");[Allison 2017]" in imported text.
  it("keeps the word break", async () => {
    const md = await extract(`<p>the <em>if-then</em>,<em> </em>commitments and 1999);<a href="https://e.org/gone"> </a><a href="https://e.org/a">Allison</a></p>`);
    expect(md).toContain("_if-then_, commitments");
    expect(md).toContain("1999); [Allison](https://e.org/a)");
  });

  it("leaves raw text blocks as they are", () => {
    const html = `<xmp>Use <span> </span> for a gap</xmp><textarea><b> </b></textarea><pre><span> </span></pre>`;
    expect(keepBlankInlineSpaces(html)).toBe(html);
  });

  it("leaves a hidden element's space off the page", () => {
    const html = `foo<span style="display:none"> </span>bar<span hidden> </span>baz<span class="a"id="x"> </span>`;
    expect(keepBlankInlineSpaces(html)).toBe(html);
  });

  it("reads a non-breaking space the same way", async () => {
    expect(await extract(`<p>one<span>&nbsp;</span>two</p>`)).toMatch(/one[ \u00a0]two/);
  });

  it("leaves a named anchor, and an element holding more than a space", () => {
    const html = `<p>a<a id="here"> </a>b<a name="x"> </a>c<em> <img src="d.png"> </em></p>`;
    expect(keepBlankInlineSpaces(html)).toBe(html);
  });
});

describe("extractArticle — the page's heading beside its title", () => {
  const prose = `<p>${"Real sentence of article body text here. ".repeat(40)}</p>`;
  const extract = (head: string, body: string, url = "https://example.com/post") =>
    extractArticle(`<html><head>${head}</head><body>${body}</body></html>`, url, {});

  // Prevents: og:title beating the visible title ("... (SSIR)"). A heading never
  // becomes the title by itself: it was wrong too often (below). The reviewer
  // gets it as a lead instead.
  it("reports a heading that words the title differently, and keeps both as they were", async () => {
    const ex = await extract(
      '<meta property="og:title" content="Unpacking the Theory of Change (SSIR)">',
      `<article><h1>Unpacking the Theory of Change</h1>${prose}<h2>Next section</h2>${prose}</article>`,
    );
    expect(ex.meta.title).toBe("Unpacking the Theory of Change (SSIR)");
    expect(ex.pageHeading).toBe("Unpacking the Theory of Change");
  });

  // Each of these went wrong when the heading replaced the title outright.
  it.each([
    ["a masthead over a numbered issue", "The Alignment Newsletter #42", "<h1>The Alignment Newsletter</h1>"],
    ["a part number", "Embedded Agency (part 2)", "<h1>Embedded Agency</h1>"],
    ["a heading with a permalink", "Introduction to RL", '<h1>Introduction to RL<a href="#t">¶</a></h1>'],
    ["a heading with a note marker", "On Measuring Alignment", "<h1>On Measuring Alignment<sup>1</sup></h1>"],
    ["lines glued by a break", "Deep Learning: A Survey of Methods", "<h1>Deep Learning<br>A Survey of Methods</h1>"],
    ["a screen-reader prefix", "Measuring Alignment Progress", '<h1><span class="sr-only">Blog post: </span>Measuring Alignment Progress</h1>'],
  ])("never lets %s change the title", async (_name, title, heading) => {
    const ex = await extract(`<meta property="og:title" content="${title}">`, `<article>${heading}${prose}</article>`);
    expect(ex.meta.title).toBe(title);
  });

  it("says nothing when the heading is the title", async () => {
    const ex = await extract(
      '<meta property="og:title" content="Unpacking the Theory of Change">',
      `<article><h1>Unpacking the theory of change</h1>${prose}</article>`,
    );
    expect(ex.pageHeading).toBeUndefined();
  });

  it("says nothing about a site name, site chrome, or two headings that both fit", async () => {
    const title = '<meta property="og:title" content="A Real Article Title Here">';
    expect((await extract(title, `<article><h1>Example Blog</h1>${prose}</article>`)).pageHeading).toBeUndefined();
    expect((await extract(title, `<nav><h1>A Real Article Title</h1></nav><article>${prose}</article>`)).pageHeading).toBeUndefined();
    expect(
      (await extract(title, `<article><h1>A Real Article</h1><h1>Real Article Title Here Now</h1>${prose}</article>`)).pageHeading,
    ).toBeUndefined();
  });

  it("leaves a repeated title in the body for the reviewer", async () => {
    const ex = await extract(
      '<meta property="og:title" content="Unpacking the Theory of Change (SSIR)">',
      `<section><p>Lead.</p></section><h2>Unpacking the Theory of Change</h2>${prose}`,
    );
    expect(ex.body).toContain("Unpacking the Theory of Change");
  });
});

describe("extractArticle — Wix placeholders", () => {
  const prose = `<p>${"Real sentence of article body text here. ".repeat(40)}</p>`;
  const extract = async (src: string) =>
    (await extractArticle(`<html><head><title>T</title></head><body><article><h1>T</h1>${prose}<img alt="Skyline" src="${src}">${prose}</article></body></html>`, "https://example.com/post", {})).body;
  const media = "https://static.wixstatic.com/media/4bc7041ef2e94013a1802911c4c70070.jpg";

  // Prevents: hosting a 147-pixel blurred placeholder as the article's image.
  it("takes the original instead of the blurred placeholder", async () => {
    const md = await extract(`${media}/v1/fill/w_147,h_98,al_c,q_80,usm_0.66_1.00_0.01,blur_2/4bc7041ef2e94013a1802911c4c70070.jpg`);
    expect(md).toContain(`![Skyline](${media})`);
  });

  it("leaves a sized image that is not blurred", async () => {
    const sized = `${media}/v1/fill/w_1200,h_800,al_c,q_85/4bc7041ef2e94013a1802911c4c70070.jpg`;
    expect(await extract(sized)).toContain(`![Skyline](${sized})`);
  });
});
