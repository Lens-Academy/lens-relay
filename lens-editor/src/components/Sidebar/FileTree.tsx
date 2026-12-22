import { useState, useRef, useCallback, useEffect, useLayoutEffect, useMemo, createContext, useContext } from 'react';
import { Tree, TreeApi, type NodeApi } from 'react-arborist';
import { createDragDropManager, type DragDropManager } from 'dnd-core';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { FileTreeNode } from './FileTreeNode';
import { StickyScrollOverlay } from './StickyScrollOverlay';
import { TREE_INDENT, TREE_ROW_HEIGHT, TREE_ROW_HEIGHT_MOBILE } from './treeLayout';
import { useMobile } from '../../contexts/MobileContext';
import type { TreeNode } from '../../lib/tree-utils';

const DragTargetCtx = createContext<string | null>(null);
export const useDragTarget = () => useContext(DragTargetCtx);

/** Find the tree node ID whose docId matches the compound activeDocId. */
function findNodeIdByDocId(nodes: TreeNode[], activeDocId: string): string | null {
  for (const node of nodes) {
    if (!node.isFolder && node.docId && activeDocId.endsWith(node.docId)) {
      return node.id;
    }
    if (node.children) {
      const found = findNodeIdByDocId(node.children, activeDocId);
      if (found) return found;
    }
  }
  return null;
}

/** Walk tree to find ancestor folder node IDs for a given docId. */
function getAncestorFolderIds(nodes: TreeNode[], targetDocId: string): string[] {
  const ids: string[] = [];
  const walk = (node: TreeNode, ancestors: string[]): boolean => {
    if (!node.isFolder && node.docId === targetDocId) {
      ids.push(...ancestors);
      return true;
    }
    if (node.children) {
      for (const child of node.children) {
        if (walk(child, [...ancestors, node.id])) return true;
      }
    }
    return false;
  };
  for (const node of nodes) walk(node, []);
  return ids;
}

interface FileTreeProps {
  data: TreeNode[];
  onSelect?: (docId: string) => void;
  onMove?: (dragNodes: NodeApi<TreeNode>[], parentNode: NodeApi<TreeNode> | null) => void;
  openAll?: boolean;
  activeDocId?: string;
}

export function FileTree({ data, onSelect, onMove, openAll, activeDocId }: FileTreeProps) {
  const { isMobile } = useMobile();
  const [dragTarget, setDragTarget] = useState<string | null>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const treeRef = useRef<TreeApi<TreeNode> | null>(null);
  const clearTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Force re-render once tree API is available so StickyScrollOverlay gets treeApi
  const [treeMounted, setTreeMounted] = useState(false);

  // Dynamic height: measure container to feed react-arborist's required pixel height
  const containerRef = useRef<HTMLDivElement>(null);
  const [treeHeight, setTreeHeight] = useState(600);
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setTreeHeight(entry.contentRect.height));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // The drag backend listens on this tree's container, not the window: on the
  // window it cancels every file drop, so the editor never sees a dropped image.
  const dndManagerRef = useRef<DragDropManager | null>(null);
  const [dndManager, setDndManager] = useState<DragDropManager | null>(null);
  useLayoutEffect(() => { // before paint: the tree never shows empty
    if (!dndManagerRef.current && containerRef.current) {
      dndManagerRef.current = createDragDropManager(HTML5Backend, window, { rootElement: containerRef.current });
    }
    setDndManager(dndManagerRef.current);
  }, []);

  // Compute initial open state: top-level folders + ancestors of active doc
  // (Only used on first mount to avoid a flash of collapsed state)
  const initialOpenState = useMemo(() => {
    if (openAll) return undefined; // let openByDefault handle it
    const state: Record<string, boolean> = {};
    for (const node of data) {
      if (node.isFolder) state[node.id] = true;
    }
    if (activeDocId) {
      for (const id of getAncestorFolderIds(data, activeDocId)) {
        state[id] = true;
      }
    }
    return state;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []); // intentionally empty — only for first mount

  // Keep top-level folders expanded as data changes (node IDs may change
  // from synthetic to real as metadata streams in)
  useEffect(() => {
    if (!treeRef.current || openAll) return;
    for (const node of data) {
      if (node.isFolder) {
        treeRef.current.open(node.id);
      }
    }
  }, [data, openAll]);

  // Auto-reveal: when activeDocId changes, open ancestor folders
  useEffect(() => {
    if (!activeDocId || !treeRef.current || openAll) return;
    const ancestorIds = getAncestorFolderIds(data, activeDocId);
    for (const id of ancestorIds) {
      treeRef.current.open(id);
    }
    // Scroll the active node into view after ancestors are expanded
    const nodeId = findNodeIdByDocId(data, activeDocId);
    if (nodeId) {
      requestAnimationFrame(() => {
        treeRef.current?.scrollTo(nodeId);
      });
    }
  }, [activeDocId, data, openAll]);

  const clearDragTarget = useCallback(() => {
    clearTimeout(clearTimer.current);
    setDragTarget(null);
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    if (tooltipRef.current) {
      tooltipRef.current.style.left = `${e.clientX + 12}px`;
      tooltipRef.current.style.top = `${e.clientY - 8}px`;
    }
    // Auto-scroll tree when dragging near top/bottom edges
    const scrollEl = treeRef.current?.listEl?.current;
    if (scrollEl) {
      const rect = scrollEl.getBoundingClientRect();
      const threshold = 40;
      const speed = 8;
      if (e.clientY < rect.top + threshold) {
        scrollEl.scrollTop -= speed;
      } else if (e.clientY > rect.bottom - threshold) {
        scrollEl.scrollTop += speed;
      }
    }
  }, []);

  // Signal when tree API becomes available (runs until mounted)
  useEffect(() => {
    if (!treeMounted && treeRef.current) {
      setTreeMounted(true);
      // Fix stacking context: react-arborist's scroll container uses
      // will-change:transform which creates a stacking context that paints
      // over our sticky overlay. Force it to a lower z-index.
      const scrollEl = treeRef.current.listEl.current;
      if (scrollEl) {
        scrollEl.style.zIndex = '0';
      }
    }
  });

  return (
    <div className="h-full relative" ref={containerRef} onDragEnd={clearDragTarget} onDrop={clearDragTarget} onDragOver={handleDragOver}>
      {dragTarget && (
        <div
          ref={tooltipRef}
          className="fixed z-50 px-2 py-1 text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded shadow-sm pointer-events-none whitespace-nowrap"
        >
          Move to: {dragTarget}
        </div>
      )}
      <DragTargetCtx.Provider value={dragTarget}>
      {dndManager && <Tree<TreeNode>
        ref={treeRef}
        data={data}
        openByDefault={!!openAll}
        initialOpenState={initialOpenState}
        indent={TREE_INDENT}
        rowHeight={isMobile ? TREE_ROW_HEIGHT_MOBILE : TREE_ROW_HEIGHT}
        width="100%"
        height={treeHeight}
        overscanCount={5}
        dndManager={dndManager}
        disableDrag={(data: TreeNode) => !onMove || !data || data.isFolder}
        disableDrop={({ parentNode, dragNodes }) => {
          if (!onMove) return true;
          // Reject drops on leaf nodes (files); allow folders and synthetic root
          if (!parentNode.isInternal) return true;
          // No-op: dropping onto current parent
          const dragNode = dragNodes[0];
          if (dragNode && dragNode.parent?.id === parentNode.id) return true;

          // Update drag target indicator
          const path = parentNode.data?.path;
          if (path) {
            clearTimeout(clearTimer.current);
            setDragTarget(path);
            clearTimer.current = setTimeout(() => setDragTarget(null), 500);
          }

          return false;
        }}
        onMove={({ dragNodes, parentNode }) => {
          clearDragTarget();
          onMove?.(dragNodes, parentNode);
        }}
        disableMultiSelection
        onSelect={(nodes) => {
          if (nodes.length === 1 && !nodes[0].data.isFolder && nodes[0].data.docId) {
            onSelect?.(nodes[0].data.docId);
          }
        }}
      >
        {FileTreeNode}
      </Tree>}
      </DragTargetCtx.Provider>
      {treeRef.current && <StickyScrollOverlay treeApi={treeRef.current} />}
    </div>
  );
}
