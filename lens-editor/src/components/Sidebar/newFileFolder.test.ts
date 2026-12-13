import { describe, expect, it } from 'vitest';
import type { TreeNode } from '../../lib/tree-utils';
import { newFileFolder } from './newFileFolder';

const folder = (path: string, children: TreeNode[] = []): TreeNode =>
  ({ id: path, name: path.split('/').pop()!, path, isFolder: true, children });
const file = (path: string): TreeNode =>
  ({ id: path, name: path.split('/').pop()!, path, isFolder: false, docId: path });

describe('newFileFolder', () => {
  it('sends New File on a shared folder into its base folder', () => {
    const base = folder('/Lens/base');
    expect(newFileFolder(folder('/Lens', [folder('/Lens/Ops'), base]), 0)).toBe(base);
  });

  it('keeps New File in the folder itself otherwise', () => {
    expect(newFileFolder(folder('/Lens Edu', [folder('/Lens Edu/Lenses')]), 0)).toBeNull();
    // A file named base, or a base folder deeper down, does not count
    expect(newFileFolder(folder('/Lens', [file('/Lens/base')]), 0)).toBeNull();
    expect(newFileFolder(folder('/Lens/Ops', [folder('/Lens/Ops/base')]), 1)).toBeNull();
  });
});
