import type { TreeNode } from '../../lib/tree-utils';

/** The folder a shared folder's "New File" goes into, when it has one. */
export const BASE_FOLDER_NAME = 'base';

/**
 * Where "New File" on the folder at `folderPath` puts the file, when not in
 * the folder itself: a shared folder (a top-level node of `tree`) with a
 * `base` folder directly inside it creates new files in that `base` folder,
 * as in Lens/base. Pass the unfiltered tree, so the file filter never changes
 * where the button creates.
 */
export function newFileFolder(tree: TreeNode[], folderPath: string): TreeNode | null {
  const shared = tree.find(node => node.isFolder && node.path === folderPath);
  return shared?.children?.find(child => child.isFolder && child.name === BASE_FOLDER_NAME) ?? null;
}
