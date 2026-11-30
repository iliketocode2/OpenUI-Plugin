import { mkdir, readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SUMMARY_PREFIX } from '../../src/agent/compaction';
import type { RunContext } from '../../src/agent/session';
import type { WireMessage } from '../../src/owui/types';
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

const body = (i: number) => mock.chatRequests()[i]!.body as { messages: WireMessage[]; tools?: unknown[] };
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
  // With 14000 tokens, four long answers fit and the fifth question needs compaction. The usable budget shrinks as the
  // instructions and tool definitions grow, so this sits well above the size where compaction would start a turn early.
  const longAnswer = (i: number) => `Step ${i}: ${'lorem ipsum dolor sit amet '.repeat(220)}`;

  it('summarizes older turns before a request that would not fit, then continues', async () => {
    const t = await harness({ override: { contextSize: 14000 } });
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
    const t = await harness({ override: { contextSize: 13000 } });
    // The server counts about 1.5 times the character-based estimate for the first request, so the conversation
    // needs compacting two questions earlier than in the test above, where usage is never reported.
    mock.enqueue({ kind: 'sse', chunks: sseChunks({ content: longAnswer(0), usage: { prompt_tokens: 5000, completion_tokens: 1700 } }) });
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
    // Sized so that after three long answers the request is "nearly full" (80% of the context counting instructions
    // and tools) but not yet over the automatic compaction threshold. If the system prompt grows a lot, adjust it.
    const t = await harness({ override: { contextSize: 13500 } });
    for (let i = 0; i < 3; i++) {
      mock.enqueue(say(longAnswer(i)));
      await t.session.send(`question ${i}`, t.ctx);
    }
    const before = mock.chatRequests().length;
    mock.enqueue(say(''), say('- Goal: answer questions\n- State: three answers given'), say('final answer'));
    await t.session.send('question 3', t.ctx);
    // The empty reply, then the summary request (no tools), then the same question again on the compacted wire.
    expect(mock.chatRequests().length - before).toBe(3);
    expect(body(before).tools).toBeDefined();
    expect(String(body(before + 1).messages[0]!.content)).toMatch(/compress the history of a coding session/);
    expect(String(body(before + 2).messages[1]!.content).startsWith(SUMMARY_PREFIX)).toBe(true);
    expect(String(body(before + 2).messages.at(-1)!.content)).toContain('question 3');
    const notices = t.session.transcript.filter((x) => x.kind === 'notice').map((x) => x.text);
    expect(notices).toContainEqual(expect.stringMatching(/empty reply with the context nearly full\. Compacting/));
    expect(notices).toContainEqual(expect.stringMatching(/^Compacted the conversation: summarized/));
    const items = t.session.transcript;
    const retried = items.findIndex((x) => x.kind === 'notice' && /nearly full/.test(x.text));
    expect(items.findIndex((x) => x.kind === 'assistant' && x.text === 'final answer')).toBeGreaterThan(retried);
    expect(items.some((x) => x.kind === 'warning' && /empty reply/.test(x.text))).toBe(false);
  });

  it('keeps the conversation unchanged when summarizing fails', async () => {
    const t = await harness({ override: { contextSize: 14000 }, maxRetries: 0 });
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
    const back = await t.session.rewind(second!.id, 'conversation');
    expect(back?.text).toBe('second request');
    expect(t.session.wireMessages().some((m) => m.content === 'second request')).toBe(false);
    expect(String(t.session.wireMessages()[0]!.content).startsWith(SUMMARY_PREFIX)).toBe(true);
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
      expect(r.session.transcript.at(-1)).toMatchObject({ kind: 'assistant', text: 'resumed fine' });
    } finally {
      await r.cleanup();
    }
  });
});
