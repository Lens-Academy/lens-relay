import { useEffect, useLayoutEffect, useRef, useState, useMemo, useCallback } from 'react';
import { EditorView } from 'codemirror';
import {
  keymap,
  highlightSpecialChars,
  drawSelection,
  dropCursor,
  rectangularSelection,
  crosshairCursor,
  tooltips,
} from '@codemirror/view';
import { EditorState, Prec } from '@codemirror/state';
import { defaultKeymap } from '@codemirror/commands';
import { indentOnInput, indentUnit, syntaxHighlighting, bracketMatching } from '@codemirror/language';
import { editorTheme, markdownHighlightStyle } from './editorTheme';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import { completionKeymap } from '@codemirror/autocomplete';
import { lintKeymap, forceLinting } from '@codemirror/lint';
import { harperLinter, updateHarperFolder } from './extensions/harper';
import { commonmarkLanguage, markdown } from '@codemirror/lang-markdown';
import { lensMarkdownExtensions } from './extensions/wikilinkTable';
import { tightMarkdownKeymap } from './extensions/tightListEnter';
import { segmentIdKeymap } from './extensions/segmentIds';
import { checklistKeymap } from './extensions/checklistToggle';
import { stableTextSample } from './extensions/stableTextSample';
import { frontmatterKeymap } from './extensions/frontmatter';
import { markdownFormattingKeymap } from './extensions/markdownFormatting';
import { indentMore, indentLess } from '@codemirror/commands';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import * as Y from 'yjs';
import { useYDoc, useYjsProvider } from '../../lib/ydoc-provider'
import { livePreview, updateWikilinkContext, wikilinkMetadataChanged, sourceReadOnlyCompartment, updateImageEmbedContext } from './extensions/livePreview';
import { codeBlockCopyButton } from './extensions/codeBlockCopyButton';
import { videoCutButtons, videoCutCallback } from './extensions/videoCutButtons';
import { sharedFolds } from './extensions/sharedFolds';
import { remoteReplaceCaret } from './extensions/remoteReplaceCaret';
import { readAloud } from './extensions/readAloud';
import { VideoCutDock } from './VideoCutDock';
import { countSelections, formatSelectionCount, type SelectionCount } from '../../lib/selection-count';
import { keepTableCommentRange, markdownTableCompartment, markdownTableExtension, tableCommentRange } from './extensions/markdownTable';
import { emphasisPersistPlugin } from './extensions/emphasisPersist';
import { headingFlashPlugin } from './extensions/headingFlash';
import type { WikilinkContext } from './extensions/livePreview';
import { lensTagSpans } from './extensions/lensTagBlocks';
import { wikilinkAutocomplete } from './extensions/wikilinkAutocomplete';
import { remoteCarets } from './extensions/remoteCarets';
import { criticMarkupExtension, commentClickCallback, toggleSuggestionMode } from './extensions/criticmarkup';
import { authorshipExtension } from './extensions/authorship';
import {
  pasteClassification,
  pasteClassifyCallback,
  type PendingPaste,
} from './extensions/paste-classification';
import {
  classifyPendingPaste,
  humanActor,
  pasteOriginOptions,
  resolvePendingClassification,
  type PasteOrigin,
} from '../../lib/provenance';
import { useDisplayName } from '../../contexts/DisplayNameContext';
import { ContextMenu } from './ContextMenu';
import { getContextMenuItems } from './extensions/criticmarkup-context-menu';
import type { ContextMenuItem } from './extensions/criticmarkup-context-menu';
import { sourceLinkMenuItem, type SourceLinkMenuTarget } from '../SourceLinksBar/sourceLinkMenu';
import { pageUndoManager } from '../SourceLinksBar/localSwap';
import { resolvePageName } from '../../lib/document-resolver';
import { openDocInNewTab, urlForDoc } from '../../lib/url-utils';
import { newDocPathForLink, type NewLinkTarget } from '../../lib/wikilink-create';
import type { FolderMetadata } from '../../hooks/useFolderMetadata';
import { RELAY_ID } from '../../App';
import { imagePasteExtension } from './extensions/imagePaste';
import { pasteLink } from './extensions/pasteLink';
import { keepAuthorship } from './extensions/keepAuthorship';
import { updateNoteEmbedContext } from './extensions/noteEmbed';
import { closeLive } from '../../lib/embed-docs';

// List indentation keymap - Tab/Shift+Tab to indent/de-indent
const listIndentKeymap = keymap.of([
  { key: 'Tab', run: indentMore },
  { key: 'Shift-Tab', run: indentLess },
]);

interface EditorProps {
  readOnly?: boolean;
  canAcceptReject?: boolean;
  onEditorReady?: (view: EditorView) => void;
  onDocChange?: () => void;
  onSynced?: () => void;
  onNavigate?: (docId: string) => void;
  onRequestAddComment?: () => void;
  /** Fires when a comment badge is clicked, with the absolute Y.Text offset. */
  onCommentClick?: (absFrom: number, opts?: { fromText?: boolean }) => void;
  metadata?: FolderMetadata;
  currentFilePath?: string;
  getFolderDoc?: () => Y.Doc | null;
  /** Shared folder names, for where an unresolved wikilink creates its file */
  folderNames?: string[];
  /** Creates the file an unresolved wikilink names; returns its UUID. Without
   *  it (or read-only) following such a link does nothing. */
  createLinkedDoc?: (target: Extract<NewLinkTarget, { path: string }>) => Promise<string>;
  initialSuggestionMode?: boolean;
  /** The page's sources, for "Import and link this source" on a right-click.
   *  Only the main editor passes it. */
  sourceLinkTargetRef?: React.RefObject<SourceLinkMenuTarget | null>;
}

/**
 * Loading overlay shown while document syncs.
 * Renders on top of the editor so yCollab can bind from the start.
 */
function LoadingOverlay() {
  return (
    <div className="absolute inset-0 bg-white flex items-center justify-center z-10">
      <div className="flex flex-col items-center gap-3 text-gray-500">
        <svg
          className="w-8 h-8 animate-spin"
          fill="none"
          viewBox="0 0 24 24"
        >
          <circle
            className="opacity-25"
            cx="12"
            cy="12"
            r="10"
            stroke="currentColor"
            strokeWidth="4"
          />
          <path
            className="opacity-75"
            fill="currentColor"
            d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
          />
        </svg>
        <span className="text-sm">Loading document...</span>
      </div>
    </div>
  );
}

/**
 * Editor component with loading overlay.
 * Editor always renders so yCollab can sync initial content.
 * Loading overlay hides once synced.
 */
export function Editor({ readOnly, canAcceptReject, onEditorReady, onDocChange, onSynced, onNavigate, onRequestAddComment, onCommentClick, metadata, currentFilePath, getFolderDoc, folderNames, createLinkedDoc, initialSuggestionMode = false, sourceLinkTargetRef }: EditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const [initialSuggestionModeOnMount] = useState(initialSuggestionMode);
  const ydoc = useYDoc();
  const provider = useYjsProvider();
  const { displayName } = useDisplayName();
  const displayNameRef = useRef(displayName);
  useEffect(() => { displayNameRef.current = displayName; }, [displayName]);
  // Leaving the document ends a live embed it holds
  useEffect(() => () => closeLive(), []);
  const [synced, setSynced] = useState(false);
  // Words and characters selected, shown at the bottom right; null with no selection
  const [selectionCount, setSelectionCount] = useState<SelectionCount | null>(null);
  // The video segment whose cut is being tuned (its show:: Tune button)
  // `anchor` is the segment's heading start, mapped through every change so
  // the picker keeps writing to its own segment while text moves around it
  const [cutTarget, setCutTarget] = useState<{
    view: EditorView;
    /** The show:: cut to tune first; none: the picker chooses. */
    cut?: number;
    anchor: number;
    version: number;
    /** Changes with each Tune click, so the picker starts afresh. */
    opened: number;
  } | null>(null);
  const cutOpenRef = useRef(false);
  useEffect(() => {
    cutOpenRef.current = cutTarget !== null;
  }, [cutTarget]);
  const [contextMenu, setContextMenu] = useState<{
    items: ContextMenuItem[];
    position: { x: number; y: number };
  } | null>(null);

  // Paste provenance popover: which pending paste (if any) awaits
  // classification, and where to show the prompt.
  const [pastePrompt, setPastePrompt] = useState<{
    pasteId: number;
    partial: boolean;
    x: number;
    y: number;
  } | null>(null);
  const pastePromptTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // The popover's width depends on the display name, so keep it on screen by
  // measuring it rather than assuming a width when positioning
  const pastePopoverRef = useRef<HTMLDivElement>(null);

  // However the prompt closes (an answer, the dismiss button, the timer), the
  // writer carries on where they were. The popover's buttons never take the
  // focus on a click (onMouseDown below); if one got it anyway (Tab, a touch
  // screen), it goes back to the editor, whose selection CodeMirror kept.
  // Focus that is elsewhere (a comment box, the search) is left alone.
  const closePastePrompt = (pasteId: number) => {
    resolvePendingClassification(pasteId);
    if (pastePromptTimer.current) clearTimeout(pastePromptTimer.current);
    pastePromptTimer.current = null;
    if (pastePopoverRef.current?.contains(document.activeElement)) viewRef.current?.focus();
    setPastePrompt((current) => (current?.pasteId === pasteId ? null : current));
  };

  const classifyPaste = (pasteId: number, origin: PasteOrigin) => {
    // Same identity source as the lazy registration in AwarenessInitializer,
    // so a human answer and ordinary typing land under the same actor key.
    classifyPendingPaste(ydoc, pasteId, origin, displayName);
    closePastePrompt(pasteId);
  };

  const handlePendingPaste = (paste: PendingPaste, view: EditorView) => {
    // Replace any previous unanswered prompt (its ID stays unmapped/unknown).
    setPastePrompt((current) => {
      if (current) resolvePendingClassification(current.pasteId);
      return null;
    });
    // Anchor at the paste's start if it is on screen, else at its end (where
    // the paste scrolled to), else at the editor's visible bottom: a long paste
    // leaves its start offscreen, often where CodeMirror has no coordinates at
    // all, and the prompt must still show. Read after the paste's scroll.
    view.requestMeasure({
      read: () => {
        const box = view.scrollDOM.getBoundingClientRect();
        const len = view.state.doc.length;
        const onScreen = (pos: number) => {
          const at = view.coordsAtPos(Math.min(pos, len));
          return at && at.top >= box.top && at.bottom <= box.bottom ? at : null;
        };
        const at = onScreen(paste.from) ?? onScreen(paste.from + paste.length);
        if (at) return { left: at.left, bottom: at.bottom };
        return { left: box.left + 24, bottom: Math.min(box.bottom, window.innerHeight) - 48 };
      },
      write: (coords) => {
        // Clamp to the viewport: the popover is position:fixed, so an offscreen
        // anchor (paste at the bottom edge) would make it unreachable. The right
        // edge is clamped once the popover's width is known (useLayoutEffect below).
        const x = Math.max(8, coords.left);
        const y = Math.max(8, Math.min(coords.bottom + 6, window.innerHeight - 48));
        setPastePrompt({ pasteId: paste.pasteId, partial: paste.partial, x, y });
        if (pastePromptTimer.current) clearTimeout(pastePromptTimer.current);
        pastePromptTimer.current = setTimeout(() => closePastePrompt(paste.pasteId), 8000);
      },
    });
  };
  const handlePendingPasteRef = useRef(handlePendingPaste);
  handlePendingPasteRef.current = handlePendingPaste;

  // Store metadata in ref for autocomplete getter (avoids stale closures)
  const metadataRef = useRef<FolderMetadata | null>(null);
  metadataRef.current = metadata ?? null;

  // Store currentFilePath in ref for autocomplete getter (avoids stale closures)
  const currentFilePathRef = useRef<string | null>(null);
  currentFilePathRef.current = currentFilePath ?? null;

  // Stable getter functions for autocomplete extension
  const getMetadata = useCallback(() => metadataRef.current, []);
  const getCurrentFilePath = useCallback(() => currentFilePathRef.current, []);

  // Stable onClose callback to prevent effect re-runs
  const handleCloseContextMenu = useCallback(() => {
    setContextMenu(null);
  }, []);

  // Store onRequestAddComment in ref to avoid re-creating callback
  const onRequestAddCommentRef = useRef(onRequestAddComment);
  onRequestAddCommentRef.current = onRequestAddComment;

  const onCommentClickRef = useRef(onCommentClick);
  onCommentClickRef.current = onCommentClick;

  // Context menu handler - uses click position, not cursor position
  const handleContextMenu = useCallback(
    (e: React.MouseEvent) => {
      // Touch devices: long-press must show the NATIVE selection menu
      // (copy/paste/cut) — comments are reachable via the mobile bottom bar.
      if (window.matchMedia('(pointer: coarse)').matches) return;

      const view = viewRef.current;
      if (!view) return;

      // Convert click coordinates to editor document position
      const clickPos = view.posAtCoords({ x: e.clientX, y: e.clientY });
      if (clickPos === null) return;

      // Get CriticMarkup items at click position (accept/reject)
      const markupItems = getContextMenuItems(view, clickPos, e.target);

      // A table cell is drawn as a widget, where clickPos is the table's edge
      const inCell = e.target instanceof Element && e.target.closest('.cm-md-table [data-cell-from]');
      const cellRange = inCell ? tableCommentRange(view, e.target) : null;
      // Always add "Add Comment" item
      const addCommentItem: ContextMenuItem = {
        label: 'Add Comment',
        shortcut: 'Ctrl+Shift+M',
        action: () => {
          // In a table cell, the comment goes in that cell (markdownTable.ts)
          if (cellRange) {
            keepTableCommentRange(view, cellRange);
            onRequestAddCommentRef.current?.();
            return;
          }
          // Right-clicked in a selection: the comment is on that text
          const sel = view.state.selection.main;
          if (sel.empty || clickPos < sel.from || clickPos > sel.to) {
            view.dispatch({ selection: { anchor: clickPos } });
          }
          view.focus();
          onRequestAddCommentRef.current?.();
        },
      };

      const sourceItem = sourceLinkMenuItem(view, clickPos, sourceLinkTargetRef?.current ?? null);
      const items = [...markupItems, ...(sourceItem ? [sourceItem] : []), addCommentItem];

      e.preventDefault();
      setContextMenu({
        items,
        position: { x: e.clientX, y: e.clientY },
      });
    },
    [sourceLinkTargetRef]
  );

  // Store wikilink context in ref to avoid re-creating editor when metadata changes
  // The livePreview extension uses a module-scoped variable that we update separately
  const wikilinkContextRef = useRef<WikilinkContext | undefined>(undefined);
  const folderNamesRef = useRef(folderNames);
  folderNamesRef.current = folderNames;

  // Update the ref when dependencies change (doesn't cause re-render)
  wikilinkContextRef.current = useMemo((): WikilinkContext | undefined => {
    if (!metadata || !onNavigate) return undefined;

    // An unresolved link creates its file (Obsidian's behaviour), for editors.
    // Null when it creates nothing; a bad link name is said at once.
    const newFileFor = (pageName: string, create: boolean) => {
      const names = folderNamesRef.current;
      if (!create || readOnly || !createLinkedDoc || !names || !currentFilePath) return null;
      const target = newDocPathForLink(pageName, currentFilePath, names);
      if (target && 'error' in target) {
        window.alert(target.error);
        return null;
      }
      return target;
    };
    const createFile = async (target: Extract<NewLinkTarget, { path: string }>): Promise<string | null> => {
      try {
        return await createLinkedDoc!(target);
      } catch (err) {
        console.error('Could not create the linked file:', err);
        window.alert(`Could not create ${target.path}. Try again.`);
        return null;
      }
    };

    return {
      onClick: (pageName: string, create = true) => {
        const resolved = resolvePageName(pageName, metadata, currentFilePath);
        if (resolved) {
          onNavigate(`${RELAY_ID}-${resolved.docId}`);
          return;
        }
        const target = newFileFor(pageName, create);
        if (!target) return;
        void createFile(target).then((id) => {
          if (id) onNavigate(`${RELAY_ID}-${id}`);
        });
      },
      onOpenNewTab: (pageName: string, create = true) => {
        const resolved = resolvePageName(pageName, metadata, currentFilePath);
        if (resolved) {
          openDocInNewTab(RELAY_ID, resolved.docId, metadata);
          return;
        }
        const target = newFileFor(pageName, create);
        if (!target) return;
        // Open the tab now, while the click still counts as a user gesture:
        // a window.open after the create's awaits is blocked as a popup
        const tab = window.open('', '_blank');
        void createFile(target).then((id) => {
          // Popups blocked: open it here rather than not at all
          if (!tab) {
            if (id) onNavigate(`${RELAY_ID}-${id}`);
            return;
          }
          if (id) tab.location.href = `${window.location.origin}${urlForDoc(`${RELAY_ID}-${id}`, metadata)}`;
          else tab.close();
        });
      },
      isResolved: (pageName: string) => {
        return resolvePageName(pageName, metadata, currentFilePath) !== null;
      },
    };
  }, [metadata, onNavigate, currentFilePath, readOnly, createLinkedDoc]);

  // Update the module-scoped wikilink context when it changes
  // This is separate from the editor creation effect to avoid recreating the editor
  useEffect(() => {
    updateWikilinkContext(wikilinkContextRef.current);
    updateImageEmbedContext(metadata ? { metadata, relayId: RELAY_ID, currentFilePath } : undefined);
    updateNoteEmbedContext(metadata ? {
      resolve: (target) => {
        const resolved = resolvePageName(target, metadata, currentFilePath);
        return resolved ? { fullDocId: `${RELAY_ID}-${resolved.docId}`, path: resolved.path } : null;
      },
      onOpen: (target) => wikilinkContextRef.current?.onClick(target),
      readOnly: !!readOnly,
      canAcceptReject: !!canAcceptReject,
      getActor: () => humanActor(displayNameRef.current ?? ''),
    } : undefined);
    viewRef.current?.dispatch({
      effects: wikilinkMetadataChanged.of(undefined),
    });
  }, [metadata, onNavigate, currentFilePath, readOnly, canAcceptReject, createLinkedDoc]);

  // Update Harper folder gate when the active file changes
  useEffect(() => {
    updateHarperFolder(currentFilePath);
  }, [currentFilePath]);

  // Track sync state for loading overlay
  useEffect(() => {
    // Force linting once we have content (Y.js sync may arrive after synced event)
    const scheduleLinting = () => {
      const view = viewRef.current;
      if (!view) return;
      const tryLint = () => {
        if (view.state.doc.length > 0) {
          forceLinting(view);
        } else {
          // Content not yet applied — retry shortly
          setTimeout(tryLint, 200);
        }
      };
      setTimeout(tryLint, 100);
    };

    if ((provider as any).synced) {
      setSynced(true);
      onSynced?.();
      scheduleLinting();
      return;
    }

    const handleSynced = () => {
      setSynced(true);
      onSynced?.();
      scheduleLinting();
    };
    provider.on('synced', handleSynced);

    return () => {
      provider.off('synced', handleSynced);
    };
  }, [provider]); // onSynced is stable (useCallback), no dep needed

  // Create editor - must happen before sync so yCollab binds initial content
  useEffect(() => {
    if (!containerRef.current || viewRef.current) return;

    // Get Y.Text for the editor content
    // Field name 'contents' matches Obsidian Relay document format
    const ytext = ydoc.getText('contents');

    // Create UndoManager scoped to local edits only.
    // trackedOrigins starts empty; yCollab adds its sync origin so only local
    // edits are tracked. This prevents the initial server sync from being
    // recorded as an undoable operation (server sync uses origin `null`).
    // Note: Cross-user undo is a known limitation matching Obsidian+Relay behavior
    const undoManager = new Y.UndoManager(ytext, {
      captureTimeout: 500,
      trackedOrigins: new Set([]),
    });

    // Create EditorState with extensions
    // Custom setup based on basicSetup but without line numbers and active line highlighting
    const state = EditorState.create({
      extensions: [
        // Read-only mode for view-only users
        ...(readOnly ? [EditorView.editable.of(false), EditorState.readOnly.of(true)] : []),
        // Core editing — tab indentation matches Obsidian default
        indentUnit.of("\t"),
        EditorState.tabSize.of(4),
        highlightSpecialChars(),
        drawSelection(),
        dropCursor(),
        EditorState.allowMultipleSelections.of(true),
        indentOnInput(),
        syntaxHighlighting(markdownHighlightStyle, { fallback: true }),
        bracketMatching(),
        closeBrackets(),
        rectangularSelection(),
        crosshairCursor(),
        highlightSelectionMatches(),
        // Keymaps
        keymap.of([
          ...closeBracketsKeymap,
          ...defaultKeymap.filter(
            (b) =>
              b.key !== 'Alt-ArrowLeft' &&
              b.key !== 'Alt-ArrowRight' &&
              b.key !== 'Shift-Alt-ArrowLeft' &&
              b.key !== 'Shift-Alt-ArrowRight',
          ),
          ...searchKeymap,
          ...yUndoManagerKeymap,
          ...completionKeymap,
          ...lintKeymap,
        ]),
        markdown({
          base: commonmarkLanguage,
          extensions: lensMarkdownExtensions,
          addKeymap: false,
          // pasteLink below does this, with wikilinks for docs
          pasteURLAsLink: false,
        }),
        livePreview(wikilinkContextRef.current),
        lensTagSpans(),
        codeBlockCopyButton(),
        videoCutButtons(),
        readAloud(),
        videoCutCallback.of((line, view, cut) =>
          setCutTarget({ view, cut, anchor: line.sectionFrom, version: 0, opened: Date.now() })),
        // Count the selected words and characters for the label at the bottom right
        EditorView.updateListener.of((u) => {
          if (!u.selectionSet && !u.docChanged) return;
          const ranges = u.state.selection.ranges.filter((r) => !r.empty);
          const next = ranges.length
            ? countSelections(ranges.map((r) => u.state.sliceDoc(r.from, r.to)))
            : null;
          setSelectionCount((prev) =>
            prev?.words === next?.words && prev?.characters === next?.characters ? prev : next);
        }),
        // Only while the cut picker is open: follow its segment and re-render
        // so its times stay current
        EditorView.updateListener.of((u) => {
          if (!u.docChanged || !cutOpenRef.current) return;
          setCutTarget((t) => t && { ...t, anchor: u.changes.mapPos(t.anchor, 1), version: t.version + 1 });
        }),
        markdownTableCompartment.of(markdownTableExtension()),
        sourceReadOnlyCompartment.of([]),
        emphasisPersistPlugin,
        headingFlashPlugin,
        Prec.high(keymap.of(frontmatterKeymap)),
        ...(readOnly ? [] : [Prec.high(keymap.of(segmentIdKeymap(getCurrentFilePath)))]),
        Prec.high(keymap.of(tightMarkdownKeymap)),
        Prec.high(keymap.of(checklistKeymap)),
        Prec.high(keymap.of(markdownFormattingKeymap)),
        listIndentKeymap,
        // Awareness stays out of yCollab: collaborator carets come from
        // remoteCarets, which hides the name labels until hover/movement.
        // Moved, duplicated and re-pasted text keeps its authors; must come
        // before yCollab, whose writes it splits by author
        keepAuthorship(ydoc, ytext),
        yCollab(ytext, null, { undoManager }),
        pageUndoManager.of(undoManager),
        // Another person's replacement leaves the caret after it, not before
        remoteReplaceCaret(ytext),
        remoteCarets({ ytext, awareness: provider.awareness }),
        // Must come after yCollab: reads the Y.Text during plugin update()
        authorshipExtension(ytext),
        // Headings and indented blocks fold, for everyone on the page. After
        // yCollab too: matches fold anchors against the Y.Text in update()
        sharedFolds(ydoc, ytext, { canWrite: !readOnly }),
        // Large pastes get a temporary clientID + "who wrote this?" popover
        ...(readOnly
          ? []
          : [
              pasteClassification(ydoc),
              pasteClassifyCallback.of((paste, view) =>
                handlePendingPasteRef.current(paste, view)
              ),
            ]),
        wikilinkAutocomplete(getMetadata, getCurrentFilePath),
        criticMarkupExtension({ canAcceptReject }),
        commentClickCallback.of((absFrom, opts) => onCommentClickRef.current?.(absFrom, opts)),
        harperLinter,
        ...(!readOnly && getFolderDoc
          ? [imagePasteExtension({ getFolderDoc, getCurrentFilePath })]
          : []),
        // A URL pasted over selected text links it; after image paste, so an
        // image on the clipboard wins
        ...(readOnly ? [] : [pasteLink({ getMetadata, getCurrentFilePath })]),
        Prec.highest(keymap.of([{
          key: 'Mod-Shift-m',
          run: () => {
            onRequestAddCommentRef.current?.();
            return true;
          },
        }])),
        EditorView.lineWrapping,
        stableTextSample, // keeps the page from jumping while scrolling (stableTextSample.ts)
        // Keep CM tooltips (wikilink autocomplete) clear of the mobile edit
        // toolbar and on-screen keyboard, which the layout viewport may not
        // account for.
        tooltips({
          tooltipSpace: () => {
            const vv = window.visualViewport;
            const bottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
            const coarse = window.matchMedia('(pointer: coarse)').matches;
            return { top: 0, left: 0, right: window.innerWidth, bottom: bottom - (coarse ? 52 : 0) };
          },
        }),
        editorTheme,
        // Notify parent of document changes (for ToC + comment margin updates)
        ...(onDocChange ? [EditorView.updateListener.of((update) => {
          if (update.docChanged) { onDocChange(); return; }
        })] : []),
        // The sources bar holds back a URL while it is being typed, and keeps
        // out of the caret's way
        EditorView.updateListener.of((update) => {
          if (update.selectionSet || update.docChanged || update.focusChanged) {
            sourceLinkTargetRef?.current?.editorChanged?.(update.view);
          }
        }),
        // and the editor keeps the caret from scrolling up under it
        EditorView.scrollMargins.of(() => ({ top: sourceLinkTargetRef?.current?.scrollMargin?.() ?? 0 })),
      ],
    });

    // Create EditorView
    const view = new EditorView({
      state,
      parent: containerRef.current,
    });

    if (initialSuggestionModeOnMount) {
      view.dispatch({ effects: toggleSuggestionMode.of(true) });
    }

    viewRef.current = view;
    // Dev-only handle for debugging from the browser console / Playwright
    // (e.g. `__lensEditorView.posAtCoords(...)`).
    if (import.meta.env.DEV) {
      (window as unknown as { __lensEditorView?: EditorView }).__lensEditorView = view;
    }

    // Notify parent that editor is ready
    if (onEditorReady) {
      onEditorReady(view);
    }

    // Cleanup on unmount
    return () => {
      // The cut picker holds this view: close it with the view
      setCutTarget(null);
      setSelectionCount(null);
      view.destroy();
      viewRef.current = null;
    };
  // Note: wikilinkContext is NOT a dependency - we update it via updateWikilinkContext()
  // to avoid recreating the editor (which would lose Y.Text sync state)
  }, [ydoc, provider, onEditorReady, onDocChange, readOnly, canAcceptReject, initialSuggestionModeOnMount]);

  const pasteOptions = pasteOriginOptions(displayName);

  useLayoutEffect(() => {
    const el = pastePopoverRef.current;
    if (!el || !pastePrompt) return;
    const maxLeft = window.innerWidth - el.offsetWidth - 8;
    if (pastePrompt.x > maxLeft) el.style.left = `${Math.max(8, maxLeft)}px`;
  }, [pastePrompt]);

  return (
    <div className="relative h-full w-full flex flex-col">
      {!synced && <LoadingOverlay />}
      <div
        ref={containerRef}
        className="flex-1 min-h-0 w-full"
        onContextMenu={handleContextMenu}
      />
      {selectionCount && (
        <div
          className="pointer-events-none absolute bottom-2 right-4 z-20 rounded-md border border-gray-200 bg-white/95 px-2 py-0.5 text-xs text-gray-600 shadow-sm tabular-nums"
          data-testid="selection-count"
          // The floating accept/reject buttons stay clear of it (criticmarkup.ts)
          data-floats-over-editor=""
          aria-live="polite"
        >
          {formatSelectionCount(selectionCount)}
        </div>
      )}
      {cutTarget && metadata && currentFilePath && (
        <VideoCutDock
          view={cutTarget.view}
          cut={cutTarget.cut}
          anchor={cutTarget.anchor}
          docVersion={cutTarget.version}
          opened={cutTarget.opened}
          metadata={metadata}
          currentFilePath={currentFilePath}
          readOnly={!!readOnly}
          onClose={() => {
            cutTarget.view.focus();
            setCutTarget(null);
          }}
        />
      )}
      {contextMenu && (
        <ContextMenu
          items={contextMenu.items}
          position={contextMenu.position}
          onClose={handleCloseContextMenu}
        />
      )}
      {pastePrompt && (
        <div
          ref={pastePopoverRef}
          className="fixed z-50 flex max-w-[calc(100vw-16px)] items-center gap-2 whitespace-nowrap rounded-md border border-gray-200 bg-white px-3 py-1.5 shadow-lg text-sm"
          style={{ left: pastePrompt.x, top: pastePrompt.y }}
          data-testid="paste-classification-popover"
          // Keep the editor's focus and cursor while a button is clicked
          onMouseDown={(event) => event.preventDefault()}
        >
          <span className="min-w-0 truncate text-gray-600">
            {pastePrompt.partial ? 'Unmarked parts of the paste — who wrote them?' : 'Pasted text — who wrote it?'}
          </span>
          {/* Long display names are truncated; "'s AI" always stays visible */}
          {pasteOptions.map((option) => (
            <button
              key={option.origin}
              type="button"
              title={option.label}
              aria-label={option.label}
              className={option.kind === 'human'
                ? 'flex max-w-[min(10rem,22vw)] shrink-0 rounded bg-blue-50 px-2 py-0.5 text-blue-700 hover:bg-blue-100'
                : 'flex shrink-0 rounded bg-orange-50 px-2 py-0.5 text-orange-700 hover:bg-orange-100'}
              onClick={() => classifyPaste(pastePrompt.pasteId, option.origin)}
            >
              {option.name ? (
                <>
                  <span className="max-w-[min(10rem,22vw)] truncate">{option.name}</span>
                  <span>'s AI</span>
                </>
              ) : (
                <span className="truncate">{option.label}</span>
              )}
            </button>
          ))}
          <button
            type="button"
            className="px-1 text-gray-400 hover:text-gray-600"
            aria-label="Dismiss (leave as unknown)"
            onClick={() => closePastePrompt(pastePrompt.pasteId)}
          >
            ✕
          </button>
        </div>
      )}
    </div>
  );
}
