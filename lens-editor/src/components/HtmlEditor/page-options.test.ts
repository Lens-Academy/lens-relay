import { describe, expect, it } from 'vitest';
import { pageClosesSidebars, pageMeta } from './page-options';

const page = (head: string, body = '<p>Hi</p>') =>
  `<!doctype html><html><head><meta charset="utf-8">${head}</head><body>${body}</body></html>`;

describe('pageClosesSidebars', () => {
  it('reads the meta tag in the head', () => {
    expect(pageClosesSidebars(page('<meta name="lens-sidebars" content="closed">'))).toBe(true);
  });

  it('accepts any attribute order, quotes and case', () => {
    expect(pageClosesSidebars(page("<META content='Closed' NAME='Lens-Sidebars' />"))).toBe(true);
    expect(pageClosesSidebars(page('<meta content=closed name=lens-sidebars>'))).toBe(true);
  });

  it('is off without the tag, or with another value', () => {
    expect(pageClosesSidebars(page(''))).toBe(false);
    expect(pageClosesSidebars(page('<meta name="lens-sidebars" content="open">'))).toBe(false);
    expect(pageClosesSidebars(page('<meta name="lens-sidebars">'))).toBe(false);
  });

  it('ignores a tag in the body or inside a comment', () => {
    expect(pageClosesSidebars(page('', '<meta name="lens-sidebars" content="closed">'))).toBe(false);
    expect(pageClosesSidebars(page('<!-- <meta name="lens-sidebars" content="closed"> -->'))).toBe(false);
  });

  it('works on a page without <head> or <body> tags', () => {
    expect(pageClosesSidebars('<meta name="lens-sidebars" content="closed"><h1>Board</h1>')).toBe(true);
  });
});

describe('pageMeta', () => {
  it('returns the content of the first matching tag', () => {
    expect(pageMeta(page('<meta name="x" content=" a "><meta name="x" content="b">'), 'x')).toBe('a');
    expect(pageMeta(page(''), 'x')).toBeNull();
  });
});
