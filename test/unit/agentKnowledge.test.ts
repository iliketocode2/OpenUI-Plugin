import { mkdir, readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SUMMARY_PREFIX } from '../../src/agent/compaction';
import type { RunContext } from '../../src/agent/session';
import { measurePrompt, outputReserve, preflight, tokensFor } from '../../src/owui/tokens';
import type { ToolDefinition, WireMessage } from '../../src/owui/types';
import { createHarness, tools, type Harness, type HarnessOptions } from '../helpers/agent';
import { MockOwui, sseChunks } from '../mock-owui/server';

const KEY = 'sk-knowledge';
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

const body = (i: number) => mock.chatRequests()[i]!.body as { model: string; messages: WireMessage[]; tools?: unknown[] };
const system = (i: number) => String(body(i).messages[0]!.content);
const say = (content: string) => ({ kind: 'sse' as const, chunks: sseChunks({ content }) });
const call = (content: string, ...calls: { name: string; arguments: object }[]) => ({ kind: 'sse' as const, chunks: sseChunks({ content, toolCalls: calls }) });

describe('building the frozen prompt', () => {
  type WithPrompt = { prompt(ctx: RunContext): Promise<{ system: string }> };

  it('waits for a context load already in progress instead of freezing a prompt without it', async () => {
    const t = await harness({ mode: 'ask' });
    let loads = 0;
    const ctx: RunContext = {
      ...t.ctx,
      loadContext: async () => {
        loads++;
        await new Promise((r) => setTimeout(r, 30));
        return { sections: ['# Project instructions\nAlways use pnpm.'], skills: [] };
      },
    };
    const session = t.session as unknown as WithPrompt;
    const [a, b] = await Promise.all([session.prompt(ctx), session.prompt(ctx)]);
    expect(a.system).toContain('Always use pnpm.');
    expect(b.system).toContain('Always use pnpm.');
    expect(loads).toBe(1);
  });

  it('rebuilds the prompt when the instructions change, but not for a new date', async () => {
    const t = await harness({ mode: 'ask' });
    const session = t.session as unknown as WithPrompt;
    const withInstructions = (text: string): RunContext => ({ ...t.ctx, systemPrompt: () => text });
    const first = await session.prompt(withInstructions('Shell: Git Bash (bash). Date: 2026-11-29'));
    expect(await session.prompt(withInstructions('Shell: Git Bash (bash). Date: 2026-11-30'))).toBe(first);
    const switched = await session.prompt(withInstructions('Shell: PowerShell (pwsh). Date: 2026-11-30'));
    expect(switched.system).toContain('PowerShell');
  });
});

describe('memory and skills in the system prompt', () => {
  it('includes AGENTS.md, the memory index and skills, and returns the task list in the tool result', async () => {
    const t = await harness({ mode: 'ask' });
    await writeFile(path.join(t.workspace, 'AGENTS.md'), 'Always use pnpm.');
    await mkdir(path.join(t.workspace, '.owui', 'memory'), { recursive: true });
    await writeFile(path.join(t.workspace, '.owui', 'memory', 'MEMORY.md'), '# Project memory\n- [build](build.md) — pnpm test runs vitest\n');
    await mkdir(path.join(t.workspace, '.owui', 'skills', 'viz'), { recursive: true });
    await writeFile(path.join(t.workspace, '.owui', 'skills', 'viz', 'SKILL.md'), '---\nname: dataviz\ndescription: Charts with accessible palettes\n---\nBody');
    mock.enqueue(
      call('', { name: 'todo_write', arguments: { todos: [{ content: 'Write schema', status: 'in_progress' }] } }),
      call('', { name: 'load_skill', arguments: { name: 'dataviz' } }),
      say('ok'),
    );
    await t.session.send('build a dashboard', t.ctx);
    expect(system(0)).toContain('Always use pnpm.');
    expect(system(0)).toContain('pnpm test runs vitest');
    expect(system(0)).toContain('- dataviz: Charts with accessible palettes');
    expect(system(1)).toBe(system(0));
    expect(system(1)).not.toContain('Write schema');
    expect(String(body(1).messages.at(-1)!.content)).toContain('1. [~] Write schema');
    expect(String(body(2).messages.at(-1)!.content)).toContain('Body');
  });

  it('offers load_skill only when skills exist', async () => {
    const t = await harness({ mode: 'ask' });
    mock.enqueue(say('ok'));
    await t.session.send('hi', t.ctx);
    expect((body(0).tools as { function: { name: string } }[]).map((d) => d.function.name)).not.toContain('load_skill');
  });

  it('saves memory through update_memory with an approval in ask mode, without changing the system prompt', async () => {
    const t = await harness({ mode: 'ask' });
    mock.enqueue(call('', { name: 'update_memory', arguments: { topic: 'build', content: 'Run pnpm test', summary: 'Testing' } }), say('saved'));
    await t.session.send('remember how to test', t.ctx);
    expect(t.approvalsSeen.map((a) => a.tool)).toEqual(['update_memory']);
    expect(t.createdDirs).toEqual([path.join(t.workspace, '.owui')]);
    expect(await readFile(path.join(t.workspace, '.owui', 'memory', 'MEMORY.md'), 'utf8')).toContain('- [build](build.md) — Testing');
    mock.enqueue(say('next'));
    await t.session.send('again', t.ctx);
    expect(system(2)).toBe(system(0));
  });
});

describe('automatic compaction', () => {
  const longAnswer = (i: number) => `Step ${i}: ${'lorem ipsum dolor sit amet '.repeat(220)}`;
  type WithPrompt = { prompt(ctx: RunContext): Promise<{ system: string; defs: ToolDefinition[] }> };

  /** Tokens of the agent's instructions and tool definitions, as the session estimates them before any server count. */
  async function promptTokens(t: Harness): Promise<number> {
    const { system, defs } = await (t.session as unknown as WithPrompt).prompt(t.ctx);
    return tokensFor(measurePrompt([{ role: 'system', content: system }], defs));
  }

  /** Sets the context size that leaves the conversation `budget` tokens after the room kept for the answer and the
   * instructions (estimated `correction` times larger), so these tests keep working as the instructions grow. */
  async function leaveForConversation(t: Harness, budget: number, correction = 1): Promise<number> {
    const base = Math.ceil((await promptTokens(t)) * correction);
    let size = Math.ceil((budget + base) / 0.75);
    while (size - outputReserve(size) - base < budget) size++;
    while (size - 1 - outputReserve(size - 1) - base >= budget) size--;
    t.ctx.model.contextSize = size;
    return base;
  }

  it('summarizes older turns before a request that would not fit, then continues', async () => {
    // Four long answers fit; the fifth question needs compaction.
    const t = await harness();
    await leaveForConversation(t, 7360);
    for (let i = 0; i < 4; i++) {
      mock.enqueue(say(longAnswer(i)));
      await t.session.send(`question ${i}`, t.ctx);
    }
    const before = mock.chatRequests().length;
    mock.enqueue(say('- Goal: answer questions\n- State: four answers given'), say('final answer'));
    await t.session.send('question 4', t.ctx);
    const summaryReq = body(before);
    expect(summaryReq.tools).toBeUndefined();
    expect(String(summaryReq.messages[0]!.content)).toMatch(/compress the history of a coding session/);
    expect(String(summaryReq.messages[1]!.content)).toMatch(/USER:\n\[Permission mode: ask before acting[^\]]*\]\n\[Session scratchpad: [^\]]+\]\n\nquestion 0/);
    const turn = body(before + 1);
    expect(String(turn.messages[1]!.content).startsWith(SUMMARY_PREFIX)).toBe(true);
    expect(String(turn.messages[1]!.content)).toContain('four answers given');
    expect(turn.messages.at(-1)).toEqual({ role: 'user', content: 'question 4' });
    expect(t.session.transcript.some((x) => x.kind === 'notice' && /summarized \d+ earlier messages/.test(x.text))).toBe(true);
    expect(t.session.transcript.filter((x) => x.kind === 'user')).toHaveLength(5);
  });

  it('plans with the token counts the server reports, not only with characters', async () => {
    const t = await harness();
    // The server counts about 1.56 times the character-based estimate for the first request, so the conversation
    // needs compacting two questions earlier than in the test above, where usage is never reported.
    const base = await leaveForConversation(t, 4830, 1.56);
    const firstRequest = base / 1.56 + 50;
    mock.enqueue({ kind: 'sse', chunks: sseChunks({ content: longAnswer(0), usage: { prompt_tokens: Math.round(firstRequest * 1.56), completion_tokens: 1700 } }) });
    await t.session.send('question 0', t.ctx);
    mock.enqueue(say(longAnswer(1)));
    await t.session.send('question 1', t.ctx);
    const before = mock.chatRequests().length;
    // Summary chunks are sized in corrected tokens too, so each of the four messages is summarized on its own.
    mock.enqueue(...[1, 2, 3, 4].map((i) => say(`- Summary after part ${i}`)), say('final answer'));
    await t.session.send('question 2', t.ctx);
    expect(String(body(before).messages[0]!.content)).toMatch(/compress the history of a coding session/);
    expect(String(body(before + 4).messages[1]!.content)).toBe(`${SUMMARY_PREFIX}

- Summary after part 4`);
    expect(body(before + 4).tools).toBeDefined();
    expect(t.session.transcript.some((x) => x.kind === 'warning' && /truncated/.test(x.text))).toBe(false);
    expect(t.session.transcript.some((x) => x.kind === 'error')).toBe(false);
  });

  it('compacts before asking again when an empty reply comes with the context nearly full', async () => {
    const t = await harness();
    for (let i = 0; i < 3; i++) {
      mock.enqueue(say(longAnswer(i)));
      await t.session.send(`question ${i}`, t.ctx);
    }
    // The next request must be "nearly full" (the session's preflight says so) but under automatic compaction (80% of
    // what the context leaves for the conversation). The size is found with the session's own measures of the exact
    // request it will send, and taken from the middle of the sizes that qualify. Approximating the two thresholds by
    // hand left a margin small enough that on macOS (longer temporary paths in the instructions) the test failed.
    const { system, defs } = await (t.session as unknown as WithPrompt).prompt(t.ctx);
    const next: WireMessage[] = [...t.session.wireMessages(), { role: 'user', content: 'question 3' }];
    const request = tokensFor(measurePrompt([{ role: 'system', content: system }, ...next], defs));
    const instructions = tokensFor(measurePrompt([{ role: 'system', content: system }], defs));
    const conversation = tokensFor(measurePrompt(next));
    const qualifies = (size: number) =>
      preflight(request, size, outputReserve(size)).kind === 'near' && conversation < (size - outputReserve(size) - instructions) * 0.8;
    const sizes: number[] = [];
    for (let size = 2048; size <= 65_536; size++) if (qualifies(size)) sizes.push(size);
    expect(sizes.length, 'no context size is nearly full yet under automatic compaction').toBeGreaterThan(100);
    t.ctx.model.contextSize = sizes[Math.floor(sizes.length / 2)]!;
    const before = mock.chatRequests().length;
    // How many summary requests compaction makes depends on the budget (older messages go in chunks sized from it), and
    // the budget on the length of the paths in the instructions; on macOS it was two. So summary requests are answered
    // by what they ask, and only the agent's own requests take the queue.
    const isSummary = (b: unknown) => /compress the history of a coding session/.test(String((b as { messages: WireMessage[] }).messages[0]!.content));
    mock.answer((b) => (isSummary(b) ? say('- Goal: answer questions\n- State: three answers given') : undefined));
    mock.enqueue(say(''), say('final answer'));
    await t.session.send('question 3', t.ctx);
    // The empty reply, then the summary request(s) (no tools), then the same question again on the compacted wire.
    const sent = mock.chatRequests().slice(before).map((r) => r.body);
    const what = () =>
      JSON.stringify({
        contextSize: t.ctx.model.contextSize,
        sizes: [sizes[0], sizes.at(-1)],
        requests: sent.map((b) => String((b as { messages: WireMessage[] }).messages[0]!.content).slice(0, 40)),
        notices: t.session.transcript.filter((x) => x.kind === 'notice' || x.kind === 'warning' || x.kind === 'error').map((x) => ('text' in x ? x.text.slice(0, 120) : '')),
      });
    expect(sent.length, what()).toBeGreaterThanOrEqual(3);
    expect(sent.slice(1, -1).every(isSummary), what()).toBe(true);
    expect(mock.pending(), what()).toBe(0);
    expect(body(before).tools).toBeDefined();
    expect(isSummary(body(before))).toBe(false);
    const retry = body(mock.chatRequests().length - 1);
    expect(isSummary(retry)).toBe(false);
    expect(String(retry.messages[1]!.content).startsWith(SUMMARY_PREFIX)).toBe(true);
    expect(String(retry.messages.at(-1)!.content)).toContain('question 3');
    const notices = t.session.transcript.filter((x) => x.kind === 'notice').map((x) => x.text);
    expect(notices).toContainEqual(expect.stringMatching(/empty reply with the context nearly full\. Compacting/));
    expect(notices).toContainEqual(expect.stringMatching(/^Compacted the conversation: summarized/));
    const items = t.session.transcript;
    const retried = items.findIndex((x) => x.kind === 'notice' && /nearly full/.test(x.text));
    expect(items.findIndex((x) => x.kind === 'assistant' && x.text === 'final answer')).toBeGreaterThan(retried);
    expect(items.some((x) => x.kind === 'warning' && /empty reply/.test(x.text))).toBe(false);
  });

  it('shortens the newest tool results when large files read at once do not fit, so the run carries on', async () => {
    const t = await harness({ mode: 'auto' });
    for (const n of [1, 2, 3]) await writeFile(path.join(t.workspace, `f${n}.txt`), `FIRST${n}\n${'a line of ordinary text\n'.repeat(330)}`);
    // About 2,300 tokens per file: three of them are far more than the conversation may use.
    await leaveForConversation(t, 4000);
    mock.enqueue(
      call('', ...[1, 2, 3].map((n) => ({ name: 'read_file', arguments: { path: `f${n}.txt` } }))),
      say('- Goal: read three files'),
      // The turn after the fit must not compact (and summarize away what was just read) again.
      call('', { name: 'glob', arguments: { pattern: '*.md' } }),
      say('read them'),
    );
    await t.session.send('read the three files', t.ctx);
    const items = t.session.transcript;
    expect(items.filter((x) => x.kind === 'error')).toEqual([]);
    expect(items.find((x) => x.kind === 'assistant' && x.text === 'read them')).toBeDefined();
    const summaryRequests = mock.chatRequests().filter((r) => /compress the history/.test(String((r.body as { messages: WireMessage[] }).messages[0]!.content)));
    expect(summaryRequests).toHaveLength(1);
    expect(items.filter((x) => x.kind === 'notice' && /^Compact/.test(x.text))).toHaveLength(1);
    expect(items.some((x) => x.kind === 'notice' && /3 recent tool results were also shortened to fit/.test(x.text))).toBe(true);
    const last = body(mock.chatRequests().length - 1);
    const results = last.messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
    expect(results).toHaveLength(4);
    for (const [i, text] of results.slice(0, 3).entries()) {
      expect(text).toContain(`FIRST${i + 1}`);
      expect(text).toMatch(/characters removed so the conversation fits the context window/);
    }
  });

  it('shortens the newest tool results even when the summary request fails', async () => {
    const t = await harness({ mode: 'auto', maxRetries: 0 });
    for (const n of [1, 2, 3]) await writeFile(path.join(t.workspace, `f${n}.txt`), `FIRST${n}\n${'a line of ordinary text\n'.repeat(330)}`);
    await leaveForConversation(t, 4000);
    mock.enqueue(
      call('', ...[1, 2, 3].map((n) => ({ name: 'read_file', arguments: { path: `f${n}.txt` } }))),
      { kind: 'json', status: 500, body: { detail: 'summary model crashed' } },
      say('read them anyway'),
    );
    await t.session.send('read the three files', t.ctx);
    const items = t.session.transcript;
    expect(items.filter((x) => x.kind === 'error')).toEqual([]);
    expect(items.some((x) => x.kind === 'notice' && /^Summarizing the conversation failed \(.*summary model crashed.*\), so 3 recent tool results were shortened instead/.test(x.text))).toBe(true);
    expect(items.find((x) => x.kind === 'assistant' && x.text === 'read them anyway')).toBeDefined();
    // The request itself was not summarized away.
    expect(body(mock.chatRequests().length - 1).messages.some((m) => String(m.content).endsWith('read the three files'))).toBe(true);
  });

  it('keeps the token correction per model, so a switch never plans with another tokenizer', async () => {
    const t = await harness();
    const rawOf = (i: number) => tokensFor(measurePrompt(body(i).messages, body(i).tools as ToolDefinition[]));
    // This model's tokenizer counts far more than the estimate; the correction is capped at three times.
    mock.enqueue({ kind: 'sse', chunks: sseChunks({ content: 'one', usage: { prompt_tokens: 99_999, completion_tokens: 1 } }) }, say('two'), say('three'));
    await t.session.send('first', t.ctx);
    await t.session.send('second', t.ctx);
    expect(t.session.usage).toMatchObject({ estimated: true, promptTokens: Math.ceil(rawOf(1) * 3) });
    t.ctx.model = { ...t.ctx.model, id: 'other-model', name: 'Other Model' };
    await t.session.send('third', t.ctx);
    expect(body(2).model).toBe('other-model');
    expect(t.session.usage).toMatchObject({ estimated: true, promptTokens: rawOf(2) });
  });

  it('keeps the conversation unchanged when summarizing fails', async () => {
    const t = await harness({ maxRetries: 0 });
    await leaveForConversation(t, 7360);
    for (let i = 0; i < 4; i++) {
      mock.enqueue(say(longAnswer(i)));
      await t.session.send(`question ${i}`, t.ctx);
    }
    const wireBefore = JSON.stringify(t.session.wireMessages());
    mock.enqueue({ kind: 'json', status: 500, body: { detail: 'summary model crashed' } }, say('answered anyway'));
    await t.session.send('question 4', t.ctx);
    expect(t.session.transcript.some((x) => x.kind === 'notice' && /Compaction failed: .*summary model crashed/.test(x.text))).toBe(true);
    expect(JSON.stringify(t.session.wireMessages().slice(0, -2))).toBe(wireBefore);
  });

  it('/compact summarizes on demand and rewinding a compacted message only restores code', async () => {
    const t = await harness({ mode: 'auto' });
    await writeFile(path.join(t.workspace, 'a.txt'), 'v1');
    mock.enqueue(call('', { name: 'write_file', arguments: { path: 'a.txt', content: 'v2' } }), say('first'));
    await t.session.send('first request', t.ctx);
    mock.enqueue(say('second'));
    await t.session.send('second request', t.ctx);
    mock.enqueue(say('- Summary of the first request'));
    await t.session.compactNow(t.ctx);
    const wire = t.session.wireMessages();
    expect(String(wire[0]!.content).startsWith(SUMMARY_PREFIX)).toBe(true);
    expect(wire.some((m) => m.content === 'second request')).toBe(true);
    expect(wire.some((m) => m.content === 'first request')).toBe(false);

    const [first, second] = t.session.transcript.filter((x) => x.kind === 'user');
    const res = await t.session.rewind(first!.id, 'both');
    expect(res?.text).toBe('');
    expect(t.session.transcript.some((x) => x.kind === 'warning' && /compacted into a summary/.test(x.text))).toBe(true);
    // The later message stays in the conversation, so its own checkpoint must survive for its Rewind button.
    expect(await t.session.rewindPreview(second!.id)).toEqual([]);
    // The model keeps its conversation, so it must hear that the files changed under it.
    expect(await readFile(path.join(t.workspace, 'a.txt'), 'utf8')).toBe('v1');
    expect(t.session.toRecord('x', undefined, 'auto').notes).toEqual([expect.stringMatching(/^\[The user rewound the workspace files to the state before the message "first request"/)]);
    const back = await t.session.rewind(second!.id, 'conversation');
    expect(back?.text).toBe('second request');
    expect(t.session.wireMessages().some((m) => m.content === 'second request')).toBe(false);
    expect(String(t.session.wireMessages()[0]!.content).startsWith(SUMMARY_PREFIX)).toBe(true);
  });
});

describe('rewinding and continuing', () => {
  it('a Continue after a rewind reports the files of the request it continues', async () => {
    const t = await harness({ mode: 'auto', maxIterations: 1 });
    mock.enqueue(say('first'));
    await t.session.send('first request', t.ctx);
    // Paused after one step, so the conversation ends with a tool result and can be continued.
    mock.enqueue(call('', { name: 'write_file', arguments: { path: 'b.txt', content: 'b' } }));
    await t.session.send('second request', t.ctx);
    mock.enqueue(say('third'));
    await t.session.send('third request', t.ctx);
    const third = t.session.transcript.filter((x) => x.kind === 'user').at(-1)!;
    expect((await t.session.rewind(third.id, 'conversation'))?.text).toBe('third request');
    expect(t.session.canResume()).toBe(true);

    mock.enqueue(call('', { name: 'write_file', arguments: { path: 'c.txt', content: 'c' } }));
    await t.session.resume(t.ctx);
    const summary = t.session.transcript.filter((x) => x.kind === 'summary').at(-1);
    expect(summary?.kind === 'summary' && summary.files.map((f) => f.display).sort()).toEqual(['b.txt', 'c.txt']);
    // One summary for the continued request: the one from before the rewind was replaced.
    expect(t.session.transcript.filter((x) => x.kind === 'summary')).toHaveLength(1);
  });
});

describe('malformed tool-call arguments', () => {
  it('replays broken arguments as an empty object and tells the model what it sent', async () => {
    const t = await harness();
    mock.enqueue({ kind: 'sse', chunks: sseChunks({ content: '', toolCalls: [{ name: 'read_file', arguments: '{"path": "a.txt"' }] }) }, say('fixed it'));
    await t.session.send('read a.txt', t.ctx);
    const second = body(1).messages;
    expect(second.find((m) => m.tool_calls)?.tool_calls?.[0]?.function.arguments).toBe('{}');
    expect(String(second.find((m) => m.role === 'tool')?.content)).toMatch(/not valid JSON[\s\S]*you sent: \{"path": "a\.txt"$/);

    // Sessions saved by earlier versions are repaired when they are opened.
    const record = structuredClone(t.session.toRecord('Broken', 'mock-model', 'ask'));
    const saved = record.wire.find((m) => m.tool_calls)!;
    saved.tool_calls![0]!.function.arguments = '{"path": "a.txt"';
    const r = await createHarness({ baseUrl: mock.baseUrl, apiKey: KEY });
    try {
      r.session.restore(record);
      expect(r.session.wireMessages().find((m) => m.tool_calls)?.tool_calls?.[0]?.function.arguments).toBe('{}');
    } finally {
      await r.cleanup();
    }
  });
});

describe('saving and resuming sessions', () => {
  it('round-trips a session and repairs interrupted state', async () => {
    const t = await harness({ approve: () => undefined });
    mock.enqueue(call('', { name: 'run_command', arguments: { command: 'echo hi', description: 'Echo' } }));
    const pending = t.session.send('run something', t.ctx);
    while (!tools(t.session).some((c) => c.status === 'awaiting-approval')) await new Promise((r) => setTimeout(r, 20));
    const record = structuredClone(t.session.toRecord('Run something', 'mock-model', 'ask'));
    t.session.stop();
    await pending;

    const r = await createHarness({ baseUrl: mock.baseUrl, apiKey: KEY });
    try {
      r.session.restore(record);
      expect(r.session.id).not.toBe(record.id);
      const card = tools(r.session)[0]!;
      expect(card.status).toBe('cancelled');
      expect(card.approval).toBeUndefined();
      const wire = r.session.wireMessages();
      const callId = wire.find((m) => m.tool_calls)?.tool_calls?.[0]?.id;
      expect(wire.at(-1)).toMatchObject({ role: 'tool', tool_call_id: callId, content: expect.stringMatching(/Not run/) });
      expect(r.session.canResume()).toBe(true);
      mock.enqueue(say('resumed fine'));
      await r.session.resume(r.ctx);
      expect(r.session.transcript.filter((x) => x.kind === 'assistant').at(-1)).toMatchObject({ text: 'resumed fine' });
      // The restored request's checkpoint is followed, so Continue gets the same run summary as in the original window.
      expect(r.session.transcript.at(-1)?.kind).toBe('summary');
    } finally {
      await r.cleanup();
    }
  });
});
