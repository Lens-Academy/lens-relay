/**
 * @vitest-environment happy-dom
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { CommentCard } from './CommentCard';
import { formatPieces } from './commentFormat';
import { CommentReadAloudContext, threadSource } from './commentReadAloud';
import type { ReadAloudEngine } from '../../lib/read-aloud/engine';
import type { ThreadView, MessageView } from './types';

function message(over: Partial<MessageView> = {}): MessageView {
  return {
    id: 'alice|1700000000000',
    author: 'Alice',
    body: 'Hello world',
    timestamp: '1700000000000',
    canModify: true,
    ...over,
  };
}

function thread(over: Partial<ThreadView> = {}): ThreadView {
  return {
    key: '100',
    root: message(),
    replies: [],
    order: 1,
    orphan: false,
    ...over,
  };
}

describe('CommentCard', () => {
  afterEach(cleanup);

  it('renders root body, author, and badge number', () => {
    render(
      <CommentCard
        thread={thread()}
        number={1}
        focused={false}
        onFocus={vi.fn()}
        onReply={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
      />
    );
    expect(screen.getByText('Hello world')).toBeInTheDocument();
    expect(screen.getByText('Alice')).toBeInTheDocument();
    expect(screen.getByText('1')).toBeInTheDocument();
  });

  it('has no ••• menu when there is nothing to do with the message', () => {
    const t = thread({ root: message({ canModify: false }) });
    render(
      <CommentCard
        thread={t}
        focused
        onFocus={vi.fn()}
        onReply={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
      />
    );
    expect(screen.queryByRole('button', { name: 'More actions' })).toBeNull();
  });

  it('Edit flow submits via onEdit(message, body)', () => {
    const t = thread();
    const onEdit = vi.fn();
    render(
      <CommentCard
        thread={t}
        focused
        onFocus={vi.fn()}
        onReply={vi.fn()}
        onEdit={onEdit}
        onDelete={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
    // The AddCommentForm pre-fills with initialValue=body
    const textarea = screen.getByDisplayValue('Hello world') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'updated' } });
    // Find the Save submit button — submitLabel="Save"
    fireEvent.click(screen.getByText('Save'));
    expect(onEdit).toHaveBeenCalledWith(t.root, 'updated');
  });

  it('Delete flow calls onDelete(message)', () => {
    const t = thread();
    const onDelete = vi.fn();
    render(
      <CommentCard
        thread={t}
        focused
        onFocus={vi.fn()}
        onReply={vi.fn()}
        onEdit={vi.fn()}
        onDelete={onDelete}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    // Confirm dialog has its own "Delete" button via confirmLabel
    const dialogButtons = screen.getAllByText('Delete');
    // Click the confirm button (last one rendered — in the dialog)
    fireEvent.click(dialogButtons[dialogButtons.length - 1]);
    expect(onDelete).toHaveBeenCalledWith(t.root);
  });

  it("offers Delete but not Edit on someone else's comment when canDelete", () => {
    const t = thread({ root: message({ canModify: false, canDelete: true }) });
    const onDelete = vi.fn();
    render(
      <CommentCard
        thread={t}
        focused
        onFocus={vi.fn()}
        onReply={vi.fn()}
        onEdit={vi.fn()}
        onDelete={onDelete}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(screen.getByText(/Delete Alice's comment for everyone/)).toBeInTheDocument();
    const dialogButtons = screen.getAllByText('Delete');
    fireEvent.click(dialogButtons[dialogButtons.length - 1]);
    expect(onDelete).toHaveBeenCalledWith(t.root);
  });

  it('an open card has the reply bar, which sends with onReply(thread, body)', () => {
    const t = thread();
    const onReply = vi.fn();
    render(
      <CommentCard
        thread={t}
        focused
        onFocus={vi.fn()}
        onReply={onReply}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
      />
    );
    const replyArea = screen.getByPlaceholderText('Reply…');
    fireEvent.change(replyArea, { target: { value: 'thanks' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(onReply).toHaveBeenCalledWith(t, 'thanks');
  });

  it('opens on a click (onFocus with thread.key), and has no reply bar while closed', () => {
    const t = thread({ key: '42' });
    const onFocus = vi.fn();
    render(
      <CommentCard
        thread={t}
        focused={false}
        onFocus={onFocus}
        onReply={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
      />
    );
    expect(screen.queryByPlaceholderText('Reply…')).toBeNull();
    fireEvent.click(screen.getByText('Hello world'));
    expect(onFocus).toHaveBeenCalledWith('42');
  });

  it('shows reactions, and toggles one from its pill or the picker', () => {
    const root = message({ reactions: [{ emoji: '👍', names: ['Bob', 'Alice'], mine: true }] });
    const onReact = vi.fn();
    render(
      <CommentCard
        thread={thread({ root })}
        focused
        onFocus={vi.fn()}
        onReply={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onReact={onReact}
      />
    );
    const pill = screen.getByTitle('Bob, Alice');
    expect(pill).toHaveTextContent('👍2');
    expect(pill).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(pill);
    expect(onReact).toHaveBeenLastCalledWith(root, '👍');

    fireEvent.click(screen.getByRole('button', { name: 'Add reaction' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'React with 🎉' }));
    expect(onReact).toHaveBeenLastCalledWith(root, '🎉');
  });

  it('resolves from the first message and copies a link from the ••• menu', () => {
    const t = thread({ replies: [message({ id: 'bob|1', author: 'Bob', body: 'Reply', canModify: false })] });
    const onResolve = vi.fn();
    const onCopyLink = vi.fn();
    render(
      <CommentCard
        thread={t}
        focused
        onFocus={vi.fn()}
        onReply={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        actions={{ onResolve, onCopyLink }}
      />
    );
    // One resolve tick, on the first message
    const resolve = screen.getAllByRole('button', { name: 'Resolve' });
    expect(resolve).toHaveLength(1);
    fireEvent.click(resolve[0]);
    expect(onResolve).toHaveBeenCalledWith(t);

    fireEvent.click(screen.getAllByRole('button', { name: 'More actions' })[1]);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy link' }));
    expect(onCopyLink).toHaveBeenCalledWith(t);
  });
});

describe('the header line', () => {
  it('puts the number, then the name, then the time on the first message, with no avatar', () => {
    const t = thread({ replies: [message({ id: 'bob|2', author: 'Bob', body: 'a reply' })] });
    const { container } = render(
      <CommentCard thread={t} number={3} focused={false} onFocus={vi.fn()} onReply={vi.fn()} onEdit={vi.fn()} onDelete={vi.fn()} />,
    );
    const heads = [...container.querySelectorAll('.lens-comment-head')];
    expect(heads).toHaveLength(2);
    expect(heads[0].firstElementChild?.className).toBe('lens-comment-number');
    expect(heads[0].textContent).toMatch(/^3/);
    expect(heads[1].querySelector('.lens-comment-number')).toBeNull();
    expect(container.querySelector('.lens-comment-avatar')).toBeNull();
  });
});

describe('links in a comment', () => {
  afterEach(cleanup);

  const show = (body: string, onFocus = vi.fn()) =>
    render(
      <CommentCard
        thread={thread({ root: message({ body }) })}
        focused={false}
        onFocus={onFocus}
        onReply={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
      />
    );

  it('makes a bare address a link that opens in a new tab, without the full stop after it', () => {
    show('Done :)\nhttps://discord.com/channels/1/2\n\nSee https://example.org/a_(b).');
    const links = screen.getAllByRole('link');
    expect(links.map((l) => l.getAttribute('href'))).toEqual(['https://discord.com/channels/1/2', 'https://example.org/a_(b)']);
    expect(links[0]).toHaveAttribute('target', '_blank');
    expect(links[0]).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('shows the label of a markdown link and keeps the whole body in the DOM for read-aloud offsets', () => {
    const body = 'Compare [the course](https://example.org/c) with <https://example.org/a> now';
    const { container } = show(body);
    const [labelled, auto] = screen.getAllByRole('link');
    expect(labelled).toHaveAttribute('href', 'https://example.org/c');
    expect([...labelled.querySelectorAll('[hidden]')].map((n) => n.textContent)).toEqual(['[', '](https://example.org/c)']);
    expect([...auto.querySelectorAll('[hidden]')].map((n) => n.textContent)).toEqual(['<', '>']);
    expect(container.querySelector('.lens-comment-body')!.textContent).toBe(body);
  });

  it('opens only the link on a click, not the card', () => {
    const onFocus = vi.fn();
    show('See https://example.org/a', onFocus);
    fireEvent.click(screen.getByRole('link'));
    expect(onFocus).not.toHaveBeenCalled();
  });

  it('marks the heard sentence and word across a link', () => {
    const body = 'Read [the course](https://example.org/c) now. Then rest.';
    const start = body.indexOf('course');
    let emit: (h: unknown) => void = () => {};
    const t = thread({ root: message({ body }) });
    const engine = {
      isPlaying: true,
      subscribe: () => () => {},
      onHighlight: (fn: typeof emit) => { emit = fn; return () => {}; },
    } as unknown as ReadAloudEngine;
    const { container } = render(
      <CommentReadAloudContext.Provider value={engine}>
        <CommentCard thread={t} focused={false} onFocus={vi.fn()} onReply={vi.fn()} onEdit={vi.fn()} onDelete={vi.fn()} />
      </CommentReadAloudContext.Provider>
    );
    act(() => emit({ source: threadSource(t), unit: 0, word: { start, end: start + 6 } }));
    const text = (sel: string) => [...container.querySelectorAll(sel)].map((n) => n.textContent);
    expect(text('.lens-comment-read-sentence')).toEqual(['Read ', 'the course', ' now.']);
    expect(text('.lens-comment-link .lens-comment-read-word')).toEqual(['course']);
    expect(container.querySelector('.lens-comment-body')!.textContent).toBe(body);
  });

  it('never links a javascript: address', () => {
    show('[x](javascript:alert(1))');
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('shows each of two addresses with no space between them once', () => {
    const body = '<https://example.org>https://example.org';
    const { container } = show(body);
    expect(screen.getAllByRole('link')).toHaveLength(2);
    expect(container.querySelector('.lens-comment-body')!.textContent).toBe(body);
  });

  it('shows the address when the label names another site', () => {
    show('[https://bank.com](https://evil.com/x) [bank.com](https://www.bank.com/login)');
    const shown = screen.getAllByRole('link').map((l) => [...l.childNodes].filter((n) => !(n as HTMLElement).hidden).map((n) => n.textContent).join(''));
    expect(shown).toEqual(['https://evil.com/x', 'bank.com']);
  });
});

describe('formatting in a comment', () => {
  afterEach(cleanup);

  /** What is shown: the text, with the tags of its formatting */
  const shown = (body: string) => {
    const { container } = render(
      <CommentCard thread={thread({ root: message({ body }) })} focused={false} onFocus={vi.fn()} onReply={vi.fn()} onEdit={vi.fn()} onDelete={vi.fn()} />
    );
    const el = container.querySelector('.lens-comment-body')!;
    expect(el.textContent).toBe(body); // read-aloud counts characters in it
    const walk = (n: Node): string => {
      if (n.nodeType === 3) return n.textContent ?? '';
      if ((n as HTMLElement).hidden) return '';
      const inner = [...n.childNodes].map(walk).join('');
      const tag = (n as HTMLElement).tagName.toLowerCase();
      return ['strong', 'em', 's', 'code', 'a'].includes(tag) ? `<${tag}>${inner}</${tag}>` : inner;
    };
    return walk(el);
  };

  it.each([
    ['I remember, **Slava,** you said', 'I remember, <strong>Slava,</strong> you said'],
    ['*a* _b_ ~~c~~ `**d**`', '<em>a</em> <em>b</em> <s>c</s> <code>**d**</code>'],
    ['***both***', '<em><strong>both</strong></em>'],
    ['**see [the *page*](https://example.org/a_b_c)**', '<strong>see </strong><a><strong>the </strong><em><strong>page</strong></em></a>'],
    ['https://example.org/_x_/*y* and **https://example.org**', '<a>https://example.org/_x_/*y</a>* and <a><strong>https://example.org</strong></a>'],
    ['2 * 3 * 4, snake_case_name, **open', '2 * 3 * 4, snake_case_name, **open'],
    ['*one\n\ntwo*', '*one\n\ntwo*'],
    ['# Title\n- a\n* b\n1. c\n> d\n\n    e', '# Title\n- a\n* b\n1. c\n> d\n\n    e'],
    ['\\*not italic\\*', '*not italic*'],
    ['2*3*4, w*x + b*y', '2*3*4, w*x + b*y'],
    ['src/*.ts and lib/*.ts', 'src/*.ts and lib/*.ts'],
    ['\\(x\\) on \\\\server', '\\(x\\) on \\\\server'],
    ['[bank.**com**](https://evil.com/x)', '<a>https://evil.com/x</a>'],
    ['[bank\\.com](https://evil.com/x)', '<a>https://evil.com/x</a>'],
    ['[`bank`.`com`](https://evil.com/x)', '<a>https://evil.com/x</a>'],
    ['**[bank.**com](https://evil.com/x)', '**<a>https://evil.com/x</a>'],
    ['[bank.\u200bcom](https://evil.com/x)', '<a>https://evil.com/x</a>'],
    ['[**bank.com**](https://bank.com/x)', '<a><strong>bank.com</strong></a>'],
  ])('%s', (body, expected) => {
    expect(shown(body)).toBe(expected);
  });

  it('nests each format once however deep the marks go', () => {
    const body = '*a **b '.repeat(300) + 'c** d*'.repeat(300);
    const pieces = formatPieces(body, []);
    expect(Math.max(...pieces.map((p) => p.formats.length))).toBe(2);
    expect(pieces.map((p) => body.slice(p.from, p.to)).join('')).toBe(body);
  });

  it.each([
    ['too long to format', '**a** '.repeat(2000)],
    ['nested far too deep', '*a **b '.repeat(5000) + 'c** d*'.repeat(5000)],
  ])('shows a comment %s as typed', (_name, body) => {
    expect(formatPieces(body, [])).toEqual([{ from: 0, to: body.length, hidden: false, formats: [] }]);
  });

  it('survives the deepest nesting within the limit', () => {
    const body = '*('.repeat(2499) + 'a' + ')*'.repeat(2499);
    expect(formatPieces(body, []).map((p) => body.slice(p.from, p.to)).join('')).toBe(body);
  });
});
