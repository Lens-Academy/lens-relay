import { expect, it } from 'vitest';
import { markdown, commonmarkLanguage } from '@codemirror/lang-markdown';
import { lensMarkdownExtensions } from './wikilinkTable';

const parser = markdown({ base: commonmarkLanguage, extensions: lensMarkdownExtensions }).language.parser;

it.each([
  ['- [ ] a', 1],
  ['* [x] a', 1],
  ['1. [ ] a', 0],
  ['2) [x] a', 0],
  ['1. a\n    - [ ] b', 1],
  ['- a\n    1. [ ] b', 0],
])('%j has %i checkboxes: only a bullet gets one', (text, count) => {
  let tasks = 0;
  parser.parse(text).iterate({ enter: (n) => { if (n.name === 'TaskMarker') tasks++; } });
  expect(tasks).toBe(count);
});
