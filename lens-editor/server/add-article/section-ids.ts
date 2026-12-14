import { parseHTML } from "linkedom";

/**
 * Defuddle drops page clutter partly by matching patterns such as `next-`,
 * `related` and `comments` against ids. Headings are exempt, but the wrappers
 * some generators put around each section, named after the heading's slug, are
 * not: Epoch AI's `<mdx-section id="section-which-tasks-will-be-automated-next-…">`
 * lost a whole section to `next-`. So the page Defuddle reads has the ids of
 * wrappers that follow a naming scheme built from their own headings removed,
 * and nothing else changed.
 */

const HEADING_TAGS = new Set(["H1", "H2", "H3", "H4", "H5", "H6"]);
/** Longest text around the slug that still reads as a scheme's affix (`section-`). */
const MAX_AFFIX_CHARS = 20;
const MIN_KEY_CHARS = 3;
/** How deep the heading may sit in the wrapper's leading elements. */
const MAX_LEADING_DEPTH = 3;

/** Ways generators turn a heading into an id: github-slugger / rehype-slug, and one hyphen per non-alphanumeric run. */
function slugKeys(text: string): string[] {
  const t = text.toLowerCase().replace(/\s+/g, " ").trim();
  return [
    t.replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-"),
    t.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, ""),
  ];
}

/** The heading a wrapper opens with: reached through its first elements, with no text before it. */
function leadingHeading(wrapper: Element): Element | null {
  let el: Element = wrapper;
  for (let depth = 0; depth < MAX_LEADING_DEPTH; depth++) {
    let first: Element | null = null;
    for (const node of Array.from(el.childNodes)) {
      if (node.nodeType === 3 && (node.textContent ?? "").trim()) return null;
      if (node.nodeType !== 1) continue;
      // An empty element before the heading (`<a id="…"></a>`, an icon) is no content.
      if (HEADING_TAGS.has((node as Element).tagName) || (node.textContent ?? "").trim()) {
        first = node as Element;
        break;
      }
    }
    if (!first) return null;
    if (HEADING_TAGS.has(first.tagName)) return first;
    el = first;
  }
  return null;
}

/** Share of an element's text inside links. */
function linkShare(el: Element): number {
  const chars = (node: Node) => (node.textContent ?? "").replace(/\s+/g, "").length;
  const text = chars(el);
  return text ? Array.from(el.querySelectorAll("a"), chars).reduce((a, b) => a + b, 0) / text : 0;
}

/** Counters don't split a scheme: `section-3-` and `section-4-` are one. */
const blankCounters = (s: string) => s.replace(/\d+/g, "0");

/**
 * The wrapper's naming scheme, or null when its id is not built from its
 * heading: the tag and the text around the slug. An id that is the bare slug
 * (`<div id="comments"><h2>Comments</h2>`) is what any one-off box is called,
 * so there the scheme is a class the sections share instead (Pandoc's
 * `<section id="next-steps" class="level2">`), and without a class there is none.
 */
function schemeOf(wrapper: Element, heading: Element): string | null {
  const id = wrapper.id.toLowerCase();
  const keys = [heading.id, heading.getAttribute("data-anchor-id") ?? "", ...slugKeys(heading.textContent ?? "")]
    .map((key) => key.toLowerCase())
    .filter((key) => key.length >= MIN_KEY_CHARS)
    .sort((a, b) => b.length - a.length);
  for (const key of keys) {
    const at = id.indexOf(key);
    if (at < 0) continue;
    const prefix = id.slice(0, at);
    const suffix = id.slice(at + key.length);
    if (prefix.length + suffix.length > MAX_AFFIX_CHARS) continue;
    const shared = prefix || suffix ? "" : (wrapper.getAttribute("class") ?? "").trim().split(/\s+/).sort().join(" ");
    if (!prefix && !suffix && !shared) return null;
    return [wrapper.tagName, prefix, suffix, shared].map(blankCounters).join("|");
  }
  return null;
}

/** `html` parsed exactly as Defuddle parses a string (its `utils/linkedom-compat`), to hand it as a Document. */
export function defuddleDocument(html: string, url: string): Document {
  const doc = parseHTML(html).document as unknown as Document & { URL: string };
  Object.assign(doc, { styleSheets: doc.styleSheets ?? [] });
  const view = doc.defaultView as (Window & typeof globalThis) | null;
  if (view && !view.getComputedStyle) Object.assign(view, { getComputedStyle: () => ({ display: "" }) });
  doc.URL = url;
  return doc;
}

/**
 * Remove from `doc` the ids of section wrappers named after their own headings
 * by a scheme at least two sections share; returns how many. A one-off box
 * named after its title, like `<div id="related-posts"><h3>Related posts</h3>`,
 * keeps its id, so Defuddle still removes it.
 */
export function unmaskSectionWrapperIds(doc: Document): number {
  const schemes = new Map<string, Element[]>();
  for (const wrapper of Array.from(doc.querySelectorAll("[id]"))) {
    if (HEADING_TAGS.has(wrapper.tagName) || !wrapper.id) continue;
    const heading = leadingHeading(wrapper);
    const scheme = heading && schemeOf(wrapper, heading);
    // A box of links (next/previous, related posts) is navigation, however it is named.
    if (!scheme || linkShare(wrapper) > 0.5) continue;
    const members = schemes.get(scheme) ?? [];
    members.push(wrapper);
    schemes.set(scheme, members);
  }
  const unmasked = [...schemes.values()].filter((members) => members.length >= 2).flat();
  for (const wrapper of unmasked) wrapper.removeAttribute("id");
  return unmasked.length;
}
