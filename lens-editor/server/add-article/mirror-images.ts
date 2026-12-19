/**
 * GreaterWrong image proxy links.
 *
 * The GreaterWrong mirror serves every post image through its own
 * `/proxy-assets/<id>` URL, and those no longer load (they time out). An
 * article read through the mirror (the last fetch fallback for LessWrong,
 * the Alignment Forum and the EA Forum) therefore carries image links that
 * can be neither rehosted nor shown. Before images are hosted,
 * `resolveMirrorProxyImages` swaps them for the post's real image URLs from
 * the forum API; whatever is left is reported (`mirrorProxyImageUrls`,
 * `deadMirrorImagesLead`) instead of passing as an ordinary rehost failure.
 */

import { JSDOM } from "jsdom";
import { forumApiAnswerToHtml, forumGraphqlUrl } from "./adapters/forum-magnum";
import { IMG_MD_RE } from "./image-hosting";

const MIRROR_PROXY_RE = /^https?:\/\/(?:www\.|ea\.)?greaterwrong\.com\/proxy-assets\//i;

/** True for a GreaterWrong `/proxy-assets/` image URL. */
export function isMirrorProxyImage(url: string): boolean {
  return MIRROR_PROXY_RE.test(url);
}

/** The distinct GreaterWrong proxy image URLs in a Markdown body. */
export function mirrorProxyImageUrls(markdown: string): string[] {
  const urls = Array.from(markdown.matchAll(IMG_MD_RE), (m) => m[1]).filter(isMirrorProxyImage);
  return [...new Set(urls)];
}

/** The `<img src>` URLs of a forum API answer, in document order. */
export function forumApiImageUrls(json: string): string[] {
  const doc = new JSDOM(forumApiAnswerToHtml(json)).window.document;
  return Array.from(doc.querySelectorAll(".lens-forum-body img"), (img) => img.getAttribute("src") || "")
    .filter((src) => /^https?:\/\//i.test(src));
}

/**
 * Swap each proxy image for the image at the same position in `apiImages`.
 * Only when the body has exactly as many images as the API answer: a
 * different count means the two lists do not line up, and a wrong figure is
 * worse than a missing one.
 */
export function replaceMirrorProxyImages(markdown: string, apiImages: string[]): string {
  const matches = Array.from(markdown.matchAll(IMG_MD_RE));
  if (matches.length !== apiImages.length) return markdown;
  let out = "";
  let last = 0;
  matches.forEach((m, i) => {
    if (!isMirrorProxyImage(m[1])) return;
    const urlAt = m.index! + m[0].lastIndexOf(m[1]);
    out += markdown.slice(last, urlAt) + apiImages[i];
    last = urlAt + m[1].length;
  });
  return out + markdown.slice(last);
}

/**
 * Replace a body's GreaterWrong proxy images with the real ones, read from
 * the forum API of `sourceUrl` (the canonical post or comment). Returns the
 * body unchanged when it has no proxy images, the source has no API, or the
 * API cannot be read or does not line up; the caller reports what is left.
 */
export async function resolveMirrorProxyImages(
  markdown: string,
  sourceUrl: string,
  fetchApi: (apiUrl: string) => Promise<string>,
): Promise<string> {
  if (mirrorProxyImageUrls(markdown).length === 0) return markdown;
  const apiUrl = forumGraphqlUrl(sourceUrl);
  if (!apiUrl) return markdown;
  try {
    return replaceMirrorProxyImages(markdown, forumApiImageUrls(await fetchApi(apiUrl)));
  } catch (err) {
    console.warn(`[add-article] forum API image lookup failed, proxy images stay: ${err instanceof Error ? err.message : String(err)}`);
    return markdown;
  }
}

/** Review lead for proxy images still in the draft ("" when there are none). */
export function deadMirrorImagesLead(urls: string[]): string {
  if (urls.length === 0) return "";
  return `LEAD from the importer: ${urls.length} image(s) in this draft are GreaterWrong /proxy-assets/ links, which do not load, and the importer could not replace them with the original images. Do not remove them. Say in the discussion note that these images are broken and must be re-hosted by hand from the original post (for example with import_attachment).`;
}
