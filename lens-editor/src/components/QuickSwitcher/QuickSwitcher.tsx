import { useState, useEffect, useRef, useMemo, useCallback, useDeferredValue } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useNavigation } from '../../contexts/NavigationContext';
import { fuzzySearch, prepareFuzzyTarget, type FuzzyTarget } from '../../lib/fuzzy-match';
import { pathToDisplayString } from '../../lib/path-display';
import { RELAY_ID } from '../../App';
import { openDocInNewTab } from '../../lib/url-utils';

interface QuickSwitcherProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  recentFiles: string[];
  /** Shared folder of the open document, if any; its search results come first. */
  currentFolder: string | null;
  onSelect: (docId: string) => void;
}

interface FileEntry {
  path: string;
  name: string;
  displayPath: string;
  id: string;
  /** In the shared folder's `_trash/`, so marked as such in the row. */
  trashed: boolean;
  /** Pre-processed search target, built once per metadata change. */
  target: FuzzyTarget;
}

interface DisplayItem {
  entry: FileEntry;
  ranges: [number, number][];
}

/** One shared folder's search results, best match first. */
interface ResultGroup {
  folder: string;
  items: DisplayItem[];
  /** Index of the group's first row in the whole list. */
  start: number;
}

/**
 * Cap on rendered search results per shared folder, so a folder with many
 * matches can't crowd out another's. The best matches are unaffected; this only
 * trims the long tail so large folders don't produce thousands of rows per
 * keystroke.
 */
const MAX_RESULTS_PER_FOLDER = 50;

/**
 * The open document's folder comes first only if its best match scores at least
 * this share of the best match anywhere. Any file whose letters appear in order
 * counts as a match, so without this "moc luc" typed on a Lens Edu page puts
 * `modules/aif-us-china-policy` above `Lens/00-MOC/MOC; Luc`. On our real file
 * names, scattered letters mostly score below 0.8 of a proper match, and proper
 * matches above it.
 */
const OPEN_FOLDER_MIN_SHARE = 0.8;

/**
 * Render a file name with fuzzy match highlights.
 * Ranges are [start, end) pairs from fuzzyMatch.
 */
function HighlightedName({ name, ranges }: { name: string; ranges: [number, number][] }) {
  if (ranges.length === 0) {
    return <>{name}</>;
  }

  const parts: React.ReactNode[] = [];
  let cursor = 0;

  for (const [start, end] of ranges) {
    if (cursor < start) {
      parts.push(name.slice(cursor, start));
    }
    parts.push(
      <mark key={start} className="bg-yellow-200 text-inherit rounded-sm">
        {name.slice(start, end)}
      </mark>
    );
    cursor = end;
  }

  if (cursor < name.length) {
    parts.push(name.slice(cursor));
  }

  return <>{parts}</>;
}

/**
 * Extract file name without extension from a metadata path.
 * e.g., "/Lens/Introduction.md" -> "Introduction"
 */
function extractFileName(path: string): string {
  const segments = path.split('/');
  const last = segments[segments.length - 1];
  // Strip .md extension
  return last.replace(/\.md$/, '');
}

/**
 * Whether a metadata path is inside its shared folder's trash,
 * e.g. "/Lens/_trash/Notes/Old.md".
 */
function isTrashed(path: string): boolean {
  return path.split('/')[2] === '_trash';
}

/**
 * Index of the lowest row in view in a folder's scroll area. A row cut off at
 * the bottom counts if at least half of it shows: it reads as visible, and
 * selecting it moves the list by less than half a row.
 */
function lowestRowInView(group: HTMLElement): number {
  const rows = [...group.querySelectorAll('[role="option"]')];
  const { bottom } = group.getBoundingClientRect();
  for (let i = rows.length - 1; i > 0; i--) {
    const rect = rows[i].getBoundingClientRect();
    if ((rect.top + rect.bottom) / 2 <= bottom) return i;
  }
  return 0;
}

export function QuickSwitcher({ open, onOpenChange, recentFiles, currentFolder, onSelect }: QuickSwitcherProps) {
  const { metadata, folderNames } = useNavigation();
  const [query, setQuery] = useState('');
  // Search runs against a deferred copy of the query so each keystroke paints
  // immediately; React fills in the (more expensive) results afterwards and
  // abandons stale work if another key arrives first.
  const deferredQuery = useDeferredValue(query);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Build a flat list of non-folder file entries from metadata
  const fileEntries = useMemo(() => {
    const entries: FileEntry[] = [];
    for (const [path, meta] of Object.entries(metadata)) {
      if (meta.type === 'folder') continue;
      const name = extractFileName(path);
      const displayPath = pathToDisplayString(path);
      entries.push({
        path,
        name,
        displayPath,
        id: meta.id,
        trashed: isTrashed(path),
        target: prepareFuzzyTarget(displayPath),
      });
    }
    return entries;
  }, [metadata]);

  // Build a lookup from doc ID to FileEntry
  const idToEntry = useMemo(() => {
    const map = new Map<string, FileEntry>();
    for (const entry of fileEntries) {
      map.set(entry.id, entry);
    }
    return map;
  }, [fileEntries]);

  // File entries by shared folder, each searched on its own
  const entriesByFolder = useMemo(() => {
    const byFolder = new Map<string, FileEntry[]>();
    for (const entry of fileEntries) {
      const folder = entry.path.split('/')[1];
      const entries = byFolder.get(folder);
      if (entries) entries.push(entry);
      else byFolder.set(folder, [entry]);
    }
    return byFolder;
  }, [fileEntries]);

  // Compute results based on the deferred query, grouped by shared folder: the
  // open document's folder first (unless it only has weak matches), then the
  // others by their best match
  const results = useMemo((): ResultGroup[] | null => {
    if (deferredQuery.trim() === '') {
      return null; // null signals "show recent files" mode
    }

    const groups = [...entriesByFolder]
      .map(([folder, entries]) => ({
        folder,
        found: fuzzySearch(deferredQuery, entries, entry => entry.target, { limit: MAX_RESULTS_PER_FOLDER }),
      }))
      .filter(({ found }) => found.length > 0)
      .sort((a, b) => b.found[0].score - a.found[0].score);

    const open = groups.findIndex(({ folder }) => folder === currentFolder);
    if (open > 0 && groups[open].found[0].score >= OPEN_FOLDER_MIN_SHARE * groups[0].found[0].score) {
      groups.unshift(...groups.splice(open, 1));
    }

    let start = 0;
    return groups.map(({ folder, found }) => {
      const group = { folder, items: found.map(r => ({ entry: r.item, ranges: r.ranges })), start };
      start += found.length;
      return group;
    });
  }, [deferredQuery, entriesByFolder, currentFolder]);

  // Resolve recent files to entries (filter out nonexistent)
  const recentEntries = useMemo(() => {
    if (results !== null) return []; // Not in recent mode
    const entries: FileEntry[] = [];
    for (const id of recentFiles) {
      const entry = idToEntry.get(id);
      if (entry) {
        entries.push(entry);
      }
    }
    return entries;
  }, [recentFiles, idToEntry, results]);

  // The displayed items list
  const displayItems = useMemo((): DisplayItem[] => {
    if (results !== null) return results.flatMap(group => group.items);
    return recentEntries.map(entry => ({ entry, ranges: [] }));
  }, [results, recentEntries]);

  // Reset query and selection when dialog opens
  useEffect(() => {
    if (open) {
      setQuery('');
      setSelectedIndex(0);
    }
  }, [open]);

  // Clamp selection index when results change
  useEffect(() => {
    setSelectedIndex(prev => {
      if (displayItems.length === 0) return 0;
      return Math.min(prev, displayItems.length - 1);
    });
  }, [displayItems.length]);

  // Scroll selected item into view
  useEffect(() => {
    if (!listRef.current) return;
    const selected = listRef.current.querySelector('[data-selected="true"]');
    if (selected) {
      selected.scrollIntoView({ block: 'nearest' });
    }
  }, [selectedIndex]);

  // Each folder scrolls on its own: start all of them at the top for a new query
  useEffect(() => {
    listRef.current?.querySelectorAll('[role="group"]').forEach(group => { group.scrollTop = 0; });
  }, [deferredQuery]);

  // The folder Tab jumps to: the one after the selected row's, round to the first
  const selectedGroup = results?.findIndex(g => selectedIndex < g.start + g.items.length) ?? -1;
  const tabGroup = results && results.length > 1 ? results[(selectedGroup + 1) % results.length] : null;

  const handleSelect = useCallback((docId: string) => {
    onSelect(docId);
    onOpenChange(false);
  }, [onSelect, onOpenChange]);

  const handleOpenNewTab = useCallback((docId: string) => {
    openDocInNewTab(RELAY_ID, docId, metadata);
    onOpenChange(false);
  }, [metadata, onOpenChange]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (displayItems.length === 0) return;

    switch (e.key) {
      case 'Tab': {
        if (!results || !tabGroup) break;
        e.preventDefault();
        const back = results[(selectedGroup - 1 + results.length) % results.length];
        setSelectedIndex((e.shiftKey ? back : tabGroup).start);
        break;
      }
      case 'ArrowDown': {
        e.preventDefault();
        setSelectedIndex(prev => (prev + 1) % displayItems.length);
        break;
      }
      case 'ArrowUp': {
        e.preventDefault();
        // Going up into the folder above lands on its lowest row in view, so
        // that list stays about where it is instead of jumping to its end
        const above = selectedGroup > 0 && selectedIndex === results![selectedGroup].start
          ? results![selectedGroup - 1]
          : null;
        const groupEl = above && listRef.current?.querySelectorAll<HTMLElement>('[role="group"]')[selectedGroup - 1];
        if (above && groupEl) {
          setSelectedIndex(above.start + lowestRowInView(groupEl));
          break;
        }
        setSelectedIndex(prev => (prev - 1 + displayItems.length) % displayItems.length);
        break;
      }
      case 'Enter': {
        e.preventDefault();
        const item = displayItems[selectedIndex];
        if (item) {
          if (e.ctrlKey || e.metaKey) {
            handleOpenNewTab(item.entry.id);
          } else {
            handleSelect(item.entry.id);
          }
        }
        break;
      }
    }
  }, [displayItems, selectedIndex, results, selectedGroup, tabGroup, handleSelect, handleOpenNewTab]);

  const isRecentMode = results === null;
  const hasItems = displayItems.length > 0;
  // No "stale" dimming while the deferred query catches up: the search
  // settles within a frame or two, so any visual cue only shows as a flicker.

  const renderRow = (item: DisplayItem, index: number) => {
    const isSelected = index === selectedIndex;
    return (
      <div
        key={item.entry.id}
        role="option"
        aria-selected={isSelected}
        data-selected={isSelected}
        className={`flex items-center gap-3 px-3 py-2 max-md:py-3 scroll-mt-7 cursor-pointer ${
          isSelected ? 'bg-blue-50' : 'hover:bg-gray-50'
        }`}
        onMouseEnter={() => setSelectedIndex(index)}
        onClick={(e) => {
          if (e.ctrlKey || e.metaKey) {
            handleOpenNewTab(item.entry.id);
          } else {
            handleSelect(item.entry.id);
          }
        }}
        onMouseDown={(e) => { if (e.button === 1) e.preventDefault(); }}
        onAuxClick={(e) => {
          if (e.button === 1) {
            e.preventDefault();
            handleOpenNewTab(item.entry.id);
          }
        }}
      >
        {/* A path too long for the row is cut at its start, not its end,
            so the file name stays visible: the rtl box puts the ellipsis
            on the left, the ltr isolate keeps the path itself in order,
            and text-left keeps paths that fit where they were. */}
        <span
          className={`text-sm font-medium truncate min-w-0 flex-1 text-left [direction:rtl] ${
            item.entry.trashed ? 'text-gray-500' : 'text-gray-900'
          }`}
          title={item.entry.displayPath}
        >
          <bdi dir="ltr">
            <HighlightedName name={item.entry.displayPath} ranges={item.ranges} />
          </bdi>
        </span>
        {/* The cut start of a long path can hide its _trash folder,
            so a trashed file also says so where nothing is cut. */}
        {item.entry.trashed && (
          <span
            className="shrink-0 inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium text-gray-600 bg-gray-100"
            title="In the trash: purged after the retention period unless moved out"
          >
            <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
            </svg>
            Trashed
          </span>
        )}
      </div>
    );
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[1100] bg-black/50" />
        <Dialog.Content
          className="fixed z-[1100] top-[20%] max-md:top-2 left-1/2 -translate-x-1/2 w-full max-w-[600px] max-md:w-[calc(100vw-16px)] bg-white rounded-lg shadow-xl overflow-hidden"
          aria-describedby={undefined}
          onKeyDown={handleKeyDown}
        >
          <Dialog.Title className="sr-only">Quick Switcher</Dialog.Title>
          <div className="p-3 border-b border-gray-200">
            <input
              ref={inputRef}
              type="text"
              placeholder="Type to search..."
              value={query}
              onChange={e => {
                setQuery(e.target.value);
                setSelectedIndex(0);
              }}
              className="w-full text-base outline-none bg-transparent"
              autoFocus
            />
          </div>
          {/* Search results: one scroll area per folder, so all folders stay in
              view. The rows share the height equally, and a folder that needs
              less than its share leaves the rest to the others. The flex box
              around it caps the height; the grid would ignore a max-height of
              its own when it sizes its rows. */}
          <div className="flex flex-col max-h-[400px] max-md:max-h-[55dvh]">
            <div
              ref={listRef}
              className={`min-h-0 ${hasItems && !isRecentMode ? 'grid' : 'overflow-y-auto'}`}
              style={results ? { gridTemplateRows: `repeat(${results.length}, minmax(0, max-content))` } : undefined}
              role="listbox"
            >
              {isRecentMode && hasItems && (
                <div className="px-3 py-1.5 text-xs text-gray-500 font-medium uppercase tracking-wide">
                  Recent
                </div>
              )}
              {isRecentMode && !hasItems && (
                <div className="px-3 py-6 text-center text-sm text-gray-400">
                  No recent files
                </div>
              )}
              {!isRecentMode && !hasItems && (
                <div className="px-3 py-6 text-center text-sm text-gray-400">
                  No matching files
                </div>
              )}
              {results === null
                ? displayItems.map(renderRow)
                : results.map(group => (
                    <div
                      key={group.folder}
                      role="group"
                      aria-label={group.folder}
                      className="min-h-0 overflow-y-auto overscroll-contain not-first:border-t border-gray-200"
                    >
                      {folderNames.length > 1 && (
                        <div className="sticky top-0 z-10 flex justify-between bg-white px-3 py-1.5 text-xs text-gray-500 font-medium uppercase tracking-wide" aria-hidden="true">
                          {group.folder}
                          {group === tabGroup && (
                            <kbd className="max-md:hidden rounded border border-gray-200 px-1 font-sans text-[10px] normal-case">Tab</kbd>
                          )}
                        </div>
                      )}
                      {group.items.map((item, i) => renderRow(item, group.start + i))}
                    </div>
                  ))}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
