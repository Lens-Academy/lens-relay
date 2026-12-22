import { describe, expect, it } from 'vitest';
import { rawExcerptRange } from './articleExcerptRange';

const article = '---\ntitle: A\n---\nIntro %% editor note %% here.\n\n{>>a comment<<}Alpha beta gamma. Delta epsilon zeta.\n\nAfter.';
const slice = (r: { from: number; to: number } | null) => (r ? article.slice(r.from, r.to) : null);

describe('rawExcerptRange', () => {
  it('finds the excerpt in the raw text when a comment comes before it', () => {
    expect(slice(rawExcerptRange(article, 'Alpha beta', 'epsilon zeta.'))).toBe('Alpha beta gamma. Delta epsilon zeta.');
  });

  it('runs from the body start or to the end when an anchor is left out, and takes quoted anchors', () => {
    expect(slice(rawExcerptRange(article, undefined, '"here."'))).toBe('Intro %% editor note %% here.');
    expect(slice(rawExcerptRange(article, 'Delta', undefined))).toBe('Delta epsilon zeta.\n\nAfter.');
  });

  it('gives null when an anchor is not in the raw text', () => {
    expect(rawExcerptRange(article, 'Intro here.', undefined)).toBeNull();
  });
});
