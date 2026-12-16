import type { TimestampedWord } from "./types";

/** Normalize a word for comparison: lowercase, strip non-alphanumeric */
export function normalize(word: string): string {
  return word.replace(/[^\w]/g, "").toLowerCase();
}

/**
 * The biggest stretch lined up with one exact LCS table, in cells (caption
 * words × cleaned words): 5,000 × 5,000, the size the exact path always had.
 * At 2 bytes a cell that is 50 MB and about a tenth of a second at most. A
 * longer transcript is first cut into stretches at anchors.
 */
const MAX_LCS_CELLS = 25_000_000;

/**
 * Give each word of a cleaned-up transcript the time of the caption word it
 * came from. `original` is YouTube's caption words with their times;
 * `corrected` is the same speech after the AI cleanup (punctuation, capitals,
 * fixed words, fillers dropped). Returns one entry per corrected word.
 *
 * The words are matched the way git's patience diff matches lines, at every
 * length. In each stretch, equal words at both ends match first. The rest gets
 * an exact LCS table if it is small enough. If not, it is cut at anchors: words
 * found exactly once in it on each side, kept only where they are in the same
 * order on both sides, and each piece between two anchors is matched the same
 * way. A big stretch with no anchor is left unmatched, and its words are spread
 * over its captions (withTimes).
 *
 * Every match is chosen with its whole stretch in view. An earlier matcher for
 * transcripts over 5,000 words took the next copy of each word a few words
 * ahead; when the captions lacked a cleaned word, a common one ("the", "so")
 * was always close by, the matcher skipped to it and could never go back, and
 * most of a long video ended up stamped at its last second.
 */
export function alignWords(
  original: TimestampedWord[],
  corrected: string[],
): TimestampedWord[] {
  if (original.length === 0) return corrected.map((text) => ({ text, start: 0 }));
  const a = original.map((w) => normalize(w.text));
  const b = corrected.map(normalize);
  // match[j] is the caption index of corrected word j, or -1.
  const match = new Int32Array(b.length).fill(-1);
  const stretches = [[0, a.length, 0, b.length]];
  while (stretches.length > 0) {
    let [aLo, aHi, bLo, bHi] = stretches.pop()!;
    // Equal words at either end match first. Left to the LCS, the words next
    // to a passage one side lacks could match look-alikes inside it instead.
    while (aLo < aHi && bLo < bHi && a[aLo] === b[bLo]) {
      match[bLo++] = aLo++;
    }
    while (aLo < aHi && bLo < bHi && a[aHi - 1] === b[bHi - 1]) {
      match[--bHi] = --aHi;
    }
    if ((aHi - aLo) * (bHi - bLo) <= MAX_LCS_CELLS) {
      matchByLcs(a, aLo, aHi, b, bLo, bHi, match);
      continue;
    }
    let i0 = aLo;
    let j0 = bLo;
    for (const [i, j] of anchors(a, aLo, aHi, b, bLo, bHi)) {
      match[j] = i;
      stretches.push([i0, i, j0, j]);
      i0 = i + 1;
      j0 = j + 1;
    }
    if (i0 > aLo) stretches.push([i0, aHi, j0, bHi]);
  }
  return withTimes(original, corrected, match);
}

/** Exact longest common subsequence of a[aLo..aHi) and b[bLo..bHi), into `match`. */
function matchByLcs(
  a: string[], aLo: number, aHi: number,
  b: string[], bLo: number, bHi: number,
  match: Int32Array,
): void {
  const m = aHi - aLo;
  const n = bHi - bLo;
  const w = n + 1;
  // A cell holds at most min(m, n), which MAX_LCS_CELLS keeps below 2^16.
  const dp = new Uint16Array((m + 1) * w);
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i * w + j] =
        a[aLo + i - 1] === b[bLo + j - 1]
          ? dp[(i - 1) * w + j - 1] + 1
          : Math.max(dp[(i - 1) * w + j], dp[i * w + j - 1]);
    }
  }
  // Walk back from the end, taking a match where there is one, except while
  // skipping words on one side: keep skipping there for as long as that loses
  // no match. A passage one side lacks then stays one gap, instead of the word
  // next to it matching a look-alike inside it.
  let skipping: "a" | "b" | null = null;
  for (let i = m, j = n; i > 0 && j > 0; ) {
    const here = dp[i * w + j];
    if (skipping === "a" && dp[(i - 1) * w + j] === here) i--;
    else if (skipping === "b" && dp[i * w + j - 1] === here) j--;
    else if (a[aLo + i - 1] === b[bLo + j - 1]) {
      match[bLo + j - 1] = aLo + i - 1;
      i--;
      j--;
      skipping = null;
    } else if (dp[(i - 1) * w + j] >= dp[i * w + j - 1]) {
      i--;
      skipping = "a";
    } else {
      j--;
      skipping = "b";
    }
  }
}

/**
 * Pairs [i, j] of words found exactly once in a[aLo..aHi) and exactly once in
 * b[bLo..bHi), the longest set of them that is in the same order on both sides.
 */
function anchors(
  a: string[], aLo: number, aHi: number,
  b: string[], bLo: number, bHi: number,
): [number, number][] {
  const once = (words: string[], lo: number, hi: number) => {
    const at = new Map<string, number>(); // -1 once seen twice
    for (let k = lo; k < hi; k++) {
      if (words[k]) at.set(words[k], at.has(words[k]) ? -1 : k);
    }
    return at;
  };
  const inA = once(a, aLo, aHi);
  const pairs: [number, number][] = [];
  for (const [word, j] of once(b, bLo, bHi)) {
    const i = inA.get(word) ?? -1;
    if (i >= 0 && j >= 0) pairs.push([i, j]);
  }
  pairs.sort((p, q) => p[1] - q[1]);

  // Longest increasing run of i (patience sorting): tails[k] is the pair that
  // ends the best run of length k + 1 found so far.
  const tails: number[] = [];
  const prev = new Int32Array(pairs.length);
  pairs.forEach(([i], p) => {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]][0] < i) lo = mid + 1;
      else hi = mid;
    }
    prev[p] = lo > 0 ? tails[lo - 1] : -1;
    tails[lo] = p;
  });
  const run: [number, number][] = new Array(tails.length);
  for (let k = tails.length - 1, p = tails[k]; k >= 0; k--, p = prev[p]) {
    run[k] = pairs[p];
  }
  return run;
}

/**
 * A matched word gets its caption's time. A run of unmatched words is spread
 * over the unmatched captions between the matches on either side, starting at
 * the first: a word the cleanup fixed ("chaty" → "ChatGPT"), merged ("data
 * set" → "dataset") or split ("gonna" → "going to") starts at its first
 * caption's exact time, and a long unmatched stretch keeps the captions' pace.
 * Words with no caption between their neighbours are spread evenly between
 * them. Nothing goes before the first caption time or after the last, and no
 * word starts before the one ahead of it, even where YouTube's caption lines
 * overlap and their times step back.
 */
function withTimes(
  original: TimestampedWord[],
  corrected: string[],
  match: Int32Array,
): TimestampedWord[] {
  const last = original.length - 1;
  const at = (k: number) => original[Math.min(Math.max(k, 0), last)].start;
  const result: TimestampedWord[] = [];
  let floor = -Infinity;
  const push = (text: string, start: number) => {
    floor = Math.max(floor, start);
    result.push({ text, start: floor });
  };
  let prev = -1;
  for (let j = 0; j < corrected.length; ) {
    if (match[j] >= 0) {
      prev = match[j];
      push(corrected[j], original[prev].start);
      j++;
      continue;
    }
    let end = j;
    while (end < corrected.length && match[end] < 0) end++;
    const next = end < corrected.length ? match[end] : original.length;
    const captions = next - prev - 1;
    for (let k = j; k < end; k++) {
      // Caption position of word k: from prev + 1 up to (not reaching) next.
      const pos =
        captions > 0
          ? prev + 1 + ((k - j) * captions) / (end - j)
          : prev + (k - j + 1) / (end - j + 1);
      const lo = Math.floor(pos);
      push(corrected[k], at(lo) + (pos - lo) * (at(lo + 1) - at(lo)));
    }
    j = end;
  }
  return result;
}
