import { describe, it, expect, afterEach, vi } from 'vitest';
import { EditorView } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { forceParsing, syntaxTreeAvailable } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import {
  createTestEditor,
  moveCursor,
  hasClass,
  countClass,
  getTextWithClass,
} from '../../../test/codemirror-helpers';
import { livePreview, toggleSourceMode, updateImageEmbedContext, updateWikilinkContext, wikilinkMetadataChanged, wikilinkTargetAt } from './livePreview';
import { runScopeHandlers } from '@codemirror/view';
import { criticMarkupExtension } from './criticmarkup';
import { parseCalloutHeader } from './callouts';
import { resolvePageName } from '../../../lib/document-resolver';
import type { FolderMetadata } from '../../../hooks/useFolderMetadata';

describe('livePreview - emphasis markers', () => {
  let cleanup: () => void;

  afterEach(() => {
    if (cleanup) cleanup();
  });

  it('applies cm-emphasis class to italic text when cursor outside', () => {
    const { view, cleanup: c } = createTestEditor('*italic* end', 10);
    cleanup = c;

    expect(hasClass(view, 'cm-emphasis')).toBe(true);
  });

  it('applies cm-strong class to bold text when cursor outside', () => {
    const { view, cleanup: c } = createTestEditor('**bold** end', 12);
    cleanup = c;

    expect(hasClass(view, 'cm-strong')).toBe(true);
  });

  it('hides emphasis markers when cursor is outside element', () => {
    const { view, cleanup: c } = createTestEditor('*italic* end', 10);
    cleanup = c;

    // The * markers should have cm-hidden-syntax class
    expect(hasClass(view, 'cm-hidden-syntax')).toBe(true);
  });

  it('shows emphasis markers when cursor is inside element', () => {
    // Cursor at position 3 = inside "italic"
    const { view, cleanup: c } = createTestEditor('*italic* end', 3);
    cleanup = c;

    // When cursor is inside, markers should NOT be hidden
    // The cm-emphasis class should NOT be applied (raw text visible)
    expect(hasClass(view, 'cm-emphasis')).toBe(false);
  });

  it('updates decorations when cursor moves in and out', () => {
    const { view, cleanup: c } = createTestEditor('*italic* text', 12);
    cleanup = c;

    // Initially outside: emphasis styled, markers hidden
    expect(hasClass(view, 'cm-emphasis')).toBe(true);

    // Move cursor inside
    moveCursor(view, 3);

    // Now inside: raw markdown visible, no emphasis class
    expect(hasClass(view, 'cm-emphasis')).toBe(false);

    // Move cursor back outside
    moveCursor(view, 12);

    // Outside again: emphasis styled
    expect(hasClass(view, 'cm-emphasis')).toBe(true);
  });
});

describe('livePreview - heading markers', () => {
  let cleanup: () => void;

  afterEach(() => {
    if (cleanup) cleanup();
  });

  it('applies heading class for h1 when cursor on different line', () => {
    const content = '# Heading\n\nParagraph';
    const { view, cleanup: c } = createTestEditor(content, 20);
    cleanup = c;

    expect(hasClass(view, 'cm-heading-1')).toBe(true);
  });

  it('hides # marker when cursor is on different line', () => {
    const content = '# Heading\n\nParagraph';
    const { view, cleanup: c } = createTestEditor(content, 20);
    cleanup = c;

    expect(hasClass(view, 'cm-hidden-syntax')).toBe(true);
  });

  it('shows # marker when cursor is on heading line', () => {
    const content = '# Heading\n\nParagraph';
    // Cursor on heading line (position 3 = in "Heading")
    const { view, cleanup: c } = createTestEditor(content, 3);
    cleanup = c;

    // # should NOT be hidden when cursor on same line
    // Check that there's no hidden-syntax class on the # mark
    const hiddenCount = countClass(view, 'cm-hidden-syntax');
    // The # mark should be visible, so hidden count should be 0 for header marks
    expect(hiddenCount).toBe(0);
  });

  it('applies correct heading classes for h1 through h6', () => {
    const content = `# H1
## H2
### H3
#### H4
##### H5
###### H6`;

    // Cursor at end
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    expect(hasClass(view, 'cm-heading-1')).toBe(true);
    expect(hasClass(view, 'cm-heading-2')).toBe(true);
    expect(hasClass(view, 'cm-heading-3')).toBe(true);
    expect(hasClass(view, 'cm-heading-4')).toBe(true);
    expect(hasClass(view, 'cm-heading-5')).toBe(true);
    expect(hasClass(view, 'cm-heading-6')).toBe(true);
  });
});

describe('livePreview - background parsing', () => {
  it('styles a heading the parser reaches after load, without a click or keystroke', () => {
    // Long enough that the initial parse stops well before the end
    const prose = 'Ordinary prose that makes the document long. '.repeat(40);
    const content = Array.from({ length: 2000 }, () => prose).join('\n\n') + '\n\n## Late heading';
    const { view, cleanup } = createTestEditor(content, 0);
    try {
      view.dispatch({ effects: EditorView.scrollIntoView(content.length) });
      expect(syntaxTreeAvailable(view.state, content.length)).toBe(false);

      forceParsing(view, content.length, 10_000);

      expect(syntaxTreeAvailable(view.state, content.length)).toBe(true);
      expect(hasClass(view, 'cm-heading-2')).toBe(true);
    } finally {
      cleanup();
    }
  });

  it('sizes such a heading in source mode too', () => {
    const prose = 'Ordinary prose that makes the document long. '.repeat(40);
    const content = Array.from({ length: 2000 }, () => prose).join('\n\n') + '\n\n## Late heading';
    const { view, cleanup } = createTestEditor(content, 0);
    try {
      toggleSourceMode(view, true);
      view.dispatch({ effects: EditorView.scrollIntoView(content.length) });
      expect(syntaxTreeAvailable(view.state, content.length)).toBe(false);

      forceParsing(view, content.length, 10_000);

      expect(hasClass(view, 'cm-heading-2')).toBe(true);
    } finally {
      cleanup();
    }
  });
});

describe('livePreview - horizontal rules', () => {
  let cleanup: () => void;

  afterEach(() => {
    if (cleanup) cleanup();
  });

  it('draws ---, *** and ___ as a divider line with the characters hidden when cursor elsewhere', () => {
    for (const rule of ['---', '***', '___', '* * *', '-----']) {
      const doc = `Above\n\n${rule}\n\nBelow`;
      const { view, cleanup: c } = createTestEditor(doc, doc.length);
      try {
        expect(getTextWithClass(view, 'cm-hr-line')).toEqual([rule]);
        expect(getTextWithClass(view, 'cm-hidden-syntax')).toEqual([rule]);
      } finally {
        c();
      }
    }
  });

  it('shows the raw characters when cursor is on the rule line', () => {
    const doc = 'Above\n\n---\n\nBelow';
    const { view, cleanup: c } = createTestEditor(doc, doc.indexOf('---') + 3);
    cleanup = c;

    expect(hasClass(view, 'cm-hr-line')).toBe(false);
    expect(hasClass(view, 'cm-hidden-syntax')).toBe(false);
  });

  it('switches between divider and raw text as cursor moves, leaving the markdown unchanged', () => {
    const doc = 'Above\n\n---\n\nBelow';
    const { view, cleanup: c } = createTestEditor(doc, doc.length);
    cleanup = c;

    expect(hasClass(view, 'cm-hr-line')).toBe(true);

    moveCursor(view, doc.indexOf('---'));
    expect(hasClass(view, 'cm-hr-line')).toBe(false);

    moveCursor(view, doc.length);
    expect(hasClass(view, 'cm-hr-line')).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);
  });

  it('leaves --- directly under a line of text as a setext heading', () => {
    const doc = 'Section title\n---\n\nBelow';
    const { view, cleanup: c } = createTestEditor(doc, doc.length);
    cleanup = c;

    expect(hasClass(view, 'cm-hr-line')).toBe(false);
  });

  it('leaves frontmatter --- delimiters to the frontmatter bar, collapsed or expanded', () => {
    const doc = '---\ntitle: Notes\n---\n\nBody\n\n---\n\nEnd';
    const { view, cleanup: c } = createTestEditor(doc, doc.length);
    cleanup = c;

    // Collapsed: only the body's rule is a divider
    expect(hasClass(view, 'cm-frontmatter-bar')).toBe(true);
    expect(countClass(view, 'cm-hr-line')).toBe(1);

    // Expanded: the delimiters are frontmatter lines, still not dividers
    const bar = view.contentDOM.querySelector('.cm-frontmatter-bar') as HTMLElement;
    bar.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(hasClass(view, 'cm-frontmatter-header')).toBe(true);
    expect(countClass(view, 'cm-frontmatter-line')).toBe(3);
    expect(countClass(view, 'cm-hr-line')).toBe(1);
    expect(view.state.doc.toString()).toBe(doc);
  });

  it('draws - - - as a divider, not as a bullet', () => {
    const doc = 'Above\n\n- - -\n\nBelow';
    const { view, cleanup: c } = createTestEditor(doc, doc.length);
    cleanup = c;

    expect(getTextWithClass(view, 'cm-hr-line')).toEqual(['- - -']);
    expect(hasClass(view, 'cm-bullet')).toBe(false);

    // Raw on its own line, still without a bullet
    moveCursor(view, doc.indexOf('- - -') + 5);
    expect(hasClass(view, 'cm-hr-line')).toBe(false);
    expect(hasClass(view, 'cm-bullet')).toBe(false);
  });
});

describe('livePreview - wikilinks in headings', () => {
  let cleanup: () => void;

  afterEach(() => {
    if (cleanup) cleanup();
  });

  /** The heading level each rendered wikilink sits in (null: none). */
  function linkHeadingLevels(content: string): Array<string | null> {
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;
    return [...view.dom.querySelectorAll('.cm-wikilink-widget')].map(
      (el) => el.closest('[class*="cm-heading-"]:not(.cm-line)')?.className.match(/cm-heading-\d/)?.[0] ?? null,
    );
  }

  it('sizes a heading that is only a wikilink like the heading', () => {
    expect(linkHeadingLevels('### [[../articles/x]]\n\nText')).toEqual(['cm-heading-3']);
  });

  it('sizes a wikilink with text before or after it, or a trailing space', () => {
    expect(linkHeadingLevels('## a [[x]]\n\n### [[y]] b\n\n#### [[z]] \n\nText'))
      .toEqual(['cm-heading-2', 'cm-heading-3', 'cm-heading-4']);
  });

  it('sizes an aliased wikilink heading', () => {
    expect(linkHeadingLevels('# [[x|Alias]]\n\nText')).toEqual(['cm-heading-1']);
  });
});

describe('livePreview - hashtags', () => {
  let cleanup: () => void;

  afterEach(() => {
    if (cleanup) cleanup();
  });

  it('styles hashtag tokens in ordinary prose', () => {
    const { view, cleanup: c } = createTestEditor('Topics: #research and #course/design', 0);
    cleanup = c;

    const tags = Array.from(view.contentDOM.querySelectorAll('.cm-hashtag'));
    expect(tags.map((tag) => tag.textContent)).toEqual(['#research', '#course/design']);
  });

  it('does not style headings, URL fragments, word-internal hashes, or code', () => {
    const content = [
      '# Heading',
      'https://example.com/#fragment',
      'word#suffix',
      '`#inline`',
      '```text',
      '#fenced',
      '```',
      'Actual #tag',
    ].join('\n');
    const { view, cleanup: c } = createTestEditor(content, 0);
    cleanup = c;

    const tags = Array.from(view.contentDOM.querySelectorAll('.cm-hashtag'));
    expect(tags.map((tag) => tag.textContent)).toEqual(['#tag']);
  });

  it('does not style hashtags in setext headings', () => {
    const content = '#primary title\n===\n\n#secondary title\n---\n\nActual #tag';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    const tags = Array.from(view.contentDOM.querySelectorAll('.cm-hashtag'));
    expect(tags.map((tag) => tag.textContent)).toEqual(['#tag']);
  });

  it('does not style hashtags in indented code blocks', () => {
    const content = '    #code-tag\n\nActual #tag';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    const tags = Array.from(view.contentDOM.querySelectorAll('.cm-hashtag'));
    expect(tags.map((tag) => tag.textContent)).toEqual(['#tag']);
  });

  it('does not style hashtags in HTML comments or blocks', () => {
    const content = '<!-- #comment -->\n\n<div>\n#html\n</div>\n\nActual #tag';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    const tags = Array.from(view.contentDOM.querySelectorAll('.cm-hashtag'));
    expect(tags.map((tag) => tag.textContent)).toEqual(['#tag']);
  });

  it('does not style hashtags in expanded YAML frontmatter', async () => {
    const content = '---\ntags: #metadata\n---\n\nActual #tag';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    const bar = view.contentDOM.querySelector('.cm-frontmatter-bar') as HTMLElement;
    bar.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    moveCursor(view, content.indexOf('#metadata'));
    view.requestMeasure();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(view.contentDOM.querySelector('.cm-frontmatter-header')).not.toBeNull();
    const tags = Array.from(view.contentDOM.querySelectorAll('.cm-hashtag'));
    expect(tags.map((tag) => tag.textContent)).toEqual(['#tag']);
  });

  it('does not style hashtags in Obsidian comment ranges', () => {
    const content = 'Before %% hidden #comment\ncontinues #also-hidden %% after #tag';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    const tags = Array.from(view.contentDOM.querySelectorAll('.cm-hashtag'));
    expect(tags.map((tag) => tag.textContent)).toEqual(['#tag']);
  });

  it('reuses cached Obsidian comment ranges for selection-only updates', () => {
    const content = 'Before %% hidden #comment %% after #tag';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;
    const toStringSpy = vi.spyOn(view.state.doc, 'toString');

    moveCursor(view, 0);

    expect(toStringSpy).not.toHaveBeenCalled();
    expect(Array.from(view.contentDOM.querySelectorAll('.cm-hashtag'), (tag) => tag.textContent))
      .toEqual(['#tag']);
  });
});

describe('livePreview - wikilinks', () => {
  let cleanup: () => void;

  // Test metadata with real document entries for resolution testing
  const testMetadata: FolderMetadata = {
    '/My Page.md': { id: 'doc-1', type: 'markdown', version: 0 },
    '/Existing Page.md': { id: 'doc-2', type: 'markdown', version: 0 },
  };

  // Create context with real resolution logic
  const createRealContext = () => ({
    onClick: () => {},
    isResolved: (pageName: string) => resolvePageName(pageName, testMetadata) !== null,
  });

  afterEach(() => {
    if (cleanup) cleanup();
  });

  it('replaces wikilink with widget when cursor is outside', () => {
    const content = '[[Page Name]] more';
    const { view, cleanup: c } = createTestEditor(content, 18);
    cleanup = c;

    expect(hasClass(view, 'cm-wikilink-widget')).toBe(true);
  });

  it('shows raw [[ ]] when cursor is inside wikilink', () => {
    const content = '[[Page Name]] more';
    // Cursor inside wikilink (position 5)
    const { view, cleanup: c } = createTestEditor(content, 5);
    cleanup = c;

    // Widget should NOT be present when cursor inside
    expect(hasClass(view, 'cm-wikilink-widget')).toBe(false);
  });

  it('widget displays page name text', () => {
    const content = '[[My Page]] end';

    const { view, cleanup: c } = createTestEditor(content, 15, createRealContext());
    cleanup = c;

    const widgets = view.contentDOM.querySelectorAll('.cm-wikilink-widget');
    expect(widgets.length).toBe(1);
    expect(widgets[0].textContent).toBe('My Page');
  });

  it('widget displays the alias of [[target|alias]] and navigates to the target', () => {
    const onClick = vi.fn();
    const content = '[[My Page#Heading|the alias]] end';
    const { view, cleanup: c } = createTestEditor(content, content.length, {
      onClick,
      isResolved: () => true,
    });
    cleanup = c;

    const widget = view.contentDOM.querySelector('.cm-wikilink-widget') as HTMLElement;
    expect(widget.textContent).toBe('the alias');
    widget.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onClick).toHaveBeenCalledWith('My Page#Heading', true);
  });

  it('widget falls back to the target when the alias is empty or blank', () => {
    const content = '[[My Page|]] and [[My Page| ]] end';
    const { view, cleanup: c } = createTestEditor(content, content.length, createRealContext());
    cleanup = c;

    const widgets = Array.from(view.contentDOM.querySelectorAll('.cm-wikilink-widget'));
    expect(widgets.map(w => w.textContent)).toEqual(['My Page', 'My Page']);
  });

  it('resolves [[Page#Heading|alias]] to the page, not as unresolved', () => {
    const content = '[[My Page#Heading|the alias]] end';
    const { view, cleanup: c } = createTestEditor(content, content.length, createRealContext());
    cleanup = c;

    const widget = view.contentDOM.querySelector('.cm-wikilink-widget')!;
    expect(widget.textContent).toBe('the alias');
    expect(widget.classList.contains('unresolved')).toBe(false);
  });

  it('marks unresolved links with unresolved class', () => {
    const content = '[[NonExistent]] more text';

    // NonExistent is not in testMetadata, so isResolved will return false
    const { view, cleanup: c } = createTestEditor(content, 25, createRealContext());
    cleanup = c;

    expect(hasClass(view, 'unresolved')).toBe(true);
  });

  it('does not mark resolved links with unresolved class', () => {
    const content = '[[Existing Page]] more text';

    // Existing Page is in testMetadata, so isResolved will return true
    const { view, cleanup: c } = createTestEditor(content, 27, createRealContext());
    cleanup = c;

    const widget = view.contentDOM.querySelector('.cm-wikilink-widget');
    expect(widget).not.toBeNull();
    expect(widget!.classList.contains('unresolved')).toBe(false);
  });

  it('replaces ![[image.png]] embed with image widget when cursor outside', () => {
    const content = '![[photo.png]] more';
    const { view, cleanup: c } = createTestEditor(content, 19);
    cleanup = c;
    expect(hasClass(view, 'cm-image-widget')).toBe(true);
  });

  it('image embed widget displays filename for embed syntax', () => {
    const content = '![[diagram.png]] end';
    const { view, cleanup: c } = createTestEditor(content, 20, createRealContext());
    cleanup = c;
    const widgets = view.contentDOM.querySelectorAll('.cm-image-widget');
    expect(widgets.length).toBe(1);
    expect(widgets[0].textContent).toBe('diagram.png');
  });

  it('renders ![[note]] without image extension as wikilink, not image', () => {
    const content = '![[../Lenses/Facilitator - M1 Welcome]] more';
    const { view, cleanup: c } = createTestEditor(content, content.length, createRealContext());
    cleanup = c;
    expect(hasClass(view, 'cm-image-widget')).toBe(false);
    expect(hasClass(view, 'cm-wikilink-widget')).toBe(true);
  });

  it('renders ![[note.md]] as wikilink, not image', () => {
    const content = '![[note.md]] end';
    const { view, cleanup: c } = createTestEditor(content, content.length, createRealContext());
    cleanup = c;
    expect(hasClass(view, 'cm-image-widget')).toBe(false);
    expect(hasClass(view, 'cm-wikilink-widget')).toBe(true);
  });

  it('matches image extensions case-insensitively', () => {
    const content = '![[shot.WEBP]] end';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;
    expect(hasClass(view, 'cm-image-widget')).toBe(true);
  });

  it('treats ![[image.png|alt]] as image despite alias', () => {
    const content = '![[photo.png|caption]] end';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;
    expect(hasClass(view, 'cm-image-widget')).toBe(true);
  });

  it('calls onOpenNewTab on ctrl+click', () => {
    const onClick = vi.fn();
    const onOpenNewTab = vi.fn();
    const { view, cleanup: c } = createTestEditor('[[My Page]] end', 15, {
      onClick,
      onOpenNewTab,
      isResolved: () => true,
    });
    cleanup = c;

    const widget = view.contentDOM.querySelector('.cm-wikilink-widget') as HTMLElement;
    expect(widget).not.toBeNull();
    widget.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
    expect(onOpenNewTab).toHaveBeenCalledWith('My Page', true);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('calls onOpenNewTab on meta+click', () => {
    const onClick = vi.fn();
    const onOpenNewTab = vi.fn();
    const { view, cleanup: c } = createTestEditor('[[My Page]] end', 15, {
      onClick,
      onOpenNewTab,
      isResolved: () => true,
    });
    cleanup = c;

    const widget = view.contentDOM.querySelector('.cm-wikilink-widget') as HTMLElement;
    expect(widget).not.toBeNull();
    widget.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true }));
    expect(onOpenNewTab).toHaveBeenCalledWith('My Page', true);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('calls onOpenNewTab on middle-click', () => {
    const onClick = vi.fn();
    const onOpenNewTab = vi.fn();
    const { view, cleanup: c } = createTestEditor('[[My Page]] end', 15, {
      onClick,
      onOpenNewTab,
      isResolved: () => true,
    });
    cleanup = c;

    const widget = view.contentDOM.querySelector('.cm-wikilink-widget') as HTMLElement;
    expect(widget).not.toBeNull();
    widget.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    expect(onOpenNewTab).toHaveBeenCalledWith('My Page', true);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('calls onClick on plain click (no modifiers)', () => {
    const onClick = vi.fn();
    const onOpenNewTab = vi.fn();
    const { view, cleanup: c } = createTestEditor('[[My Page]] end', 15, {
      onClick,
      onOpenNewTab,
      isResolved: () => true,
    });
    cleanup = c;

    const widget = view.contentDOM.querySelector('.cm-wikilink-widget') as HTMLElement;
    expect(widget).not.toBeNull();
    widget.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onClick).toHaveBeenCalledWith('My Page', true);
    expect(onOpenNewTab).not.toHaveBeenCalled();
  });

  it('updates widget resolved state when metadata changes', () => {
    const content = '[[Target Page]] end';

    // Start with isResolved returning false
    const { view, cleanup: c } = createTestEditor(content, 19, {
      onClick: () => {},
      isResolved: () => false,
    });
    cleanup = c;

    // Widget should be unresolved
    const widget = view.contentDOM.querySelector('.cm-wikilink-widget');
    expect(widget).not.toBeNull();
    expect(widget!.classList.contains('unresolved')).toBe(true);

    // Update context so isResolved returns true
    updateWikilinkContext({
      onClick: () => {},
      isResolved: () => true,
    });

    // Dispatch the metadata changed effect to trigger rebuild
    view.dispatch({
      effects: wikilinkMetadataChanged.of(undefined),
    });

    // Widget should now be resolved (no unresolved class)
    const updatedWidget = view.contentDOM.querySelector('.cm-wikilink-widget');
    expect(updatedWidget).not.toBeNull();
    expect(updatedWidget!.classList.contains('unresolved')).toBe(false);
  });
});

describe('livePreview - markdown links', () => {
  let cleanup: () => void;

  afterEach(() => {
    if (cleanup) cleanup();
  });

  it('replaces [text](url) with widget when cursor is outside', () => {
    const content = '[Example](https://example.com) more';
    const { view, cleanup: c } = createTestEditor(content, 35);
    cleanup = c;

    expect(hasClass(view, 'cm-link-widget')).toBe(true);
  });

  it('shows raw markdown when cursor is inside link', () => {
    const content = '[Example](https://example.com) more';
    // Cursor inside link text
    const { view, cleanup: c } = createTestEditor(content, 5);
    cleanup = c;

    expect(hasClass(view, 'cm-link-widget')).toBe(false);
  });

  it('ends a [text](url) web link with the external-link icon, but not a bare URL or autolink', () => {
    const content = '[Example](https://example.com) and https://a.org and <https://b.org> end';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    const widgets = Array.from(view.contentDOM.querySelectorAll('.cm-link-widget'));
    expect(widgets.map(w => w.querySelector('.cm-link-external-icon') !== null)).toEqual([true, false, false]);
  });

  it('widget displays link text', () => {
    const content = '[Click Here](url) end';
    const { view, cleanup: c } = createTestEditor(content, 20);
    cleanup = c;

    const widgets = view.contentDOM.querySelectorAll('.cm-link-widget');
    expect(widgets.length).toBe(1);
    expect(widgets[0].textContent).toContain('Click Here');
  });

  it('leaves multi-line links raw because view-plugin replace decorations cannot span lines', () => {
    const content = '[Click\nHere](https://example.com) end';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    expect(hasClass(view, 'cm-link-widget')).toBe(false);
    expect(view.state.doc.toString()).toBe(content);
  });
});

describe('livePreview - autolinks (bare URLs)', () => {
  let cleanup: () => void;

  afterEach(() => {
    if (cleanup) cleanup();
  });

  it('replaces bare URL with link widget when cursor is outside', () => {
    const content = 'Visit https://example.com for more';
    const { view, cleanup: c } = createTestEditor(content, 0);
    cleanup = c;

    expect(hasClass(view, 'cm-link-widget')).toBe(true);
  });

  it('shows raw URL when cursor is on autolink', () => {
    const content = 'Visit https://example.com for more';
    // Cursor inside the URL
    const { view, cleanup: c } = createTestEditor(content, 15);
    cleanup = c;

    expect(hasClass(view, 'cm-link-widget')).toBe(false);
  });

  it('replaces angle-bracket autolink with widget when cursor outside', () => {
    const content = 'See <https://example.com> here';
    const { view, cleanup: c } = createTestEditor(content, 0);
    cleanup = c;

    expect(hasClass(view, 'cm-link-widget')).toBe(true);
  });

  it('widget displays URL as text', () => {
    const content = 'Visit https://example.com end';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    const widgets = view.contentDOM.querySelectorAll('.cm-link-widget');
    expect(widgets.length).toBe(1);
    expect(widgets[0].textContent).toContain('https://example.com');
  });
});

describe('livePreview - inline code', () => {
  let cleanup: () => void;

  afterEach(() => {
    if (cleanup) cleanup();
  });

  it('applies inline-code class when cursor is outside', () => {
    const content = 'Use `code` here';
    const { view, cleanup: c } = createTestEditor(content, 15);
    cleanup = c;

    expect(hasClass(view, 'cm-inline-code')).toBe(true);
  });

  it('hides backticks when cursor is outside', () => {
    const content = 'Use `code` here';
    const { view, cleanup: c } = createTestEditor(content, 15);
    cleanup = c;

    expect(hasClass(view, 'cm-hidden-syntax')).toBe(true);
  });

  it('shows backticks when cursor is inside code', () => {
    const content = 'Use `code` here';
    // Cursor inside code
    const { view, cleanup: c } = createTestEditor(content, 6);
    cleanup = c;

    // Inline code styling should persist even when cursor is inside
    expect(hasClass(view, 'cm-inline-code')).toBe(true);
  });
});

describe('livePreview - bullet lists', () => {
  let cleanup: () => void;

  afterEach(() => {
    if (cleanup) cleanup();
  });

  it('replaces bullet marker with dot widget when cursor outside', () => {
    const content = '- item one\n\nParagraph';
    const { view, cleanup: c } = createTestEditor(content, 20);
    cleanup = c;

    expect(hasClass(view, 'cm-bullet')).toBe(true);
  });

  it('shows raw - marker when cursor touches marker', () => {
    // Cursor at position 0 = on the `-` character
    const content = '- item one\n\nParagraph';
    const { view, cleanup: c } = createTestEditor(content, 0);
    cleanup = c;

    expect(hasClass(view, 'cm-bullet')).toBe(false);
  });

  it('updates when cursor moves in and out of marker', () => {
    const content = '- item one\n\nParagraph';
    const { view, cleanup: c } = createTestEditor(content, 20);
    cleanup = c;

    // Initially outside: bullet widget shown
    expect(hasClass(view, 'cm-bullet')).toBe(true);

    // Move cursor onto marker
    moveCursor(view, 0);
    expect(hasClass(view, 'cm-bullet')).toBe(false);

    // Move cursor back outside
    moveCursor(view, 20);
    expect(hasClass(view, 'cm-bullet')).toBe(true);
  });

  it('does not replace ordered list markers', () => {
    const content = '1. first item\n\nParagraph';
    const { view, cleanup: c } = createTestEditor(content, 22);
    cleanup = c;

    expect(hasClass(view, 'cm-bullet')).toBe(false);
  });

  it('handles nested bullet lists', () => {
    const content = '- outer\n  - inner\n\nParagraph';
    const { view, cleanup: c } = createTestEditor(content, 27);
    cleanup = c;

    // Both bullets should be rendered
    expect(countClass(view, 'cm-bullet')).toBe(2);
  });

  it('replaces * and + bullet markers with dot widget', () => {
    const content = '* star item\n+ plus item\n\nParagraph';
    const { view, cleanup: c } = createTestEditor(content, 30);
    cleanup = c;

    expect(countClass(view, 'cm-bullet')).toBe(2);
  });

  it('does not replace bullet marker on task list items', () => {
    // Task list items are handled by the checklist code, not bullet code
    const content = '- [ ] task item\n\nParagraph';
    const { view, cleanup: c } = createTestEditor(content, 25);
    cleanup = c;

    expect(hasClass(view, 'cm-bullet')).toBe(false);
  });

  it('draws •, ◦ and ▪ by nesting depth, as Notion does', () => {
    const { view, cleanup: c } = createTestEditor('- a\n\t- b\n\t\t- c\n\t\t\t- d\n\nend', 26);
    cleanup = c;

    expect(getTextWithClass(view, 'cm-bullet')).toEqual(['•', '◦', '▪', '•']);
  });

  it('draws a nested bullet after a blank line by its depth too', () => {
    const { view, cleanup: c } = createTestEditor('- a\n\n\t- b\n\nend', 12);
    cleanup = c;

    expect(getTextWithClass(view, 'cm-bullet')).toEqual(['•', '◦']);
  });
});

describe('livePreview - spacing: 16px for a blank line, none between lines in a row', () => {
  let cleanup: () => void;

  afterEach(() => {
    if (cleanup) cleanup();
  });

  const lineClasses = (view: EditorView) =>
    [...view.contentDOM.querySelectorAll('.cm-line')].map((line) => line.className);

  it('marks blank lines, but not those in code', () => {
    const content = 'one\n\ntwo\n```\n\n```\nend';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    const blank = lineClasses(view).map((cls) => cls.includes('cm-blank-line'));
    expect(blank).toEqual([false, true, false, false, false, false, false]);
  });

  it('marks a heading that touches text above or below it', () => {
    const content = 'text\n## Touching\nmore\n\n## Apart\n\nend';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    const [touching, apart] = [...view.contentDOM.querySelectorAll('.cm-heading-line')];
    expect(touching.classList.contains('cm-heading-after-text')).toBe(true);
    expect(touching.classList.contains('cm-heading-before-text')).toBe(true);
    expect(apart.classList.contains('cm-heading-after-text')).toBe(false);
    expect(apart.classList.contains('cm-heading-before-text')).toBe(false);
  });

  it('adds no space where a list touches text, or between lines of a paragraph', () => {
    const content = 'intro:\n- a\n  - b\n    - c\nafter\nmore\n\nend';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    const classes = lineClasses(view);
    // Only the blank line (the new paragraph) is marked for space
    expect(classes.map((cls) => cls.includes('cm-blank-line'))).toEqual([false, false, false, false, false, false, true, false]);
    expect(classes.join(' ')).not.toMatch(/cm-list-after-text|cm-list-before-text|cm-text-before-text/);
  });

  it('puts numbered list markers in their column', () => {
    const content = '1. one\n2. two\n\nend';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    expect(getTextWithClass(view, 'cm-list-number')).toEqual(['1.', '2.']);
  });
});

describe('livePreview - strikethrough', () => {
  let view: EditorView | null = null;

  afterEach(() => {
    view?.destroy();
    view = null;
  });

  // GFM, as Editor.tsx parses: the test helper's CommonMark has no ~~
  function create(content: string, cursorPos: number) {
    view = new EditorView({
      state: EditorState.create({
        doc: content,
        selection: { anchor: cursorPos },
        extensions: [markdown({ base: markdownLanguage }), livePreview()],
      }),
      parent: document.body,
    });
    return view;
  }

  const content = 'a ~~gone~~ b\n\nend';

  it('hides the ~~ marks while the cursor is elsewhere, as for * and _', () => {
    create(content, content.length);
    expect(getTextWithClass(view!, 'cm-hidden-syntax')).toEqual(['~~', '~~']);
  });

  it('shows them while the cursor is in the struck-through text', () => {
    create(content, content.indexOf('gone'));
    expect(getTextWithClass(view!, 'cm-hidden-syntax')).toEqual([]);
  });
});

describe('livePreview - Obsidian bullet compatibility', () => {
  // Obsidian rules:
  // - Indent 0: always starts a new bullet list
  // - Indent > 0: only valid if the previous non-blank line is itself a bullet
  // - Max indent jump of +1 from the previous bullet's indent
  // - Blank lines are completely ignored (don't reset context)
  // - Non-blank non-bullet lines reset the context entirely
  //
  // Tests use tabs for indentation (Obsidian's format).

  let cleanup: () => void;

  afterEach(() => {
    if (cleanup) cleanup();
  });

  // --- Should render as bullets ---

  it('indent 0 always renders as bullet', () => {
    const { view, cleanup: c } = createTestEditor('- hello\n\nend', 10);
    cleanup = c;
    expect(countClass(view, 'cm-bullet')).toBe(1);
  });

  it('valid +1 indent chain renders both bullets', () => {
    const { view, cleanup: c } = createTestEditor('- outer\n\t- inner\n\nend', 18);
    cleanup = c;
    expect(countClass(view, 'cm-bullet')).toBe(2);
  });

  it('deep valid chain (+1 at each level) renders all bullets', () => {
    const { view, cleanup: c } = createTestEditor('- a\n\t- b\n\t\t- c\n\t\t\t- d\n\nend', 26);
    cleanup = c;
    expect(countClass(view, 'cm-bullet')).toBe(4);
  });

  it('blank lines between bullets do not break the chain', () => {
    const { view, cleanup: c } = createTestEditor('- a\n\n\t- b\n\nend', 12);
    cleanup = c;
    expect(countClass(view, 'cm-bullet')).toBe(2);
  });

  it('many blank lines between bullets do not break the chain', () => {
    const { view, cleanup: c } = createTestEditor('- a\n\n\n\n\t- b\n\nend', 14);
    cleanup = c;
    expect(countClass(view, 'cm-bullet')).toBe(2);
  });

  it('dedent is allowed (going back to lower indent)', () => {
    const { view, cleanup: c } = createTestEditor('- a\n\t- b\n- c\n\nend', 14);
    cleanup = c;
    expect(countClass(view, 'cm-bullet')).toBe(3);
  });

  it('dedent then re-indent renders all bullets', () => {
    const { view, cleanup: c } = createTestEditor('- a\n\t- b\n\t\t- c\n\t- d\n- e\n\nend', 26);
    cleanup = c;
    expect(countClass(view, 'cm-bullet')).toBe(5);
  });

  // --- Should NOT render as bullets ---

  it('indented bullet after non-bullet text does not render', () => {
    const { view, cleanup: c } = createTestEditor('hello\n\t- item\n\nend', 16);
    cleanup = c;
    expect(countClass(view, 'cm-bullet')).toBe(0);
  });

  it('indented bullet after non-bullet text with blank line does not render', () => {
    const { view, cleanup: c } = createTestEditor('hello\n\n\t- item\n\nend', 17);
    cleanup = c;
    expect(countClass(view, 'cm-bullet')).toBe(0);
  });

  it('indent jump > 1 from previous bullet does not render deeper bullet', () => {
    const { view, cleanup: c } = createTestEditor('- a\n\t\t\t- b\n\nend', 14);
    cleanup = c;
    expect(countClass(view, 'cm-bullet')).toBe(1);
  });

  it('non-bullet text breaks the chain', () => {
    const { view, cleanup: c } = createTestEditor('- a\nhello\n\t- b\n\nend', 17);
    cleanup = c;
    expect(countClass(view, 'cm-bullet')).toBe(1);
  });

  it('non-bullet text breaks chain even with blank lines after', () => {
    const { view, cleanup: c } = createTestEditor('- a\nhello\n\n\t- b\n\nend', 18);
    cleanup = c;
    expect(countClass(view, 'cm-bullet')).toBe(1);
  });

  it('deep indent after non-bullet text does not render (lezer false positive)', () => {
    const { view, cleanup: c } = createTestEditor('some text\n\n\t\t\t\t- deep\n\nend', 23);
    cleanup = c;
    expect(countClass(view, 'cm-bullet')).toBe(0);
  });

  // --- Mixed scenarios ---

  it('chain broken then new list starts at indent 0', () => {
    const { view, cleanup: c } = createTestEditor('- a\nhello\n- b\n\t- c\n\nend', 21);
    cleanup = c;
    expect(countClass(view, 'cm-bullet')).toBe(3);
  });

  it('multiple independent lists separated by text', () => {
    const { view, cleanup: c } = createTestEditor('- first\n\nsome text\n\n- second\n\nend', 30);
    cleanup = c;
    expect(countClass(view, 'cm-bullet')).toBe(2);
  });
});

describe('livePreview - fenced code blocks', () => {
  let cleanup: () => void;

  afterEach(() => {
    if (cleanup) cleanup();
  });

  it('applies cm-code-block line class to code lines when cursor outside', () => {
    const content = 'before\n```\ncode line\n```\nafter';
    const { view, cleanup: c } = createTestEditor(content, 0);
    cleanup = c;

    expect(hasClass(view, 'cm-code-block')).toBe(true);
  });

  it('labels the box with its language while the cursor is outside it, as Notion does', () => {
    const content = 'before\n```ts\nconst x = 1;\n```\nafter';
    const { view, cleanup: c } = createTestEditor(content, 0);
    cleanup = c;

    expect(getTextWithClass(view, 'cm-code-language')).toEqual(['TypeScript']);
    expect(hasClass(view, 'cm-code-block')).toBe(true);
    moveCursor(view, content.indexOf('const'));
    expect(getTextWithClass(view, 'cm-code-language')).toEqual([]);
  });

  it('marks the first and last lines, for the box\'s round corners', () => {
    const content = 'before\n```\ncode line\n```\nafter';
    const { view, cleanup: c } = createTestEditor(content, 0);
    cleanup = c;

    const lines = [...view.contentDOM.querySelectorAll('.cm-code-block')];
    expect(lines.map((line) => [line.classList.contains('cm-code-block-first'), line.classList.contains('cm-code-block-last')]))
      .toEqual([[true, false], [false, false], [false, true]]);
  });

  it('applies cm-code-block line class when cursor inside too', () => {
    const content = 'before\n```\ncode line\n```\nafter';
    // Cursor inside the code block on "code line"
    const { view, cleanup: c } = createTestEditor(content, 12);
    cleanup = c;

    expect(hasClass(view, 'cm-code-block')).toBe(true);
  });

  it('hides opening fence markers when cursor outside', () => {
    const content = 'before\n```\ncode line\n```\nafter';
    const { view, cleanup: c } = createTestEditor(content, 0);
    cleanup = c;

    expect(hasClass(view, 'cm-hidden-syntax')).toBe(true);
  });

  it('hides closing fence markers when cursor outside', () => {
    const content = 'before\n```\ncode line\n```\nafter';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    // Both opening and closing fences hidden = at least 2 hidden elements
    expect(countClass(view, 'cm-hidden-syntax')).toBeGreaterThanOrEqual(2);
  });

  it('hides language info when cursor outside', () => {
    const content = 'before\n```javascript\ncode line\n```\nafter';
    const { view, cleanup: c } = createTestEditor(content, 0);
    cleanup = c;

    // Language info + fence markers should all be hidden
    expect(hasClass(view, 'cm-hidden-syntax')).toBe(true);
  });

  it('shows fence markers when cursor inside code block', () => {
    const content = 'before\n```\ncode line\n```\nafter';
    // Cursor on "code line"
    const { view, cleanup: c } = createTestEditor(content, 12);
    cleanup = c;

    // Fence markers should NOT be hidden
    expect(countClass(view, 'cm-hidden-syntax')).toBe(0);
  });

  it('cursor moving in/out toggles fence visibility', () => {
    const content = 'before\n```\ncode line\n```\nafter';
    const { view, cleanup: c } = createTestEditor(content, 0);
    cleanup = c;

    // Initially outside: fences hidden
    expect(countClass(view, 'cm-hidden-syntax')).toBeGreaterThan(0);

    // Move cursor inside code block
    moveCursor(view, 12);
    expect(countClass(view, 'cm-hidden-syntax')).toBe(0);

    // Move cursor back outside
    moveCursor(view, 0);
    expect(countClass(view, 'cm-hidden-syntax')).toBeGreaterThan(0);
  });

  it('code block with no language info', () => {
    const content = 'before\n```\nplain code\n```\nafter';
    const { view, cleanup: c } = createTestEditor(content, 0);
    cleanup = c;

    expect(hasClass(view, 'cm-code-block')).toBe(true);
    expect(hasClass(view, 'cm-hidden-syntax')).toBe(true);
  });

  it('multiple code blocks styled independently', () => {
    const content = '```\nblock1\n```\ntext\n```\nblock2\n```';
    const { view, cleanup: c } = createTestEditor(content, content.indexOf('text'));
    cleanup = c;

    // Both blocks get cm-code-block lines
    // block1 has 3 lines, block2 has 3 lines = at least 6 code-block lines
    expect(countClass(view, 'cm-code-block')).toBeGreaterThanOrEqual(6);
  });

  it('inline code still works alongside fenced code blocks', () => {
    const content = 'Use `inline` here\n```\nfenced\n```\nmore';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    expect(hasClass(view, 'cm-inline-code')).toBe(true);
    expect(hasClass(view, 'cm-code-block')).toBe(true);
  });
});

describe('livePreview - inline images', () => {
  let cleanup: () => void;

  afterEach(() => {
    if (cleanup) cleanup();
  });

  it('replaces ![alt](url) with image widget when cursor outside', () => {
    const content = '![photo](https://example.com/img.png) more';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    expect(hasClass(view, 'cm-image-widget')).toBe(true);
  });

  it('shows raw markdown when cursor is inside image syntax', () => {
    const content = '![photo](https://example.com/img.png) more';
    // Cursor inside the image syntax
    const { view, cleanup: c } = createTestEditor(content, 5);
    cleanup = c;

    expect(hasClass(view, 'cm-image-widget')).toBe(false);
  });

  it('widget contains img element with correct src and alt', () => {
    const content = '![my alt](https://example.com/pic.jpg) end';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    const img = view.contentDOM.querySelector('.cm-image-preview') as HTMLImageElement | null;
    expect(img).not.toBeNull();
    expect(img!.src).toBe('https://example.com/pic.jpg');
    expect(img!.alt).toBe('my alt');
  });

  it('handles empty alt text ![](url)', () => {
    const content = '![](https://example.com/img.png) end';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    expect(hasClass(view, 'cm-image-widget')).toBe(true);
    const img = view.contentDOM.querySelector('.cm-image-preview') as HTMLImageElement | null;
    expect(img).not.toBeNull();
    expect(img!.alt).toBe('');
  });

  it('shows fallback for non-http URLs', () => {
    const content = '![alt](data:image/png;base64,abc) end';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    expect(hasClass(view, 'cm-image-widget')).toBe(true);
    expect(hasClass(view, 'cm-image-error')).toBe(true);
    // No actual img element should be rendered
    const img = view.contentDOM.querySelector('.cm-image-preview');
    expect(img).toBeNull();
  });

  it('does not interfere with regular links', () => {
    const content = '[text](https://example.com) end';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    expect(hasClass(view, 'cm-image-widget')).toBe(false);
    expect(hasClass(view, 'cm-link-widget')).toBe(true);
  });

  it('renders ![[file.png]] wikilink embeds as image widgets', () => {
    const content = '![[my-image.png]] end';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    expect(hasClass(view, 'cm-image-widget')).toBe(true);
    expect(hasClass(view, 'cm-wikilink-widget')).toBe(false);
  });

  it('finds an embedded image where the course site does: a bare name in attachments/, ../ dropped', () => {
    const image = { id: 'img-1', type: 'image', version: 0, hash: 'h1' } as const;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {}))); // the blob never loads
    updateImageEmbedContext({
      metadata: { '/Lens Edu/attachments/fig.png': image, '/Lens Edu/root.png': { ...image, id: 'img-2' } },
      relayId: 'relay',
      currentFilePath: '/Lens Edu/Lenses/L.md',
    });
    try {
      for (const [content, found] of [
        ['![[fig.png]] end', true],
        ['![[../attachments/fig.png|alt]] end', true],
        ['![[attachments/fig.png]] end', true],
        ['![[root.png]] end', true], // where it was looked for before: the folder root
        ['![[missing.png]] end', false],
      ] as const) {
        const { view, cleanup: c } = createTestEditor(content, content.length);
        expect(hasClass(view, 'cm-image-error'), content).toBe(!found);
        c();
      }
    } finally {
      updateImageEmbedContext(undefined);
      vi.unstubAllGlobals();
    }
  });

  it('cursor move toggles between widget and raw markdown', () => {
    const content = '![photo](https://example.com/img.png) text';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    // Initially outside: image widget shown
    expect(hasClass(view, 'cm-image-widget')).toBe(true);

    // Move cursor inside image syntax
    moveCursor(view, 5);
    expect(hasClass(view, 'cm-image-widget')).toBe(false);

    // Move cursor back outside
    moveCursor(view, content.length);
    expect(hasClass(view, 'cm-image-widget')).toBe(true);
  });

  it('handles image with title ![alt](url "title")', () => {
    const content = '![photo](https://example.com/img.png "A title") end';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    expect(hasClass(view, 'cm-image-widget')).toBe(true);
    const img = view.contentDOM.querySelector('.cm-image-preview') as HTMLImageElement | null;
    expect(img).not.toBeNull();
    expect(img!.src).toBe('https://example.com/img.png');
  });

  it('leaves multi-line images raw because view-plugin replace decorations cannot span lines', () => {
    const content = '![photo\ncaption](https://example.com/img.png) end';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    expect(hasClass(view, 'cm-image-widget')).toBe(false);
    expect(view.state.doc.toString()).toBe(content);
  });
});

describe('livePreview - checklists', () => {
  let cleanup: () => void;

  afterEach(() => {
    if (cleanup) cleanup();
  });

  it('replaces unchecked task with checkbox widget when cursor outside', () => {
    const content = '- [ ] buy milk\n\nParagraph';
    const { view, cleanup: c } = createTestEditor(content, 24);
    cleanup = c;

    expect(hasClass(view, 'cm-checkbox')).toBe(true);
  });

  it('replaces checked task with checked checkbox when cursor outside', () => {
    const content = '- [x] buy milk\n\nParagraph';
    const { view, cleanup: c } = createTestEditor(content, 24);
    cleanup = c;

    const checkbox = view.contentDOM.querySelector('.cm-checkbox') as HTMLInputElement | null;
    expect(checkbox).not.toBeNull();
    expect(checkbox!.checked).toBe(true);
  });

  it('treats uppercase [X] as checked', () => {
    const content = '- [X] uppercase check\n\nParagraph';
    const { view, cleanup: c } = createTestEditor(content, 30);
    cleanup = c;

    const checkbox = view.contentDOM.querySelector('.cm-checkbox') as HTMLInputElement | null;
    expect(checkbox).not.toBeNull();
    expect(checkbox!.checked).toBe(true);
    expect(hasClass(view, 'cm-task-completed')).toBe(true);
  });

  // Markdown reads `4. [ ] text` as a task, but only bullets get a checkbox.
  // One here once overlapped the number's mark, which threw and took all live
  // preview off the page.
  it.each(['[ ]', '[x]'])('shows %s in a numbered item as plain text, and the rest of the page formatted', (marker) => {
    const content = `## Before\n\n1. one\n2. ${marker} two\n\n## After\n\nend`;
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    expect(countClass(view, 'cm-heading-2-line')).toBe(2);
    expect(countClass(view, 'cm-checkbox')).toBe(0);
    expect(countClass(view, 'cm-task-completed')).toBe(0);
    expect(getTextWithClass(view, 'cm-list-number')).toEqual(['1.', '2.']);
    expect(view.contentDOM.textContent).toContain(`2. ${marker} two`);
  });

  // Markdown reads the `-` as underlining a heading, the editor as a bullet:
  // two decorations from the same position, which also threw
  it('keeps the page formatted with an empty bullet right under a line of text', () => {
    const content = '## Before\n\nSome text\n- \n\nend';
    const { view, cleanup: c } = createTestEditor(content, content.length);
    cleanup = c;

    expect(countClass(view, 'cm-heading-2-line')).toBe(1);
  });

  it('shows raw [ ] when cursor touches checkbox marker', () => {
    const content = '- [ ] buy milk\n\nParagraph';
    // Cursor at position 2 = on the `[` character
    const { view, cleanup: c } = createTestEditor(content, 2);
    cleanup = c;

    expect(hasClass(view, 'cm-checkbox')).toBe(false);
  });

  it('reveals raw markdown when cursor is right after ] (position 5, touching)', () => {
    const content = '- [ ] buy milk\n\nParagraph';
    // Position 5 = right after `]`, directly touching the marker
    const { view, cleanup: c } = createTestEditor(content, 5);
    cleanup = c;

    expect(hasClass(view, 'cm-checkbox')).toBe(false);
  });

  it('keeps checkbox rendered when cursor is on trailing space (position 6, not touching)', () => {
    const content = '- [ ] buy milk\n\nParagraph';
    // Position 6 = after the space following `]`, one space away from marker
    const { view, cleanup: c } = createTestEditor(content, 6);
    cleanup = c;

    expect(hasClass(view, 'cm-checkbox')).toBe(true);
  });

  it('applies strikethrough to completed task text', () => {
    const content = '- [x] done task\n\nParagraph';
    const { view, cleanup: c } = createTestEditor(content, 25);
    cleanup = c;

    expect(hasClass(view, 'cm-task-completed')).toBe(true);
  });

  it('no strikethrough on unchecked task text', () => {
    const content = '- [ ] pending task\n\nParagraph';
    const { view, cleanup: c } = createTestEditor(content, 27);
    cleanup = c;

    expect(hasClass(view, 'cm-task-completed')).toBe(false);
  });

  it('checkbox click toggles [ ] to [x]', () => {
    const content = '- [ ] buy milk\n\nParagraph';
    const { view, cleanup: c } = createTestEditor(content, 24);
    cleanup = c;

    const checkbox = view.contentDOM.querySelector('.cm-checkbox') as HTMLInputElement;
    expect(checkbox).not.toBeNull();

    // Click the checkbox
    checkbox.click();

    // Document should now contain [x]
    expect(view.state.doc.toString()).toContain('- [x] buy milk');
  });

  it('checkbox click toggles [x] to [ ]', () => {
    const content = '- [x] buy milk\n\nParagraph';
    const { view, cleanup: c } = createTestEditor(content, 24);
    cleanup = c;

    const checkbox = view.contentDOM.querySelector('.cm-checkbox') as HTMLInputElement;
    expect(checkbox).not.toBeNull();

    // Click the checkbox
    checkbox.click();

    // Document should now contain [ ]
    expect(view.state.doc.toString()).toContain('- [ ] buy milk');
  });

  it('toggle preserves surrounding text', () => {
    const content = '- [ ] buy milk\n- [x] eggs\n\nEnd';
    const { view, cleanup: c } = createTestEditor(content, 30);
    cleanup = c;

    // Toggle the first checkbox
    const checkboxes = view.contentDOM.querySelectorAll('.cm-checkbox') as NodeListOf<HTMLInputElement>;
    expect(checkboxes.length).toBe(2);

    checkboxes[0].click();

    const doc = view.state.doc.toString();
    expect(doc).toContain('- [x] buy milk');
    expect(doc).toContain('- [x] eggs');
    expect(doc).toContain('End');
  });
});

describe('livePreview - callouts', () => {
  let cleanup: () => void;

  afterEach(() => {
    if (cleanup) cleanup();
  });

  const TIP = '> [!tip] Writing good outcomes\n> Good outcomes are specific.\n\nAfter';
  const AFTER = TIP.length;

  it('parses the header, mapping aliases and unknown types', () => {
    expect(parseCalloutHeader('> [!tip] Writing good outcomes')).toEqual({
      type: 'tip', title: 'Writing good outcomes', markerFrom: 2, markerTo: 9, defaultTitle: 'Tip',
    });
    expect(parseCalloutHeader('> [!HINT]- Folded')).toMatchObject({ type: 'tip', title: 'Folded', markerTo: 11 });
    expect(parseCalloutHeader('>[!mystery]')).toMatchObject({ type: 'note', title: '', defaultTitle: 'Mystery' });
    expect(parseCalloutHeader('> plain quote')).toBeNull();
    expect(parseCalloutHeader('> [link] text')).toBeNull();
  });

  it('marks every line of the callout with its type', () => {
    const { view, cleanup: c } = createTestEditor(TIP, AFTER);
    cleanup = c;
    expect(countClass(view, 'cm-callout-tip')).toBe(2);
    expect(countClass(view, 'cm-callout-first')).toBe(1);
    expect(countClass(view, 'cm-callout-last')).toBe(1);
  });

  it('styles each built-in type and falls back to note', () => {
    for (const [type, cls] of [['info', 'cm-callout-info'], ['warning', 'cm-callout-warning'], ['note', 'cm-callout-note'], ['whatever', 'cm-callout-note']]) {
      const doc = `> [!${type}] Title\n> Body\n\nAfter`;
      const { view, cleanup: c } = createTestEditor(doc, doc.length);
      try {
        expect(hasClass(view, cls)).toBe(true);
      } finally {
        c();
      }
    }
  });

  it('detects callouts that start inside a list item', () => {
    for (const doc of ['- > [!tip] In a bullet\n  > Body\n\nAfter', '1. > [!warning] In a numbered item\n   > Body\n\nAfter']) {
      const { view, cleanup: c } = createTestEditor(doc, doc.length);
      try {
        expect(hasClass(view, 'cm-callout')).toBe(true);
        expect(hasClass(view, 'cm-callout-icon')).toBe(true);
        expect(view.contentDOM.textContent).not.toContain('[!');
      } finally {
        c();
      }
    }
  });

  it('leaves plain blockquotes alone', () => {
    const doc = '> Just a quote\n\nAfter';
    const { view, cleanup: c } = createTestEditor(doc, doc.length);
    cleanup = c;
    expect(hasClass(view, 'cm-blockquote')).toBe(true);
    expect(hasClass(view, 'cm-callout')).toBe(false);
  });

  it('hides the marker when the cursor is outside, shows it when inside', () => {
    const { view, cleanup: c } = createTestEditor(TIP, AFTER);
    cleanup = c;
    expect(hasClass(view, 'cm-callout-icon')).toBe(true);
    expect(view.contentDOM.textContent).not.toContain('[!tip]');
    expect(getTextWithClass(view, 'cm-callout-title')).toEqual(['Writing good outcomes']);

    moveCursor(view, 40);
    expect(hasClass(view, 'cm-callout-icon')).toBe(false);
    expect(view.contentDOM.textContent).toContain('[!tip]');
  });

  it('shows the type as title when the callout has none', () => {
    const doc = '> [!warning]\n> Body\n\nAfter';
    const { view, cleanup: c } = createTestEditor(doc, doc.length);
    cleanup = c;
    expect(getTextWithClass(view, 'cm-callout-title')).toEqual(['Warning']);
  });
});

describe('livePreview - following a raw wikilink', () => {
  let cleanup: () => void;
  afterEach(() => {
    if (cleanup) cleanup();
    updateWikilinkContext(undefined);
  });

  it('finds the target at a position, without the alias, ends included', () => {
    const content = 'see [[../Notes/Idea|the idea]] here';
    const { view, cleanup: c } = createTestEditor(content, 0);
    cleanup = c;
    const from = content.indexOf('[[');
    const to = content.indexOf(']]') + 2;
    expect(wikilinkTargetAt(view.state, from + 3)).toBe('../Notes/Idea');
    expect(wikilinkTargetAt(view.state, to)).toBe('../Notes/Idea');
    expect(wikilinkTargetAt(view.state, to, true)).toBeNull();
    expect(wikilinkTargetAt(view.state, 1)).toBeNull();
  });

  it('Mod-Enter in a wikilink opens it in a new tab', () => {
    const onOpenNewTab = vi.fn();
    const content = 'a [[Missing Page]] b';
    const { view, cleanup: c } = createTestEditor(content, 6, {
      onClick: () => {}, onOpenNewTab, isResolved: () => false,
    });
    cleanup = c;
    const handled = runScopeHandlers(view, new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true }), 'editor');
    expect(handled).toBe(true);
    expect(onOpenNewTab).toHaveBeenCalledWith('Missing Page', true);
  });

  it('Mod-Enter in a wikilink inside a suggestion is left to accepting it', () => {
    const onOpenNewTab = vi.fn();
    const content = 'a {++see [[Topic]]++} b';
    const { view, cleanup: c } = createTestEditor(content, content.indexOf('Topic') + 1, {
      onClick: () => {}, onOpenNewTab, isResolved: () => false,
    }, [criticMarkupExtension()]);
    cleanup = c;
    const handled = runScopeHandlers(view, new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true }), 'editor');
    expect(handled).toBe(true);
    expect(onOpenNewTab).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe('a see [[Topic]] b');
  });

  it('Mod-Enter outside a wikilink is left to other bindings', () => {
    const onOpenNewTab = vi.fn();
    const { view, cleanup: c } = createTestEditor('a [[Page]] b', 0, {
      onClick: () => {}, onOpenNewTab, isResolved: () => true,
    });
    cleanup = c;
    const handled = runScopeHandlers(view, new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true }), 'editor');
    expect(handled).toBe(false);
    expect(onOpenNewTab).not.toHaveBeenCalled();
  });
});

describe('livePreview - a new line from Enter', () => {
  let cleanup: () => void;
  afterEach(() => cleanup?.());

  const enter = (view: EditorView) => {
    const at = view.state.selection.main.head;
    view.dispatch({ changes: { from: at, insert: '\n' }, selection: { anchor: at + 1 }, userEvent: 'input' });
  };
  const lineClasses = (view: EditorView) =>
    [...view.contentDOM.querySelectorAll('.cm-line')].map((l) => `${l.textContent}|${l.className}`);

  it('is drawn as the line of text it will be, so typing moves nothing', () => {
    const doc = 'Topics to see:\n\nBelow.';
    const { view, cleanup: c } = createTestEditor(doc, 'Topics to see:'.length);
    cleanup = c;
    enter(view);
    let lines = lineClasses(view);
    // A full line, not a 16px blank line
    expect(lines[1]).not.toContain('cm-blank-line');

    view.dispatch({ changes: { from: view.state.selection.main.head, insert: 'hi' }, userEvent: 'input.type' });
    lines = lineClasses(view);
    expect(lines[1]).toMatch(/^hi\|/);
    expect(lines[1]).not.toContain('cm-blank-line');
  });

  it('with text under it (Enter mid-paragraph or after a heading), is a full line too', () => {
    const { view, cleanup: c } = createTestEditor('## Ideas\nTopics to see.', '## Ideas'.length);
    cleanup = c;
    enter(view);
    const lines = lineClasses(view);
    // The heading keeps its space below, as over text
    expect(lines[0]).toContain('cm-heading-before-text');
    expect(lines[1]).not.toContain('cm-blank-line');
  });

  it('leaves a blank line between paragraphs as it is when the cursor only passes it', () => {
    const { view, cleanup: c } = createTestEditor('One.\n\nTwo.', 0);
    cleanup = c;
    moveCursor(view, 'One.\n'.length);
    const lines = lineClasses(view);
    expect(lines[1]).toContain('cm-blank-line');
  });
});
