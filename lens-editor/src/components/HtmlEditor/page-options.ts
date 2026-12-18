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

/** Whether the page asks to open with the editor's sidebars closed. Parsed as
 *  the browser parses the page (scripts are not run), so only a tag that ends
 *  up in the head counts. */
export function pageClosesSidebars(html: string): boolean {
  const head = new DOMParser().parseFromString(html, 'text/html').head;
  const content = head.querySelector('meta[name="lens-sidebars" i]')?.getAttribute('content');
  return content?.trim().toLowerCase() === 'closed';
}
