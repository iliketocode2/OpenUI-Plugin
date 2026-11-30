import { describe, expect, it } from 'vitest';
import { ENTRY_LIMIT, HISTORY_LIMIT, IDLE, caretAllows, keepDraft, remember, step, type Recall } from '../../webview/src/inputHistory';

describe('message box history', () => {
  it('remembers sent messages newest first, moves a repeat to the front and ignores blank ones', () => {
    let entries = remember([], 'first');
    entries = remember(entries, 'second');
    entries = remember(entries, 'first');
    entries = remember(entries, '   ');
    expect(entries).toEqual(['first', 'second']);
  });

  it(`keeps at most ${HISTORY_LIMIT} messages`, () => {
    let entries: string[] = [];
    for (let i = 0; i < HISTORY_LIMIT + 5; i++) entries = remember(entries, `m${i}`);
    expect(entries).toHaveLength(HISTORY_LIMIT);
    expect(entries[0]).toBe(`m${HISTORY_LIMIT + 4}`);
  });

  it('steps back with Up, forward with Down, and restores the draft past the newest message', () => {
    const entries = ['newest', 'older', 'oldest'];
    let recall: Recall = IDLE;
    const texts: string[] = [];
    for (const d of ['up', 'up', 'up', 'down', 'down', 'down'] as const) {
      const next = step(entries, recall, d, texts.at(-1) ?? 'my draft');
      expect(next, d).toBeDefined();
      recall = next!.recall;
      texts.push(next!.text);
    }
    expect(texts).toEqual(['newest', 'older', 'oldest', 'older', 'newest', 'my draft']);
    expect(recall).toEqual(IDLE);
  });

  it('does nothing past the oldest message, with no history, or on Down without a recall', () => {
    expect(step(['only'], { index: 0, draft: '' }, 'up', 'only')).toBeUndefined();
    expect(step([], IDLE, 'up', '')).toBeUndefined();
    expect(step(['a'], IDLE, 'down', 'typing')).toBeUndefined();
  });

  it('only starts recalling with the caret at the very start (Up) or end (Down)', () => {
    const text = 'line one\nline two';
    expect(caretAllows('up', text, 0, 0)).toBe(true);
    // Still on the first line, but a long line can wrap, so Up must move the caret rather than replace the draft.
    expect(caretAllows('up', text, 3, 3)).toBe(false);
    expect(caretAllows('down', text, 12, 12)).toBe(false);
    expect(caretAllows('down', text, text.length, text.length)).toBe(true);
    expect(caretAllows('up', text, 0, 4)).toBe(false);
    expect(caretAllows('up', '', 0, 0)).toBe(true);
  });

  it('does not remember very long messages, but keeps a long draft', () => {
    const long = 'x'.repeat(ENTRY_LIMIT + 1);
    expect(remember(['a'], long)).toEqual(['a']);
    expect(keepDraft(['a'], { index: 0, draft: long })).toEqual([long, 'a']);
    expect(keepDraft(['a'], IDLE)).toEqual(['a']);
    expect(keepDraft(['a'], { index: 0, draft: '  ' })).toEqual(['a']);
  });

  it('steps down safely when the history shrank while it was shown', () => {
    // Showing the third of three messages, then two disappear (a rewind, for example): Down shows the oldest left.
    expect(step(['only'], { index: 2, draft: 'draft' }, 'down', 'gone')).toEqual({ recall: { index: 0, draft: 'draft' }, text: 'only' });
    expect(step([], { index: 2, draft: 'draft' }, 'down', 'gone')).toEqual({ recall: IDLE, text: 'draft' });
    expect(step(['a', 'b'], { index: 5, draft: 'd' }, 'down', 'x')).toEqual({ recall: { index: 1, draft: 'd' }, text: 'b' });
  });
});
