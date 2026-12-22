import { useEffect, useRef, useState } from 'react';
import type * as Y from 'yjs';
import { useSynced } from './useSynced';
import { pageClosesSidebars } from '../components/HtmlEditor/page-options';
import type { PanelManager } from './usePanelManager';

/**
 * Whether the open HTML page asks for its sidebars closed
 * (`<meta name="lens-sidebars" content="closed">`): null until the document has
 * synced, then decided once, so an edit to the tag never opens or closes panels
 * while someone is on the page.
 */
export function usePageClosesSidebars(ytext: Y.Text): boolean | null {
  const synced = useSynced();
  const [closes, setCloses] = useState<boolean | null>(null);
  // Set while rendering, the first render after the sync (React's pattern for
  // state that follows a change, without an extra render from an effect)
  if (synced && closes === null) setCloses(pageClosesSidebars(ytext.toString()));
  return closes;
}

const PAGE_PANELS = ['left-sidebar', 'right-sidebar'] as const;

/**
 * Closes the file tree and the right sidebar while `active` (a page that asked
 * for it, on a desktop), and opens again on leaving the page the ones it closed
 * that are still closed. Panels the reader opens on the page stay open.
 */
export function useCloseSidebarsForPage(manager: PanelManager, active: boolean): void {
  const managerRef = useRef(manager);
  useEffect(() => {
    managerRef.current = manager;
  });

  useEffect(() => {
    if (!active) return;
    const closed = PAGE_PANELS.filter(id => !managerRef.current.isCollapsed(id));
    // collapseWithInfinity, so a wider window does not open them again
    for (const id of closed) managerRef.current.collapseWithInfinity(id);
    return () => {
      for (const id of closed) {
        if (managerRef.current.collapsedState[id]) managerRef.current.expand(id);
      }
    };
  }, [active]);
}
