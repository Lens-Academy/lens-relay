/**
 * Options a page sets for how the editor shows it, read from `<meta>` tags in
 * its `<head>`. Documented for authors in the relay doc `Lens/AI Guide/HTML Pages.md`.
 *
 * `<meta name="lens-sidebars" content="closed">`: on a desktop, the page opens
 * with the editor's sidebars closed (the file tree and the right sidebar), and
 * without the comments column unless it has open comments, so a wide page gets
 * the whole window. Anyone can open them again; they come back when the reader
 * leaves the page.
 */

const META_TAG = /<meta\b[^>]*>/gi;
const ATTRIBUTE = /([^\s"'=<>/]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

function attributes(tag: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of tag.matchAll(ATTRIBUTE)) {
    const name = match[1].toLowerCase();
    if (!found.has(name)) found.set(name, (match[2] ?? match[3] ?? match[4] ?? '').trim());
  }
  return found;
}

/** The content of `<meta name="<name>">` in the page's head, or null. */
export function pageMeta(html: string, name: string): string | null {
  // Only the head: a <meta> the page shows as an example in its body is not an option
  const bodyAt = html.search(/<body\b/i);
  const head = (bodyAt === -1 ? html : html.slice(0, bodyAt)).replace(/<!--[\s\S]*?-->/g, '');
  for (const match of head.matchAll(META_TAG)) {
    const attrs = attributes(match[0]);
    if (attrs.get('name')?.toLowerCase() === name) return attrs.get('content') ?? '';
  }
  return null;
}

/** Whether the page asks to open with the editor's sidebars closed. */
export function pageClosesSidebars(html: string): boolean {
  return pageMeta(html, 'lens-sidebars')?.toLowerCase() === 'closed';
}
