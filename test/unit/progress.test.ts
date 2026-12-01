import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TranscriptItem } from '../../src/shared/protocol';
import { extensionNow, replyProgress, setExtensionClock } from '../../webview/src/progress';

type Reply = Extract<TranscriptItem, { kind: 'assistant' }>;
const T = 1_000_000;
const reply = (over: Partial<Reply>): Reply => ({ id: 'a', kind: 'assistant', text: '', reasoning: '', ts: T, streaming: true, ...over });

afterEach(() => vi.useRealTimers());

describe('replyProgress', () => {
  it('says what the model is waiting for before its first response, with a clock', () => {
    expect(replyProgress(reply({ promptTokens: 6200 }), T + 72_000, false)).toMatchObject({
      label: 'Waiting for the model (request: about 6.2k tokens)',
      clock: '1:12',
      detail: expect.stringMatching(/With a prompt cache it only reads what is new since the last request/),
    });
    expect(replyProgress(reply({}), T + 3000, false)).toMatchObject({ label: 'Waiting for the model', clock: '0:03' });
    expect(replyProgress(reply({ promptTokens: 9999 }), T, false)!.label).toBe('Waiting for the model (request: about 10k tokens)');
    // While the warm-up still runs, that is what the reply waits for.
    expect(replyProgress(reply({ promptTokens: 900 }), T + 5000, true)).toMatchObject({
      label: 'Waiting for the warm-up to finish',
      detail: "The server is still loading the model and reading the agent's instructions. Then it reads the rest of the request (request: about 900 tokens) and starts answering.",
    });
  });

  it('shows a retry as a retry, not as reading the request', () => {
    expect(replyProgress(reply({ interrupted: 'Retrying (1/3) in 30s: connection reset' }), T + 40_000, false)).toEqual({
      label: 'Waiting to retry',
      clock: '0:40',
      detail: 'Retrying (1/3) in 30s: connection reset',
    });
  });

  it('shows thinking, writing and writing a tool call, with an estimated rate that counts the tool call too', () => {
    // 400 characters in 10 s of generation: about 100 tokens, 10 tok/s.
    const thinking = replyProgress(reply({ firstAt: T + 20_000, reasoning: 'x'.repeat(400) }), T + 30_000, false);
    expect(thinking).toMatchObject({ label: 'Thinking', clock: '0:30', rate: '~10.0 tok/s' });
    expect(thinking!.detail).toBe('First response after 20.0s. Generating at about 10.0 tok/s, estimated from what it has written so far.');
    expect(replyProgress(reply({ firstAt: T + 20_000, text: 'Hello' }), T + 21_000, false)).toEqual({ label: 'Writing', clock: '0:21', detail: 'First response after 20.0s.' });
    // Found in review: a long write_file streams no text, so it read as "Thinking" at ~0 tok/s for minutes.
    const tool = replyProgress(reply({ firstAt: T + 10_000, text: "I'll write the file.", toolName: 'write_file', toolChars: 12_000 }), T + 310_000, false);
    expect(tool).toMatchObject({ label: 'Writing a write_file call', clock: '5:10', rate: '~10.0 tok/s' });
    expect(replyProgress(reply({ firstAt: T + 10_000 }), T + 10_500, false)!.label).toBe('Starting to answer');
  });

  it('sums up a finished reply, with the server-counted tokens whenever it reports usage', () => {
    const counted = replyProgress(reply({ streaming: false, firstAt: T + 12_000, endedAt: T + 41_000, text: 'x'.repeat(100), outputTokens: 290 }), T + 99_000, false);
    expect(counted).toEqual({ label: '41.0s', rate: '10.0 tok/s', detail: 'Took 41.0s, first response after 12.0s, 290 tokens at 10.0 tok/s.' });
    const estimated = replyProgress(reply({ streaming: false, firstAt: T + 1000, endedAt: T + 11_000, text: 'x'.repeat(400) }), T + 99_000, false);
    expect(estimated!.rate).toBe('~10.0 tok/s');
    expect(estimated!.detail).toMatch(/about 100 tokens at 10\.0 tok\/s \(estimated; the server reported no usage\)\.$/);
    // A reply that arrived in one piece has no generating time, so no rate, but its counted tokens still show.
    const whole = replyProgress(reply({ streaming: false, firstAt: T + 60_000, endedAt: T + 60_050, text: 'x', outputTokens: 1000 }), T, false);
    expect(whole).toEqual({ label: '1m00s', detail: 'Took 1m00s, first response after 1m00s, 1.0k tokens.' });
    // Saved by an earlier version: no timing to show.
    expect(replyProgress(reply({ streaming: false }), T, false)).toBeUndefined();
  });
});

describe('extension clock', () => {
  it("measures on the extension's clock, set when a state arrives and not when the view renders again", () => {
    vi.useFakeTimers();
    vi.setSystemTime(50_000);
    // The extension (on a remote machine) is 7 s ahead of this view.
    setExtensionClock(57_000);
    expect(extensionNow()).toBe(57_000);
    vi.setSystemTime(60_000);
    // Rendering the same state again later must not move the offset.
    setExtensionClock(57_000);
    expect(extensionNow()).toBe(67_000);
    setExtensionClock(undefined);
    expect(extensionNow()).toBe(67_000);
  });
});
