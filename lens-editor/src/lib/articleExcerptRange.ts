/**
 * Where an article excerpt sits in the article's raw text, found from its
 * from::/to:: anchors, for the section editor that edits it in place.
 * The content processor's startIndex/endIndex cannot be used for this: they
 * point into its cleaned body (%% comments and CriticMarkup taken out,
 * trimmed). Null when an anchor is not found verbatim in the raw text (it
 * spans a comment, say): the excerpt then shows but cannot be edited here.
 */
export function rawExcerptRange(
  text: string,
  fromAnchor: string | undefined,
  toAnchor: string | undefined,
): { from: number; to: number } | null {
  const unquote = (anchor: string | undefined) => anchor?.trim().replace(/^"(.*)"$/s, '$1') || undefined;
  const fromText = unquote(fromAnchor);
  const toText = unquote(toAnchor);
  const bodyStart = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text)?.[0].length ?? 0;
  const from = fromText ? text.indexOf(fromText, bodyStart) : bodyStart;
  if (from < 0) return null;
  if (!toText) return { from, to: text.length };
  const at = text.indexOf(toText, from);
  return at < 0 ? null : { from, to: at + toText.length };
}
