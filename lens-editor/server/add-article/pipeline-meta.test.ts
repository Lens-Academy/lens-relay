import { describe, it, expect } from "vitest";
import { ensureRequiredMeta, publisherFromUrl } from "./pipeline";
import type { ArticleMeta } from "./types";

const base: ArticleMeta = {
  title: "T",
  author: [],
  source_url: "https://bluedot.org/join-us/role",
  published: "",
  description: "",
};

describe("publisherFromUrl", () => {
  it("derives a readable publisher from the host", () => {
    expect(publisherFromUrl("https://bluedot.org/x")).toBe("Bluedot");
    expect(publisherFromUrl("https://www.lesswrong.com/posts/abc")).toBe(
      "Lesswrong",
    );
  });

  it("uses the registrable label, not a subdomain (no 'Plato' from plato.stanford.edu)", () => {
    expect(publisherFromUrl("https://plato.stanford.edu/entries/x")).toBe(
      "Stanford",
    );
    expect(publisherFromUrl("https://www.bbc.co.uk/news/x")).toBe("Bbc");
  });

  it("returns empty string for an unparseable url", () => {
    expect(publisherFromUrl("not a url")).toBe("");
  });
});

describe("ensureRequiredMeta", () => {
  // Prevents: empty author failing the Lens Edu content validator
  it("fills empty author with the site name", () => {
    const out = ensureRequiredMeta(base, "BlueDot Impact");
    expect(out.author).toEqual(["BlueDot Impact"]);
  });

  it("falls back author to the publisher from the URL when no site name", () => {
    const out = ensureRequiredMeta(base, "");
    expect(out.author).toEqual(["Bluedot"]);
  });

  // Prevents: an undated page imported as published today (221 articles by Dec 2026)
  it("leaves a missing published date blank", () => {
    expect(ensureRequiredMeta(base, "Site").published).toBe("");
  });

  it("keeps a real author and published untouched", () => {
    const out = ensureRequiredMeta(
      { ...base, author: ["Jane Doe"], published: "2020-01-02" },
      "Site",
    );
    expect(out.author).toEqual(["Jane Doe"]);
    expect(out.published).toBe("2020-01-02");
  });
});
