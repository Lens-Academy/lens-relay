/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { FileTree } from './FileTree';
import type { TreeNode } from '../../lib/tree-utils';
import type { DragDropManager } from 'dnd-core';

const capturedTreeProps = vi.hoisted(() => [] as Array<Record<string, unknown>>);

vi.mock('react-arborist', async () => {
  const React = await import('react');
  return {
    Tree: React.forwardRef((_props: Record<string, unknown>) => {
      capturedTreeProps.push(_props);
      return <div role="tree" />;
    }),
  };
});

describe('FileTree DnD manager', () => {
  afterEach(() => {
    capturedTreeProps.length = 0;
    cleanup();
  });

  it('scopes each Tree\'s drag backend to its own container, not the window', () => {
    // On the window the backend cancels every file drop, so the editor never
    // got a dropped image. Two trees side by side need two roots.
    const data: TreeNode[] = [
      {
        id: '/Lens',
        name: 'Lens',
        path: 'Lens',
        isFolder: true,
        children: [],
      },
    ];

    render(
      <>
        <FileTree data={data} />
        <FileTree data={data} />
      </>
    );

    const managers = [...new Set(capturedTreeProps.map(p => p.dndManager))] as DragDropManager[];
    expect(managers).toHaveLength(2);
    const roots = managers.map(m => (m.getBackend() as unknown as { rootElement: unknown }).rootElement);
    for (const root of roots) {
      expect(root).toBeInstanceOf(HTMLElement);
      expect((root as HTMLElement).querySelector('[role="tree"]')).not.toBeNull();
    }
    expect(roots[0]).not.toBe(roots[1]);
  });

  it('disables file dragging when no move handler is provided', () => {
    const file: TreeNode = {
      id: '/Lens/Page.html',
      name: 'Page.html',
      path: 'Lens/Page.html',
      isFolder: false,
      docId: 'page-doc',
    };

    render(<FileTree data={[file]} />);

    expect(capturedTreeProps).toHaveLength(1);
    const disableDrag = capturedTreeProps[0].disableDrag as (data: TreeNode) => boolean;
    expect(disableDrag(file)).toBe(true);
  });
});
