// src/lib/criticmarkup-parser.ts
export interface CriticMarkupRange {
  type: 'addition' | 'deletion' | 'substitution' | 'comment' | 'highlight';
  from: number;
  to: number;
  contentFrom: number;  // Where actual content starts (after opening delimiter + metadata)
  contentTo: number;    // Where actual content ends (before closing delimiter)
  content: string;
  oldContent?: string;
  newContent?: string;
  metadata?: {
    author?: string;
    timestamp?: number;
    /** A comment's emoji reactions: [emoji, who] pairs (a flat list, so the
     *  metadata stays one level of braces) */
    reactions?: Array<[string, string]>;
  };
}

interface ParsedContent {
  content: string;
  metadata?: CriticMarkupRange['metadata'];
  metadataLength: number; // Length of metadata + @@ prefix (0 if no metadata)
}

function extractMetadata(rawContent: string): ParsedContent {
  // Check for metadata format: {"author":"..."}@@content
  const metaMatch = rawContent.match(/^(\{[^}]+\})@@(.+)$/s);

  if (!metaMatch) {
    return { content: rawContent, metadataLength: 0 };
  }

  try {
    const metadata = JSON.parse(metaMatch[1]);
    // metadataLength = JSON part + "@@" (2 chars)
    const metadataLength = metaMatch[1].length + 2;
    return {
      content: metaMatch[2],
      metadata: {
        author: metadata.author,
        timestamp: metadata.timestamp,
        ...(Array.isArray(metadata.reactions) && {
          reactions: metadata.reactions.filter(
            (r: unknown): r is [string, string] => Array.isArray(r) && typeof r[0] === 'string' && typeof r[1] === 'string',
          ),
        }),
      },
      metadataLength,
    };
  } catch {
    // Invalid JSON - treat entire content as-is
    return { content: rawContent, metadataLength: 0 };
  }
}

/**
 * Decode escaped newlines, backslashes and pipes in comment content.
 * Comments encode newlines as literal \n to stay single-line in the document,
 * and `|` as \| so a comment in a table row does not end its cell.
 */
export function decodeCommentContent(raw: string): string {
  return raw.replace(/\\([\\n|])/g, (_, ch) => ch === 'n' ? '\n' : ch);
}

const DELIM_LENGTHS = {
  addition: { open: 3, close: 3 },      // {++ ++}
  deletion: { open: 3, close: 3 },      // {-- --}
  substitution: { open: 3, close: 3 },  // {~~ ~~}
  comment: { open: 3, close: 3 },       // {>> <<}
  highlight: { open: 3, close: 3 },     // {== ==}
};

export function parse(doc: string): CriticMarkupRange[] {
  const ranges: CriticMarkupRange[] = [];

  const patterns: Array<{
    type: CriticMarkupRange['type'];
    regex: RegExp;
    hasSubstitution?: boolean;
  }> = [
    { type: 'addition', regex: /\{\+\+(.*?)\+\+\}/gs },
    { type: 'deletion', regex: /\{--(.*?)--\}/gs },
    { type: 'substitution', regex: /\{~~(.*?)~>(.*?)~~\}/gs, hasSubstitution: true },
    { type: 'comment', regex: /\{>>(.*?)<<\}/gs },
    { type: 'highlight', regex: /\{==(.*?)==\}/gs },
  ];

  for (const { type, regex, hasSubstitution } of patterns) {
    const delims = DELIM_LENGTHS[type];
    let match;
    while ((match = regex.exec(doc)) !== null) {
      const from = match.index;
      const to = match.index + match[0].length;

      let content: string;
      let metadata: CriticMarkupRange['metadata'] | undefined;
      let metadataLength = 0;
      let oldContent: string | undefined;
      let newContent: string | undefined;

      if (hasSubstitution) {
        // For substitution, extract metadata from old part only
        const oldParsed = extractMetadata(match[1]);
        content = `${oldParsed.content}~>${match[2]}`;
        metadata = oldParsed.metadata;
        metadataLength = oldParsed.metadataLength;
        oldContent = oldParsed.content;
        newContent = match[2];
      } else {
        const parsed = extractMetadata(match[1]);
        content = type === 'comment' ? decodeCommentContent(parsed.content) : parsed.content;
        metadata = parsed.metadata;
        metadataLength = parsed.metadataLength;
      }

      // contentFrom accounts for opening delimiter + any metadata
      const contentFrom = from + delims.open + metadataLength;
      const contentTo = to - delims.close;

      const range: CriticMarkupRange = {
        type,
        from,
        to,
        contentFrom,
        contentTo,
        content,
      };

      if (metadata) {
        range.metadata = metadata;
      }
      if (oldContent !== undefined) {
        range.oldContent = oldContent;
      }
      if (newContent !== undefined) {
        range.newContent = newContent;
      }

      ranges.push(range);
    }
  }

  // Sort by position
  ranges.sort((a, b) => a.from - b.from);

  return ranges;
}

/**
 * An adjacent deletion+addition pair — the edit tool's encoding of a
 * substitution. Both the merged accept/reject buttons and edit counting
 * treat such a pair as one logical edit.
 */
export function isAdjacentEditPair(a: CriticMarkupRange, b: CriticMarkupRange): boolean {
  return a.type === 'deletion' && b.type === 'addition' && a.to === b.from;
}

/**
 * Additions, deletions and substitutions: the edits accept and reject are
 * for. Comments and highlights are not edits.
 */
export function isSuggestion(r: CriticMarkupRange): boolean {
  return r.type === 'addition' || r.type === 'deletion' || r.type === 'substitution';
}

/**
 * Count the edits (additions/deletions/substitutions) among ranges in
 * document order. An adjacent deletion+addition pair counts as one edit.
 * Comments and highlights are not edits.
 */
export function countEdits(ranges: CriticMarkupRange[]): number {
  let count = 0;
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    if (!isSuggestion(r)) continue;
    if (i > 0 && isAdjacentEditPair(ranges[i - 1], r)) continue;
    count++;
  }
  return count;
}

/**
 * Count pending CriticMarkup edits in a text slice (see countEdits).
 */
export function countPendingEdits(text: string): number {
  return countEdits(parse(text));
}

export interface CommentThread {
  comments: CriticMarkupRange[];
  from: number;
  to: number;
}

export function parseThreads(ranges: CriticMarkupRange[]): CommentThread[] {
  const comments = ranges.filter((r) => r.type === 'comment');

  if (comments.length === 0) {
    return [];
  }

  const threads: CommentThread[] = [];
  let currentThread: CriticMarkupRange[] = [comments[0]];

  for (let i = 1; i < comments.length; i++) {
    const prev = comments[i - 1];
    const curr = comments[i];

    // Adjacent if previous ends exactly where current starts
    if (prev.to === curr.from) {
      currentThread.push(curr);
    } else {
      // Finalize previous thread, start new one
      threads.push({
        comments: currentThread,
        from: currentThread[0].from,
        to: currentThread[currentThread.length - 1].to,
      });
      currentThread = [curr];
    }
  }

  // Don't forget the last thread
  threads.push({
    comments: currentThread,
    from: currentThread[0].from,
    to: currentThread[currentThread.length - 1].to,
  });

  return threads;
}

/** The thread of comments right after `ranges[index]` (adjacent, as parseThreads groups them) */
function commentsAfter(ranges: CriticMarkupRange[], index: number): CriticMarkupRange[] {
  const thread: CriticMarkupRange[] = [];
  let at = ranges[index].to;
  for (let i = index + 1; i < ranges.length && ranges[i].type === 'comment' && ranges[i].from === at; i++) {
    thread.push(ranges[i]);
    at = ranges[i].to;
  }
  return thread;
}

/**
 * A comment thread and the highlight it is on ({==text==}{>>comment<<}) go
 * together, as in Notion: removing the highlight removes its thread, and
 * removing all of a thread's comments removes its highlight (keeping the
 * text). Returns `picked` (ranges of `ranges`, the document's parse sorted
 * by position) with the ranges linked to them, in document order.
 */
export function withLinkedComments(ranges: CriticMarkupRange[], picked: CriticMarkupRange[]): CriticMarkupRange[] {
  const out = new Set(picked);
  ranges.forEach((range, i) => {
    if (range.type !== 'highlight') return;
    const thread = commentsAfter(ranges, i);
    if (thread.length === 0) return;
    if (out.has(range)) thread.forEach((c) => out.add(c));
    else if (thread.every((c) => out.has(c))) out.add(range);
  });
  return ranges.filter((r) => out.has(r));
}

/**
 * The comments of the thread at `pos`: the thread `pos` is in, or the one on
 * the highlight `pos` is in. Empty when there is none.
 */
export function commentThreadAt(ranges: CriticMarkupRange[], pos: number): CriticMarkupRange[] {
  const highlight = ranges.findIndex((r) => r.type === 'highlight' && pos >= r.from && pos < r.to);
  if (highlight !== -1) return commentsAfter(ranges, highlight);
  return parseThreads(ranges).find((t) => pos >= t.from && pos <= t.to)?.comments ?? [];
}
