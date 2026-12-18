import { useEffect, type ReactNode } from 'react';
import { BacklinksPanel } from '../BacklinksPanel';
import { ContentStatusPanel } from '../ContentStatus/ContentStatusPanel';
import { MobileDrawer } from '../Mobile/MobileDrawer';
import { useSidebar } from '../../contexts/SidebarContext';
import { useMobile } from '../../contexts/MobileContext';
import { ResizeHandle } from './ResizeHandle';
import { useDocTabTitle } from '../../hooks/useDocTabTitle';
import { useCloseSidebarsForPage } from '../../hooks/usePageClosesSidebars';

/**
 * An HTML page beside the right sidebar a Markdown document has in EditorArea,
 * toggled by the same header button. The page has no outline, so the sidebar
 * holds its backlinks and, for a widget, its content status; on a phone they
 * open from the bottom bar's drawer. A page that asks for it (`closeSidebars`,
 * from `<meta name="lens-sidebars" content="closed">`) opens with this sidebar
 * and the file tree closed.
 */
export function HtmlDocumentLayout({ docId, closeSidebars = false, children }: { docId: string; closeSidebars?: boolean; children: ReactNode }) {
  const { manager } = useSidebar();
  const { isMobile, activeDrawer, closeDrawer, setDocPanelsAvailable } = useMobile();
  const rightCollapsed = manager.collapsedState['right-sidebar'] ?? false;
  useDocTabTitle(docId);
  useCloseSidebarsForPage(manager, closeSidebars && !isMobile);

  // Shows the phone's bottom-bar buttons for the comments and backlinks drawers
  useEffect(() => {
    setDocPanelsAvailable(true);
    return () => setDocPanelsAvailable(false);
  }, [setDocPanelsAvailable]);

  return (
    <div id="editor-area" className="flex h-full w-full min-h-0">
      <div className="flex min-w-0 flex-1">{children}</div>
      {!isMobile && (
        <>
          <ResizeHandle
            onDragStart={() => manager.getWidth('right-sidebar')}
            onDrag={(size) => manager.setWidth('right-sidebar', size)}
            onDragEnd={() => manager.onDragEnd('right-sidebar')}
            disabled={rightCollapsed}
          />
          <div
            id="right-sidebar"
            className="overflow-y-auto overflow-x-hidden flex-shrink-0 bg-[var(--lens-sidebar-bg)]"
            style={{ width: rightCollapsed ? 0 : manager.getWidth('right-sidebar') }}
          >
            <BacklinksPanel currentDocId={docId} />
            {!rightCollapsed && <ContentStatusPanel docId={docId} className="border-t border-gray-200" />}
          </div>
        </>
      )}
      {isMobile && (
        <MobileDrawer open={activeDrawer === 'right'} onClose={closeDrawer} side="right" label="Backlinks">
          <BacklinksPanel currentDocId={docId} />
          <ContentStatusPanel docId={docId} className="border-t border-gray-200" />
        </MobileDrawer>
      )}
    </div>
  );
}
