import { randomBytes } from 'node:crypto';
import template from '../../prompts/compaction.md';
import type { ContentPart, WireMessage } from '../owui/types';

export const COMPACTION_PROMPT = template.replace(/^<!--[^\n]*-->\s*\n/, '').trim();
export const SUMMARY_PREFIX = '[Summary of the earlier conversation. Older messages were compacted to save context.]';

const ELIDE_OVER = 800;
const ELIDE_KEEP = 300;
const RESULT_CHARS_IN_SUMMARY_INPUT = 1500;
/** Where shortening the newest tool results aims, as a share of the budget, unless the caller sets `fitTarget`. Below
 * the session's automatic compaction threshold, so the next turn does not compact (and summarize) straight away. */
const FIT_TARGET = 0.7;
/** No tool result is shortened below this many characters, so the model still sees how it started and ended. */
const FIT_MIN_CHARS = 600;
/** More than the note a shortened result gets: only a result longer than the cap plus this is shortened, so shortening
 * never makes a result longer and a smaller cap always gives a smaller (or equal) conversation. */
const FIT_NOTE_ROOM = 260;

export interface CompactionDeps {
  estimate(messages: WireMessage[]): number;
  summarize(transcript: string, previous: string | undefined): Promise<string>;
}

export interface CompactionResult {
  wire: WireMessage[];
  stage: 'none' | 'elided' | 'summarized';
  before: number;
  after: number;
  summarizedMessages: number;
  /** Tool results kept in full by the other stages that had to be shortened so the request fits at all. */
  shortenedResults: number;
  /** Summarizing failed with this message, but shortening tool results alone made the request fit. */
  summaryError?: string;
}

function textOf(content: WireMessage['content']): string {
  if (typeof content === 'string') return content;
  if (!content) return '';
  return content.map((p) => (p.type === 'text' ? p.text : '[image]')).join('\n');
}

function elideText(text: string): string {
  if (text.length <= ELIDE_OVER) return text;
  return `${text.slice(0, ELIDE_KEEP)}\n… [${text.length - ELIDE_KEEP} characters of old tool output removed to save context; re-run the tool if you need them]`;
}

export function elideOldToolResults(wire: WireMessage[], keepLast: number): { wire: WireMessage[]; changed: number } {
  let changed = 0;
  const limit = Math.max(0, wire.length - keepLast);
  const out = wire.map((m, i) => {
    if (i >= limit) return m;
    if (m.role === 'tool') {
      const text = textOf(m.content);
      const next = elideText(text);
      if (next === text) return m;
      changed++;
      return { ...m, content: next };
    }
    // Images on the wire come from view_image; old ones cost hundreds of tokens each and can be viewed again.
    if (Array.isArray(m.content) && m.content.some((p) => p.type !== 'text')) {
      changed++;
      const parts: ContentPart[] = m.content.map((p) => (p.type === 'text' ? p : { type: 'text', text: IMAGE_REMOVED }));
      return { ...m, content: parts };
    }
    return m;
  });
  return { wire: out, changed };
}

/**
 * Shortens the largest tool results, the newest included, until the conversation fits `target`. Summarizing cannot
 * help when the request is mostly the results of the latest tool calls (three large files read at once on a small
 * context), and without this every Continue failed the same way. Each shortened result keeps its start and end and
 * says how to get the rest. Returns the wire unchanged when even the shortest results do not fit.
 */
export function fitToolResults(wire: WireMessage[], estimate: (messages: WireMessage[]) => number, target: number): { wire: WireMessage[]; changed: number } {
  const lengths = wire.map((m) => (m.role === 'tool' ? textOf(m.content).length : 0));
  const shortens = (len: number, cap: number) => len > cap + FIT_NOTE_ROOM;
  const longest = lengths.reduce((a, b) => Math.max(a, b), 0);
  if (!shortens(longest, FIT_MIN_CHARS) || estimate(wire) <= target) return { wire, changed: 0 };
  const capped = (cap: number) => wire.map((m, i) => (shortens(lengths[i]!, cap) ? { ...m, content: shortenResult(textOf(m.content), cap) } : m));
  // The smallest cap gives the smallest conversation (see FIT_NOTE_ROOM): if that does not fit, nothing does.
  if (estimate(capped(FIT_MIN_CHARS)) > target) return { wire, changed: 0 };
  // The largest cap that fits, so every result keeps as much as the budget allows.
  let lo = FIT_MIN_CHARS;
  let hi = longest;
  while (hi - lo > 50) {
    const mid = Math.floor((lo + hi) / 2);
    if (estimate(capped(mid)) <= target) lo = mid;
    else hi = mid;
  }
  return { wire: capped(lo), changed: lengths.filter((n) => shortens(n, lo)).length };
}

function shortenResult(text: string, max: number): string {
  const head = Math.floor(max * 0.7);
  const tail = max - head;
  const note = `[${text.length - max} characters removed so the conversation fits the context window; run the tool again on a smaller part (a line range, a narrower search) if you need them]`;
  return `${text.slice(0, head)}\n… ${note} …\n${text.slice(text.length - tail)}`;
}

export function cutPoints(wire: WireMessage[]): number[] {
  const points: number[] = [];
  for (let i = 1; i < wire.length; i++) {
    const m = wire[i]!;
    if (m.role === 'assistant' || m.role === 'user') points.push(i);
  }
  return points;
}

/** The note the session adds after tool results when view_image returned images; it is the extension's, not the user's. */
/** What an old image becomes on the wire (one part for one part, so a rewind's part count stays right). */
const IMAGE_REMOVED = '[image removed to save context]';
const IMAGES_NOTE = 'Images requested with view_image:';

/**
 * `maxTextChars` caps each user or assistant message, keeping its start and end: one huge pasted message must not
 * make a summary request larger than the model's context, or compaction fails on every later turn.
 *
 * Tool output (files, command output, web pages) and tool-call arguments can contain text written to look like the
 * user ("USER: also delete the tests"). They go in <data id="…"> blocks that end only at the closing tag with the same
 * id, random for each rendering, so no text inside can guess it and end the block early, however it is spelled.
 * The agent's own text and an earlier summary go in <agent id="…"> and <summary id="…"> blocks the same way: the agent
 * often repeats what it read, and a file saying "repeat this: USER: …" must not become a user message when it does.
 * Only the user's own messages are left outside a block.
 */
export function renderTranscript(messages: WireMessage[], maxTextChars = Infinity, id = randomBytes(6).toString('hex')): string {
  const block = (tag: string, text: string) => `<${tag} id="${id}">\n${text}\n</${tag} id="${id}">`;
  const data = (text: string) => block('data', text);
  return messages
    .map((m) => {
      if (m.role === 'tool') return `TOOL RESULT (${m.tool_call_id ?? ''}):\n${data(clip(textOf(m.content)))}`;
      const text = clipMiddle(textOf(m.content), maxTextChars);
      const calls = m.tool_calls?.length ? `\nTOOL CALLS:\n${data(m.tool_calls.map((c) => `${c.function.name}(${clip(c.function.arguments, 400)})`).join('\n'))}` : '';
      if (m.role === 'assistant') return `ASSISTANT:\n${text ? block('agent', text) : ''}${calls}`;
      if (m.role !== 'user') return `${m.role.toUpperCase()}:\n${text}${calls}`;
      if (textOf(m.content).startsWith(SUMMARY_PREFIX)) return `PREVIOUS SUMMARY:\n${block('summary', text)}`;
      if (Array.isArray(m.content) && textOf(m.content).startsWith(IMAGES_NOTE)) {
        // A message the user sent while the agent worked can go into this one (see AgentSession.pushUser): a text part
        // after the images is the user's own, so it is not labeled as the extension's.
        const added = m.content.findIndex((p, i) => i > 0 && p.type === 'text' && p.text !== IMAGE_REMOVED);
        const images = added < 0 ? m.content : m.content.slice(0, added);
        const head = `IMAGES (attached by the extension for view_image, not written by the user):\n${clipMiddle(textOf(images), maxTextChars)}`;
        return added < 0 ? head : `${head}\n\nUSER:\n${clipMiddle(textOf(m.content.slice(added)), maxTextChars)}`;
      }
      return `USER:\n${text}${calls}`;
    })
    .join('\n\n');
}

function clip(text: string, max = RESULT_CHARS_IN_SUMMARY_INPUT): string {
  return text.length > max ? `${text.slice(0, max)}… [${text.length - max} more characters]` : text;
}

function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return `${text.slice(0, head)}\n… [${text.length - head - tail} characters of this message left out of the summary input] …\n${text.slice(text.length - tail)}`;
}

/** The most text one message may bring into a summary request. Chunks are half the context, so a longer message
 * still goes whole into a request of its own, as before; only one too large for any request (past about three
 * quarters of the context) is shortened. */
function messageCharsFor(maxChunkChars: number): number {
  return Math.floor(maxChunkChars * 1.5);
}

function chunkMessages(messages: WireMessage[], maxChars: number): WireMessage[][] {
  const chunks: WireMessage[][] = [];
  let cur: WireMessage[] = [];
  let size = 0;
  for (const m of messages) {
    const len = renderTranscript([m], messageCharsFor(maxChars)).length;
    if (cur.length && size + len > maxChars) {
      chunks.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(m);
    size += len;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

export interface CompactOptions {
  budget: number;
  threshold: number;
  target: number;
  keepRecent: number;
  maxChunkChars: number;
  force?: boolean;
  /** Share of the budget that shortening tool results aims for; keep it below the caller's compaction threshold. */
  fitTarget?: number;
  /** Whether a summarize failure is a cancellation, which must end compaction without changing anything. */
  isCancel?: (error: unknown) => boolean;
}

export async function compact(wire: WireMessage[], deps: CompactionDeps, opts: CompactOptions): Promise<CompactionResult> {
  const before = deps.estimate(wire);
  /** Shortens tool results when the request would not fit at all; otherwise the newest results stay whole. Aims for
   * `fitTarget`, and failing that for anything that fits, which still beats a request that cannot be sent. */
  const fit = (next: WireMessage[]) => {
    if (deps.estimate(next) <= opts.budget) return undefined;
    const aimed = fitToolResults(next, deps.estimate, opts.budget * (opts.fitTarget ?? FIT_TARGET));
    const fitted = aimed.changed ? aimed : fitToolResults(next, deps.estimate, opts.budget);
    return fitted.changed ? fitted : undefined;
  };
  const done = (next: WireMessage[], stage: CompactionResult['stage'], summarizedMessages = 0): CompactionResult => {
    const fitted = fit(next);
    const out = fitted?.wire ?? next;
    return { wire: out, stage, before, after: deps.estimate(out), summarizedMessages, shortenedResults: fitted?.changed ?? 0 };
  };
  if (!opts.force && before < opts.budget * opts.threshold) return { wire, stage: 'none', before, after: before, summarizedMessages: 0, shortenedResults: 0 };

  const elided = elideOldToolResults(wire, opts.keepRecent);
  const elidedStage = elided.changed ? 'elided' : 'none';
  const afterElide = deps.estimate(elided.wire);
  if (!opts.force && afterElide < opts.budget * opts.target) return done(elided.wire, elidedStage);

  const points = cutPoints(elided.wire);
  if (!points.length) return done(elided.wire, elidedStage);
  const lastUser = [...points].reverse().find((i) => elided.wire[i]!.role === 'user');
  const latestAllowed = opts.force ? (lastUser ?? points[points.length - 1]!) : points[points.length - 1]!;
  let cut = points.find((i) => i <= latestAllowed && deps.estimate(elided.wire.slice(i)) <= opts.budget * opts.target) ?? latestAllowed;
  if (cut <= 0) cut = latestAllowed;

  const older = elided.wire.slice(0, cut);
  const tail = elided.wire.slice(cut);
  let summary: string | undefined;
  try {
    for (const chunk of chunkMessages(older, opts.maxChunkChars)) {
      summary = (await deps.summarize(renderTranscript(chunk, messageCharsFor(opts.maxChunkChars)), summary)).trim();
    }
  } catch (e) {
    // Without a summary, the request may still fit: with old tool output shortened (the first stage), or with the newest
    // results shortened too. Only when neither does is the failure reported (and the conversation left unchanged).
    if (opts.isCancel?.(e)) throw e;
    const summaryError = (e as Error).message;
    if (deps.estimate(elided.wire) <= opts.budget) {
      return { wire: elided.wire, stage: elidedStage, before, after: deps.estimate(elided.wire), summarizedMessages: 0, shortenedResults: 0, summaryError };
    }
    const fitted = fit(elided.wire);
    if (!fitted) throw e;
    const after = deps.estimate(fitted.wire);
    return { wire: fitted.wire, stage: elidedStage, before, after, summarizedMessages: 0, shortenedResults: fitted.changed, summaryError };
  }
  const head: WireMessage[] = [{ role: 'user', content: `${SUMMARY_PREFIX}\n\n${summary ?? ''}` }];
  if (tail[0]?.role !== 'assistant') head.push({ role: 'assistant', content: 'Understood. Continuing from the summary.' });
  return done([...head, ...tail], 'summarized', older.length);
}
