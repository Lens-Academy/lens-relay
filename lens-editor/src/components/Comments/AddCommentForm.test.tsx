/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AddCommentForm } from './AddCommentForm';

describe.each(['form', 'bar'] as const)('formatting shortcuts in the comment %s', (variant) => {
  afterEach(cleanup);

  const field = (text: string, from: number, to: number) => {
    const onSubmit = vi.fn();
    render(<AddCommentForm variant={variant} initialValue={text} onSubmit={onSubmit} onCancel={vi.fn()} />);
    const el = screen.getByRole('textbox') as HTMLTextAreaElement;
    el.setSelectionRange(from, to);
    return { el, onSubmit };
  };

  it('Ctrl+B makes the selection bold, a second time takes it back, and it is sent', () => {
    const { el, onSubmit } = field('ask Slava now', 4, 9);
    expect(fireEvent.keyDown(el, { key: 'b', ctrlKey: true })).toBe(false);
    expect(el.value).toBe('ask **Slava** now');
    expect(el.value.slice(el.selectionStart, el.selectionEnd)).toBe('Slava');
    fireEvent.keyDown(el, { key: 'b', ctrlKey: true });
    expect(el.value).toBe('ask Slava now');
    fireEvent.keyDown(el, { key: 'b', metaKey: true });
    fireEvent.keyDown(el, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledWith('ask **Slava** now');
  });

  it('Ctrl+I makes italic; with nothing typed the cursor lands between the marks', () => {
    const { el } = field('', 0, 0);
    fireEvent.keyDown(el, { key: 'i', ctrlKey: true });
    expect([el.value, el.selectionStart]).toEqual(['**', 1]);
  });

  it('keeps a selected space outside the marks', () => {
    const { el } = field('ask Slava now', 4, 10);
    fireEvent.keyDown(el, { key: 'b', ctrlKey: true });
    expect(el.value).toBe('ask **Slava** now');
  });

  it('leaves other keys alone', () => {
    const { el } = field('ab', 0, 2);
    expect(fireEvent.keyDown(el, { key: 'b' })).toBe(true);
    expect(fireEvent.keyDown(el, { key: 'b', ctrlKey: true, shiftKey: true })).toBe(true);
    expect(el.value).toBe('ab');
  });
});
