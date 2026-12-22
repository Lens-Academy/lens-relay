import { parseSections, type Section } from '../components/SectionEditor/parseSections';
import { parse as parseCriticMarkup } from './criticmarkup-parser';
import { acceptChange, rejectChange } from './criticmarkup-actions';
import { parseFields } from './parseFields';

/** Which end of a `show::` part a cut is. */
export type CutEdge = 'start' | 'end';

export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

/** Text with its pending CriticMarkup resolved: as it reads once every
 *  suggestion is accepted, or as it is live (all rejected). */
export function resolvePending(text: string, how: 'accept' | 'reject'): string {
  let out = text;
  // From the last range back, so earlier offsets stay valid
  for (const range of [...parseCriticMarkup(text)].sort((a, b) => b.from - a.from)) {
    out = how === 'accept' ? acceptChange(out, range) : rejectChange(out, range);
  }
  return out;
}

/** The video segment that contains `pos` (its heading start, mapped through
 *  later edits), or null when there is none there any more. */
export function videoSectionAt(text: string, pos: number): Section | null {
  const section = parseSections(text).find((s) => s.from <= pos && pos < Math.max(s.to, s.from + 1));
  return section?.type === 'video' ? section : null;
}

/** The segment's fields as they read with its pending suggestions accepted. */
export function segmentFields(section: Section): Map<string, string> {
  return parseFields(resolvePending(section.content, 'accept'));
}

export interface SegmentTimeOptions {
  /** Suggesting mode: write the change as a suggestion by `author`. */
  suggest?: { author: string; timestamp: number };
}

function lineAt(content: string, field: string) {
  // A plain line, or one that is a whole pending addition ({++…show:: X++})
  const re = new RegExp(`^(\\{\\+\\+(?:[^\\n]*?@@)?)?${field}::[ \\t]*(.*?)(\\+\\+\\})?$`, 'm');
  const m = re.exec(content);
  if (!m) return null;
  const added = Boolean(m[1] && m[3]);
  return { m, added, broken: Boolean(m[1]) !== Boolean(m[3]) };
}

/** A cut in a `show::` value: a time, the keyword `start` or `end`, or a
 *  pending substitution of one cut by another. */
const CUT = /\{~~(?:[^\n]*?@@)?([^~\n]*?)~>([^~\n]*?)~~\}|\b(?:start|end)\b|\d+(?::\d+)*(?:\.\d+)?/gi;
const PLAIN_CUT = /^(?:start|end|\d+(?::\d+)*(?:\.\d+)?)$/i;

/** `text` with each %% comment (or one left open at the end of the line)
 *  blanked to spaces, so times in it are not cuts and offsets stay put. The
 *  platform strips comments before it reads show::. */
function blankComments(text: string): string {
  return text.replace(/%%.*?(?:%%|$)/g, (c) => ' '.repeat(c.length));
}

/** The cuts of a `show::` value as written, in order: each part's start, then
 *  its end. Pending markup must be resolved first. */
export function showCuts(value: string): Array<{ edge: CutEdge; text: string }> {
  return [...blankComments(value).matchAll(CUT)].map((m, i) => ({ edge: i % 2 ? 'end' : 'start', text: m[0] }));
}

/** The segment's `show::` value with its pending suggestions accepted: the
 *  show:: line alone, the one showCutChange edits (a note on the next line is
 *  not part of it). */
export function showValue(section: Section): string | undefined {
  return lineAt(resolvePending(section.content, 'accept'), 'show')?.m[2];
}

/** Which cut of a `show::` line the column `column` is on or nearest to. */
export function cutIndexAt(line: string, column: number): number | null {
  const value = line.indexOf('::') + 2;
  let best: number | null = null;
  let bestDistance = Infinity;
  [...blankComments(line.slice(value)).matchAll(CUT)].forEach((m, i) => {
    const from = value + m.index!;
    const to = from + m[0].length;
    const distance = column < from ? from - column : column > to ? column - to : 0;
    if (distance < bestDistance) {
      best = i;
      bestDistance = distance;
    }
  });
  return best;
}

/**
 * The change that sets cut `index` of the segment's `show::` line to `value`.
 *
 * Editing: the cut is replaced (a pending suggestion on it is taken over).
 * Suggesting: the change is written as CriticMarkup here rather than left to
 * the editor's suggestion filter (which decides by the cursor):
 * `{~~old~>new~~}` on that cut alone, and a second choice replaces the earlier
 * suggestion instead of nesting markup; choosing the live time again drops
 * it. On a line that is itself a pending addition the cut is replaced inside
 * it. Returns an error string when the line has other pending markup.
 */
export function showCutChange(
  section: Section,
  index: number,
  value: string,
  options: SegmentTimeOptions = {},
): TextChange | { error: string } {
  const line = lineAt(section.content, 'show');
  if (!line) return { error: 'This video segment has no show:: line.' };
  const pendingError = { error: 'The show:: line has other pending changes: accept or reject them first.' };
  if (line.broken) return pendingError;
  const { m, added } = line;
  const raw = blankComments(m[2]);
  const valueFrom = section.from + m.index + m[0].length - (m[3]?.length ?? 0) - raw.length;
  const cuts = [...raw.matchAll(CUT)];
  const pendingOk = cuts.every((c) => c[1] === undefined || (PLAIN_CUT.test(c[1].trim()) && PLAIN_CUT.test(c[2].trim())));
  if (!pendingOk || raw.replace(CUT, '').includes('{')) return pendingError;
  const cut = cuts[index];
  if (!cut) return { error: 'That time is no longer in the show:: line.' };

  const from = valueFrom + cut.index!;
  const change = (insert: string) => ({ from, to: from + cut[0].length, insert });
  const live = (cut[1] ?? cut[0]).trim();
  const meta = options.suggest && !added ? JSON.stringify(options.suggest) : null;
  if (!meta || live === value) return change(value);
  return change(`{~~${meta}@@${live}~>${value}~~}`);
}
