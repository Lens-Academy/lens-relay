import type { EditorView } from '@codemirror/view';

/**
 * The view's visible ranges, widened to whole lines and merged where they then
 * touch. CodeMirror leaves inline replaced content (a comment's badge, a
 * hidden mark) out of `visibleRanges`, so one line can come in several pieces;
 * a pass over each piece would decorate that line, or a node on it, once per
 * piece. Nested marks of an em-sized class compound: a heading with two
 * comments was drawn at 1.5³ times its size.
 */
export function visibleLineRanges(view: EditorView): Array<{ from: number; to: number }> {
  const { doc } = view.state;
  const out: Array<{ from: number; to: number }> = [];
  for (const { from, to } of view.visibleRanges) {
    const start = doc.lineAt(from).from;
    const end = doc.lineAt(to).to;
    const last = out[out.length - 1];
    if (last && start <= last.to + 1) last.to = Math.max(last.to, end);
    else out.push({ from: start, to: end });
  }
  return out;
}
