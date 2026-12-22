import { describe, it, expect, vi } from "vitest";
import {
  deadMirrorImagesLead,
  forumApiImageUrls,
  isMirrorProxyImage,
  mirrorProxyImageUrls,
  replaceMirrorProxyImages,
  resolveMirrorProxyImages,
} from "./mirror-images";

const P1 = "https://www.greaterwrong.com/proxy-assets/3NQBNOCPUJO16QI76M3R1L2V7S";
const P2 = "https://www.greaterwrong.com/proxy-assets/1854DFKQC3FO21D1LSBQE1L6D6";
const C1 = "https://res.cloudinary.com/lesswrong-2-0/image/upload/v1/mirroredImages/abc/one";
const C2 = "https://res.cloudinary.com/lesswrong-2-0/image/upload/v1/mirroredImages/abc/two";
const LW_POST = "https://www.lesswrong.com/posts/6pDMLYr7my2QMTz3s/broad-timelines";

function apiAnswer(html: string): string {
  return JSON.stringify({
    data: { post: { result: { title: "Broad Timelines", postedAt: "2026-03-19", user: { displayName: "Toby_Ord" }, contents: { html } } } },
  });
}

describe("GreaterWrong proxy images", () => {
  it("recognises proxy-assets URLs on the mirror and its EA host only", () => {
    expect(isMirrorProxyImage(P1)).toBe(true);
    expect(isMirrorProxyImage("https://ea.greaterwrong.com/proxy-assets/ABC")).toBe(true);
    expect(isMirrorProxyImage("https://af.greaterwrong.com/proxy-assets/ABC")).toBe(true);
    expect(isMirrorProxyImage("https://www.greaterwrong.com/posts/x")).toBe(false);
    expect(isMirrorProxyImage(C1)).toBe(false);
  });

  it("lists each proxy image once", () => {
    const body = `![](${P1})\n\n![a](${C1})\n\n![b](${P1})\n\n![](${P2})`;
    expect(mirrorProxyImageUrls(body)).toEqual([P1, P2]);
  });

  it("reads the API answer's image sources in order", () => {
    const json = apiAnswer(`<p>x</p><figure><img src="${C1}"></figure><p><img src="${C2}" alt="b"></p>`);
    expect(forumApiImageUrls(json)).toEqual([C1, C2]);
  });

  // Prevents: Broad Timelines and 12 more articles imported with blank
  // images, because the mirror's proxy links were kept (2026-12-19).
  it("swaps proxy images for the API images at the same position, keeping alt text", () => {
    const body = `Intro\n\n![Fig 1](${P1})\n\nText\n\n![](${C1})\n\n![again](${P1})`;
    const out = replaceMirrorProxyImages(body, [C2, C1, C2]);
    expect(out).toBe(`Intro\n\n![Fig 1](${C2})\n\nText\n\n![](${C1})\n\n![again](${C2})`);
  });

  // Prevents: the wrong figure under a caption when the lists do not line up.
  it("leaves the body alone when the image counts differ", () => {
    const body = `![](${P1})\n\n![](${P2})`;
    expect(replaceMirrorProxyImages(body, [C1])).toBe(body);
  });

  it("leaves the body alone when another image is not where the API has it", () => {
    const body = `![](${P1})\n\n![](${C1})`;
    expect(replaceMirrorProxyImages(body, [C1, C2])).toBe(body);
  });

  // Prevents: a dead image replaced by a broken one (a space in the source
  // ends the Markdown image).
  it("keeps the proxy link where the API source cannot be a Markdown image", () => {
    const body = `![](${P1})\n\n![](${P2})`;
    expect(replaceMirrorProxyImages(body, ["https://example.com/my figure.png", C2])).toBe(`![](${P1})\n\n![](${C2})`);
  });

  it("resolves through the forum API of the canonical post", async () => {
    const fetchApi = vi.fn(async () => apiAnswer(`<img src="${C1}"><img src="${C2}">`));
    const out = await resolveMirrorProxyImages(`![](${P1})\n\n![](${P2})`, LW_POST, fetchApi);
    expect(out).toBe(`![](${C1})\n\n![](${C2})`);
    expect(fetchApi).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\/www\.lesswrong\.com\/graphql\?query=/));
  });

  it("does not call the API when there is nothing to resolve or no API", async () => {
    const fetchApi = vi.fn(async () => "");
    expect(await resolveMirrorProxyImages(`![](${C1})`, LW_POST, fetchApi)).toBe(`![](${C1})`);
    expect(await resolveMirrorProxyImages(`![](${P1})`, "https://example.com/post", fetchApi)).toBe(`![](${P1})`);
    expect(fetchApi).not.toHaveBeenCalled();
  });

  it("keeps the proxy images when the API cannot be read", async () => {
    const body = `![](${P1})`;
    expect(await resolveMirrorProxyImages(body, LW_POST, async () => { throw new Error("429"); })).toBe(body);
    expect(await resolveMirrorProxyImages(body, LW_POST, async () => "{}")).toBe(body);
  });

  it("asks the review to flag images it could not fix", () => {
    expect(deadMirrorImagesLead([])).toBe("");
    expect(deadMirrorImagesLead([P1, P2])).toMatch(/^LEAD from the importer: .*\n- https:\/\/www\.greaterwrong\.com\/proxy-assets\/3NQ.*\n- .*1854.*discussion note/s);
  });
});
