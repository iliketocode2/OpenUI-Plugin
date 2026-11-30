import { describe, expect, it } from 'vitest';
import type { TranscriptItem, ViewState } from '../../src/shared/protocol';
import { TranscriptSync } from '../../src/ui/transcriptSync';
import { reducer } from '../../webview/src/state';

function state(transcript: TranscriptItem[]): ViewState {
  return {
    sessionId: 's',
    connection: { baseUrl: 'http://localhost:3000', insecure: false, hasKey: true, status: 'ok' },
    models: [],
    busy: true,
    mode: 'ask',
    transcript,
    todos: [],
    sovereignty: 'local',
    noticeAcknowledged: true,
    web: { enabled: false, verification: 'unverified' },
  };
}

const assistant: TranscriptItem = { id: 'a1', kind: 'assistant', text: 'Hel', reasoning: '', ts: 1, streaming: true, interrupted: 'Retrying (1/3) in 2s' };
const tool: TranscriptItem = { id: 't1', kind: 'tool', ts: 2, tool: 'run_command', title: 'Run tests', status: 'running' };

describe('webview state reducer', () => {
  it('ignores streamed pieces until the first full state arrives', () => {
    expect(reducer(undefined, { type: 'delta', id: 'a1', kind: 'content', text: 'x' })).toBeUndefined();
  });

  it('appends streamed text to the right part of the right message, and clears a retry notice', () => {
    let s = reducer(undefined, { type: 'state', state: state([assistant, tool]) });
    s = reducer(s, { type: 'delta', id: 'a1', kind: 'content', text: 'lo' });
    s = reducer(s, { type: 'delta', id: 'a1', kind: 'reasoning', text: 'greet' });
    expect(s?.transcript[0]).toMatchObject({ text: 'Hello', reasoning: 'greet', interrupted: undefined });
    expect(s?.transcript[1]).toBe(tool);
  });

  it('patches a tool card without touching other items, and never turns a message into a card', () => {
    const before = state([assistant, tool]);
    const s = reducer(before, { type: 'toolUpdate', id: 't1', patch: { output: 'PASS', exitCode: 0 } });
    expect(s?.transcript[1]).toMatchObject({ title: 'Run tests', output: 'PASS', exitCode: 0 });
    expect(s?.transcript[0]).toBe(assistant);
    expect(reducer(before, { type: 'toolUpdate', id: 'a1', patch: { output: 'x' } })?.transcript[0]).toBe(assistant);
    expect(before.transcript[1]).toBe(tool);
    expect(tool).not.toHaveProperty('output');
  });

  it('replaces everything with a new full state', () => {
    const next = state([]);
    expect(reducer(state([assistant]), { type: 'state', state: next })).toBe(next);
  });
});

describe('sending only the changed transcript items', () => {
  /** What the page ends up with after each message, compared with the extension's own state. */
  function page(): { apply(host: ViewState): ViewState | undefined; sync: TranscriptSync; last?: ReturnType<TranscriptSync['message']> } {
    const sync = new TranscriptSync();
    let view: ViewState | undefined;
    const p = {
      sync,
      last: undefined as ReturnType<TranscriptSync['message']> | undefined,
      apply(host: ViewState) {
        p.last = sync.message(host);
        view = reducer(view, JSON.parse(JSON.stringify(p.last)) as Parameters<typeof reducer>[1]);
        return view;
      },
    };
    return p;
  }

  it('sends the whole state first, then only changed items, and the page always matches the extension', () => {
    const p = page();
    const screenshot = `data:image/png;base64,${'A'.repeat(200_000)}`;
    const items: TranscriptItem[] = [
      { id: 'u1', kind: 'user', text: 'Open the page', ts: 1 },
      { id: 't1', kind: 'tool', ts: 2, tool: 'browser_screenshot', title: 'Screenshot', status: 'done', image: screenshot },
      { ...assistant, text: 'Here', streaming: false, interrupted: undefined },
    ];
    const host = state(items);
    expect(p.apply(host)).toEqual(host);
    expect(p.last?.type).toBe('state');

    // The agent keeps working: a message grows in place, a card is added. The screenshot is not sent again.
    (host.transcript[2] as Extract<TranscriptItem, { kind: 'assistant' }>).text += ' it is.';
    host.transcript.push({ ...tool, id: 't2' });
    expect(p.apply(host)).toEqual(host);
    expect(p.last).toMatchObject({ type: 'statePatch', order: ['u1', 't1', 'a1', 't2'] });
    expect((p.last as { changed: TranscriptItem[] }).changed.map((t) => t.id)).toEqual(['a1', 't2']);
    expect(JSON.stringify(p.last).length).toBeLessThan(5000);

    // A rewind removes items; a new screenshot replaces the old one.
    host.transcript.splice(2);
    (host.transcript[1] as Extract<TranscriptItem, { kind: 'tool' }>).image = `data:image/png;base64,${'B'.repeat(10)}`;
    expect(p.apply(host)).toEqual(host);
    expect((p.last as { changed: TranscriptItem[] }).changed.map((t) => t.id)).toEqual(['t1']);

    // Nothing changed: nothing is resent.
    expect(p.apply(host)).toEqual(host);
    expect((p.last as { changed: TranscriptItem[] }).changed).toEqual([]);
  });

  it('keeps the identity of unchanged items, so the page re-renders only what changed', () => {
    const p = page();
    const host = state([{ id: 'u1', kind: 'user', text: 'hi', ts: 1 }, { ...tool }]);
    const first = p.apply(host)!;
    (host.transcript[1] as Extract<TranscriptItem, { kind: 'tool' }>).status = 'done';
    const second = p.apply(host)!;
    expect(second.transcript[0]).toBe(first.transcript[0]);
    expect(second.transcript[1]).not.toBe(first.transcript[1]);
  });

  it('sends the whole state again after the page reloads, or if two items share an id', () => {
    const p = page();
    const host = state([{ id: 'u1', kind: 'user', text: 'hi', ts: 1 }]);
    p.apply(host);
    p.sync.reset();
    p.apply(host);
    expect(p.last?.type).toBe('state');
    host.transcript.push({ id: 'u1', kind: 'user', text: 'same id', ts: 2 });
    expect(p.apply(host)).toEqual(host);
    expect(p.last?.type).toBe('state');
  });
});
