// src/components/Editor/extensions/criticmarkup.test.ts
import { describe, it, expect, afterEach } from 'vitest';
import { EditorState, Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';
import { createCriticMarkupEditor, createCriticMarkupEditorWithSelection, createCriticMarkupEditorWithSourceMode, hasClass, moveCursor } from '../../../test/codemirror-helpers';
import { criticMarkupExtension, criticMarkupField, toggleSuggestionMode, suggestionModeField, commentClickCallback, setFocusedComment } from './criticmarkup';
import { toggleSourceMode } from './livePreview';

/** No CriticMarkup delimiter is on the page (they are replaced, leaving no element). */
function delimitersHidden(view: EditorView): boolean {
  const text = view.contentDOM.textContent ?? '';
  return !/\{\+\+|\+\+\}|\{--|--\}|\{~~|~~\}|\{==|==\}/.test(text);
}

describe('CriticMarkup Extension', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    if (cleanup) cleanup();
  });

  describe('StateField', () => {
    it('parses CriticMarkup ranges from document', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello {++world++} end',
        21
      );
      cleanup = c;

      const ranges = view.state.field(criticMarkupField);

      expect(ranges).toHaveLength(1);
      expect(ranges[0].type).toBe('addition');
    });

    it('updates ranges when document changes', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello {++world++} end',
        21
      );
      cleanup = c;

      // Initially one addition
      let ranges = view.state.field(criticMarkupField);
      expect(ranges).toHaveLength(1);

      // Add a deletion
      view.dispatch({
        changes: { from: 21, insert: ' {--removed--}' },
      });

      ranges = view.state.field(criticMarkupField);
      expect(ranges).toHaveLength(2);
      expect(ranges[1].type).toBe('deletion');
    });

    it('returns empty array when no CriticMarkup in document', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello world',
        5
      );
      cleanup = c;

      const ranges = view.state.field(criticMarkupField);
      expect(ranges).toHaveLength(0);
    });

    it('parses all markup types', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        '{++added++} {--deleted--} {~~old~>new~~} {>>comment<<} {==highlight==}',
        0
      );
      cleanup = c;

      const ranges = view.state.field(criticMarkupField);
      expect(ranges).toHaveLength(5);
      expect(ranges.map(r => r.type)).toEqual([
        'addition',
        'deletion',
        'substitution',
        'comment',
        'highlight',
      ]);
    });
  });

  describe('Decorations', () => {
    it('applies cm-addition class to additions', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello {++world++} end',
        21
      );
      cleanup = c;

      expect(hasClass(view, 'cm-addition')).toBe(true);
    });

    it('applies cm-deletion class to deletions', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello {--removed--} end',
        23
      );
      cleanup = c;

      expect(hasClass(view, 'cm-deletion')).toBe(true);
    });

    it('applies cm-highlight class to highlights', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello {==important==} end',
        25
      );
      cleanup = c;

      expect(hasClass(view, 'cm-highlight')).toBe(true);
    });

    it('replaces comments with badge (no cm-comment class in live preview)', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello {>>note<<} end',
        20
      );
      cleanup = c;

      // Comments are now replaced with badges, not styled with cm-comment
      expect(hasClass(view, 'cm-comment')).toBe(false);
      expect(hasClass(view, 'cm-comment-badge')).toBe(true);
    });

    it('applies cm-substitution class to substitutions', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello {~~old~>new~~} end',
        24
      );
      cleanup = c;

      expect(hasClass(view, 'cm-substitution')).toBe(true);
    });
  });

  describe('Live Preview', () => {
    it('hides markup syntax when cursor is outside', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello {++world++} end',
        21 // cursor at "end"
      );
      cleanup = c;

      // The {++ and ++} should be hidden
      expect(delimitersHidden(view)).toBe(true);
    });

    it('always hides markup syntax regardless of cursor position', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello {++world++} end',
        10 // cursor inside "world"
      );
      cleanup = c;

      // Delimiters are always hidden, even when cursor is inside
      expect(delimitersHidden(view)).toBe(true);
    });

    it('keeps syntax hidden when cursor moves in and out', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello {++world++} end',
        21 // start outside
      );
      cleanup = c;

      // Outside - syntax hidden
      expect(delimitersHidden(view)).toBe(true);

      // Move cursor inside
      moveCursor(view, 10);

      // Still hidden - delimiters always hidden in live preview
      expect(delimitersHidden(view)).toBe(true);

      // Move cursor back outside
      moveCursor(view, 21);

      // Still hidden
      expect(delimitersHidden(view)).toBe(true);
    });

    it('keeps a delimiter that spans a line break as a hidden span (a plugin cannot replace a line break)', () => {
      const { view, cleanup: c } = createCriticMarkupEditor('{++{"author":"A"\n}@@x++} end', 0);
      cleanup = c;
      expect(view.contentDOM.querySelector('.cm-hidden-syntax')).not.toBeNull();
      expect(view.contentDOM.querySelector('.cm-addition')?.textContent).toBe('x');
    });

    it('hides metadata and @@ when cursor is outside (metadata-aware)', () => {
      // With metadata: {++{"author":"alice"}@@content++}
      const { view, cleanup: c } = createCriticMarkupEditor(
        '{++{"author":"alice"}@@hello++} end',
        35 // cursor at "end"
      );
      cleanup = c;

      // The entire {++{"author":"alice"}@@ prefix and ++} suffix should be hidden
      // Only "hello" should be visible with cm-addition styling
      expect(delimitersHidden(view)).toBe(true);
      expect(view.contentDOM.textContent).not.toContain('alice');

      // The visible content should just be "hello"
      const additionElements = view.contentDOM.querySelectorAll('.cm-addition');
      expect(additionElements.length).toBe(1);
      expect(additionElements[0].textContent).toBe('hello');
    });
  });

  describe('Suggestion Mode', () => {
    describe('mode toggle', () => {
      it('starts in editing mode by default', () => {
        const { view, cleanup: c } = createCriticMarkupEditor('hello', 5);
        cleanup = c;

        const isSuggestionMode = view.state.field(suggestionModeField);
        expect(isSuggestionMode).toBe(false);
      });

      it('can toggle to suggestion mode', () => {
        const { view, cleanup: c } = createCriticMarkupEditor('hello', 5);
        cleanup = c;

        view.dispatch({ effects: toggleSuggestionMode.of(true) });

        const isSuggestionMode = view.state.field(suggestionModeField);
        expect(isSuggestionMode).toBe(true);
      });

      it('can toggle back to editing mode', () => {
        const { view, cleanup: c } = createCriticMarkupEditor('hello', 5);
        cleanup = c;

        view.dispatch({ effects: toggleSuggestionMode.of(true) });
        view.dispatch({ effects: toggleSuggestionMode.of(false) });

        const isSuggestionMode = view.state.field(suggestionModeField);
        expect(isSuggestionMode).toBe(false);
      });
    });

    describe('wrapping insertions', () => {
      it('wraps inserted text in addition markup when suggestion mode is ON', () => {
        const { view, cleanup: c } = createCriticMarkupEditor('hello', 5);
        cleanup = c;

        // Enable suggestion mode
        view.dispatch({ effects: toggleSuggestionMode.of(true) });

        // Insert text (annotate as user input so suggestion filter activates)
        view.dispatch({
          changes: { from: 5, insert: ' world' },
          annotations: Transaction.userEvent.of('input'),
        });

        const doc = view.state.doc.toString();
        expect(doc).toMatch(/\{\+\+.*@@ world\+\+\}/);
      });

      it('does NOT wrap insertions when suggestion mode is OFF', () => {
        const { view, cleanup: c } = createCriticMarkupEditor('hello', 5);
        cleanup = c;

        // Suggestion mode is OFF by default
        view.dispatch({
          changes: { from: 5, insert: ' world' },
        });

        const doc = view.state.doc.toString();
        expect(doc).toBe('hello world');
      });

      it('includes metadata in wrapped insertion', () => {
        const { view, cleanup: c } = createCriticMarkupEditor('hello', 5);
        cleanup = c;

        view.dispatch({ effects: toggleSuggestionMode.of(true) });
        view.dispatch({
          changes: { from: 5, insert: 'X' },
          annotations: Transaction.userEvent.of('input'),
        });

        const doc = view.state.doc.toString();
        // Should have JSON metadata with author and timestamp
        expect(doc).toMatch(/\{\+\+\{.*"author".*\}@@X\+\+\}/);
        expect(doc).toMatch(/\{\+\+\{.*"timestamp".*\}@@X\+\+\}/);
      });

      it('continuous typing extends existing addition (not per-character)', () => {
        const { view, cleanup: c } = createCriticMarkupEditor('hello', 5);
        cleanup = c;

        view.dispatch({ effects: toggleSuggestionMode.of(true) });

        // Type 'h'
        view.dispatch({ changes: { from: 5, insert: 'h' }, annotations: Transaction.userEvent.of('input') });

        // Get cursor position - should be inside the addition
        const cursorPos = view.state.selection.main.head;

        // Type 'i' at cursor position
        view.dispatch({ changes: { from: cursorPos, insert: 'i' }, annotations: Transaction.userEvent.of('input') });

        const doc = view.state.doc.toString();

        // Should have ONE addition with "hi", not two separate ones
        const additionMatches = doc.match(/\{\+\+/g);
        expect(additionMatches?.length).toBe(1);
        expect(doc).toMatch(/@@hi\+\+\}/);
      });
    });

    describe('wrapping deletions', () => {
      it('wraps deleted text in deletion markup', () => {
        const { view, cleanup: c } = createCriticMarkupEditor('hello world', 5);
        cleanup = c;

        view.dispatch({ effects: toggleSuggestionMode.of(true) });

        // Delete " world"
        view.dispatch({
          changes: { from: 5, to: 11, insert: '' },
          annotations: Transaction.userEvent.of('delete'),
        });

        const doc = view.state.doc.toString();
        expect(doc).toMatch(/\{--.*@@ world--\}/);
      });

      it('does NOT wrap deletions when suggestion mode is OFF', () => {
        const { view, cleanup: c } = createCriticMarkupEditor('hello world', 5);
        cleanup = c;

        // Suggestion mode is OFF by default
        view.dispatch({
          changes: { from: 5, to: 11, insert: '' },
        });

        const doc = view.state.doc.toString();
        expect(doc).toBe('hello');
      });

      it('includes metadata in wrapped deletion', () => {
        const { view, cleanup: c } = createCriticMarkupEditor('hello world', 5);
        cleanup = c;

        view.dispatch({ effects: toggleSuggestionMode.of(true) });
        view.dispatch({
          changes: { from: 5, to: 11, insert: '' },
          annotations: Transaction.userEvent.of('delete'),
        });

        const doc = view.state.doc.toString();
        // Should have JSON metadata with author and timestamp
        expect(doc).toMatch(/\{--\{.*"author".*\}@@ world--\}/);
        expect(doc).toMatch(/\{--\{.*"timestamp".*\}@@ world--\}/);
      });
    });

    describe('wrapping replacements', () => {
      it('continues typing inside a substitution after replacing a selection', () => {
        const { view, cleanup: c } = createCriticMarkupEditorWithSelection('hello world', 6, 11);
        cleanup = c;

        view.dispatch({ effects: toggleSuggestionMode.of(true) });

        view.dispatch({
          changes: { from: 6, to: 11, insert: 't' },
          annotations: Transaction.userEvent.of('input.type'),
        });
        view.dispatch({
          changes: { from: view.state.selection.main.head, insert: 'h' },
          annotations: Transaction.userEvent.of('input.type'),
        });

        expect(view.state.doc.toString()).toMatch(/\{~~.*@@world~>th~~\}/);
      });

      it('keeps composition replacements inside the substitution new content', () => {
        const { view, cleanup: c } = createCriticMarkupEditorWithSelection('hello world', 6, 11);
        cleanup = c;

        view.dispatch({ effects: toggleSuggestionMode.of(true) });
        view.dispatch({
          changes: { from: 6, to: 11, insert: 'e' },
          annotations: Transaction.userEvent.of('input.type'),
        });

        const substitution = view.state.field(criticMarkupField)[0];
        const newContentFrom = substitution.contentTo - substitution.newContent!.length;
        view.dispatch({
          changes: { from: newContentFrom, to: substitution.contentTo, insert: 'é' },
          annotations: Transaction.userEvent.of('input.type.compose'),
        });

        expect(view.state.doc.toString()).toMatch(/\{~~.*@@world~>é~~\}/);
        expect(view.state.field(criticMarkupField)).toHaveLength(1);
      });

      it('keeps backspace edits inside the substitution new content', () => {
        const { view, cleanup: c } = createCriticMarkupEditorWithSelection('hello world', 6, 11);
        cleanup = c;

        view.dispatch({ effects: toggleSuggestionMode.of(true) });
        view.dispatch({
          changes: { from: 6, to: 11, insert: 'th' },
          annotations: Transaction.userEvent.of('input.type'),
        });

        const substitution = view.state.field(criticMarkupField)[0];
        view.dispatch({
          changes: { from: substitution.contentTo - 1, to: substitution.contentTo, insert: '' },
          annotations: Transaction.userEvent.of('delete.backward'),
        });

        expect(view.state.doc.toString()).toMatch(/\{~~.*@@world~>t~~\}/);
        expect(view.state.field(criticMarkupField)).toHaveLength(1);
      });

      it('turns a substitution into a deletion when its replacement is emptied', () => {
        const { view, cleanup: c } = createCriticMarkupEditorWithSelection('hello world', 6, 11);
        cleanup = c;

        view.dispatch({ effects: toggleSuggestionMode.of(true) });
        view.dispatch({
          changes: { from: 6, to: 11, insert: 't' },
          annotations: Transaction.userEvent.of('input.type'),
        });

        const substitution = view.state.field(criticMarkupField)[0];
        view.dispatch({
          changes: { from: substitution.contentTo - 1, to: substitution.contentTo, insert: '' },
          annotations: Transaction.userEvent.of('delete.backward'),
        });

        expect(view.state.doc.toString()).toMatch(/\{--.*@@world--\}/);
        expect(view.state.field(criticMarkupField)[0].type).toBe('deletion');
      });

      it('wraps selection replacement in substitution markup', () => {
        const { view, cleanup: c } = createCriticMarkupEditor('hello world', 6);
        cleanup = c;

        view.dispatch({ effects: toggleSuggestionMode.of(true) });

        // Replace "world" with "there"
        view.dispatch({
          changes: { from: 6, to: 11, insert: 'there' },
          annotations: Transaction.userEvent.of('input'),
        });

        const doc = view.state.doc.toString();
        expect(doc).toMatch(/\{~~.*@@world~>there~~\}/);
      });

      it('does NOT wrap replacements when suggestion mode is OFF', () => {
        const { view, cleanup: c } = createCriticMarkupEditor('hello world', 6);
        cleanup = c;

        // Suggestion mode is OFF by default
        view.dispatch({
          changes: { from: 6, to: 11, insert: 'there' },
        });

        const doc = view.state.doc.toString();
        expect(doc).toBe('hello there');
      });

      it('includes metadata in wrapped substitution', () => {
        const { view, cleanup: c } = createCriticMarkupEditor('hello world', 6);
        cleanup = c;

        view.dispatch({ effects: toggleSuggestionMode.of(true) });
        view.dispatch({
          changes: { from: 6, to: 11, insert: 'there' },
          annotations: Transaction.userEvent.of('input'),
        });

        const doc = view.state.doc.toString();
        // Should have JSON metadata with author and timestamp
        expect(doc).toMatch(/\{~~\{.*"author".*\}@@world~>there~~\}/);
        expect(doc).toMatch(/\{~~\{.*"timestamp".*\}@@world~>there~~\}/);
      });
    });

    describe('empty wrapper cleanup', () => {
      it('removes addition wrapper when all content is deleted', () => {
        const meta = '{"author":"anonymous","timestamp":1000}';
        const { view, cleanup: c } = createCriticMarkupEditor(
          `before {++${meta}@@hello++} after`,
          `before {++${meta}@@`.length + 1,
        );
        cleanup = c;

        view.dispatch({ effects: toggleSuggestionMode.of(true) });

        const contentFrom = `before {++${meta}@@`.length;
        const contentTo = contentFrom + 'hello'.length;
        view.dispatch({
          changes: { from: contentFrom, to: contentTo, insert: '' },
          annotations: Transaction.userEvent.of('delete'),
        });

        const doc = view.state.doc.toString();
        expect(doc).toBe('before  after');
        const ranges = view.state.field(criticMarkupField);
        expect(ranges).toHaveLength(0);
      });

      it('removes wrapper on final backspace of single-char content', () => {
        const meta = '{"author":"anonymous","timestamp":1000}';
        const content = `before {++${meta}@@x++} after`;
        const contentStart = `before {++${meta}@@`.length;
        const { view, cleanup: c } = createCriticMarkupEditor(
          content,
          contentStart + 1,
        );
        cleanup = c;

        view.dispatch({ effects: toggleSuggestionMode.of(true) });

        view.dispatch({
          changes: { from: contentStart, to: contentStart + 1, insert: '' },
          annotations: Transaction.userEvent.of('delete.backward'),
        });

        const doc = view.state.doc.toString();
        expect(doc).toBe('before  after');
        expect(view.state.field(criticMarkupField)).toHaveLength(0);
      });

      it('does NOT remove wrapper when partial content remains', () => {
        const meta = '{"author":"anonymous","timestamp":1000}';
        const content = `{++${meta}@@hello++}`;
        const contentStart = `{++${meta}@@`.length;
        const { view, cleanup: c } = createCriticMarkupEditor(
          content,
          contentStart + 3,
        );
        cleanup = c;

        view.dispatch({ effects: toggleSuggestionMode.of(true) });

        view.dispatch({
          changes: { from: contentStart, to: contentStart + 3, insert: '' },
          annotations: Transaction.userEvent.of('delete'),
        });

        const doc = view.state.doc.toString();
        expect(doc).toMatch(/\{\+\+.*@@lo\+\+\}/);
        expect(view.state.field(criticMarkupField)).toHaveLength(1);
      });

      it('does NOT remove wrapper when content is replaced (not deleted)', () => {
        const meta = '{"author":"anonymous","timestamp":1000}';
        const content = `{++${meta}@@hello++}`;
        const contentStart = `{++${meta}@@`.length;
        const { view, cleanup: c } = createCriticMarkupEditor(
          content,
          contentStart + 3,
        );
        cleanup = c;

        view.dispatch({ effects: toggleSuggestionMode.of(true) });

        view.dispatch({
          changes: { from: contentStart, to: contentStart + 5, insert: 'world' },
          annotations: Transaction.userEvent.of('input'),
        });

        const doc = view.state.doc.toString();
        expect(doc).toMatch(/\{\+\+.*@@world\+\+\}/);
        expect(view.state.field(criticMarkupField)).toHaveLength(1);
      });

      it('places cursor at wrapper start position after removal', () => {
        const meta = '{"author":"anonymous","timestamp":1000}';
        const content = `abc {++${meta}@@XY++} def`;
        const contentStart = `abc {++${meta}@@`.length;
        const { view, cleanup: c } = createCriticMarkupEditor(
          content,
          contentStart + 1,
        );
        cleanup = c;

        view.dispatch({ effects: toggleSuggestionMode.of(true) });

        view.dispatch({
          changes: { from: contentStart, to: contentStart + 2, insert: '' },
          annotations: Transaction.userEvent.of('delete'),
        });

        expect(view.state.selection.main.head).toBe(4);
      });

      it('backspace at left edge of content creates deletion suggestion instead of corrupting markup', () => {
        const meta = '{"author":"anonymous","timestamp":1000}';
        const content = `abc{++${meta}@@hello++} def`;
        const contentStart = `abc{++${meta}@@`.length;
        const { view, cleanup: c } = createCriticMarkupEditor(
          content,
          contentStart, // cursor at contentFrom (left edge of content)
        );
        cleanup = c;

        view.dispatch({ effects: toggleSuggestionMode.of(true) });

        // Backspace at the left edge of content — should NOT eat into the markup
        // Instead it should create a deletion suggestion for the char before the wrapper
        view.dispatch({
          changes: { from: contentStart - 1, to: contentStart, insert: '' },
          annotations: Transaction.userEvent.of('delete.backward'),
        });

        const doc = view.state.doc.toString();
        // The addition wrapper should still be intact
        expect(doc).toMatch(/\{\+\+.*@@hello\+\+\}/);
        // A deletion wrapper should appear for the char before the addition ('c')
        expect(doc).toMatch(/\{--.*@@c--\}/);
        // Cursor should be to the LEFT of the deletion wrapper (not between deletion and addition)
        expect(view.state.selection.main.head).toBe(2);
      });
    });
  });

  describe('Accept/Reject Buttons', () => {
    it('shows accept/reject buttons when cursor is inside markup', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello {++world++} end',
        10 // cursor inside
      );
      cleanup = c;

      const acceptBtn = view.contentDOM.querySelector('.cm-criticmarkup-accept');
      const rejectBtn = view.contentDOM.querySelector('.cm-criticmarkup-reject');

      expect(acceptBtn).not.toBeNull();
      expect(rejectBtn).not.toBeNull();
    });

    it('hides buttons when cursor is outside markup', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello {++world++} end',
        3 // cursor outside
      );
      cleanup = c;

      const acceptBtn = view.contentDOM.querySelector('.cm-criticmarkup-accept');
      const rejectBtn = view.contentDOM.querySelector('.cm-criticmarkup-reject');

      expect(acceptBtn).toBeNull();
      expect(rejectBtn).toBeNull();
    });

    it('buttons appear for all markup types', () => {
      // Test with deletion
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello {--removed--} end',
        10
      );
      cleanup = c;

      expect(view.contentDOM.querySelector('.cm-criticmarkup-accept')).not.toBeNull();
      expect(view.contentDOM.querySelector('.cm-criticmarkup-reject')).not.toBeNull();
    });
  });

  describe('Button Click Behavior', () => {
    it('clicking accept button applies the change', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello {++world++} end',
        10
      );
      cleanup = c;

      const acceptBtn = view.contentDOM.querySelector('.cm-criticmarkup-accept') as HTMLButtonElement;
      expect(acceptBtn).not.toBeNull();

      acceptBtn.click();

      expect(view.state.doc.toString()).toBe('hello world end');
    });

    it('clicking reject button reverts the change', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello {++world++} end',
        10
      );
      cleanup = c;

      const rejectBtn = view.contentDOM.querySelector('.cm-criticmarkup-reject') as HTMLButtonElement;
      expect(rejectBtn).not.toBeNull();

      rejectBtn.click();

      expect(view.state.doc.toString()).toBe('hello  end');
    });

    it('the ✓ of a suggestion right after a comment accepts the suggestion, not the comment', () => {
      const doc = 'a {>>a note<<}{++x++} b';
      const { view, cleanup: c } = createCriticMarkupEditor(doc, doc.indexOf('{++'));
      cleanup = c;

      const buttons = view.contentDOM.querySelectorAll<HTMLElement>('.cm-criticmarkup-buttons');
      expect(buttons).toHaveLength(1);
      buttons[0].querySelector<HTMLButtonElement>('.cm-criticmarkup-accept')!.click();
      expect(view.state.doc.toString()).toBe('a {>>a note<<}x b');
    });
  });

  describe('Adjacent Deletion+Addition Pairs', () => {
    it('shows a single merged button for adjacent deletion+addition', () => {
      // {--old--}{++new++} — cursor in the deletion
      const doc = 'hello {--old--}{++new++} end';
      const { view, cleanup: c } = createCriticMarkupEditor(
        doc,
        10 // cursor inside deletion
      );
      cleanup = c;

      const buttons = view.contentDOM.querySelectorAll('.cm-criticmarkup-buttons');
      expect(buttons.length).toBe(1);
    });

    it('shows merged button when cursor is in the addition part', () => {
      const doc = 'hello {--old--}{++new++} end';
      const { view, cleanup: c } = createCriticMarkupEditor(
        doc,
        19 // cursor inside addition
      );
      cleanup = c;

      const buttons = view.contentDOM.querySelectorAll('.cm-criticmarkup-buttons');
      expect(buttons.length).toBe(1);
    });

    it('accept on merged pair removes deletion and keeps addition', () => {
      const doc = 'hello {--old--}{++new++} end';
      const { view, cleanup: c } = createCriticMarkupEditor(
        doc,
        10 // cursor inside deletion
      );
      cleanup = c;

      const acceptBtn = view.contentDOM.querySelector('.cm-criticmarkup-accept') as HTMLButtonElement;
      expect(acceptBtn).not.toBeNull();
      acceptBtn.click();

      expect(view.state.doc.toString()).toBe('hello new end');
    });

    it('reject on merged pair keeps deletion content and removes addition', () => {
      const doc = 'hello {--old--}{++new++} end';
      const { view, cleanup: c } = createCriticMarkupEditor(
        doc,
        10 // cursor inside deletion
      );
      cleanup = c;

      const rejectBtn = view.contentDOM.querySelector('.cm-criticmarkup-reject') as HTMLButtonElement;
      expect(rejectBtn).not.toBeNull();
      rejectBtn.click();

      expect(view.state.doc.toString()).toBe('hello old end');
    });

    it('non-adjacent deletion and addition still get separate buttons', () => {
      // Space between them — not adjacent
      const doc = 'hello {--old--} {++new++} end';
      const { view, cleanup: c } = createCriticMarkupEditor(
        doc,
        10 // cursor inside deletion
      );
      cleanup = c;

      const buttons = view.contentDOM.querySelectorAll('.cm-criticmarkup-buttons');
      // Only one button visible (cursor is only in the deletion)
      expect(buttons.length).toBe(1);

      // Move cursor to addition
      view.dispatch({ selection: { anchor: 21 } });
      const buttons2 = view.contentDOM.querySelectorAll('.cm-criticmarkup-buttons');
      expect(buttons2.length).toBe(1);
    });
  });

  describe('Bulk Accept/Reject Buttons', () => {
    // Two suggestions (a deletion+addition pair, an addition), a highlighted comment with a reply, a comment
    const DOC = 'a {--old--}{++new++} b {++x++} c {==seen==}{>>a note<<}{>>a reply<<} d {>>more<<} e';
    const NOTES = '{==seen==}{>>a note<<}{>>a reply<<} d {>>more<<}';

    const bulkButton = (view: EditorView, kind: 'accept' | 'reject') =>
      view.contentDOM.querySelector<HTMLButtonElement>(`.cm-criticmarkup-bulk .cm-criticmarkup-${kind}`);

    it('counts the suggestions in the selection, a deletion+addition pair as one, and no comments or highlights', () => {
      const { view, cleanup: c } = createCriticMarkupEditorWithSelection(DOC, 0, DOC.length);
      cleanup = c;

      expect(bulkButton(view, 'accept')?.textContent).toBe('✓ 2');
      expect(bulkButton(view, 'reject')?.textContent).toBe('✗ 2');
      expect(bulkButton(view, 'accept')?.title).toBe('Accept 2 changes (Ctrl+Enter)');
    });

    it('its ✓ accepts them and leaves the comments, replies and highlight as they are', () => {
      const { view, cleanup: c } = createCriticMarkupEditorWithSelection(DOC, 0, DOC.length);
      cleanup = c;

      bulkButton(view, 'accept')!.click();

      expect(view.state.doc.toString()).toBe(`a new b x c ${NOTES} e`);
    });

    it('its ✗ rejects them and leaves the comments too', () => {
      const { view, cleanup: c } = createCriticMarkupEditorWithSelection(DOC, 0, DOC.length);
      cleanup = c;

      bulkButton(view, 'reject')!.click();

      expect(view.state.doc.toString()).toBe(`a old b  c ${NOTES} e`);
    });

    it('a selection over one suggestion and a comment offers just that one', () => {
      const doc = 'a {++x++} b {>>a note<<} c';
      const { view, cleanup: c } = createCriticMarkupEditorWithSelection(doc, 0, doc.length);
      cleanup = c;

      expect(bulkButton(view, 'accept')?.textContent).toBe('✓ 1');
      expect(bulkButton(view, 'accept')?.title).toBe('Accept 1 change (Ctrl+Enter)');
      bulkButton(view, 'accept')!.click();
      expect(view.state.doc.toString()).toBe('a x b {>>a note<<} c');
    });

    it('a selection over a deletion+addition pair counts it once', () => {
      const doc = 'a {--old--}{++new++} b';
      const { view, cleanup: c } = createCriticMarkupEditorWithSelection(doc, 0, doc.length);
      cleanup = c;

      expect(bulkButton(view, 'accept')?.textContent).toBe('✓ 1');
      bulkButton(view, 'accept')!.click();
      expect(view.state.doc.toString()).toBe('a new b');
    });

    it('no buttons for a selection with only comments and highlights in it', () => {
      const doc = `a ${NOTES} b`;
      const { view, cleanup: c } = createCriticMarkupEditorWithSelection(doc, 0, doc.length);
      cleanup = c;

      expect(view.contentDOM.querySelector('.cm-criticmarkup-buttons')).toBeNull();
    });

    it('counts the same in source mode', () => {
      const { view, cleanup: c } = createCriticMarkupEditorWithSourceMode(DOC, 0);
      cleanup = c;
      toggleSourceMode(view, true);
      view.dispatch({ selection: { anchor: 0, head: DOC.length } });

      expect(bulkButton(view, 'accept')?.textContent).toBe('✓ 2');
      bulkButton(view, 'accept')!.click();
      expect(view.state.doc.toString()).toBe(`a new b x c ${NOTES} e`);
    });
  });

  describe('Source Mode Integration', () => {
    it('suppresses Markdown strikethrough inside substitutions but preserves standalone strikethrough', () => {
      const { view, cleanup: c } = createCriticMarkupEditorWithSourceMode(
        '{~~old~>new~~} and ~~strike~~',
        17
      );
      cleanup = c;

      toggleSourceMode(view, true);

      const substitution = view.contentDOM.querySelector('.cm-substitution');
      expect(substitution).toHaveClass('cm-criticmarkup-no-strikethrough');

      const standaloneFrom = view.state.doc.toString().lastIndexOf('~~strike~~');
      const standaloneStrike = syntaxTree(view.state).resolveInner(standaloneFrom + 3, 1);
      expect(standaloneStrike.name).toBe('Strikethrough');
    });

    it('hides CriticMarkup decorations when source mode is ON', () => {
      const { view, cleanup: c } = createCriticMarkupEditorWithSourceMode(
        'hello {++world++} end',
        21 // cursor outside markup
      );
      cleanup = c;

      // Initially in live preview mode - decorations should be applied
      expect(hasClass(view, 'cm-addition')).toBe(true);
      expect(delimitersHidden(view)).toBe(true);

      // Enable source mode
      toggleSourceMode(view, true);

      // In source mode - color classes still applied (entire range), but syntax not hidden
      expect(hasClass(view, 'cm-addition')).toBe(true);
      expect(delimitersHidden(view)).toBe(false);
    });

    it('restores hidden syntax when source mode is OFF', () => {
      const { view, cleanup: c } = createCriticMarkupEditorWithSourceMode(
        'hello {++world++} end',
        21
      );
      cleanup = c;

      // Enable source mode — no hidden syntax
      toggleSourceMode(view, true);
      expect(delimitersHidden(view)).toBe(false);

      // Disable source mode — hidden syntax restored
      toggleSourceMode(view, false);

      expect(hasClass(view, 'cm-addition')).toBe(true);
      expect(delimitersHidden(view)).toBe(true);
    });

    it('shows color-coded deletion markup in source mode', () => {
      const { view, cleanup: c } = createCriticMarkupEditorWithSourceMode(
        'hello {--removed--} end',
        23
      );
      cleanup = c;

      // Enable source mode
      toggleSourceMode(view, true);

      // Color class applied to entire range, but delimiters visible (not hidden)
      expect(hasClass(view, 'cm-deletion')).toBe(true);
      expect(delimitersHidden(view)).toBe(false);
    });
  });

  describe('Comment Badge Decorations', () => {
    it('renders badge for single comment', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello {>>a comment<<} end',
        0 // cursor outside
      );
      cleanup = c;

      const badge = view.contentDOM.querySelector('.cm-comment-badge');
      expect(badge).not.toBeNull();
    });

    it('badge contains plain number', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello {>>a comment<<} end',
        0
      );
      cleanup = c;

      const badge = view.contentDOM.querySelector('.cm-comment-badge');
      expect(badge?.textContent).toBe('1');
    });

    it('hides comment content with badge replacement', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello {>>a comment<<} end',
        0
      );
      cleanup = c;

      // Comment content should NOT be visible (replaced by badge)
      const commentElements = view.contentDOM.querySelectorAll('.cm-comment');
      expect(commentElements.length).toBe(0);
    });

    it('assigns sequential badge numbers to multiple threads', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello {>>first<<} middle {>>second<<} end',
        0
      );
      cleanup = c;

      const badges = view.contentDOM.querySelectorAll('.cm-comment-badge');
      expect(badges.length).toBe(2);
      expect(badges[0].textContent).toBe('1');
      expect(badges[1].textContent).toBe('2');
    });

    it('uses supplied badge numbers when editing a document slice', () => {
      const state = EditorState.create({
        doc: 'field {>>second field comment<<} end',
        extensions: [
          markdown(),
          criticMarkupExtension({
            commentBadgeMap: new Map([
              [6, { badgeNumber: 2, isFirstInThread: true, absoluteFrom: 106 }],
            ]),
          }),
        ],
      });
      const view = new EditorView({ state, parent: document.body });
      cleanup = () => view.destroy();

      const badge = view.contentDOM.querySelector('.cm-comment-badge');
      expect(badge?.textContent).toBe('2');
    });

    it('uses single badge for adjacent comments (thread)', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello {>>first<<}{>>reply<<} end',
        0
      );
      cleanup = c;

      const badges = view.contentDOM.querySelectorAll('.cm-comment-badge');
      expect(badges.length).toBe(1);
      expect(badges[0].textContent).toBe('1');
    });

    it('stores thread from position in data attribute', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'hello {>>a comment<<} end',
        0
      );
      cleanup = c;

      const badge = view.contentDOM.querySelector('.cm-comment-badge');
      expect(badge?.getAttribute('data-comment-from')).toBe('6');
    });

    it('invokes commentClickCallback Facet on badge click with the absolute offset', () => {
      let receivedFrom: number | undefined;
      const state = EditorState.create({
        doc: 'hello {>>a comment<<} end',
        selection: { anchor: 0 },
        extensions: [
          markdown(),
          criticMarkupExtension(),
          commentClickCallback.of((absFrom) => { receivedFrom = absFrom; }),
        ],
      });
      const view = new EditorView({ state, parent: document.body });
      cleanup = () => view.destroy();

      const badge = view.contentDOM.querySelector('.cm-comment-badge') as HTMLElement;
      expect(badge).not.toBeNull();
      badge.click();
      expect(receivedFrom).toBe(6); // thread.from
    });

    it('marks the text a comment follows as what it is on, which opens the thread when clicked', () => {
      const calls: Array<[number, unknown]> = [];
      const doc = 'see {==this part==}{>>a comment<<} end';
      const state = EditorState.create({
        doc,
        selection: { anchor: 0 },
        extensions: [
          markdown(),
          criticMarkupExtension(),
          commentClickCallback.of((absFrom, opts) => { calls.push([absFrom, opts]); }),
        ],
      });
      const view = new EditorView({ state, parent: document.body });
      cleanup = () => view.destroy();

      const target = view.contentDOM.querySelector('.cm-comment-target') as HTMLElement;
      expect(target.textContent).toBe('this part');
      expect(target.dataset.commentFrom).toBe(String(doc.indexOf('{>>')));
      target.click();
      expect(calls).toEqual([[doc.indexOf('{>>'), { fromText: true }]]);
    });

    it('numbers a comment on highlighted text just after its highlight, and a comment on a point in the margin', () => {
      const { view, cleanup: c } = createCriticMarkupEditor(
        'see {==this part==}{>>on the text<<}{>>a reply<<} and here{>>on a point<<} end',
        0
      );
      cleanup = c;

      const badges = [...view.contentDOM.querySelectorAll('.cm-comment-badge')];
      expect(badges.map((b) => b.textContent)).toEqual(['1', '2']);
      // The highlight's number sits right after it, in the text; the point's in the margin
      expect(badges[0].parentElement?.classList.contains('is-on-highlight')).toBe(true);
      expect(view.contentDOM.querySelector('.cm-line')?.textContent).toMatch(/this part1 and here2/);
      expect(badges[1].parentElement?.classList.contains('cm-comment-badges')).toBe(true);
      expect(badges[1].parentElement?.classList.contains('is-on-highlight')).toBe(false);
      expect(view.contentDOM.querySelector('.cm-comment-target')?.textContent).toBe('this part');
      // The comments' text stays hidden
      expect(view.contentDOM.textContent).not.toContain('on the text');
      expect(view.contentDOM.textContent).not.toContain('a reply');
    });

    it('draws the badges of one line side by side, each opening its own thread', () => {
      const doc = 'one{>>first<<} two{>>second<<} end\nnext{>>third<<}';
      const calls: unknown[][] = [];
      const state = EditorState.create({
        doc,
        extensions: [
          criticMarkupExtension(),
          commentClickCallback.of((...args) => calls.push(args)),
        ],
      });
      const view = new EditorView({ state, parent: document.body });
      cleanup = () => view.destroy();

      const groups = [...view.contentDOM.querySelectorAll('.cm-comment-badges')];
      expect(groups.map((g) => [...g.children].map((b) => b.textContent))).toEqual([['1', '2'], ['3']]);
      (groups[0].children[1] as HTMLElement).click();
      expect(calls).toEqual([[doc.indexOf('{>>second')]]);
    });

    it('draws the open thread open, and keeps it so through edits before it', () => {
      const doc = 'see {==this part==}{>>on the text<<} and here{>>on a point<<} end';
      const { view, cleanup: c } = createCriticMarkupEditor(doc, 0);
      cleanup = c;
      const focused = () => [...view.contentDOM.querySelectorAll('[data-comment-focused]')].map((el) => el.textContent);

      view.dispatch({ effects: setFocusedComment.of(doc.indexOf('{>>on the text')) });
      expect(focused()).toEqual(['this part', '1']);
      // Someone types before it: the editor redraws the line, still open
      view.dispatch({ changes: { from: 0, insert: 'You ' } });
      expect(focused()).toEqual(['this part', '1']);

      view.dispatch({ effects: setFocusedComment.of(view.state.doc.toString().indexOf('{>>on a point')) });
      expect(focused()).toEqual(['2']);
      view.dispatch({ effects: setFocusedComment.of(null) });
      expect(focused()).toEqual([]);
    });

    it('hides a comment over several lines whole, its line breaks too, with its badge', () => {
      const { view, cleanup: c } = createCriticMarkupEditor('Before{>>first\nsecond\nthird<<} after\n\nEnd', 0);
      cleanup = c;

      const lines = [...view.contentDOM.querySelectorAll('.cm-line')].map((l) => l.textContent);
      expect(lines[0]).toBe('Before1 after');
      expect(view.contentDOM.textContent).not.toMatch(/first|second|third/);
      expect(view.contentDOM.querySelector('.cm-comment-collapsed-line')).toBeNull();
    });

    it('leaves no empty line where a comment of whole lines was', () => {
      const { view, cleanup: c } = createCriticMarkupEditor('Above\n{>>one\ntwo<<}\nBelow', 0);
      cleanup = c;

      const lines = [...view.contentDOM.querySelectorAll('.cm-line')].map((l) => l.textContent);
      expect(lines).toEqual(['Above1', 'Below']);
    });

    it('shows no accept / reject on the text a comment is on, which its card resolves', () => {
      const doc = 'see {==this part==}{>>on the text<<} and {==plain==} end';
      const { view, cleanup: c } = createCriticMarkupEditor(doc, doc.indexOf('this part') + 2);
      cleanup = c;
      expect(view.contentDOM.querySelector('.cm-criticmarkup-accept')).toBeNull();

      view.dispatch({ selection: { anchor: doc.indexOf('plain') + 2 } });
      expect(view.contentDOM.querySelector('.cm-criticmarkup-accept')).not.toBeNull();
    });

    it('leaves a highlight without a comment a plain highlight', () => {
      const { view, cleanup: c } = createCriticMarkupEditor('see {==this part==} end', 0);
      cleanup = c;

      expect(view.contentDOM.querySelector('.cm-highlight')?.textContent).toBe('this part');
      expect(view.contentDOM.querySelector('.cm-comment-target')).toBeNull();
    });
  });
});
