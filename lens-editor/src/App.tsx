import { lazy, Suspense, useState, useCallback, useMemo, useEffect, useRef, type RefObject } from 'react';
import { Routes, Route, Navigate, useNavigate, useParams, useLocation } from 'react-router-dom';
import { useYDoc, useYjsProvider } from './lib/ydoc-provider';
import { RelayProvider } from './providers/RelayProvider';
import { Sidebar } from './components/Sidebar';
import { EditorArea } from './components/Layout';
import { ResizeHandle } from './components/Layout/ResizeHandle';
import { HtmlDocumentLayout } from './components/Layout/HtmlDocumentLayout';
import { AwarenessInitializer } from './components/AwarenessInitializer/AwarenessInitializer';
import { DisconnectionModal } from './components/DisconnectionModal/DisconnectionModal';
import { NavigationContext, useNavigation } from './contexts/NavigationContext';
import { DisplayNameProvider, useDisplayName } from './contexts/DisplayNameContext';
import { DisplayNamePrompt } from './components/DisplayNamePrompt';

// The display name feeds collaborative-editing presence. The import tool page
// (/add-source) doesn't edit documents, and the blocking modal made it
// unusable for fresh sessions and automation — skip it there.
function AddSourceRedirect() {
  const { search, hash } = useLocation();
  return <Navigate to={{ pathname: '/add-source', search, hash }} replace />;
}

function DisplayNamePromptGate() {
  const { pathname } = useLocation();
  if (pathname === '/add-source' || pathname === '/add-article') return null;
  return <DisplayNamePrompt />;
}
import { SidebarContext } from './contexts/SidebarContext';
import { HeaderActionsProvider, type HeaderCommentsControl } from './contexts/HeaderActionsContext';
import { useMultiFolderMetadata } from './hooks/useMultiFolderMetadata';
import { AuthProvider, useAuth, deriveCapabilities } from './contexts/AuthContext';
import type { UserRole } from './contexts/AuthContext';
import { getShareTokenFromUrl, stripShareTokenFromUrl, decodeRoleFromToken, isTokenExpired, decodeFolderFromToken, isAllFoldersToken } from './lib/auth-share';
import { setShareToken, setAuthErrorCallback } from './lib/auth';
import { urlForDoc } from './lib/url-utils';
import { ReviewPage } from './components/ReviewPage/ReviewPage';
import { RecentChangesPage } from './components/RecentChangesPage/RecentChangesPage';
import { AddArticlePage } from './components/AddArticlePage/AddArticlePage';
import { PromotionRoute } from './components/Promotion/PromotionRoute';
import { MultiDocSectionEditor } from './components/SectionEditor';
import { applySuggestionActionsViaServer, SUGGESTION_NOT_FOUND } from './lib/suggestion-actions';
import type { SuggestionItem } from './hooks/useSuggestions';
import { useResolvedDocId } from './hooks/useResolvedDocId';
import { useDocFromUrl } from './hooks/useDocFromUrl';
import { BlobDocumentView } from './components/BlobViewer';
import { ImageDocumentView } from './components/ImageDocumentView';
import { HtmlEditor } from './components/HtmlEditor';
import { findPathByUuid, findPathByUuidPrefix } from './lib/uuid-to-path';
import { getFolderNameFromPath } from './lib/multi-folder-utils';
import { QuickSwitcher } from './components/QuickSwitcher';
import { isQuickSwitcherKey } from './lib/quick-switcher-key';
import { useRecentFiles } from './hooks/useRecentFiles';
import { RELAY_ID, FOLDERS, DEFAULT_DOC_UUID, EDU_FOLDER_ID } from './lib/constants';
import { pickEditor } from './lib/editor-selector';
import { EduEditor } from './components/EduEditor/EduEditor';
import { useContainerWidth } from './hooks/useContainerWidth';
import { usePanelManager, type PanelConfig } from './hooks/usePanelManager';
import { usePageClosesSidebars } from './hooks/usePageSidebars';
import { useHeaderBreakpoints } from './hooks/useHeaderBreakpoints';
import { MobileProvider, useMobile } from './contexts/MobileContext';
import { MobileNavBar } from './components/Mobile/MobileNavBar';
import { MobileDrawer } from './components/Mobile/MobileDrawer';
import { WorkflowMenu } from './components/WorkflowMenu';
import { isDocRoute } from './lib/app-routes';
import { useEdgeSwipe } from './hooks/useEdgeSwipe';

// Loaded when the page is opened: its layouts need dagre, which the editor itself does not
const ConceptMapPage = lazy(() => import('./components/ConceptMapPage').then((page) => ({ default: page.ConceptMapPage })));

// Panel configuration — single source of truth for all panel behavior
// All panels use CSS flexbox with pixel widths.
export const PANEL_CONFIG: PanelConfig = {
  // Notion's sidebar is 240px wide where there is room
  'left-sidebar':   { group: 'app-outer',   minPx: 200, maxPx: 240, priority: 1 },
  'comment-margin': { group: 'editor-area', minPx: 150, priority: 3 },
  'right-sidebar':  { group: 'editor-area', minPx: 200, priority: 2 },
  'discussion':     { group: 'editor-area', minPx: 250, priority: 4 },
};

// Re-export for consumers that import from App (backwards compat)
export { RELAY_ID, FOLDERS, DEFAULT_DOC_UUID } from './lib/constants';
export type { FolderConfig } from './hooks/useMultiFolderMetadata';

// Read share token from URL once at module load (before React renders)
const shareToken = getShareTokenFromUrl();
const shareRole: UserRole | null = shareToken ? decodeRoleFromToken(shareToken) : null;
const shareExpired: boolean = shareToken ? isTokenExpired(shareToken) : false;
const shareFolderUuid: string | null = shareToken ? decodeFolderFromToken(shareToken) : null;
const shareIsAllFolders: boolean = shareFolderUuid ? isAllFoldersToken(shareFolderUuid) : false;

// Store share token for all relay auth calls, then strip from URL bar
if (shareToken) {
  setShareToken(shareToken);
  stripShareTokenFromUrl();
}

function clearTokenAndReload() {
  localStorage.removeItem('lens-share-token');
  window.location.reload();
}

// Current editor access links, posted in the team-only #0-internal channel.
const ACCESS_KEY_MESSAGE_URL =
  'https://discord.com/channels/1440725236843806762/1464359318865448970/1543226126837481535';
const HELP_CHANNEL_URL =
  'https://discord.com/channels/1440725236843806762/1464603560346910892';

function HelpChannelLink() {
  return (
    <a
      href={HELP_CHANNEL_URL}
      target="_blank"
      rel="noopener noreferrer"
      className="text-blue-600 hover:text-blue-800 underline whitespace-nowrap"
    >
      #help-and-feedback
    </a>
  );
}

function ContactTeamHint() {
  return (
    <p className="text-gray-500 mt-3">
      Can't open that message? You may not have access to that channel. Message someone on the
      Lens team on Discord, or ask in <HelpChannelLink />.
    </p>
  );
}

export function AccessDenied() {
  return (
    <div className="h-screen flex items-center justify-center bg-gray-50">
      <div className="text-center max-w-md px-6">
        <div className="text-5xl mb-4">🔒</div>
        <h1 className="text-2xl font-semibold text-gray-800 mb-2">Access Required</h1>
        <p className="text-gray-500">You need a share link to access this editor. Please ask the Lens team for a link, for example in <HelpChannelLink /> on Discord.</p>
      </div>
    </div>
  );
}

export function TokenExpired() {
  return (
    <div className="h-screen flex items-center justify-center bg-gray-50">
      <div className="text-center max-w-md px-6">
        <div className="text-5xl mb-4">⏱️</div>
        <h1 className="text-2xl font-semibold text-gray-800 mb-2">Link Expired</h1>
        <p className="text-gray-500">
          Your access key has expired. Get the current access key from{' '}
          <a
            href={ACCESS_KEY_MESSAGE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="text-blue-600 hover:text-blue-800 underline"
          >
            this Discord message
          </a>.
        </p>
        <ContactTeamHint />
        <button
          onClick={clearTokenAndReload}
          className="mt-4 text-sm text-blue-600 hover:text-blue-800 underline"
        >
          Clear saved link and try again
        </button>
      </div>
    </div>
  );
}

export function TokenInvalid() {
  const folderName = FOLDERS.find(f => f.id === shareFolderUuid)?.name;
  return (
    <div className="h-screen flex items-center justify-center bg-gray-50">
      <div className="text-center max-w-md px-6">
        <div className="text-5xl mb-4">🔑</div>
        {folderName ? (
          <>
            <h1 className="text-2xl font-semibold text-gray-800 mb-2">Wrong Folder</h1>
            <p className="text-gray-500">
              Your access link is for <strong>{folderName}</strong>, which doesn't include this document.
            </p>
            <a href="/" className="mt-4 inline-block text-sm text-blue-600 hover:text-blue-800 underline">
              Go to {folderName}
            </a>
          </>
        ) : (
          <>
            <h1 className="text-2xl font-semibold text-gray-800 mb-2">Access Link Invalid</h1>
            <p className="text-gray-500">
              Your access key is no longer valid. Get the current access key from{' '}
              <a
                href={ACCESS_KEY_MESSAGE_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="text-blue-600 hover:text-blue-800 underline"
              >
                this Discord message
              </a>.
            </p>
            <ContactTeamHint />
          </>
        )}
        <br />
        <button
          onClick={clearTokenAndReload}
          className="mt-2 text-sm text-gray-400 hover:text-gray-600 underline"
        >
          Clear saved link and try again
        </button>
      </div>
    </div>
  );
}

function DocumentNotFound() {
  return (
    <main className="flex-1 flex items-center justify-center bg-gray-50">
      <div className="text-center max-w-md px-6">
        <h1 className="text-2xl font-semibold text-gray-800 mb-2">Document Not Found</h1>
        <p className="text-gray-500 mb-4">This document may have been deleted or the link may be incorrect.</p>
        <a href="/" className="text-blue-600 hover:text-blue-800 underline">Go to default document</a>
      </div>
    </main>
  );
}

/**
 * Multi-document section editor view — reads `+`-separated docUuids from URL.
 * Single doc URLs still work (no `+` = array of one).
 */
function MultiDocSectionEditorView() {
  const { docUuid } = useParams<{ docUuid: string }>();
  const { metadata } = useNavigation();
  const navigate = useNavigate();

  if (!docUuid) {
    return (
      <main className="flex-1 flex items-center justify-center bg-gray-50">
        <p className="text-gray-500">Provide document UUID(s): /section-editor/:doc1 or /section-editor/:doc1+:doc2</p>
      </main>
    );
  }

  const docUuids = docUuid.split('+');

  // Resolve each UUID to a full compound doc ID
  // Can't use useResolvedDocId in a loop (hooks rule), so resolve inline from metadata
  const resolvedIds = docUuids.map(uuid => {
    const shortCompoundId = `${RELAY_ID}-${uuid}`;
    // Full-length: 73 chars (36 relay + 1 dash + 36 doc)
    if (shortCompoundId.length >= 73) return shortCompoundId;
    // Short: prefix match against metadata
    const docPrefix = shortCompoundId.slice(37);
    for (const meta of Object.values(metadata)) {
      if (meta.id.startsWith(docPrefix)) {
        return `${RELAY_ID}-${meta.id}`;
      }
    }
    return null;
  });

  const allResolved = resolvedIds.every(id => id != null);

  if (!allResolved) {
    return (
      <main className="flex-1 flex items-center justify-center bg-gray-50">
        <div className="text-sm text-gray-500">Resolving documents...</div>
      </main>
    );
  }

  return <MultiDocSectionEditor
    compoundDocIds={resolvedIds as string[]}
    onOpenInEditor={(docUuid) => navigate(`/${docUuid}`)}
  />;
}

/**
 * Document view — reads docUuid from URL params, resolves short UUIDs, renders editor.
 * Lives inside NavigationContext so it can access metadata and onNavigate.
 *
 * IMPORTANT: All hooks must be called before any early returns (Rules of Hooks).
 */
function DocumentView() {
  const { docUuid, '*': splatPath } = useParams<{ docUuid: string; '*': string }>();
  const { metadata } = useNavigation();
  const navigate = useNavigate();
  const location = useLocation();

  // Resolve the URL: first segment as a short doc UUID (instant from metadata,
  // or server fetch), else the whole path as a vault path (/Lens/Some Doc.md)
  // that redirects to the canonical prefixed URL
  const { docId: activeDocId, asPath, redirectTo, notFound, failed } =
    useDocFromUrl(docUuid, location.pathname, metadata);
  useEffect(() => {
    if (!redirectTo) return;
    navigate(redirectTo + location.search + location.hash, { replace: true });
  }, [redirectTo, location.search, location.hash, navigate]);

  // Update URL to use short UUID + decorative path when metadata loads
  useEffect(() => {
    if (!activeDocId || !docUuid || Object.keys(metadata).length === 0) return;
    const expectedUrl = urlForDoc(activeDocId, metadata);
    const currentPath = `/${docUuid}${splatPath ? `/${splatPath}` : ''}`;
    if (currentPath !== expectedUrl) {
      // Keep query/hash (?comment= and ?pos= navigation targets, #L line anchors) — they are
      // consumed and cleaned up by EditorArea once the editor has synced
      navigate(expectedUrl + window.location.search + window.location.hash, { replace: true });
    }
  }, [metadata, activeDocId, docUuid, splatPath, navigate]);

  // Select editor before early returns to keep hook order stable.
  const uuid = activeDocId ? activeDocId.slice(RELAY_ID.length + 1) : null;
  const filePath = uuid ? findPathByUuid(uuid, metadata) : null;
  const fileEntry = filePath ? metadata[filePath] : null;
  const editorKind = pickEditor(filePath, fileEntry ?? null);

  if (!docUuid) return <DocumentNotFound />;

  if (asPath) {
    // Neither a doc prefix nor a vault path (deleted, or a bad link)
    if (notFound) return <DocumentNotFound />;
    if (failed) {
      return (
        <main className="flex-1 flex items-center justify-center bg-gray-50">
          <div className="text-sm text-gray-500">Couldn't open this link right now. Try reloading the page.</div>
        </main>
      );
    }
    return (
      <main className="flex-1 flex items-center justify-center bg-gray-50">
        <div className="text-sm text-gray-500">Opening document...</div>
      </main>
    );
  }

  // Show loading while resolving short UUID on cold page load
  if (!activeDocId) {
    return (
      <main className="flex-1 flex items-center justify-center bg-gray-50">
        <div className="text-sm text-gray-500">Loading document...</div>
      </main>
    );
  }

  // Image files — render inline image viewer, no Y.Doc sync
  if (editorKind === 'image' && fileEntry?.hash && filePath) {
    const fileName = filePath.split('/').pop() ?? undefined;
    return <ImageDocumentView docId={activeDocId} hash={fileEntry.hash} fileName={fileName} />;
  }

  // Blob files (proper blob with hash) — render read-only viewer, no Y.Doc sync
  if (editorKind === 'blob' && fileEntry?.hash && filePath) {
    const fileName = filePath.split('/').pop() ?? undefined;
    const folderName = filePath.split('/').filter(Boolean)[0];
    const folderConfig = FOLDERS.find(f => f.name === folderName);
    const folderDocId = folderConfig ? `${RELAY_ID}-${folderConfig.id}` : '';
    return <BlobDocumentView docId={activeDocId} hash={fileEntry.hash} folderDocId={folderDocId} fileName={fileName} />;
  }

  if (editorKind === 'html') {
    return (
      <RelayProvider key={activeDocId} docId={activeDocId}>
        <AwarenessInitializer />
        <HtmlEditorMount docId={activeDocId} />
        <DisconnectionModal />
      </RelayProvider>
    );
  }

  return (
    <RelayProvider key={activeDocId} docId={activeDocId}>
      <AwarenessInitializer />
      <EditorArea currentDocId={activeDocId} />
      <DisconnectionModal />
    </RelayProvider>
  );
}

function HtmlEditorMount({ docId }: { docId: string }) {
  const ydoc = useYDoc();
  const provider = useYjsProvider();
  const { canWrite } = useAuth();
  const ytext = ydoc.getText('contents');
  const closesSidebars = usePageClosesSidebars(ytext);
  return (
    <HtmlDocumentLayout docId={docId} closeSidebars={closesSidebars === true}>
      <HtmlEditor ytext={ytext} awareness={provider.awareness} readOnly={!canWrite} storageKey={docId} hideEmptyComments={closesSidebars === true} />
    </HtmlDocumentLayout>
  );
}

function EduEditorView() {
  const { docUuid } = useParams<{ docUuid: string }>();
  const { metadata } = useNavigation();

  if (!docUuid) {
    return (
      <main className="flex-1 flex items-center justify-center bg-gray-50">
        <p className="text-gray-500">Provide a module UUID: /edu/:moduleDocId</p>
      </main>
    );
  }

  const shortCompoundId = `${RELAY_ID}-${docUuid}`;
  let resolvedId: string | null = null;

  if (shortCompoundId.length >= 73) {
    resolvedId = shortCompoundId;
  } else {
    const docPrefix = shortCompoundId.slice(37);
    for (const meta of Object.values(metadata)) {
      if (meta.id.startsWith(docPrefix)) {
        resolvedId = `${RELAY_ID}-${meta.id}`;
        break;
      }
    }
  }

  if (!resolvedId) {
    return (
      <main className="flex-1 flex items-center justify-center bg-gray-50">
        <div className="text-sm text-gray-500">Resolving module document...</div>
      </main>
    );
  }

  const docUuidFull = resolvedId.slice(RELAY_ID.length + 1);
  const sourcePath = Object.entries(metadata).find(([, m]) => m.id === docUuidFull)?.[0] ?? '';

  return <EduEditor moduleDocId={resolvedId} sourcePath={sourcePath} />;
}

export function App() {
  const [authError, setAuthError] = useState(false);

  useEffect(() => {
    setAuthErrorCallback(() => setAuthError(true));
  }, []);

  if (!shareToken || !shareRole) {
    return <AccessDenied />;
  }
  if (shareExpired) {
    return <TokenExpired />;
  }
  if (authError) {
    return <TokenInvalid />;
  }
  return (
    <MobileProvider>
      <AuthenticatedApp role={shareRole} folderUuid={shareFolderUuid} isAllFolders={shareIsAllFolders} shareToken={shareToken} />
    </MobileProvider>
  );
}

function ReviewPageWithActions({ folderIds, folders, relayId }: { folderIds: string[]; folders: { id: string; name: string }[]; relayId: string }) {
  const { displayName } = useDisplayName();

  // Both handlers apply suggestions server-side (POST /api/relay/suggestions/apply)
  // instead of opening a Y.Doc websocket per file in the browser — at the
  // 5000-suggestion/200-file scale the per-file doc sync crashed weak machines.
  const handleAction = async (docId: string, folderId: string, suggestion: SuggestionItem, action: 'accept' | 'reject') => {
    // Transport/server errors propagate as-is and leave the row pending;
    // only a genuine per-suggestion failure marks it "no longer found".
    const result = await applySuggestionActionsViaServer(docId, folderId, [suggestion], action);
    if (result.failed.length > 0 || result.applied.length === 0) {
      throw new Error(SUGGESTION_NOT_FOUND);
    }
  };

  const handleFileAction = (docId: string, folderId: string, suggestions: SuggestionItem[], action: 'accept' | 'reject') =>
    applySuggestionActionsViaServer(docId, folderId, suggestions, action);

  return (
    <ReviewPage
      folderIds={folderIds}
      folders={folders}
      relayId={relayId}
      currentUserName={displayName}
      onAction={handleAction}
      onFileAction={handleFileAction}
    />
  );
}

/**
 * Landing page shown when no document is selected.
 * Shows a prompt to select a file from the sidebar or quick switcher.
 */
function DefaultLanding() {
  const { isMobile } = useMobile();
  return (
    <main className="flex-1 flex items-center justify-center bg-gray-50 pt-32 max-md:pt-8">
      <div className="text-center max-w-md px-6">
        <h1 className="text-xl font-semibold text-gray-800 mb-3">Select a document</h1>
        {isMobile ? (
          <p className="text-gray-500">
            Tap <span aria-hidden="true">☰</span> below to browse files, or the magnifier to search.
          </p>
        ) : (
          <p className="text-gray-500">
            Choose a file from the sidebar, or press{' '}
            <kbd className="px-1.5 py-0.5 text-xs font-mono bg-gray-100 border border-gray-300 rounded">{/Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘K' : 'Ctrl+K'}</kbd>
            {' '}to open the quick switcher.
          </p>
        )}
      </div>
    </main>
  );
}

function AuthenticatedApp({ role, folderUuid, isAllFolders, shareToken }: { role: UserRole; folderUuid: string | null; isAllFolders: boolean; shareToken: string }) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const onDocRoute = isDocRoute(pathname);
  const { isMobile, activeDrawer, closeDrawer, openDrawer, docPanelsAvailable } = useMobile();

  // Obsidian-style swipes to open the drawers (buttons still work too)
  useEdgeSwipe({
    enabled: isMobile && activeDrawer === null,
    onSwipeRight: useCallback(() => openDrawer('left'), [openDrawer]),
    onSwipeLeft: useCallback(() => {
      if (docPanelsAvailable) openDrawer('right');
    }, [openDrawer, docPanelsAvailable]),
  });

  // This component renders AuthProvider, so it can't consume useAuth() itself.
  const { canEdit } = deriveCapabilities(role);

  // Filter folders based on token scope
  const accessibleFolders = isAllFolders
    ? FOLDERS
    : FOLDERS.filter(f => f.id === folderUuid);
  const [quickSwitcherOpen, setQuickSwitcherOpen] = useState(false);

  // Unified panel manager — single source of truth for all panel collapse/expand
  const manager = usePanelManager(PANEL_CONFIG);

  // Use multi-folder metadata hook
  const { metadata, folderDocs, errors } = useMultiFolderMetadata(accessibleFolders);
  const folderNames = accessibleFolders.map(f => f.name);
  const openPath = useMemo(
    () => (onDocRoute ? findPathByUuidPrefix(pathname.split('/')[1], metadata) : null),
    [onDocRoute, pathname, metadata],
  );
  const currentFolder = openPath ? getFolderNameFromPath(openPath, folderNames) : null;
  const { recentFiles, pushRecent } = useRecentFiles();
  const justCreatedRef = useRef(false);

  const { ref: outerRef, width: outerWidth } = useContainerWidth();
  const { ref: headerRef, width: headerWidth } = useContainerWidth();
  const headerStage = useHeaderBreakpoints(headerWidth);

  // Auto-collapse/expand panels based on viewport width
  useEffect(() => {
    manager.autoResize(outerWidth);
  }, [outerWidth, manager.autoResize]);

  // Ctrl/Cmd+K and Ctrl/Cmd+O open the quick switcher
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (isQuickSwitcherKey(e)) {
        e.preventDefault();
        setQuickSwitcherOpen(true);
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, []);

  // Navigate by updating the URL — React Router handles the rest
  // Also tracks recent files at this chokepoint (all navigation paths go through here)
  // Note: open mobile drawers dismiss themselves on route change
  // (MobileContext watches location), so navigation needn't close them here.
  const onNavigate = useCallback((compoundDocId: string) => {
    const uuid = compoundDocId.slice(RELAY_ID.length + 1);
    pushRecent(uuid);
    const url = urlForDoc(compoundDocId, metadata);
    navigate(url);
  }, [navigate, metadata, pushRecent]);

  const openQuickSwitcher = useCallback(() => setQuickSwitcherOpen(true), []);

  const handleQuickSwitcherSelect = useCallback((docId: string) => {
    const compoundId = `${RELAY_ID}-${docId}`;
    onNavigate(compoundId);
  }, [onNavigate]);

  const { collapsedState } = manager;
  const leftCollapsed = collapsedState['left-sidebar'] ?? false;
  const rightCollapsed = collapsedState['right-sidebar'] ?? false;
  const commentMarginCollapsed = collapsedState['comment-margin'] ?? false;
  const [headerCommentsControl, setHeaderCommentsControl] = useState<HeaderCommentsControl | null>(null);
  const commentsOpen = headerCommentsControl?.isOpen ?? !commentMarginCollapsed;
  const commentsTitle = headerCommentsControl?.title ?? 'Toggle comments';
  const handleToggleComments = headerCommentsControl?.onToggle ?? (() => manager.toggle('comment-margin'));

  return (
    <AuthProvider role={role} folderUuid={folderUuid} isAllFolders={isAllFolders}>
      <DisplayNameProvider>
        <DisplayNamePromptGate />
        <SidebarContext.Provider value={{ manager, headerStage }}>
          <HeaderActionsProvider onCommentsControlChange={setHeaderCommentsControl}>
            <NavigationContext.Provider value={{ metadata, folderDocs, folderNames, errors, onNavigate, justCreatedRef, openQuickSwitcher }}>
          <div ref={outerRef as RefObject<HTMLDivElement>} className="h-dvh flex flex-col bg-[var(--lens-page-bg)] overflow-hidden">
            <div id="app-outer" className="flex-1 flex min-h-0">
              {!isMobile && (
                <>
                  {/* Notion's sidebar, full height: the workspace row (the
                      app's name, and the button that closes the sidebar), then
                      search and the folders */}
                  <div
                    id="sidebar"
                    className="lens-sidebar overflow-hidden flex-shrink-0 flex flex-col"
                    style={{ width: leftCollapsed ? 0 : manager.getWidth('left-sidebar') }}
                  >
                    <div className="lens-workspace">
                      <img src="/favicon.svg" alt="" className="lens-workspace-icon" />
                      <span className="lens-workspace-name">Lens Relay Editor</span>
                      <button
                        onClick={() => manager.toggle('left-sidebar')}
                        title="Close sidebar"
                        className="lens-icon-button lens-sidebar-close"
                      >
                        <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="m11 17-5-5 5-5M18 17l-5-5 5-5" />
                        </svg>
                      </button>
                    </div>
                    <div className="flex-1 min-h-0">
                      <Sidebar />
                    </div>
                  </div>
                  <ResizeHandle
                    orientation="vertical"
                    reverse
                    onDragStart={() => manager.getWidth('left-sidebar')}
                    onDrag={(size) => manager.setWidth('left-sidebar', size)}
                    onDragEnd={() => manager.onDragEnd('left-sidebar')}
                    disabled={leftCollapsed}
                  />
                </>
              )}
              <div className="flex-1 min-w-0 flex flex-col">
                {/* Notion's top bar, over the page only: the breadcrumb, and
                    the page's controls */}
                <header ref={headerRef as RefObject<HTMLElement>} className="lens-topbar flex items-center justify-between gap-4 min-w-0 overflow-hidden">
                  <div className="flex items-center gap-1 min-w-0">
                    {!isMobile && leftCollapsed && <button
                      onClick={() => manager.toggle('left-sidebar')}
                      title="Open sidebar"
                      className="lens-icon-button"
                    >
                      {/* The right sidebar's panel icon, mirrored */}
                      <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="3" y="3" width="18" height="18" rx="2" />
                        <path d="M9 3v18" />
                      </svg>
                    </button>}
                    <div id="header-breadcrumb" className="flex min-w-0" />
                  </div>
                  <div className="flex items-center gap-1 flex-shrink-0">
                    <div id="header-controls" className="flex items-center gap-1" />
                    {/* Comments and the right sidebar belong to a document route,
                        or to a page that registers its own comments control
                        (HtmlEditor on a desktop; on a phone the bottom bar has
                        the comments button) */}
                    {((!isMobile && onDocRoute) || headerCommentsControl != null) && <button
                      onClick={handleToggleComments}
                      title={commentsTitle}
                      className="lens-icon-button"
                    >
                      <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                        {commentsOpen && <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" fill="currentColor" opacity="0.45" />}
                      </svg>
                    </button>}
                    {!isMobile && onDocRoute && <button
                      onClick={() => manager.toggle('right-sidebar')}
                      title="Toggle right sidebar"
                      className="lens-icon-button"
                    >
                      <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="3" y="3" width="18" height="18" rx="2" />
                        <path d="M15 3v18" />
                        {!rightCollapsed && <rect x="15" y="3" width="6" height="18" rx="2" fill="currentColor" opacity="0.45" />}
                      </svg>
                    </button>}
                    <div id="header-discussion-toggle" className="flex" />
                    {/* Notion's page menu (•••), last: on a document route
                        EditorArea places it here with the page's settings; the
                        start page and the workflow pages get it here. Decided by
                        route, not by whether EditorArea is mounted, so opening
                        or switching documents never flashes a second menu */}
                    <div id="header-menu" className="flex" />
                    {!onDocRoute && <WorkflowMenu />}
                  </div>
                </header>
                <div className="flex-1 min-h-0">
                  <Routes>
                    <Route path="/review" element={
                      canEdit
                        ? <ReviewPageWithActions folderIds={accessibleFolders.map(f => `${RELAY_ID}-${f.id}`)} folders={accessibleFolders.map(f => ({ id: `${RELAY_ID}-${f.id}`, name: f.name }))} relayId={RELAY_ID} />
                        : <DefaultLanding />
                    } />
                    <Route path="/recent" element={
                      <RecentChangesPage folderIds={accessibleFolders.map(f => `${RELAY_ID}-${f.id}`)} folders={accessibleFolders.map(f => ({ id: `${RELAY_ID}-${f.id}`, name: f.name }))} />
                    } />
                    <Route path="/add-source" element={
                      canEdit && (isAllFolders || folderUuid === EDU_FOLDER_ID)
                        ? <AddArticlePage shareToken={shareToken} />
                        : <DefaultLanding />
                    } />
                    <Route path="/concept-map" element={
                      isAllFolders || folderUuid === EDU_FOLDER_ID
                        ? <Suspense fallback={<p className="px-6 py-6 text-sm text-gray-500">Loading…</p>}><ConceptMapPage /></Suspense>
                        : <DefaultLanding />
                    } />
                    {/* The page's old address, kept for links and bookmarks */}
                    <Route path="/add-article" element={<AddSourceRedirect />} />
                    <Route path="/edu/:docUuid" element={<EduEditorView />} />
                    <Route path="/section-editor/:docUuid" element={<MultiDocSectionEditorView />} />
                    <Route path="/promote" element={<PromotionRoute />} />
                    {/* Also catches bare vault paths (/Lens/Some Doc.md); a top-level
                        folder named like a route above can't be opened that way */}
                    <Route path="/:docUuid/*" element={<DocumentView />} />
                    <Route path="/" element={<DefaultLanding />} />
                  </Routes>
                </div>
              </div>
            </div>
            {isMobile && <MobileNavBar onOpenQuickSwitcher={() => setQuickSwitcherOpen(true)} />}
          </div>
          {isMobile && (
            <MobileDrawer
              open={activeDrawer === 'left'}
              onClose={closeDrawer}
              side="left"
              label="Files"
            >
              <div className="h-full">
                <Sidebar />
              </div>
            </MobileDrawer>
          )}
          <QuickSwitcher
            open={quickSwitcherOpen}
            onOpenChange={setQuickSwitcherOpen}
            recentFiles={recentFiles}
            currentFolder={currentFolder}
            onSelect={handleQuickSwitcherSelect}
          />
            </NavigationContext.Provider>
          </HeaderActionsProvider>
        </SidebarContext.Provider>
      </DisplayNameProvider>
    </AuthProvider>
  );
}
