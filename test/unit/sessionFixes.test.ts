import { readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WireMessage } from '../../src/owui/types';
import { createHarness, type Harness, type HarnessOptions } from '../helpers/agent';
import { MockOwui, sseChunks } from '../mock-owui/server';

// Found in the 0.7.0 review, fixed in 0.7.1.

const KEY = 'sk-session';
let mock: MockOwui;
let h: Harness | undefined;

beforeEach(async () => {
  mock = new MockOwui({ apiKey: KEY });
  await mock.start();
});

afterEach(async () => {
  await h?.cleanup();
  h = undefined;
  await mock.stop();
});

async function harness(opts: Partial<HarnessOptions> = {}): Promise<Harness> {
  h = await createHarness({ baseUrl: mock.baseUrl, apiKey: KEY, ...opts });
  return h;
}

const body = (i: number) => mock.chatRequests()[i]!.body as { messages: WireMessage[] };
const say = (content: string) => ({ kind: 'sse' as const, chunks: sseChunks({ content }) });
const write = (file: string, content: string) => ({ kind: 'sse' as const, chunks: sseChunks({ content: '', toolCalls: [{ name: 'write_file', arguments: { path: file, content } }] }) });
const text = (m: WireMessage | undefined) => (typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content));
const reviews = (t: Harness) => t.session.transcript.filter((i) => i.kind === 'review');
const reviewed = (t: Harness) => reviews(t).map((r) => (r.kind === 'review' ? r.files.map((f) => f.display).sort() : []));

/** As the step limit leaves a run: paused, so Continue resumes it. */
function pause(t: Harness): void {
  t.session.transcript.push({ id: `pause-${Date.now()}`, kind: 'error', text: 'Paused', ts: Date.now() });
  (t.session.wireMessages() as WireMessage[]).push({ role: 'user', content: 'Continue.' });
}

/** Starts a run that writes `a.txt`, and queues `steer` once the agent works on it. */
async function steeredRun(t: Harness, steer: string): Promise<void> {
  const running = t.session.send('write a', t.ctx);
  let queued = false;
  while (!queued) {
    if (t.session.transcript.some((i) => i.kind === 'tool')) queued = t.session.enqueue(steer);
    await new Promise((r) => setTimeout(r, 5));
  }
  await running;
}

describe('Auto-accept with review after Continue', () => {
  it('reviews a file again when the agent edits it after the user kept it', async () => {
    const t = await harness({ mode: 'review', approve: () => ({ decision: 'allow' }) });
    mock.enqueue(write('a.txt', 'a1'), say('Wrote a.'));
    await t.session.send('write a', t.ctx);
    const first = reviews(t)[0]!;
    await t.session.reviewDecision(first.id, undefined, 'keep');

    pause(t);
    mock.enqueue(write('a.txt', 'a2'), say('Changed a again.'));
    await t.session.resume(t.ctx);
    expect(reviewed(t)).toEqual([['a.txt'], ['a.txt']]);

    // A Continue that writes nothing offers nothing.
    await t.session.reviewDecision(reviews(t)[1]!.id, undefined, 'keep');
    pause(t);
    mock.enqueue(say('Nothing more.'));
    await t.session.resume(t.ctx);
    expect(reviews(t)).toHaveLength(2);
  });

  it('reviews a reverted file again when the agent writes the reverted edit back', async () => {
    const t = await harness({ mode: 'review', approve: () => ({ decision: 'allow' }) });
    await writeFile(path.join(t.workspace, 'a.txt'), 'a0');
    mock.enqueue(write('a.txt', 'a1'), say('Wrote a.'));
    await t.session.send('write a', t.ctx);
    await t.session.reviewDecision(reviews(t)[0]!.id, undefined, 'revert');
    expect(await readFile(path.join(t.workspace, 'a.txt'), 'utf8')).toBe('a0');

    pause(t);
    mock.enqueue(write('a.txt', 'a1'), say('Wrote a again.'));
    await t.session.resume(t.ctx);
    expect(reviewed(t)).toEqual([['a.txt'], ['a.txt']]);
  });
});

describe('notes for the model after a conversation rewind', () => {
  it('keeps the note of a code-only rewind of an earlier message that stays in the conversation', async () => {
    const t = await harness({ mode: 'auto', approve: () => ({ decision: 'allow' }) });
    mock.enqueue(write('a.txt', 'a1'), say('one done'), say('two done'), say('three done'));
    await t.session.send('one', t.ctx);
    await t.session.send('two', t.ctx);
    await t.session.send('three', t.ctx);
    const users = t.session.transcript.filter((i) => i.kind === 'user');
    await t.session.rewind(users[0]!.id, 'code');
    await t.session.rewind(users[2]!.id, 'conversation');
    mock.enqueue(say('four done'));
    await t.session.send('four', t.ctx);
    const last = text(body(mock.chatRequests().length - 1).messages.at(-1));
    expect(last).toMatch(/rewound the workspace files to the state before the message "one"/);
    expect(last).toMatch(/four$/);
  });

  it('drops the note of a message the conversation rewind removed', async () => {
    const t = await harness({ mode: 'auto', approve: () => ({ decision: 'allow' }) });
    mock.enqueue(say('one done'), write('a.txt', 'a1'), say('two done'));
    await t.session.send('one', t.ctx);
    await t.session.send('two', t.ctx);
    const users = t.session.transcript.filter((i) => i.kind === 'user');
    await t.session.rewind(users[1]!.id, 'code');
    await t.session.rewind(users[1]!.id, 'conversation');
    mock.enqueue(say('ok'));
    await t.session.send('again', t.ctx);
    expect(text(body(mock.chatRequests().length - 1).messages.at(-1))).not.toMatch(/rewound the workspace/);
  });
});

describe('a steering message never makes two user messages in a row', () => {
  it('goes into the user message the model gave an empty reply to, and a rewind takes it out again', async () => {
    const t = await harness();
    mock.enqueue(say(''), { kind: 'sse', chunks: sseChunks({ content: '' }), headersDelayMs: 200 }, say('answered the queued question'));
    const running = t.session.send('first', t.ctx);
    while (mock.chatRequests().length < 2) await new Promise((r) => setTimeout(r, 5));
    t.session.enqueue('try this instead');
    await running;
    const sent = body(2).messages;
    for (let i = 1; i < sent.length; i++) expect(sent[i - 1]!.role === 'user' && sent[i]!.role === 'user').toBe(false);
    expect(text(sent.at(-1))).toMatch(/first[\s\S]*try this instead$/);

    const steer = t.session.transcript.filter((i) => i.kind === 'user').at(-1)!;
    await t.session.rewind(steer.id, 'conversation');
    const wire = t.session.wireMessages();
    expect(wire.at(-1)!.role).toBe('user');
    expect(text(wire.at(-1))).toMatch(/first$/);
    expect(text(wire.at(-1))).not.toMatch(/try this instead/);
  });

  it('goes into the user message that carries images from view_image', async () => {
    const t = await harness({ mode: 'auto', vision: true, override: { vision: true } });
    // A 1×1 PNG.
    await writeFile(
      path.join(t.workspace, 'dot.png'),
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'),
    );
    mock.enqueue(
      { kind: 'sse', chunks: sseChunks({ content: '', toolCalls: [{ name: 'view_image', arguments: { path: 'dot.png' } }] }), headersDelayMs: 200 },
      say('It is a dot.'),
    );
    const running = t.session.send('look at dot.png', t.ctx);
    while (!t.session.enqueue('and say its color')) await new Promise((r) => setTimeout(r, 5));
    await running;
    const sent = body(1).messages;
    for (let i = 1; i < sent.length; i++) expect(sent[i - 1]!.role === 'user' && sent[i]!.role === 'user').toBe(false);
    const last = sent.at(-1)!;
    expect(Array.isArray(last.content) && last.content.some((p) => p.type === 'image_url')).toBe(true);
    expect(text(last)).toMatch(/and say its color/);
  });
});

describe('queued messages and reopened sessions', () => {
  it('saves messages queued but not delivered, and gives them back when the session is opened again', async () => {
    const t = await harness();
    mock.enqueue({ kind: 'sse', chunks: sseChunks({ content: 'slow' }), headersDelayMs: 1000 });
    const running = t.session.send('do something slow', t.ctx);
    await new Promise((r) => setTimeout(r, 50));
    t.session.enqueue('and then this');
    // VS Code saves the session while the agent works, then closes.
    const record = JSON.parse(JSON.stringify(t.session.toRecord('t', undefined, 'ask')));
    expect(record.queued).toEqual(['and then this']);
    t.session.stop();
    await running;

    t.unsent.length = 0;
    t.session.restore(record);
    expect(t.unsent).toEqual(['and then this']);
    expect(t.session.transcript.some((i) => i.kind === 'notice' && /queued message was delivered, so it is back in the message box/.test(i.text))).toBe(true);
  });

  it('reviews a Continue after reopening from the request, not from the steering message', async () => {
    const t = await harness({ mode: 'review', approve: () => ({ decision: 'allow' }) });
    mock.enqueue(write('a.txt', 'a1'), write('b.txt', 'b1'), say('Wrote both.'));
    await steeredRun(t, 'also write b');
    expect(reviewed(t)).toEqual([['a.txt', 'b.txt']]);
    await t.session.reviewDecision(reviews(t)[0]!.id, undefined, 'keep');

    // Reopened (the window reloaded), then Continue with one more file.
    t.session.restore(JSON.parse(JSON.stringify(t.session.toRecord('t', undefined, 'review'))));
    pause(t);
    mock.enqueue(write('c.txt', 'c1'), say('Wrote c.'));
    await t.session.resume(t.ctx);
    expect(reviewed(t)).toEqual([['a.txt', 'b.txt'], ['c.txt']]);
  });
});
