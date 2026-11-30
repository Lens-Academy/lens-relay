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
    expect(blocks('<choose count="3">\n# Lens:\nsource:: [[a]]\n# Lens:\n</choose>')).toEqual([
      'LensTag:<choose count="3">',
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

  it('ends a paragraph or table right above a tag line', () => {
    expect(blocks('<callout>\nSome text\n</callout>\nAfter')).toEqual([
      'LensTag:<callout>', 'Paragraph:Some text', 'LensTag:</callout>', 'Paragraph:After',
    ]);
    expect(blocks('Para\n<note>\nInside\n</note>')).toEqual([
      'Paragraph:Para', 'LensTag:<note>', 'Paragraph:Inside', 'LensTag:</note>',
    ]);
    expect(blocks('<callout>\n| a | b |\n| - | - |\n| 1 | 2 |\n</callout>')).toEqual([
      'LensTag:<callout>', 'Table:| a | b |', 'LensTag:</callout>',
    ]);
  });

  it('takes a tag after quote markers, as the platform does', () => {
    const tree = parser.parse('> <note>\n> inside\n> </note>');
    const names: string[] = [];
    tree.iterate({ enter: n => { names.push(n.name); } });
    expect(names.filter(n => n === 'LensTag')).toHaveLength(2);
    expect(names).not.toContain('HTMLBlock');
    expect(lensSpanDepths(['> <note>', '> inside', '> </note>'])).toEqual([1, 1, 1]);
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
