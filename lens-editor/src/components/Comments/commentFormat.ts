import { parser, Strikethrough } from '@lezer/markdown';
import { labelMisleads, type TextLink } from '../../../shared/external-links';

/**
 * Inline formatting of a comment's text: **bold**, *italic*, ~~struck~~ and
 * `code`. Only inline marks: lists, headings and line breaks stay as typed, so
 * every block rule is off and a paragraph ends at a blank line.
 */
const inlineParser = parser.configure([
  Strikethrough,
  {
    remove: [
      'LinkReference', 'IndentedCode', 'FencedCode', 'Blockquote', 'HorizontalRule',
      'BulletList', 'OrderedList', 'ATXHeading', 'HTMLBlock', 'SetextHeading',
    ],
  },
]);

/** In the order their tags nest, outermost first */
const FORMAT_ORDER = ['em', 'strong', 's', 'code'] as const;
export type Format = (typeof FORMAT_ORDER)[number];

const FORMATS: Record<string, { format: Format; mark: string }> = {
  StrongEmphasis: { format: 'strong', mark: 'EmphasisMark' },
  Emphasis: { format: 'em', mark: 'EmphasisMark' },
  Strikethrough: { format: 's', mark: 'StrikethroughMark' },
  InlineCode: { format: 'code', mark: 'CodeMark' },
};

/** A run of the body with the same formatting. Together the pieces are the whole body. */
export interface FormatPiece {
  from: number;
  to: number;
  /** A formatting mark: kept in the DOM, not shown */
  hidden: boolean;
  /** Each at most once, outermost first */
  formats: Format[];
}

/**
 * The part of a link that is shown: its label, or its address when it has none
 * or the label names another site. Marks and invisible characters do not count
 * in that check, as "bank.**com**" reads as bank.com.
 */
export function shownPart(body: string, link: TextLink): { from: number; to: number; isLabel: boolean } {
  const { label, url } = link;
  if (label?.trim() && !labelMisleads(label, url) && !labelMisleads(label.replace(/[*_~`\\]|\p{Cf}/gu, ''), url)) {
    const from = body.indexOf(label, link.start);
    return { from, to: from + label.length, isLabel: true };
  }
  const from = body.lastIndexOf(url, link.end - 1);
  return { from, to: from + url.length, isLabel: false };
}

/** The body with every address replaced, same length: the * and _ in one are not formatting. */
function withoutAddresses(body: string, links: readonly TextLink[]): string {
  let out = '';
  let at = 0;
  for (const link of links) {
    const { from, to, isLabel } = shownPart(body, link);
    out += body.slice(at, link.start);
    out += isLabel
      ? '.'.repeat(from - link.start) + body.slice(from, to) + '.'.repeat(link.end - to)
      : 'x'.repeat(link.end - link.start);
    at = link.end;
  }
  return out + body.slice(at);
}

/** A * in a sum or a path ("2*3*4", "src/*.ts and lib/*.ts"), which Markdown would take for italics. */
function isLiteralStars(text: string, from: number, to: number): boolean {
  return text[from] === '*' && (/[\p{L}\p{N}/]$/u.test(text.slice(Math.max(0, from - 2), from)) || /^[\p{L}\p{N}/]/u.test(text.slice(to, to + 2)));
}

/** Longer comments are shown as typed (the most a comment on an HTML page may hold). */
const MAX_FORMATTED_CHARS = 10_000;

/**
 * The body in pieces. The parser calls itself once per level of nested marks,
 * so thousands of them overflow the stack; that would take the whole page
 * down, as this runs while rendering. Such a comment is shown as typed.
 */
export function formatPieces(body: string, links: readonly TextLink[]): FormatPiece[] {
  if (body.length <= MAX_FORMATTED_CHARS) {
    try {
      return parsePieces(body, links);
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
    }
  }
  return [{ from: 0, to: body.length, hidden: false, formats: [] }];
}

function parsePieces(body: string, links: readonly TextLink[]): FormatPiece[] {
  const text = withoutAddresses(body, links);
  // How many of each format (or mark) start, less those that end, at an offset
  const changes = new Map<number, Partial<Record<Format | 'hidden', number>>>();
  const change = (at: number, what: Format | 'hidden', by: number) => {
    const here = changes.get(at) ?? {};
    here[what] = (here[what] ?? 0) + by;
    changes.set(at, here);
  };
  const add = (from: number, to: number, what: Format | 'hidden') => {
    change(from, what, 1);
    change(to, what, -1);
  };
  inlineParser.parse(text).iterate({
    enter: (ref) => {
      const { name, from, to } = ref;
      if (name === 'Escape' && '*_~`'.includes(text[from + 1])) add(from, from + 1, 'hidden');
      const known = FORMATS[name];
      if (!known || (name === 'Emphasis' && isLiteralStars(text, from, to))) return;
      add(from, to, known.format);
      for (const mark of ref.node.getChildren(known.mark)) add(mark.from, mark.to, 'hidden');
    },
  });

  const open = { hidden: 0, em: 0, strong: 0, s: 0, code: 0 };
  const cuts = [...new Set([0, ...changes.keys(), body.length])].sort((a, b) => a - b);
  return cuts.slice(0, -1).map((from, i) => {
    for (const [what, by] of Object.entries(changes.get(from) ?? {})) open[what as keyof typeof open] += by;
    return { from, to: cuts[i + 1], hidden: open.hidden > 0, formats: FORMAT_ORDER.filter((f) => open[f] > 0) };
  });
}
