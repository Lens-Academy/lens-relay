import { describe, expect, it } from 'vitest';
import { markdown, commonmarkLanguage } from '@codemirror/lang-markdown';
import { lensMarkdownExtensions } from './wikilinkTable';
import { lensSpanDepths, lensSpans } from './lensTagBlocks';

const parser = markdown({ base: commonmarkLanguage, extensions: lensMarkdownExtensions }).language.parser;

function blocks(text: string): string[] {
  const out: string[] = [];
  const tree = parser.parse(text);
  const top = tree.topNode.firstChild;
  for (let n = top; n; n = n.nextSibling) out.push(`${n.name}:${text.slice(n.from, n.to).split('\n')[0]}`);
  return out;
}

describe('LensTag blocks', () => {
  it('reads the lines right after a tag as markdown, not as an HTML block', () => {
    expect(blocks('<choose pick="3">\n# Lens:\nsource:: [[a]]\n# Lens:\n</choose>')).toEqual([
      'LensTag:<choose pick="3">',
      'ATXHeading1:# Lens:',
      'Paragraph:source:: [[a]]',
      'ATXHeading1:# Lens:',
      'LensTag:</choose>',
    ]);
  });

  it('takes self-closing and attribute tags, and leaves other HTML alone', () => {
    expect(blocks('<answer id="u" />\ntext\n\n<div>\nraw\n')).toEqual([
      'LensTag:<answer id="u" />',
      'Paragraph:text',
      'HTMLBlock:<div>',
    ]);
  });

  it('does not take a tag inside a code block or indented as code', () => {
    expect(blocks('```\n<note>\n```\n\n    <note>')).toEqual(['FencedCode:```', 'CodeBlock:<note>']);
  });
});

describe('lensSpanDepths', () => {
  it('marks the lines of each closed box, deeper inside nested boxes', () => {
    const lines = ['a', '<callout>', 'b', '<note>', 'c', '</note>', '</callout>', 'd', '<card id="x" />'];
    expect(lensSpanDepths(lines)).toEqual([0, 1, 1, 2, 2, 2, 1, 0, 0]);
    expect(lensSpans(lines)).toEqual({ boxes: [{ open: 1, close: 6 }, { open: 3, close: 5 }], tagLines: [1, 3, 5, 6, 8] });
  });

  it('gives no background to a tag that is never closed, or to tags in a code fence', () => {
    expect(lensSpanDepths(['<hide>', 'x'])).toEqual([0, 0]);
    expect(lensSpanDepths(['```', '<hide>', 'x', '</hide>', '```'])).toEqual([0, 0, 0, 0, 0]);
  });
});
