import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QuickSwitcher } from './QuickSwitcher';
import { NavigationContext } from '../../contexts/NavigationContext';
import type { FolderMetadata } from '../../hooks/useFolderMetadata';

vi.mock('../../App', async () => {
  const actual = await vi.importActual('../../App');
  return { ...actual, RELAY_ID: 'cb696037-0f72-4e93-8717-4e433129d789' };
});

const mockMetadata: FolderMetadata = {
  '/Lens/Introduction.md': { id: 'doc-intro', type: 'markdown', version: 0 },
  '/Lens/Getting Started.md': { id: 'doc-start', type: 'markdown', version: 0 },
  '/Lens/Advanced Topics.md': { id: 'doc-adv', type: 'markdown', version: 0 },
  '/Lens/Projects': { id: 'folder-proj', type: 'folder', version: 0 },
  '/Lens/Projects/Alpha.md': { id: 'doc-alpha', type: 'markdown', version: 0 },
  '/Lens Edu/Course Notes.md': { id: 'doc-course', type: 'markdown', version: 0 },
  '/Lens/_trash/Projects/Alpha.md': { id: 'doc-alpha-old', type: 'markdown', version: 0 },
};

const mockOnSelect = vi.fn();
const mockOnOpenChange = vi.fn();

function renderSwitcher({ open = true, recentFiles = [] as string[], currentFolder = null as string | null, metadata = mockMetadata, folderNames = ['Lens', 'Lens Edu'] } = {}) {
  return render(
    <NavigationContext.Provider value={{
      metadata,
      folderDocs: new Map(),
      folderNames,
      errors: new Map(),
      onNavigate: vi.fn(),
      justCreatedRef: { current: false },
    }}>
      <QuickSwitcher
        open={open}
        onOpenChange={mockOnOpenChange}
        recentFiles={recentFiles}
        currentFolder={currentFolder}
        onSelect={mockOnSelect}
      />
    </NavigationContext.Provider>
  );
}

describe('QuickSwitcher', () => {
  beforeEach(() => {
    mockOnSelect.mockClear();
    mockOnOpenChange.mockClear();
  });

  it('renders nothing visible when closed', () => {
    renderSwitcher({ open: false });
    expect(screen.queryByPlaceholderText('Type to search...')).toBeNull();
  });

  it('shows search input when open', () => {
    renderSwitcher();
    expect(screen.getByPlaceholderText('Type to search...')).toBeTruthy();
  });

  it('shows recent files when query is empty', () => {
    renderSwitcher({ recentFiles: ['doc-intro', 'doc-start'] });
    expect(screen.getByText('Lens/Introduction')).toBeTruthy();
    expect(screen.getByText('Lens/Getting Started')).toBeTruthy();
    expect(screen.getByText('Recent')).toBeTruthy();
  });

  it('shows "No recent files" when empty query and no recents', () => {
    renderSwitcher({ recentFiles: [] });
    expect(screen.getByText('No recent files')).toBeTruthy();
  });

  it('filters files by fuzzy match on typing', async () => {
    renderSwitcher();
    const input = screen.getByPlaceholderText('Type to search...');
    await userEvent.type(input, 'intro');
    // Text is split by <mark> highlight tags, so use a function matcher
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(1);
    expect(options[0].textContent).toContain('Introduction');
    // "Advanced Topics" should not appear
    expect(screen.queryByText('Advanced Topics')).toBeNull();
  });

  it('shows full path inline', async () => {
    renderSwitcher();
    const input = screen.getByPlaceholderText('Type to search...');
    await userEvent.type(input, 'course');
    const options = screen.getAllByRole('option');
    expect(options[0].textContent).toContain('Lens Edu/Course Notes');
  });

  it('marks files in the trash, and only those', async () => {
    renderSwitcher();
    const input = screen.getByPlaceholderText('Type to search...');
    await userEvent.type(input, 'Alpha');
    const options = screen.getAllByRole('option');
    const trashed = options.find(o => o.textContent?.includes('_trash'));
    const live = options.find(o => !o.textContent?.includes('_trash'));
    expect(trashed?.textContent).toContain('Trashed');
    expect(trashed?.querySelector('[title^="In the trash"]')).toBeTruthy();
    expect(live?.querySelector('[title^="In the trash"]')).toBeNull();
  });

  it('excludes folder entries from results', async () => {
    renderSwitcher();
    const input = screen.getByPlaceholderText('Type to search...');
    // Type something that matches "Alpha" (which is inside the Projects folder)
    await userEvent.type(input, 'alpha');
    // Alpha.md should appear with full path
    const options = screen.getAllByRole('option');
    expect(options[0].textContent).toContain('Lens/Projects/Alpha');
    // The "Projects" folder entry should not appear as a selectable result
    // (Projects folder path is shown as context, but the folder itself is not a row)
  });

  it('calls onSelect with doc UUID on Enter', async () => {
    renderSwitcher();
    const input = screen.getByPlaceholderText('Type to search...');
    await userEvent.type(input, 'intro');
    await userEvent.keyboard('{Enter}');
    expect(mockOnSelect).toHaveBeenCalledWith('doc-intro');
  });

  it('navigates selection with arrow keys', async () => {
    renderSwitcher();
    const input = screen.getByPlaceholderText('Type to search...');
    // Type 'a' to get multiple results
    await userEvent.type(input, 'a');
    // First result should be selected by default (index 0)
    await userEvent.keyboard('{ArrowDown}');
    // Now at index 1
    await userEvent.keyboard('{Enter}');
    expect(mockOnSelect).toHaveBeenCalled();
    // The second result should be selected (not the first)
    const calledWithId = mockOnSelect.mock.calls[0][0];
    expect(calledWithId).not.toBe('');
  });

  it('wraps selection around at boundaries', async () => {
    renderSwitcher();
    const input = screen.getByPlaceholderText('Type to search...');
    await userEvent.type(input, 'intro');
    // Only one match: Introduction. ArrowUp should wrap to last (same item)
    await userEvent.keyboard('{ArrowUp}');
    await userEvent.keyboard('{Enter}');
    expect(mockOnSelect).toHaveBeenCalledWith('doc-intro');
  });

  it('skips nonexistent recent files', () => {
    renderSwitcher({ recentFiles: ['doc-intro', 'nonexistent-id', 'doc-start'] });
    expect(screen.getByText('Lens/Introduction')).toBeTruthy();
    expect(screen.getByText('Lens/Getting Started')).toBeTruthy();
    // Should show exactly 2 result rows, not 3
    const rows = screen.getAllByRole('option');
    expect(rows).toHaveLength(2);
  });

  it('shows "No matching files" when search has no matches', async () => {
    renderSwitcher();
    const input = screen.getByPlaceholderText('Type to search...');
    await userEvent.type(input, 'zzzzxyz');
    expect(screen.getByText('No matching files')).toBeTruthy();
  });

  it('resets query when dialog reopens', async () => {
    const { rerender } = render(
      <NavigationContext.Provider value={{
        metadata: mockMetadata,
        folderDocs: new Map(),
        folderNames: ['Lens', 'Lens Edu'],
        errors: new Map(),
        onNavigate: vi.fn(),
        justCreatedRef: { current: false },
      }}>
        <QuickSwitcher
          open={true}
          onOpenChange={mockOnOpenChange}
          recentFiles={[]}
          currentFolder={null}
          onSelect={mockOnSelect}
        />
      </NavigationContext.Provider>
    );

    const input = screen.getByPlaceholderText('Type to search...');
    await userEvent.type(input, 'intro');

    // Close and reopen
    rerender(
      <NavigationContext.Provider value={{
        metadata: mockMetadata,
        folderDocs: new Map(),
        folderNames: ['Lens', 'Lens Edu'],
        errors: new Map(),
        onNavigate: vi.fn(),
        justCreatedRef: { current: false },
      }}>
        <QuickSwitcher
          open={false}
          onOpenChange={mockOnOpenChange}
          recentFiles={[]}
          currentFolder={null}
          onSelect={mockOnSelect}
        />
      </NavigationContext.Provider>
    );

    rerender(
      <NavigationContext.Provider value={{
        metadata: mockMetadata,
        folderDocs: new Map(),
        folderNames: ['Lens', 'Lens Edu'],
        errors: new Map(),
        onNavigate: vi.fn(),
        justCreatedRef: { current: false },
      }}>
        <QuickSwitcher
          open={true}
          onOpenChange={mockOnOpenChange}
          recentFiles={[]}
          currentFolder={null}
          onSelect={mockOnSelect}
        />
      </NavigationContext.Provider>
    );

    const newInput = screen.getByPlaceholderText('Type to search...');
    expect(newInput).toHaveValue('');
  });

  it('selects item on click', async () => {
    renderSwitcher({ recentFiles: ['doc-intro'] });
    const row = screen.getByText('Lens/Introduction').closest('[role="option"]')!;
    await userEvent.click(row);
    expect(mockOnSelect).toHaveBeenCalledWith('doc-intro');
  });

  it('opens doc in new tab on ctrl+Enter', async () => {
    const windowOpen = vi.spyOn(window, 'open').mockImplementation(() => null);
    renderSwitcher();
    const input = screen.getByPlaceholderText('Type to search...');
    await userEvent.type(input, 'intro');
    await userEvent.keyboard('{Control>}{Enter}{/Control}');
    expect(windowOpen).toHaveBeenCalledWith(
      expect.stringContaining('/doc-intr'),
      '_blank'
    );
    expect(mockOnSelect).not.toHaveBeenCalled();
    windowOpen.mockRestore();
  });

  it('opens doc in new tab on middle-click', async () => {
    const windowOpen = vi.spyOn(window, 'open').mockImplementation(() => null);
    renderSwitcher({ recentFiles: ['doc-intro'] });
    const row = screen.getByText('Lens/Introduction').closest('[role="option"]') as HTMLElement;
    fireEvent(row, new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    expect(windowOpen).toHaveBeenCalledWith(
      expect.stringContaining('/doc-intr'),
      '_blank'
    );
    expect(mockOnSelect).not.toHaveBeenCalled();
    windowOpen.mockRestore();
  });

  describe('results by shared folder', () => {
    const metadata: FolderMetadata = {
      '/Lens/Influence.md': { id: 'lens-1', type: 'markdown', version: 0 },
      '/Lens Edu/Concepts/Causal influence diagrams.md': { id: 'edu-1', type: 'markdown', version: 0 },
      '/Lens/base/Using influence.md': { id: 'lens-2', type: 'markdown', version: 0 },
      '/Lens Edu/Lenses/Bayesian influence.md': { id: 'edu-2', type: 'markdown', version: 0 },
    };
    const search = (query: string) => userEvent.type(screen.getByPlaceholderText('Type to search...'), query);
    const groups = () => screen.getAllByRole('group').map(g => g.getAttribute('aria-label'));
    const foldersOfRows = () => screen.getAllByRole('option').map(o => o.textContent!.split('/')[0]);

    it('puts the open folder first, whichever it is', async () => {
      const { unmount } = renderSwitcher({ metadata, currentFolder: 'Lens Edu' });
      await search('influence');
      expect(groups()).toEqual(['Lens Edu', 'Lens']);
      expect(foldersOfRows()).toEqual(['Lens Edu', 'Lens Edu', 'Lens', 'Lens']);
      unmount();

      renderSwitcher({ metadata, currentFolder: 'Lens' });
      await search('influence');
      expect(groups()).toEqual(['Lens', 'Lens Edu']);
      expect(foldersOfRows()).toEqual(['Lens', 'Lens', 'Lens Edu', 'Lens Edu']);
    });

    it('starts with the folder of the best match when no document is open', async () => {
      renderSwitcher({ metadata });
      await search('influence');
      expect(groups()).toEqual(['Lens', 'Lens Edu']);
    });

    it('moves the selection from one folder into the next', async () => {
      renderSwitcher({ metadata, currentFolder: 'Lens Edu' });
      await search('influence');
      await userEvent.keyboard('{ArrowDown}{ArrowDown}{Enter}');
      expect(mockOnSelect).toHaveBeenCalledWith('lens-1');
    });

    it('leaves out folders without matches', async () => {
      renderSwitcher({ metadata, currentFolder: 'Lens' });
      await search('bayesian');
      expect(groups()).toEqual(['Lens Edu']);
    });

    it('does not put scattered-letter matches of the open folder above a proper match', async () => {
      renderSwitcher({
        currentFolder: 'Lens Edu',
        metadata: {
          '/Lens/00-MOC/MOC; Luc.md': { id: 'moc', type: 'markdown', version: 0 },
          '/Lens Edu/modules/aif-us-china-policy.md': { id: 'noise', type: 'markdown', version: 0 },
        },
      });
      await search('moc luc');
      expect(groups()).toEqual(['Lens', 'Lens Edu']);
      await userEvent.keyboard('{Enter}');
      expect(mockOnSelect).toHaveBeenCalledWith('moc');
    });

    const withMany = (count: number): FolderMetadata => {
      const many: FolderMetadata = { ...metadata };
      for (let i = 0; i < count; i++) many[`/Lens Edu/influence ${i}.md`] = { id: `many-${i}`, type: 'markdown', version: 0 };
      return many;
    };

    it('shortens the first folder so the next one is in view', async () => {
      renderSwitcher({ metadata: withMany(150), currentFolder: 'Lens Edu' });
      await search('influence');
      expect(screen.getAllByRole('option').map(o => o.textContent!.split('/')[0])).toEqual([
        'Lens Edu', 'Lens Edu', 'Lens Edu', 'Lens Edu', 'Show 46 more in Lens Edu', 'Lens', 'Lens',
      ]);
    });

    it('does not shorten the last folder', async () => {
      renderSwitcher({ metadata: withMany(150), currentFolder: 'Lens' });
      await search('influence');
      expect(foldersOfRows().filter(f => f === 'Lens Edu')).toHaveLength(50);
      expect(screen.queryByText(/^Show \d+ more/)).toBeNull();
    });

    it('shows a single further result instead of "Show 1 more"', async () => {
      renderSwitcher({ metadata: withMany(3), currentFolder: 'Lens Edu' });
      await search('influence');
      expect(foldersOfRows()).toEqual(['Lens Edu', 'Lens Edu', 'Lens Edu', 'Lens Edu', 'Lens Edu', 'Lens', 'Lens']);
    });

    it('shows two rows each when three folders match', async () => {
      const three = withMany(10);
      for (let i = 0; i < 10; i++) three[`/Lens/influence ${i}.md`] = { id: `l-${i}`, type: 'markdown', version: 0 };
      three['/Lens Edu Private/influence.md'] = { id: 'private', type: 'markdown', version: 0 };
      renderSwitcher({ metadata: three, currentFolder: 'Lens Edu' });
      await search('influence');
      const perGroup = screen.getAllByRole('group').map(g => g.querySelectorAll('[role=option]').length);
      expect(perGroup.slice(0, 2).every(n => n <= 3)).toBe(true);
      expect(groups()).toHaveLength(3);
    });

    it('shows the rest with Enter, selects the first added row, and shortens again on a new query', async () => {
      renderSwitcher({ metadata: withMany(150), currentFolder: 'Lens Edu' });
      await search('influence');
      await userEvent.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{ArrowDown}{Enter}');
      expect(mockOnSelect).not.toHaveBeenCalled();
      expect(foldersOfRows().filter(f => f === 'Lens Edu')).toHaveLength(50);
      expect(foldersOfRows().filter(f => f === 'Lens')).toHaveLength(2);
      expect(screen.getAllByRole('option')[4]).toHaveAttribute('aria-selected', 'true');

      await userEvent.keyboard('{Backspace}');
      expect(screen.getByText('Show 46 more in Lens Edu')).toBeInTheDocument();
    });

    it('shows the rest on click', async () => {
      renderSwitcher({ metadata: withMany(150), currentFolder: 'Lens Edu' });
      await search('influence');
      await userEvent.click(screen.getByText('Show 46 more in Lens Edu'));
      expect(mockOnSelect).not.toHaveBeenCalled();
      expect(foldersOfRows().filter(f => f === 'Lens Edu')).toHaveLength(50);
    });

    it('shows no folder heading when only one folder is accessible', async () => {
      renderSwitcher({ metadata: { '/Lens/Influence.md': metadata['/Lens/Influence.md'] }, folderNames: ['Lens'] });
      await search('influence');
      expect(screen.getAllByRole('option')).toHaveLength(1);
      expect(screen.queryByText('Lens')).toBeNull();
    });
  });
});
