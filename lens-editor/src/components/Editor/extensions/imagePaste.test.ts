import { describe, expect, it } from 'vitest';
import { imageMarkdown, isImageFile } from './imagePaste';
import { stemFromDocPath } from '../../../lib/uploadAttachment';

describe('isImageFile', () => {
  it('takes image types, and untyped files with an image name', () => {
    expect(isImageFile(new File(['x'], 'a.png', { type: 'image/png' }))).toBe(true);
    expect(isImageFile(new File(['x'], 'Screenshot 2026-12-02 at 17.58.00.png'))).toBe(true);
    expect(isImageFile(new File(['x'], 'notes.md', { type: 'text/markdown' }))).toBe(false);
    expect(isImageFile(new File(['x'], 'notes.txt'))).toBe(false);
  });
});

describe('imageMarkdown', () => {
  it('links the public URL when the folder is published', () => {
    expect(imageMarkdown('/attachments/a-1a2b3c4d.png', 'https://raw.example/attachments/a-1a2b3c4d.png'))
      .toBe('![](https://raw.example/attachments/a-1a2b3c4d.png)');
  });

  it('falls back to an Obsidian embed', () => {
    expect(imageMarkdown('/attachments/Doc-1.png', null)).toBe('![[attachments/Doc-1.png]]');
  });
});

describe('stemFromDocPath', () => {
  it('kebab-cases the doc name', () => {
    expect(stemFromDocPath('/Lens Edu/Lenses/C-Acc - How this course works.md')).toBe('c-acc-how-this-course-works');
    expect(stemFromDocPath('/Lens Edu/Lenses/Über.md')).toBe('ber');
    expect(stemFromDocPath('/Lens Edu/Lenses/日本.md')).toBe('image');
  });
});
