import { describe, it, expect } from 'vitest';
import { alignWords, normalize } from './alignment';
import type { TimestampedWord } from './types';

describe('normalize', () => {
  it('lowercases and strips punctuation', () => {
    expect(normalize('Hello!')).toBe('hello');
    expect(normalize("don't")).toBe('dont');
    expect(normalize('ChatGPT')).toBe('chatgpt');
    expect(normalize('word')).toBe('word');
  });
});

describe('alignWords', () => {
  it('preserves timestamps for unchanged words', () => {
    const original: TimestampedWord[] = [
      { text: 'hello', start: 0.0 },
      { text: 'world', start: 1.0 },
    ];
    const corrected = ['hello', 'world'];

    const result = alignWords(original, corrected);
    expect(result).toEqual([
      { text: 'hello', start: 0.0 },
      { text: 'world', start: 1.0 },
    ]);
  });

  it('uses original timestamp for replaced words', () => {
    const original: TimestampedWord[] = [
      { text: 'chaty', start: 0.1 },
      { text: 'is', start: 0.5 },
    ];
    const corrected = ['ChatGPT', 'is'];

    const result = alignWords(original, corrected);
    expect(result[0].text).toBe('ChatGPT');
    expect(result[0].start).toBe(0.1);
    expect(result[1].text).toBe('is');
    expect(result[1].start).toBe(0.5);
  });

  it('interpolates timestamps for inserted words', () => {
    const original: TimestampedWord[] = [
      { text: 'hello', start: 0.0 },
      { text: 'world', start: 2.0 },
    ];
    // Insert "beautiful" between hello and world
    const corrected = ['hello', 'beautiful', 'world'];

    const result = alignWords(original, corrected);
    expect(result).toHaveLength(3);
    expect(result[0]).toEqual({ text: 'hello', start: 0.0 });
    expect(result[1].text).toBe('beautiful');
    expect(result[1].start).toBeGreaterThan(0.0);
    expect(result[1].start).toBeLessThan(2.0);
    expect(result[2]).toEqual({ text: 'world', start: 2.0 });
  });

  it('skips deleted words', () => {
    const original: TimestampedWord[] = [
      { text: 'um', start: 0.0 },
      { text: 'hello', start: 0.5 },
      { text: 'world', start: 1.0 },
    ];
    const corrected = ['hello', 'world'];

    const result = alignWords(original, corrected);
    expect(result).toEqual([
      { text: 'hello', start: 0.5 },
      { text: 'world', start: 1.0 },
    ]);
  });

  it('handles replacement with different word count', () => {
    const original: TimestampedWord[] = [
      { text: 'deep', start: 0.0 },
      { text: 'earning', start: 0.5 },
      { text: 'is', start: 1.0 },
    ];
    // "deep earning" corrected to "deep learning"
    const corrected = ['deep', 'learning', 'is'];

    const result = alignWords(original, corrected);
    expect(result).toHaveLength(3);
    expect(result[0].text).toBe('deep');
    expect(result[1].text).toBe('learning');
    expect(result[2].text).toBe('is');
  });

  it.each<[string, number[], string, number[]]>([
    ['we gonna do it', [0, 1, 2, 3], 'we going to do it', [0, 1, 1.5, 2, 3]],
    ['a data set here', [0, 1, 1.4, 2], 'a dataset here', [0, 1, 2]],
    ['the chaty uh model', [0, 1, 1.5, 2], 'the ChatGPT model', [0, 1, 2]],
  ])('starts a split, merged or fixed word at its first caption: "%s"', (captions, times, cleaned, starts) => {
    const original = captions.split(' ').map((text, i) => ({ text, start: times[i] }));
    expect(alignWords(original, cleaned.split(' ')).map((w) => w.start)).toEqual(starts);
  });

  it('never starts a word before the one ahead of it, even where caption lines overlap', () => {
    // YouTube's own times step back where two caption lines overlap.
    const original: TimestampedWord[] = [
      { text: 'the', start: 429.9 },
      { text: 'origins', start: 428.52 },
      { text: 'of', start: 430.2 },
    ];
    const result = alignWords(original, ['The', 'origins', 'of']);
    expect(result.map((w) => w.start)).toEqual([429.9, 429.9, 430.2]);
  });

  it('spreads words added before the first or after the last caption within the captions', () => {
    const original: TimestampedWord[] = [
      { text: 'hello', start: 3.0 },
      { text: 'world', start: 4.0 },
    ];
    const result = alignWords(original, ['So,', 'hello', 'world', 'everyone.']);
    expect(result.map((w) => w.start)).toEqual([3.0, 3.0, 4.0, 4.0]);
  });

  const uneven = Array.from({ length: 20 }, (_, i) => ({
    text: `word${i}`,
    // Deliberately uneven: real speech is not equidistant, and an old
    // proportional fallback flattened exactly this into a metronome.
    start: i < 10 ? i * 0.3 : 3 + (i - 10) * 1.7,
  }));

  it('keeps each word its real timestamp when only punctuation changed', () => {
    const corrected = uneven.map((w, i) =>
      i === 0 ? `Word0,` : i === 19 ? `word19.` : w.text
    );
    const aligned = alignWords(uneven, corrected);

    expect(aligned).toHaveLength(20);
    expect(aligned.map((w) => w.start)).toEqual(uneven.map((w) => w.start));
  });

  it('interpolates inserted words between their neighbours and stays ordered', () => {
    const corrected = uneven.map((w) => w.text);
    corrected.splice(5, 0, 'inserted');
    const aligned = alignWords(uneven, corrected);

    expect(aligned).toHaveLength(21);
    expectOrdered(aligned);
  });

  it('handles deletions by skipping ahead', () => {
    const corrected = uneven
      .map((w) => w.text)
      .filter((_, i) => i !== 7 && i !== 8);
    const aligned = alignWords(uneven, corrected);

    expect(aligned).toHaveLength(18);
    expect(aligned[7].start).toBe(uneven[9].start);
    expect(aligned[aligned.length - 1].start).toBe(uneven[19].start);
  });

  it('returns one entry per corrected word, even with no captions', () => {
    expect(alignWords(uneven, [])).toEqual([]);
    expect(alignWords([], ['a', 'b'])).toEqual([
      { text: 'a', start: 0 },
      { text: 'b', start: 0 },
    ]);
  });
});

/**
 * A seeded stand-in for speech: words drawn with a Zipf-like spread, so a few
 * ("the", "so", "is") recur every few words and most are rare, as in a talk.
 * The recurring ones are what used to pull a forward-only matcher off course.
 */
function speech(count: number, seed: number, vocabulary = 10_000): string[] {
  const rnd = random(seed);
  return Array.from(
    { length: count },
    () => `w${Math.floor(Math.exp(rnd() * Math.log(vocabulary))) - 1}`,
  );
}

/** mulberry32: a seeded generator that does not repeat within a test's draws. */
function random(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * YouTube-like captions for `cleaned`, one word every 0.38 s, where a share
 * `rate` of the words is dropped, misheard, or followed by an "um", and each
 * cleaned word's true time (a dropped word's is where it would have been).
 */
function captionsFor(cleaned: string[], rate: number, seed: number) {
  const rnd = random(seed);
  const captions: TimestampedWord[] = [];
  const trueTimes: number[] = [];
  let t = 0;
  cleaned.forEach((word, i) => {
    const r = rnd();
    trueTimes.push(t);
    if (r < rate / 3) return;
    captions.push({ text: r < (2 * rate) / 3 ? `misheard${i}` : word, start: t });
    t += 0.38;
    if (rnd() < rate / 3) {
      captions.push({ text: 'um', start: t });
      t += 0.38;
    }
  });
  return { captions, trueTimes };
}

/** Captions for `words`, one every 0.38 s, with a share `rate` misheard. */
function misheard(words: string[], rate: number, seed: number): TimestampedWord[] {
  const rnd = random(seed);
  return words.map((text, i) => ({ text: rnd() < rate ? `misheard${i}` : text, start: i * 0.38 }));
}

function worstDrift(aligned: TimestampedWord[], trueTimes: number[]): number {
  return Math.max(...aligned.map((w, i) => Math.abs(w.start - trueTimes[i])));
}

function expectOrdered(words: TimestampedWord[]) {
  for (let i = 1; i < words.length; i++) {
    expect(words[i].start).toBeGreaterThanOrEqual(words[i - 1].start);
  }
}

describe('alignWords on long transcripts', () => {
  // Regression: above 5,000 words a forward-only matcher took the next copy of
  // a word the captions lacked ("the", a few words on), skipped the captions in
  // between, and never caught up: most of a long video's words ended up stamped
  // at its last second (Karpathy's "Deep Dive into LLMs", 16 Dec 2026).
  it.each([0.01, 0.03, 0.06])(
    'keeps a 40,000-word transcript on time with %s of the captions different',
    (rate) => {
      const cleaned = speech(40_000, 7).map((w, i) => (i % 9 === 0 ? `${w},` : w));
      const { captions, trueTimes } = captionsFor(cleaned, rate, 42);

      const aligned = alignWords(captions, cleaned);

      expect(aligned).toHaveLength(cleaned.length);
      expect(aligned.map((w) => w.text)).toEqual(cleaned);
      expectOrdered(aligned);
      expect(worstDrift(aligned, trueTimes)).toBeLessThan(3);
      const end = captions[captions.length - 1].start;
      expect(aligned.filter((w) => end - w.start < 1).length).toBeLessThan(10);
    },
  );

  it('lines up a short transcript exactly even when no word occurs only once', () => {
    // 4,000 words from 50, as in a song: nothing to anchor on, but up to
    // 5,000 words one exact table covers the whole transcript.
    const cleaned = speech(4_000, 5, 50);
    const { captions, trueTimes } = captionsFor(cleaned, 0.03, 9);

    expect(worstDrift(alignWords(captions, cleaned), trueTimes)).toBeLessThan(1);
  });

  it('anchors again inside a stretch that has no anchor of the whole transcript', () => {
    // Each of 6,000 words occurs twice, the second time shuffled, so none
    // anchors the whole transcript; inside the stretch on either side of the
    // middle each occurs once, and anchors there. Words used once only, at the
    // ends and in the middle, keep both halves apart.
    const once = (tag: string) => Array.from({ length: 100 }, (_, i) => `${tag}${i}`);
    const first = Array.from({ length: 6_000 }, (_, i) => `q${i}`);
    const second = [...first];
    const rnd = random(21);
    for (let i = second.length - 1; i > 0; i--) {
      const k = Math.floor(rnd() * (i + 1));
      [second[i], second[k]] = [second[k], second[i]];
    }
    const cleaned = [...once('start'), ...first, ...once('middle'), ...second, ...once('end')];
    const { captions, trueTimes } = captionsFor(cleaned, 0.03, 4);

    expect(worstDrift(alignWords(captions, cleaned), trueTimes)).toBeLessThan(1);
  });

  it('keeps exact times next to a long passage the cleanup left out', () => {
    // A few misheard words too, so the passage is not the only difference in
    // its stretch: the words beside it must not match look-alikes inside it.
    const words = speech(12_000, 39);
    const captions = misheard(words, 0.01, 3);
    const kept = (_: unknown, i: number) => i < 5_000 || i >= 5_400;

    const aligned = alignWords(captions, words.filter(kept));

    const off = captions
      .filter(kept)
      .flatMap((c, k) => (c.text.startsWith('misheard') || aligned[k].start === c.start ? [] : [k]));
    expect(off).toEqual([]);
  });

  it('spreads a long passage the captions lack over the gap it fills', () => {
    const cleaned = speech(12_000, 11);
    const captions = misheard(cleaned, 0.01, 1);
    const holed = captions.filter((_, i) => i < 5_000 || i >= 5_400);

    const aligned = alignWords(holed, cleaned);

    expect(aligned).toHaveLength(12_000);
    expectOrdered(aligned);
    expect(aligned[4_999].start).toBe(captions[4_999].start);
    expect(aligned[5_400].start).toBe(captions[5_400].start);
    expect(aligned[11_999].start).toBe(captions[11_999].start);
    // The passage's own words sit inside the gap, not piled at either edge.
    expect(aligned[5_200].start).toBeGreaterThan(captions[5_000].start + 30);
    expect(aligned[5_200].start).toBeLessThan(captions[5_400].start - 30);
  });

  it('follows the captions\' pace through a long stretch with no word in common', () => {
    // Nothing to match in the middle 6,000 words: no anchor, and too big for
    // one table. Those words are spread over the captions in the same stretch,
    // word for word here since both sides are the same length.
    const captions = Array.from({ length: 8_000 }, (_, i) => ({
      text: i < 1_000 || i >= 7_000 ? `same${i}` : `caption${i}`,
      start: i * 0.3 + (i % 7) * 0.03,
    }));
    const cleaned = captions.map((w, i) => (i < 1_000 || i >= 7_000 ? w.text : `cleaned${i}`));

    const aligned = alignWords(captions, cleaned);

    expect(aligned.map((w) => w.start)).toEqual(captions.map((w) => w.start));
  });
});
