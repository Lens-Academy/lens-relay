import { describe, expect, it } from 'vitest';
import type { TreeNode } from '../../lib/tree-utils';
import { newFileFolder } from './newFileFolder';

const folder = (path: string, children: TreeNode[] = []): TreeNode =>
  ({ id: path, name: path.split('/').pop()!, path, isFolder: true, children });
const file = (path: string): TreeNode =>
  ({ id: path, name: path.split('/').pop()!, path, isFolder: false, docId: path });

describe('newFileFolder', () => {
  const base = folder('/Lens/base');
  const ops = folder('/Lens/Ops', [folder('/Lens/Ops/base')]);
  const tree = [
    folder('/Lens', [ops, base]),
    folder('/Lens Edu', [folder('/Lens Edu/Lenses')]),
    folder('/Other', [file('/Other/base')]),
  ];

  it('sends New File on a shared folder into its base folder', () => {
    expect(newFileFolder(tree, '/Lens')).toBe(base);
  });

  it('keeps New File in the folder itself otherwise', () => {
    expect(newFileFolder(tree, '/Lens Edu')).toBeNull();
    // A file named base, or a base folder deeper down, does not count
    expect(newFileFolder(tree, '/Other')).toBeNull();
    expect(newFileFolder(tree, '/Lens/Ops')).toBeNull();
  });
});
