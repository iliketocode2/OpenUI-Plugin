import { formatDuration } from '../../src/shared/format';
import type { TranscriptItem } from '../../src/shared/protocol';

type Reply = Extract<TranscriptItem, { kind: 'assistant' }>;

/** Characters per output token for the live rate. Model output (prose, code, JSON) runs close to 4; the server's own
 * count replaces this estimate once the reply ends, when it reports usage. */
export const CHARS_PER_OUTPUT_TOKEN = 4;
/** Below this much generating time a rate is mostly noise from the first chunk's timing. */
const MIN_RATE_MS = 1500;

/** The extension's clock minus the view's, from the last state. Times in the transcript come from the extension, which
 * may run on another machine (Remote SSH, WSL, Codespaces) whose clock differs. */
let clockOffset = 0;
let lastStateClock: number | undefined;

/** Called with each state's `now`. Only a new value moves the offset: measured when the state arrives, not when the
 * view happens to render it again later, which would make the clocks run slow. */
export function setExtensionClock(extensionNow: number | undefined): void {
  if (extensionNow === undefined || extensionNow === lastStateClock) return;
  lastStateClock = extensionNow;
  clockOffset = extensionNow - Date.now();
}

/** Now, on the extension's clock. */
export function extensionNow(): number {
  return Date.now() + clockOffset;
}

export interface ReplyProgress {
  /** What the model is doing now, or how long the reply took. */
  label: string;
  /** Elapsed time, as a ticking m:ss clock while it streams. */
  clock?: string;
  /** "~9.1 tok/s" (estimated) or "9.1 tok/s" (counted by the server). */
  rate?: string;
  /** A longer explanation, shown on hover and read by screen readers. */
  detail: string;
}

export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** A token count for people: 950, 1.2k, 12k. */
export function formatTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  return n < 9950 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`;
}

/** Everything the model has produced: the answer, its reasoning and its tool calls (which stream no text). */
function outputTokens(item: Reply): { count: number; exact: boolean } {
  if (item.outputTokens) return { count: item.outputTokens, exact: true };
  return { count: (item.text.length + item.reasoning.length + (item.toolChars ?? 0)) / CHARS_PER_OUTPUT_TOKEN, exact: false };
}

function rate(item: Reply, until: number): string | undefined {
  if (item.firstAt === undefined) return undefined;
  const ms = until - item.firstAt;
  const out = outputTokens(item);
  if (ms < MIN_RATE_MS || out.count < 1) return undefined;
  return `${out.exact ? '' : '~'}${(out.count / (ms / 1000)).toFixed(1)} tok/s`;
}

function phase(item: Reply): string {
  // The name is the model's, still streaming: only a plain tool name is shown, never arbitrary text.
  if (item.toolName && /^[\w.-]{1,40}$/.test(item.toolName)) return `Writing a ${item.toolName} call`;
  if (item.toolName) return 'Writing a tool call';
  if (item.text) return 'Writing';
  if (item.reasoning) return 'Thinking';
  return 'Starting to answer';
}

/**
 * The live state of a model reply, from what the extension really knows: whether the server has answered yet (until
 * then it is loading the model or reading the request, which on a CPU can take most of the time), whether the model is
 * thinking, writing or writing a tool call, and how fast. `warming` is true while the warm-up for this model runs.
 * `now` is on the extension's clock (see extensionNow).
 */
export function replyProgress(item: Reply, now: number, warming: boolean): ReplyProgress | undefined {
  if (item.streaming) {
    const elapsed = clock(now - item.ts);
    // A failed attempt waits before the next; the line below the reply says why and for how long.
    if (item.interrupted) return { label: 'Waiting to retry', clock: elapsed, detail: item.interrupted };
    if (item.firstAt === undefined) {
      const size = item.promptTokens ? ` (request: about ${formatTokens(item.promptTokens)} tokens)` : '';
      return warming
        ? {
            label: 'Waiting for the warm-up to finish',
            clock: elapsed,
            detail: `The server is still loading the model and reading the agent's instructions. Then it reads the rest of the request${size} and starts answering.`,
          }
        : {
            label: `Waiting for the model${size}`,
            clock: elapsed,
            detail:
              'The server reads the request (the agent\'s instructions, tool definitions and the conversation) before it starts answering, after loading the model if it is not loaded. ' +
              'With a prompt cache it only reads what is new since the last request; without one, on a CPU, this can be the longest wait.',
          };
    }
    const r = rate(item, now);
    return {
      label: phase(item),
      clock: elapsed,
      ...(r ? { rate: r } : {}),
      detail: `First response after ${formatDuration(item.firstAt - item.ts)}.${r ? ` Generating at about ${r.replace('~', '')}, estimated from what it has written so far.` : ''}`,
    };
  }
  if (item.endedAt === undefined) return undefined;
  const total = formatDuration(item.endedAt - item.ts);
  const r = rate(item, item.endedAt);
  const out = outputTokens(item);
  const parts = [`Took ${total}`];
  if (item.firstAt !== undefined) parts.push(`first response after ${formatDuration(item.firstAt - item.ts)}`);
  // Counted tokens are worth showing even without a rate (a reply that arrived in one piece has no generating time).
  if (out.exact) parts.push(r ? `${formatTokens(out.count)} tokens at ${r}` : `${formatTokens(out.count)} tokens`);
  else if (r) parts.push(`about ${formatTokens(out.count)} tokens at ${r.replace('~', '')} (estimated; the server reported no usage)`);
  return { label: total, ...(r ? { rate: r } : {}), detail: `${parts.join(', ')}.` };
}
