/**
 * Lens tags (`<choose count="3">`, `<callout>`, `</note>`, `<answer id="U" />`,
 * shared/lens-tags.ts) in the editor.
 *
 * Parsing: a tag alone on its line is a block of its own, one line long
 * (`LensTag`). CommonMark reads such a line as the start of an HTML block, and
 * an HTML block runs to the next empty line, so `<choose count="3">` followed
 * directly by `# Lens:` showed the heading and everything after it as raw text.
 * The platform reads the lines between the tags as markdown, and so does this.
 * Like the platform, a tag may stand after quote markers (`> <note>`).
 *
 * Display: the lines from an opening tag to its closing tag get a faint
 * background, and a nested box's background and text sit further in on both
 * sides, so a reader sees where a box starts and ends. Tags that are not closed get no background. While a
 * box's opening line is scrolled out of view, it stays in a bar at the top.
 */

import { RangeSetBuilder } from '@codemirror/state';
import type { Extension } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin } from '@codemirror/view';
import type { DecorationSet, ViewUpdate } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';
import type { Line, MarkdownConfig } from '@lezer/markdown';
import { lensTagLine } from '../../../../shared/lens-tags';

/** The Lens tag alone on `line` after its container markers (`> ` in a quote), unless it is indented as code. */
function tagAt(line: Line) {
  return line.indent - line.baseIndent < 4 ? lensTagLine(line.text.slice(line.pos)) : null;
}

export const LensTagBlock: MarkdownConfig = {
  defineNodes: [{ name: 'LensTag', block: true, style: t.processingInstruction }],
  parseBlock: [{
    name: 'LensTag',
    parse(cx, line) {
      if (!tagAt(line)) return false;
      cx.addElement(cx.elt('LensTag', cx.lineStart + line.pos, cx.lineStart + line.text.length));
      cx.nextLine();
      return true;
    },
    // A tag line also ends the paragraph or table above it, as it does on the platform.
    endLeaf: (_cx, line) => !!tagAt(line),
    before: 'HTMLBlock',
  }],
};

/** Nesting is shown up to this depth; deeper boxes share its shade. */
const MAX_DEPTH = 3;
const spanLine = Array.from({ length: MAX_DEPTH }, (_, i) =>
  Decoration.line({ class: `cm-lens-span cm-lens-span-${i + 1}` }));
const tagLine = Decoration.line({ class: 'cm-lens-tag-line' });

export interface LensSpans {
  /** Each closed box: the 0-based lines of its opening and closing tag. */
  boxes: { open: number; close: number }[];
  /** 0-based lines that are a Lens tag (including self-closing and unclosed ones). */
  tagLines: number[];
}

/** The boxes in `lines` (outside code fences); a closing tag closes the innermost open box of its name. */
export function lensSpans(lines: string[]): LensSpans {
  const boxes: LensSpans['boxes'] = [];
  const tagLines: number[] = [];
  const stack: { name: string; line: number }[] = [];
  let fence: string | null = null;
  lines.forEach((text, i) => {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(text);
    if (f) {
      if (fence === null) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      return;
    }
    if (fence !== null) return;
    const tag = lensTagLine(text.replace(/^[ \t]*(?:>[ \t]?)+/, ''));
    if (!tag) return;
    tagLines.push(i);
    if (tag.selfClosing) return;
    if (!tag.closing) {
      stack.push({ name: tag.name, line: i });
      return;
    }
    const at = stack.map(s => s.name).lastIndexOf(tag.name);
    if (at < 0) return;
    boxes.push({ open: stack[at].line, close: i });
    stack.length = at;
  });
  boxes.sort((x, y) => x.open - y.open);
  return { boxes, tagLines };
}

/** Per line: how many boxes it is in (its own tag lines included). */
export function lensSpanDepths(lines: string[]): number[] {
  const depth = lines.map(() => 0);
  for (const { open, close } of lensSpans(lines).boxes) for (let j = open; j <= close; j++) depth[j]++;
  return depth;
}

function docLines(view: EditorView): string[] {
  const doc = view.state.doc;
  const lines: string[] = [];
  for (let n = 1; n <= doc.lines; n++) lines.push(doc.line(n).text);
  return lines;
}

function build(view: EditorView, spans: LensSpans): DecorationSet {
  const doc = view.state.doc;
  const builder = new RangeSetBuilder<Decoration>();
  const depth = new Array<number>(doc.lines).fill(0);
  for (const { open, close } of spans.boxes) for (let j = open; j <= close; j++) depth[j]++;
  const tags = new Set(spans.tagLines);
  depth.forEach((d, i) => {
    if (!d && !tags.has(i)) return;
    const from = doc.line(i + 1).from;
    if (d > 0) builder.add(from, from, spanLine[Math.min(d, MAX_DEPTH) - 1]);
    if (tags.has(i)) builder.add(from, from, tagLine);
  });
  return builder.finish();
}

/**
 * The boxes a reader has scrolled into: their opening tag lines stay in a
 * bar at the top of the editor (like an editor's "sticky scroll"), so the
 * start of a long box stays in view. Clicking one goes to it. CodeMirror
 * draws only the lines in view and cannot make one of them sticky, so the
 * bar is its own element: a zero-height sticky holder before the scroller,
 * which works whether the editor or the page around it scrolls.
 */
class LensTagsPlugin {
  decorations: DecorationSet;
  spans: LensSpans;
  holder: HTMLElement;
  bar: HTMLElement;
  shown = '';
  onScroll = () => this.view.requestMeasure({ key: this, read: () => this.read(), write: (m) => this.write(m) });

  constructor(readonly view: EditorView) {
    this.spans = lensSpans(docLines(view));
    this.decorations = build(view, this.spans);
    this.holder = document.createElement('div');
    this.holder.className = 'cm-lens-sticky';
    this.holder.setAttribute('aria-hidden', 'true');
    this.bar = this.holder.appendChild(document.createElement('div'));
    this.bar.className = 'cm-lens-sticky-bar';
    view.dom.insertBefore(this.holder, view.scrollDOM);
    document.addEventListener('scroll', this.onScroll, { capture: true, passive: true });
    this.onScroll();
  }

  update(u: ViewUpdate) {
    if (u.docChanged) {
      this.spans = lensSpans(docLines(u.view));
      this.decorations = build(u.view, this.spans);
    }
    if (u.docChanged || u.viewportChanged || u.geometryChanged) this.onScroll();
  }

  /**
   * The opening lines (0-based) of the boxes that contain the line at the top
   * of the view and start above it, and where the text column is, so the bar's
   * rows sit exactly where those lines would.
   */
  read(): { open: number[]; left: number; width: number } {
    const none = { open: [], left: 0, width: 0 };
    if (!this.spans.boxes.length) return none;
    const top = this.holder.getBoundingClientRect().top;
    const height = top - this.view.documentTop;
    if (height <= 0) return none;
    const line = this.view.state.doc.lineAt(this.view.lineBlockAtHeight(height).from).number - 1;
    const open = this.spans.boxes.filter(b => b.open < line && line <= b.close).map(b => b.open);
    const content = this.view.contentDOM.getBoundingClientRect();
    const style = getComputedStyle(this.view.contentDOM);
    const left = content.left - this.view.dom.getBoundingClientRect().left + parseFloat(style.paddingLeft);
    return { open, left, width: content.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) };
  }

  /** One row per open box, drawn as its tag line is drawn in the text (same classes), at its depth. */
  write({ open, left, width }: { open: number[]; left: number; width: number }) {
    const key = `${left},${width}|` + open.map(n => `${n}:${this.view.state.doc.line(n + 1).text}`).join('\n');
    if (key === this.shown) return;
    this.shown = key;
    this.bar.style.display = open.length ? '' : 'none';
    this.bar.replaceChildren(...open.map((n, i) => {
      const row = document.createElement('div');
      row.className = `cm-line cm-lens-tag-line cm-lens-span cm-lens-span-${Math.min(i + 1, MAX_DEPTH)}`;
      row.style.marginLeft = `${left}px`;
      row.style.width = `${width}px`;
      row.textContent = this.view.state.doc.line(n + 1).text;
      row.title = 'Go to the start of this box';
      row.addEventListener('mousedown', (e) => {
        e.preventDefault();
        // `n` is current: an edit that moves the line rebuilds the bar (its key holds the line numbers).
        const { from } = this.view.state.doc.line(Math.min(n + 1, this.view.state.doc.lines));
        this.view.dispatch({ effects: EditorView.scrollIntoView(from, { y: 'start', yMargin: 8 }) });
      });
      return row;
    }));
  }

  destroy() {
    document.removeEventListener('scroll', this.onScroll, { capture: true });
    this.holder.remove();
  }
}

const plugin = ViewPlugin.fromClass(LensTagsPlugin, { decorations: v => v.decorations });

/** The faint box backgrounds and the sticky bar of opening tags. */
export function lensTagSpans(): Extension {
  return plugin;
}
