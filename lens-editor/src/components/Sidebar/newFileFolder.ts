import type { TreeNode } from '../../lib/tree-utils';

/** The folder a shared folder's "New File" goes into, when it has one. */
export const BASE_FOLDER_NAME = 'base';

/**
 * Where "New File" on a folder puts the file, when not in the folder itself:
 * a shared folder (tree level 0) with a `base` folder directly inside it
 * creates new files in that `base` folder, as in Lens/base.
 */
export function newFileFolder(node: TreeNode, level: number): TreeNode | null {
  if (level !== 0 || !node.isFolder) return null;
  return node.children?.find(child => child.isFolder && child.name === BASE_FOLDER_NAME) ?? null;
}
