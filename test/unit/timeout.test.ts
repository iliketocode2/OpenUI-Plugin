import { describe, expect, it } from 'vitest';
import { TimeoutError, withTimeout } from '../../src/owui/retry';

describe('withTimeout', () => {
  it('returns the result when the work finishes in time', async () => {
    expect(await withTimeout(1000, 'slow', async () => 42)).toBe(42);
  });

  it('aborts the work and rejects with the message when time runs out, even if the work ignores the signal', async () => {
    let seen: AbortSignal | undefined;
    const started = Date.now();
    const p = withTimeout(30, 'Open WebUI did not answer.', (signal) => {
      seen = signal;
      return new Promise<never>(() => undefined); // a server that accepted the connection and never answers
    });
    await expect(p).rejects.toBeInstanceOf(TimeoutError);
    await expect(p).rejects.toThrow('Open WebUI did not answer.');
    expect(seen?.aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('passes on the work\'s own error', async () => {
    await expect(withTimeout(1000, 'slow', async () => Promise.reject(new Error('refused')))).rejects.toThrow('refused');
  });
});
