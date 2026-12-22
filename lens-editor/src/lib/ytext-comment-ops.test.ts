import { describe, it, expect, beforeEach } from 'vitest';
import * as Y from 'yjs';
import { setCurrentAuthor } from '../components/Editor/extensions/criticmarkup';
import { parse, parseThreads, decodeCommentContent } from './criticmarkup-parser';
import {
  insertCommentInYText,
  replyInYText,
  deleteRangeInYText,
  removeThreadInYText,
  editRangeContentInYText,
  isOwnRange,
  toggleReactionInYText,
} from './ytext-comment-ops';

describe('ytext-comment-ops', () => {
  let doc: Y.Doc;
  let ytext: Y.Text;

  beforeEach(() => {
    doc = new Y.Doc();
    ytext = doc.getText('contents');
    setCurrentAuthor('alice');
  });

  it('inserts a comment with author metadata that round-trips through the parser', () => {
    ytext.insert(0, 'Hello world.');
    insertCommentInYText(ytext, 'first thought', 5);

    const ranges = parse(ytext.toString());
    const comment = ranges.find(r => r.type === 'comment');
    expect(comment).toBeDefined();
    expect(comment?.metadata?.author).toBe('alice');
    expect(comment?.content).toBe('first thought');
  });

  it('escapes | in a comment, so one in a table row keeps the row whole', () => {
    ytext.insert(0, '| A | B |\n|---|---|\n| one | two |');
    insertCommentInYText(ytext, 'either | or\nboth \\| neither', ytext.toString().indexOf('one') + 3);

    const row = ytext.toString().split('\n')[2];
    expect(row.replace(/\\\|/g, '').split('|')).toHaveLength(4); // still two cells
    const comment = parse(ytext.toString()).find(r => r.type === 'comment');
    expect(comment?.content).toBe('either | or\nboth \\| neither');
  });

  it('reads back every comment as written: |, \\|, \\\\, a literal \\n and newlines', () => {
    for (const body of ['a | b', 'a \\| b', 'back\\\\slash', 'literal \\n here', 'two\nlines', 'all | \\| \\\\ \\n\nend\\']) {
      const doc = new Y.Doc();
      const text = doc.getText('contents');
      text.insert(0, '| A |\n|---|\n| one |');
      insertCommentInYText(text, body, text.toString().indexOf('one') + 3);
      expect(parse(text.toString()).find(r => r.type === 'comment')?.content).toBe(body);
    }
  });

  it('wraps the text a comment is on in a highlight the comment follows', () => {
    ytext.insert(0, 'Hello world.');
    const at = insertCommentInYText(ytext, 'which world?', 11, 6);

    expect(ytext.toString()).toMatch(/^Hello \{==world==\}\{>>.*@@which world\?<<\}\.$/);
    const ranges = parse(ytext.toString());
    expect(ranges.map((r) => r.type)).toEqual(['highlight', 'comment']);
    expect(ranges[1].from).toBe(at);
  });

  it('replies append a second comment that parseThreads groups with the first', () => {
    ytext.insert(0, 'Hello.');
    insertCommentInYText(ytext, 'first', 5);

    // Reply at the end of the just-inserted thread
    const firstRanges = parse(ytext.toString());
    const first = firstRanges.find(r => r.type === 'comment')!;
    replyInYText(ytext, 'reply text', first.to);

    const threads = parseThreads(parse(ytext.toString()));
    expect(threads).toHaveLength(1);
    expect(threads[0].comments).toHaveLength(2);
    expect(threads[0].comments[0].content).toBe('first');
    expect(threads[0].comments[1].content).toBe('reply text');
  });

  it('keeps a new comment written against another one out of its thread', () => {
    ytext.insert(0, 'Hello. World.');
    insertCommentInYText(ytext, 'first', 6);
    const first = parse(ytext.toString()).find((r) => r.type === 'comment')!;
    // Just after it, and just before it
    const after = insertCommentInYText(ytext, 'after', first.to);
    expect(parse(ytext.toString()).find((r) => r.content === 'after')?.from).toBe(after);
    insertCommentInYText(ytext, 'before', first.from);

    const threads = parseThreads(parse(ytext.toString()));
    expect(threads.map((t) => t.comments.map((c) => c.content))).toEqual([['before'], ['first'], ['after']]);
  });

  it('deletes the entire criticmarkup range when deleteRangeInYText is called', () => {
    ytext.insert(0, 'Before.');
    insertCommentInYText(ytext, 'doomed', 6);
    const before = parse(ytext.toString()).find(r => r.type === 'comment')!;

    deleteRangeInYText(ytext, before);

    expect(parse(ytext.toString())).toHaveLength(0);
    expect(ytext.toString()).toBe('Before.');
  });

  it('editRangeContentInYText replaces only the content slice, preserving metadata', () => {
    ytext.insert(0, 'Hi.');
    insertCommentInYText(ytext, 'old text', 2);
    const before = parse(ytext.toString()).find(r => r.type === 'comment')!;

    editRangeContentInYText(ytext, before, 'NEW text');

    const after = parse(ytext.toString()).find(r => r.type === 'comment')!;
    expect(after.content).toBe('NEW text');
    expect(after.metadata?.author).toBe('alice');
  });

  it('isOwnRange compares the author against the current author', () => {
    ytext.insert(0, 'Body.');
    setCurrentAuthor('alice');
    insertCommentInYText(ytext, 'mine', 4);
    setCurrentAuthor('bob');
    insertCommentInYText(ytext, 'theirs', 4);

    const ranges = parse(ytext.toString()).filter(r => r.type === 'comment');
    expect(ranges).toHaveLength(2);

    setCurrentAuthor('alice');
    const own = ranges.filter(isOwnRange);
    expect(own).toHaveLength(1);
    expect(own[0].content).toBe('mine');
  });

  it('roundtrips multi-line comment content through the encode/decode pair', () => {
    ytext.insert(0, 'Body.');
    insertCommentInYText(ytext, 'line one\nline two\\with-backslash', 4);
    const range = parse(ytext.toString()).find(r => r.type === 'comment')!;
    // The parser returns the raw stored content (still escaped); the sidebar
    // calls decodeCommentContent before display. We assert the round trip
    // recovers the original.
    expect(decodeCommentContent(range.content)).toBe('line one\nline two\\with-backslash');
  });

  it('toggles a reaction in the metadata, which the parser reads back, and drops the key when the last goes', () => {
    ytext.insert(0, 'Body.');
    insertCommentInYText(ytext, 'nice', 4);
    const comment = () => parse(ytext.toString()).find(r => r.type === 'comment')!;

    toggleReactionInYText(ytext, comment(), '👍', 'Bob');
    toggleReactionInYText(ytext, comment(), '👍', 'Carol "C" {x}');
    expect(comment().metadata?.reactions).toEqual([['👍', 'Bob'], ['👍', 'Carol C x']]);
    expect(comment().metadata?.author).toBe('alice');
    expect(decodeCommentContent(comment().content)).toBe('nice');

    toggleReactionInYText(ytext, comment(), '👍', 'Bob');
    toggleReactionInYText(ytext, comment(), '👍', 'Carol C x');
    expect(comment().metadata?.reactions).toBeUndefined();
    expect(ytext.toString()).not.toContain('reactions');
  });
});

describe('removeThreadInYText', () => {
  it('removes the thread and its highlight, keeping the highlighted text', () => {
    const doc = new Y.Doc();
    const ytext = doc.getText('contents');
    setCurrentAuthor('alice');
    ytext.insert(0, 'We plan to ship it soon.');
    insertCommentInYText(ytext, 'why?', 'We plan to ship it'.length, 'We plan to '.length);
    const thread = parseThreads(parse(ytext.toString()))[0];
    replyInYText(ytext, 'because', thread.to);

    const ranges = parse(ytext.toString());
    removeThreadInYText(ytext, ranges, parseThreads(ranges)[0].comments);
    expect(ytext.toString()).toBe('We plan to ship it soon.');
  });
});
