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

export type Format = 'strong' | 'em' | 's' | 'code';

const FORMATS: Record<string, Format> = {
  StrongEmphasis: 'strong',
  Emphasis: 'em',
  Strikethrough: 's',
  InlineCode: 'code',
};
const MARKS = new Set(['EmphasisMark', 'StrikethroughMark', 'CodeMark']);

/** A run of the body with the same formatting. Together the pieces are the whole body. */
export interface FormatPiece {
  from: number;
  to: number;
  /** A formatting mark: kept in the DOM, not shown */
  hidden: boolean;
  /** Outermost first */
  formats: Format[];
}

/** The label a link shows, or null when it shows its address. */
export function shownLabel(link: TextLink): string | null {
  return link.label?.trim() && !labelMisleads(link.label, link.url) ? link.label : null;
}

/** The body with every address replaced, same length: the * and _ in one are not formatting. */
function withoutAddresses(body: string, links: readonly TextLink[]): string {
  let out = '';
  let at = 0;
  for (const link of links) {
    out += body.slice(at, link.start);
    const label = shownLabel(link);
    if (label === null) {
      out += 'x'.repeat(link.end - link.start);
    } else {
      const from = body.indexOf(label, link.start);
      const to = from + label.length;
      out += '.'.repeat(from - link.start) + label + '.'.repeat(link.end - to);
    }
    at = link.end;
  }
  return out + body.slice(at);
}

export function formatPieces(body: string, links: readonly TextLink[]): FormatPiece[] {
  const ranges: { from: number; to: number; format: Format | null }[] = [];
  inlineParser.parse(withoutAddresses(body, links)).iterate({
    enter: ({ name, from, to }) => {
      if (FORMATS[name]) ranges.push({ from, to, format: FORMATS[name] });
      else if (MARKS.has(name)) ranges.push({ from, to, format: null });
      else if (name === 'Escape') ranges.push({ from, to: from + 1, format: null });
    },
  });
  const cuts = [...new Set([0, body.length, ...ranges.flatMap((r) => [r.from, r.to])])].sort((a, b) => a - b);
  return cuts.slice(1).map((to, i) => {
    const from = cuts[i];
    const over = ranges.filter((r) => r.from <= from && r.to >= to);
    return {
      from,
      to,
      hidden: over.some((r) => r.format === null),
      formats: over.flatMap((r) => r.format ?? []),
    };
  });
}
