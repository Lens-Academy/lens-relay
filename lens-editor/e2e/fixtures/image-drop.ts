import '../../src/index.css';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { Autolink, Table, TaskList } from '@lezer/markdown';
import { WikilinkExtension } from '../../src/components/Editor/extensions/wikilinkParser';
import { livePreview } from '../../src/components/Editor/extensions/livePreview';
import { criticMarkupExtension } from '../../src/components/Editor/extensions/criticmarkup';
import { imagePasteExtension } from '../../src/components/Editor/extensions/imagePaste';
import { pasteLink } from '../../src/components/Editor/extensions/pasteLink';
import { editorTheme } from '../../src/components/Editor/editorTheme';

const filePath = '/Lens Edu/Lenses/C-Acc - How this course works.md';

const state = EditorState.create({
  doc: 'First line\n\nLast line',
  extensions: [
    markdown({
      base: markdownLanguage,
      extensions: [WikilinkExtension, TaskList, Autolink, Table],
      addKeymap: false,
      pasteURLAsLink: false,
    }),
    livePreview(),
    criticMarkupExtension(),
    // Editor.tsx's order: image paste before pasteLink
    imagePasteExtension({ getFolderDoc: () => null, getCurrentFilePath: () => filePath }),
    pasteLink({ getMetadata: () => ({}), getCurrentFilePath: () => filePath }),
    EditorView.lineWrapping,
    editorTheme,
  ],
});

const view = new EditorView({ state, parent: document.querySelector('#editor')! });
(window as unknown as { __view: EditorView }).__view = view;
