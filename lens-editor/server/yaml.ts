import { parse as parseYaml } from "yaml";

/**
 * YAML double-quote a frontmatter scalar: escape backslashes and quotes, and
 * collapse control whitespace -- a raw newline inside a double-quoted scalar
 * (e.g. a title with an embedded line break) breaks frontmatter parsing.
 */
export function yamlQuote(s: string): string {
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n\t]+/g, " ") + '"';
}

/** Text as it stands before review: pending suggestions and comments are
 *  written inline, and {"author":…}@@ may lead any of them. */
function withoutPendingChanges(text: string): string {
  return text
    .replace(/\{>>[\s\S]*?<<\}/g, "")
    .replace(/\{\+\+[\s\S]*?\+\+\}/g, "")
    .replace(/\{--(?:\{[^}]+\}@@)?([\s\S]*?)--\}/g, "$1")
    .replace(/\{~~(?:\{[^}]+\}@@)?([\s\S]*?)~>[\s\S]*?~~\}/g, "$1")
    .replace(/\{==(?:\{[^}]+\}@@)?([\s\S]*?)==\}/g, "$1");
}

/**
 * The fields of a leading `---` block, given a whole document or just the block
 * (with or without its closing fence). Null when there is no block or it does
 * not parse to a mapping. Pending changes are read past, not parsed: a comment
 * left on a frontmatter line is not YAML, and in the library it is the usual
 * reason a block fails to parse.
 */
export function parseFrontmatter(text: string): Record<string, unknown> | null {
  const open = /^---[ \t]*\r?\n/.exec(text);
  if (!open) return null;
  const rest = text.slice(open[0].length);
  const close = /^---[ \t]*$/m.exec(rest);
  try {
    const block = close ? rest.slice(0, close.index) : rest;
    const fields: unknown = parseYaml(withoutPendingChanges(block), {
      logLevel: "error",
      uniqueKeys: false,
    });
    return fields && typeof fields === "object" && !Array.isArray(fields)
      ? (fields as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** A frontmatter value as text, or undefined when it holds none. */
export function frontmatterText(value: unknown): string | undefined {
  if (typeof value === "number") return String(value);
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

const TOP_LEVEL_KEY = /^(?:"([^"]+)"|'([^']+)'|([^\s:#"'-][^:]*?))\s*:(?:\s|$)/;

/**
 * `head` with the fields in `fields` set, and every other field left as
 * written, where it stands. A value is the field's whole text: "key: value",
 * or several lines for a list. A field that is there is replaced in its
 * place; one that is not is added last, in the order given; null takes a
 * field out.
 */
export function setFrontmatter(head: string, fields: Record<string, string | null>): string {
  const written = head.match(/^---\n([\s\S]*?)\n---(\n?)$/);
  // Each field with the lines under it (a list, a comment); `key` is null for lines before the first field.
  const entries: { key: string | null; lines: string[] }[] = [];
  for (const line of written ? written[1].split("\n") : []) {
    const match = line.match(TOP_LEVEL_KEY);
    if (match) entries.push({ key: match[1] ?? match[2] ?? match[3], lines: [line] });
    else if (entries.length) entries[entries.length - 1].lines.push(line);
    else entries.push({ key: null, lines: [line] });
  }
  const set = new Set<string>();
  const lines = entries.flatMap(({ key, lines: own }) => {
    if (key === null || !(key in fields)) return own;
    if (set.has(key)) return []; // a field written twice: once is enough
    set.add(key);
    return fields[key] ?? [];
  });
  for (const [key, text] of Object.entries(fields)) if (text !== null && !set.has(key)) lines.push(text);
  return `---\n${lines.join("\n")}\n---${written ? written[2] : "\n"}`;
}
