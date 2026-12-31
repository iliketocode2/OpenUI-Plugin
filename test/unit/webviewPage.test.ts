import { mkdtemp, readFile, rm } from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import * as esbuild from 'esbuild';
import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ToWebview, TranscriptItem, ViewState } from '../../src/shared/protocol';
import { renderHtml } from '../../src/ui/html';

/** The built chat view in a real Chrome or Edge, with the same HTML and CSP the extension uses, and a stand-in for the
 * VS Code API that records what the page sends. */
let out: string;
let server: http.Server;
let origin: string;
let browser: Browser;
let page: Page;

const root = path.join(__dirname, '..', '..');

beforeAll(async () => {
  out = await mkdtemp(path.join(tmpdir(), 'owui webview '));
  await esbuild.build({
    entryPoints: [path.join(root, 'webview/src/main.tsx')],
    outfile: path.join(out, 'main.js'),
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    jsx: 'automatic',
    jsxImportSource: 'preact',
    logLevel: 'warning',
  });
  const script = await readFile(path.join(out, 'main.js'));
  const styles = await readFile(path.join(root, 'webview/src/styles.css'));
  server = http.createServer((req, res) => {
    if (req.url === '/main.js') return void res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(script);
    if (req.url === '/styles.css') return void res.writeHead(200, { 'Content-Type': 'text/css' }).end(styles);
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(renderHtml({ cspSource: origin, nonce: 'testnonce', scriptUri: '/main.js', styleUri: '/styles.css' }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { chromium } = await import('playwright-core');
  const failures: string[] = [];
  for (const channel of ['chrome', 'msedge']) {
    try {
      browser = await chromium.launch({ channel, headless: true });
      break;
    } catch (e) {
      failures.push(`${channel}: ${(e as Error).message.split('\n')[0]}`);
    }
  }
  if (!browser) throw new Error(`No Chrome or Edge to run the webview in: ${failures.join('; ')}`);
});

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => server?.close(() => r()));
  await rm(out, { recursive: true, force: true });
});

beforeEach(async () => {
  await page?.context().close();
  const context = await browser.newContext();
  // The page may only reach the test server, like the real webview with connect-src 'none'.
  await context.route('**/*', (route) => (route.request().url().startsWith(origin) ? route.continue() : route.abort()));
  page = await context.newPage();
  await page.addInitScript(() => {
    const w = window as unknown as { posted: unknown[]; acquireVsCodeApi: () => unknown };
    w.posted = [];
    // Like VS Code's webview state, kept while the view is hidden and the page thrown away (here: across a reload).
    w.acquireVsCodeApi = () => ({
      postMessage: (m: unknown) => w.posted.push(m),
      getState: () => {
        const saved = sessionStorage.getItem('vscode-state');
        return saved ? JSON.parse(saved) : undefined;
      },
      setState: (v: unknown) => sessionStorage.setItem('vscode-state', JSON.stringify(v)),
    });
  });
  await page.goto(`${origin}/`);
  await page.waitForFunction(() => (window as unknown as { posted: { type: string }[] }).posted.some((m) => m.type === 'ready'));
});

function viewState(transcript: TranscriptItem[], busy = false): ViewState {
  return {
    sessionId: 's',
    connection: { baseUrl: 'http://localhost:3000', insecure: false, hasKey: true, status: 'ok' },
    models: [{ id: 'm', name: 'Model', local: true, vision: false, thinking: true, contextSize: 16384, contextSource: 'setting' }],
    selectedModel: 'm',
    busy,
    mode: 'ask',
    transcript,
    todos: [],
    sovereignty: 'local',
    noticeAcknowledged: true,
    web: { enabled: false, verification: 'unverified' },
  };
}

async function send(msg: ToWebview): Promise<void> {
  await page.evaluate((m) => window.postMessage(m, '*'), msg);
}

// Home, End and Ctrl+Home are not caret moves in a macOS textarea (Cmd+Up is), so place the caret directly.
async function caretTo(where: 'start' | 'end'): Promise<void> {
  await page.evaluate((w) => {
    const box = document.getElementById('prompt') as HTMLTextAreaElement;
    const at = w === 'start' ? 0 : box.value.length;
    box.setSelectionRange(at, at);
  }, where);
}

async function posted(type?: string): Promise<{ type: string; [k: string]: unknown }[]> {
  const all = await page.evaluate(() => (window as unknown as { posted: { type: string }[] }).posted);
  return type ? all.filter((m) => m.type === type) : all;
}

type ToolCardItem = Extract<TranscriptItem, { kind: 'tool' }>;
const approval = (id: string): TranscriptItem => ({
  id,
  kind: 'tool',
  ts: 2,
  tool: 'run_command',
  title: 'Delete the build folder',
  status: 'awaiting-approval',
  input: 'rm -rf build',
  approval: { kind: 'command', question: 'Run this command?', warnings: [] },
});

describe('chat view page', () => {
  it('shows hostile model output as text and never runs it', async () => {
    const text = [
      '<script>window.pwned = 1</script>',
      '<img src=x onerror="window.pwned = 2">',
      '[open](javascript:window.pwned=3) [cmd](command:workbench.action.terminal.new) [web](https://example.com/)',
      '```"><img src=x onerror=window.pwned=4>\ncode\n```',
      '<svg onload="window.pwned = 5"></svg>',
    ].join('\n\n');
    await send({
      type: 'state',
      state: viewState([
        { id: 'u', kind: 'user', text: '<img src=x onerror="window.pwned = 6">', ts: 1 },
        { id: 'a', kind: 'assistant', text, reasoning: '<img src=x onerror="window.pwned = 7">', ts: 2, streaming: false },
        { id: 't', kind: 'tool', ts: 3, tool: 'read_file', title: '<img src=x onerror="window.pwned = 8">', status: 'done', output: '<script>window.pwned = 9</script>' },
      ]),
    });
    await page.waitForSelector('.markdown');
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined();
    expect(await page.locator('img, .markdown svg, script:not([src])').count()).toBe(0);
    expect(await page.locator('.markdown').first().innerText()).toContain('<script>window.pwned = 1</script>');
    for (const link of await page.locator('.markdown a').all()) await link.click();
    expect((await posted('openLink')).map((m) => m.href)).toEqual(['https://example.com/']);
  });

  it('shows how long slow tools ran and waited, and nothing for quick ones', async () => {
    const tool = (id: string, extra: Partial<Extract<TranscriptItem, { kind: 'tool' }>>): TranscriptItem => ({ id, kind: 'tool', ts: 2, tool: 'run_command', title: id, status: 'done', ...extra });
    await send({
      type: 'state',
      state: viewState([
        tool('quick', { durationMs: 300, waitedMs: 200 }),
        tool('slow', { durationMs: 41_200, waitedMs: 192_000 }),
        tool('approved', { durationMs: 100, waitedMs: 5_000 }),
      ]),
    });
    await page.waitForSelector('.tool-time');
    const times = page.locator('.tool-time');
    expect(await times.count()).toBe(2);
    expect(await times.nth(0).innerText()).toBe('41.2s');
    expect(await times.nth(0).getAttribute('aria-label')).toBe('Ran for 41.2s, waited 3m12s for your approval');
    expect(await times.nth(1).innerText()).toBe('waited 5.0s');
  });

  it('shows a ticking warm-up chip and composer hint while the model loads, and a warning if it failed', async () => {
    await send({ type: 'state', state: { ...viewState([]), warmUp: { status: 'warming', modelId: 'm', startedAt: Date.now() - 42_000 } } });
    const chip = page.locator('.warmup');
    await chip.waitFor();
    expect(await chip.textContent()).toMatch(/Loading model… 0:4[23]/);
    await expect.poll(async () => chip.textContent(), { timeout: 3000 }).toMatch(/0:4[4-5]/);
    expect(await page.getAttribute('#prompt', 'placeholder')).toMatch(/model is loading/);
    expect(await page.isEnabled('#prompt')).toBe(true);

    await send({ type: 'state', state: { ...viewState([]), warmUp: { status: 'failed', modelId: 'm', startedAt: Date.now(), error: 'HTTP 503' } } });
    await expect.poll(async () => chip.textContent()).toBe('Warm-up failed');
    expect(await chip.getAttribute('title')).toContain('HTTP 503');
    expect(await page.getAttribute('#prompt', 'placeholder')).toMatch(/^Describe a task/);

    await send({ type: 'state', state: viewState([]) });
    await expect.poll(async () => chip.count()).toBe(0);
  });

  it('offers Implement this plan only after a finished plan-mode answer', async () => {
    const plan: TranscriptItem[] = [
      { id: 'u', kind: 'user', text: 'plan it', ts: 1 },
      { id: 'a', kind: 'assistant', text: '1. Do the thing', reasoning: '', ts: 2, streaming: false },
    ];
    const button = page.getByRole('button', { name: 'Implement this plan' });
    await send({ type: 'state', state: { ...viewState(plan), mode: 'plan' } });
    await button.waitFor();
    await button.click();
    expect(await posted('implementPlan')).toHaveLength(1);

    await send({ type: 'state', state: { ...viewState(plan, true), mode: 'plan' } });
    await expect.poll(() => button.count()).toBe(0);
    await send({ type: 'state', state: viewState(plan) });
    await page.waitForTimeout(100);
    expect(await button.count()).toBe(0);
    await send({ type: 'state', state: { ...viewState([...plan, { id: 'w', kind: 'warning', text: 'empty', ts: 3 }]), mode: 'plan' } });
    await page.waitForTimeout(100);
    expect(await button.count()).toBe(0);
  });

  it('shows the run summary: files to open, command outcomes, warnings and unchecked changes', async () => {
    await send({
      type: 'state',
      state: viewState([
        {
          id: 's',
          kind: 'summary',
          ts: 3,
          files: [
            { absolute: '/ws/src/page.tsx', display: 'src/page.tsx', action: 'added' },
            { absolute: '/ws/old.css', display: 'old.css', action: 'deleted' },
          ],
          commands: [
            { command: 'npm run build', status: 'done', exitCode: 0, background: false },
            { command: 'npm run lint', status: 'error', exitCode: 1, background: false },
            { command: 'rm -rf dist', status: 'denied', background: false },
          ],
          warnings: ['npm audit reports 2 vulnerabilities (1 high, 1 critical).'],
          unverified: true,
        },
      ]),
    });
    const card = page.getByRole('region', { name: 'Run summary' });
    await card.waitFor();
    const text = await card.innerText();
    expect(text).toContain('2 files changed by the agent');
    expect(text).toContain('3 commands');
    expect(text).toContain('npm audit reports 2 vulnerabilities (1 high, 1 critical).');
    expect(text).toContain('Nothing was run after the last file change');
    expect(text).toContain('not written by the model');
    expect(await card.locator('.outcome-ok').allInnerTexts()).toEqual(['exit 0']);
    expect(await card.locator('.outcome-bad').allInnerTexts()).toEqual(['exit 1']);
    expect(await card.locator('.summary-command .hint').allInnerTexts()).toEqual(['denied']);
    await card.getByRole('button', { name: 'src/page.tsx' }).click();
    expect(await posted('openFile')).toEqual([{ type: 'openFile', path: '/ws/src/page.tsx' }]);
    expect(await card.getByRole('button', { name: 'old.css' }).count()).toBe(0);
  });

  it('shows a pause at the step limit as a status with Continue, and real errors as alerts', async () => {
    await send({
      type: 'state',
      state: viewState([
        { id: 'p', kind: 'error', ts: 1, text: 'Paused after 50 steps so you can check on it.', action: 'continue' },
        { id: 'e', kind: 'error', ts: 2, text: 'Open WebUI rejected the request.', action: 'retry' },
      ]),
    });
    const pause = page.locator('.banner-pause');
    await pause.waitFor();
    expect(await pause.getAttribute('role')).toBe('status');
    expect(await pause.getAttribute('class')).toContain('banner-warn');
    expect(await page.locator('.banner-error').getAttribute('role')).toBe('alert');
    await pause.getByRole('button', { name: 'Continue' }).click();
    expect(await posted('continue')).toHaveLength(1);
  });

  it('collapses and labels a task list the agent left unfinished', async () => {
    const todos = [
      { content: 'Write a', status: 'completed' as const },
      { content: 'Check a', status: 'pending' as const },
    ];
    await send({ type: 'state', state: { ...viewState([]), todos } });
    const panel = page.locator('details.todos');
    await panel.waitFor();
    expect(await panel.getAttribute('open')).not.toBeNull();
    expect(await panel.locator('summary').textContent()).toBe('Tasks 1/2');

    await send({ type: 'state', state: { ...viewState([]), todos, todosStale: true } });
    await expect.poll(() => panel.locator('summary').textContent()).toBe('Tasks 1/2 · not updated by the agent');
    expect(await panel.getAttribute('class')).toContain('todos-stale');
    expect(await panel.getAttribute('open')).toBeNull();
    expect(await panel.locator('summary').getAttribute('title')).toMatch(/may not match what was done/);

    // While the agent runs again, the list is its current progress and is shown normally.
    await send({ type: 'state', state: { ...viewState([], true), todos, todosStale: true } });
    await expect.poll(() => panel.locator('summary').textContent()).toBe('Tasks 1/2');
  });

  it('leaves focus in the composer when an approval arrives while the user types', async () => {
    await send({ type: 'state', state: viewState([], true) });
    await page.click('#prompt');
    await page.keyboard.type('hello');
    await send({ type: 'state', state: viewState([approval('t1')], true) });
    await page.waitForSelector('.approval');
    await page.keyboard.press('Space');
    expect(await page.inputValue('#prompt')).toBe('hello ');
    expect(await posted('approve')).toEqual([]);
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('prompt');
  });

  it('focuses Allow when an approval arrives and nothing else has focus', async () => {
    await send({ type: 'state', state: viewState([], true) });
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await send({ type: 'state', state: viewState([approval('t2')], true) });
    await page.waitForSelector('.approval');
    // Focus moves in an effect that runs just after the card is on screen, so poll rather than read it once.
    await expect.poll(() => page.evaluate(() => document.activeElement?.textContent?.trim())).toBe('Allow');
  });

  it('stops the agent with Esc from the view, once from the composer, and not when Esc closes something', async () => {
    await send({ type: 'state', state: viewState([approval('t3')], true) });
    await page.waitForSelector('.approval');
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('Escape');
    expect(await posted('stop')).toHaveLength(1);

    await page.click('#prompt');
    await page.keyboard.press('Escape');
    expect(await posted('stop')).toHaveLength(2);

    await page.getByRole('button', { name: 'Deny with feedback…' }).click();
    await page.keyboard.press('Escape');
    expect(await posted('stop')).toHaveLength(2);

    // Esc right after the history opens, before its search box takes focus (slow machines hit this), closes it.
    await send({ type: 'showHistory' });
    await page.waitForSelector('.history');
    await page.keyboard.press('Escape');
    await expect.poll(() => page.locator('.history').count()).toBe(0);
    expect(await posted('stop')).toHaveLength(2);

    // With focus on nothing (a click on blank space) or in the composer, Esc closes the history and does not stop.
    for (const focus of ['nothing', 'composer'] as const) {
      await send({ type: 'showHistory' });
      await page.waitForSelector('.history');
      if (focus === 'composer') await page.click('#prompt');
      else await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.keyboard.press('Escape');
      await expect.poll(() => page.locator('.history').count(), { message: focus }).toBe(0);
      expect(await posted('stop'), focus).toHaveLength(2);
    }
  });

  it('does not stop anything with Esc when the agent is idle', async () => {
    await send({ type: 'state', state: viewState([]) });
    await page.keyboard.press('Escape');
    expect(await posted('stop')).toEqual([]);
  });

  it('inserts text sent by the extension into the composer', async () => {
    await send({ type: 'state', state: viewState([]) });
    await page.click('#prompt');
    await page.keyboard.type('look at ');
    await send({ type: 'insertText', text: '@src/a.ts ' });
    await expect.poll(() => page.inputValue('#prompt')).toContain('@src/a.ts');
  });

  it('recalls earlier messages with Up and Down, and gives the draft back', async () => {
    const user = (id: string, text: string): TranscriptItem => ({ id, kind: 'user', text, ts: 1 });
    await send({ type: 'state', state: viewState([user('u1', 'first message'), user('u2', 'second\nmessage')]) });
    await page.click('#prompt');
    await page.keyboard.type('third');
    await page.keyboard.press('Enter');
    expect((await posted('send')).map((m) => m.text)).toEqual(['third']);

    await page.keyboard.type('my draft');
    await caretTo('start');
    const values: string[] = [];
    for (const key of ['ArrowUp', 'ArrowUp', 'ArrowUp', 'ArrowUp', 'ArrowDown', 'ArrowDown', 'ArrowDown']) {
      await page.keyboard.press(key);
      values.push(await page.inputValue('#prompt'));
    }
    // Up stops at the oldest message. The recalled message spans two lines and Down starts with the caret at the
    // start of the oldest one, so it steps forward instead of moving inside it.
    expect(values).toEqual(['third', 'second\nmessage', 'first message', 'first message', 'second\nmessage', 'third', 'my draft']);
  });

  it('keeps a long wrapped draft when Up is pressed mid-line, and keeps the draft when a recalled message is edited', async () => {
    await send({ type: 'state', state: viewState([{ id: 'u1', kind: 'user', text: 'sent before', ts: 1 }]) });
    await page.click('#prompt');
    const long = 'word '.repeat(80).trim();
    await page.keyboard.type(long);
    await page.keyboard.press('ArrowUp');
    expect(await page.inputValue('#prompt')).toBe(long);

    // From the start, Up recalls. Editing the recalled message keeps the long draft as the newest history entry.
    await caretTo('start');
    await page.keyboard.press('ArrowUp');
    expect(await page.inputValue('#prompt')).toBe('sent before');
    await caretTo('end');
    await page.keyboard.type('!');
    await caretTo('start');
    await page.keyboard.press('ArrowUp');
    expect(await page.inputValue('#prompt')).toBe(long);
  });

  it('shows what a reply waits for with a ticking clock, then the rate, then how it went', async () => {
    const started = Date.now() - 65_000;
    const reply = (over: object): TranscriptItem => ({ id: 'a1', kind: 'assistant', text: '', reasoning: '', ts: started, streaming: true, promptTokens: 6200, ...over });
    await send({ type: 'state', state: viewState([reply({})], true) });
    const progress = page.locator('.reply-progress');
    await expect.poll(() => progress.textContent()).toMatch(/^Waiting for the model \(request: about 6\.2k tokens\)…1:0[5-9]$/);
    // The clock ticks.
    const first = await page.locator('.reply-clock').textContent();
    await expect.poll(() => page.locator('.reply-clock').textContent(), { timeout: 3000 }).not.toBe(first);
    // While the warm-up still loads the model, that is what it waits for.
    await send({ type: 'state', state: { ...viewState([reply({})], true), warmUp: { status: 'warming', modelId: 'm', startedAt: started } } });
    await expect.poll(() => progress.textContent()).toMatch(/^Waiting for the warm-up to finish…/);
    // Answering: thinking, then writing, with an estimated rate.
    await send({ type: 'state', state: viewState([reply({ firstAt: Date.now() - 10_000, reasoning: 'x'.repeat(400) })], true) });
    await expect.poll(() => progress.textContent()).toMatch(/^Thinking…\d:\d\d · ~\d+\.\d tok\/s$/);
    await send({ type: 'state', state: viewState([reply({ firstAt: Date.now() - 10_000, text: 'Hello there' })], true) });
    await expect.poll(() => progress.textContent()).toMatch(/^Writing…/);
    // A tool call streams no text; the line says what is being written, and the rate counts it.
    await send({ type: 'state', state: viewState([reply({ firstAt: Date.now() - 10_000, toolName: 'write_file', toolChars: 4000 })], true) });
    await expect.poll(() => progress.textContent()).toMatch(/^Writing a write_file call…\d:\d\d · ~\d+\.\d tok\/s$/);
    // The phase is announced; the ticking numbers are not.
    expect(await page.locator('.reply-progress [role="status"]').textContent()).toBe('Writing a write_file call…');
    expect(await page.locator('.reply-clock').getAttribute('aria-hidden')).toBe('true');
    // Finished: the time and the server-counted rate in the header, the details on hover and for screen readers.
    await send({ type: 'state', state: viewState([reply({ streaming: false, text: 'Done.', firstAt: started + 12_000, endedAt: started + 41_000, outputTokens: 290 })]) });
    await expect.poll(() => page.locator('.reply-stats').textContent()).toBe('41.0s · 10.0 tok/s. Took 41.0s, first response after 12.0s, 290 tokens at 10.0 tok/s.');
    expect(await page.locator('.reply-stats').getAttribute('title')).toBe('Took 41.0s, first response after 12.0s, 290 tokens at 10.0 tok/s.');
    expect(await progress.count()).toBe(0);
  });

  it('keeps the draft when text is added from the editor or a recalled message is resent', async () => {
    await send({ type: 'state', state: viewState([{ id: 'u1', kind: 'user', text: 'old question', ts: 1 }]) });
    await page.click('#prompt');
    await page.keyboard.type('my draft');
    await caretTo('start');
    await page.keyboard.press('ArrowUp');
    expect(await page.inputValue('#prompt')).toBe('old question');
    // Add to chat while browsing goes back to the draft and adds the text there.
    await send({ type: 'insertText', text: '@src/a.ts ' });
    await expect.poll(() => page.inputValue('#prompt')).toBe('my draft\n@src/a.ts ');

    // Resending a recalled message keeps the draft in the history, just below the resent message.
    await caretTo('start');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
    expect((await posted('send')).map((m) => m.text)).toEqual(['old question']);
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    expect(await page.inputValue('#prompt')).toBe('my draft\n@src/a.ts ');
  });

  it('offers to replace a rejected API key, and explains a connection with no models', async () => {
    const rejected = viewState([]);
    rejected.connection = { ...rejected.connection, status: 'error', hasKey: true, keyRejected: true, error: 'Open WebUI rejected the API key (HTTP 401).' };
    await send({ type: 'state', state: rejected });
    await page.getByRole('button', { name: 'Replace API key' }).click();
    expect(await posted('setApiKey')).toHaveLength(1);

    await send({ type: 'state', state: { ...viewState([]), models: [], selectedModel: undefined } });
    await page.getByRole('button', { name: 'Refresh' }).click();
    expect(await posted('refreshModels')).toHaveLength(1);
    expect(await page.locator('.banner-warn').textContent()).toContain('your account has no models to use');
    expect(await page.getAttribute('#prompt', 'placeholder')).toMatch(/No model to send to yet/);
  });

  it('copies a finished answer without its thinking, and offers no copy while it streams', async () => {
    const answer = (streaming: boolean): TranscriptItem => ({ id: 'a1', kind: 'assistant', text: '<think>hmm</think>Use **npm test**.', reasoning: '', ts: 1, streaming });
    await send({ type: 'state', state: viewState([answer(true)], true) });
    await page.waitForSelector('.msg-assistant');
    expect(await page.locator('.copy').count()).toBe(0);
    await send({ type: 'state', state: viewState([answer(false)]) });
    await page.getByRole('button', { name: 'Copy this answer' }).click();
    expect(await posted('copyText')).toEqual([{ type: 'copyText', text: 'Use **npm test**.' }]);
    await expect.poll(() => page.locator('.copy').textContent()).toBe('Copied ✓');
  });
});

describe('first run', () => {
  const unconnected = (connection: Partial<ViewState['connection']>): ViewState => {
    const { selectedModel: _none, ...state } = viewState([]);
    return { ...state, models: [], sovereignty: 'none', connection: { baseUrl: '', insecure: false, hasKey: false, status: 'error', ...connection } };
  };
  const primaries = () => page.locator('.setup .btn').allTextContents();

  it('asks for the address, then the key, with one button at a time and no error', async () => {
    await send({ type: 'state', state: unconnected({ baseUrlError: 'Set the address of your Open WebUI server first.' }) });
    await page.waitForSelector('.setup');
    expect(await primaries()).toEqual(['Set server address']);
    expect(await page.locator('[role="alert"]').count()).toBe(0);
    expect(await page.getAttribute('#prompt', 'placeholder')).toBe('Finish the setup above to start.');
    await page.getByRole('button', { name: 'Set server address' }).click();
    expect(await posted('setBaseUrl')).toHaveLength(1);

    await send({ type: 'state', state: unconnected({ baseUrl: 'http://localhost:8080', error: 'No API key is set.' }) });
    await expect.poll(primaries).toEqual(['Set API key']);
    expect(await page.textContent('.setup-done')).toContain('http://localhost:8080');
    await page.getByRole('button', { name: 'Set API key' }).click();
    expect(await posted('setApiKey')).toHaveLength(1);
    await page.getByRole('button', { name: 'Change server address' }).click();
    expect(await posted('setBaseUrl')).toHaveLength(2);

    await send({ type: 'state', state: viewState([]) });
    await expect.poll(() => page.locator('.setup').count()).toBe(0);
    expect(await page.locator('#model').count()).toBe(1);
  });

  it('says what is wrong with an address that is not one', async () => {
    await send({ type: 'state', state: unconnected({ baseUrl: 'localhost:8080', hasKey: true, baseUrlError: 'The base URL must start with http:// or https://.' }) });
    await expect.poll(() => page.locator('.setup-invalid').allTextContents()).toEqual(['The base URL must start with http:// or https://.']);
    expect(await primaries()).toEqual(['Set server address']);
  });

  it('shows a server that cannot be reached as an error, with ways to fix it', async () => {
    await send({ type: 'state', state: unconnected({ baseUrl: 'http://localhost:8080', hasKey: true, error: 'Connection refused.' }) });
    await expect.poll(() => page.locator('.banner-error').textContent()).toContain('Connection refused.');
    expect(await page.locator('.setup').count()).toBe(0);
    await page.getByRole('button', { name: 'Change server address' }).click();
    await page.getByRole('button', { name: 'Retry' }).click();
    expect([(await posted('setBaseUrl')).length, (await posted('refreshModels')).length]).toEqual([1, 1]);
  });

  it('keeps the privacy notice short, with the details one click away', async () => {
    await send({ type: 'state', state: { ...viewState([]), noticeAcknowledged: false } });
    const details = page.locator('.notice details p').last();
    await page.waitForSelector('.notice');
    expect(await details.isVisible()).toBe(false);
    await page.getByText('Learn more').click();
    expect(await details.textContent()).toContain('unless you added them to your allowlist');
    await page.getByRole('button', { name: 'Got it' }).click();
    expect(await posted('acknowledgeNotice')).toHaveLength(1);
  });
});

describe('message box keys', () => {
  it('sends with Enter, and adds a new line at the cursor with Ctrl+Enter, Cmd+Enter or Shift+Enter', async () => {
    await send({ type: 'state', state: viewState([]) });
    await page.click('#prompt');
    await page.keyboard.type('onetwo');
    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Control+Enter');
    expect(await page.inputValue('#prompt')).toBe('one\ntwo');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.press('Meta+Enter');
    await page.keyboard.type('x');
    expect(await page.inputValue('#prompt')).toBe('one\n\n\nxtwo');
    expect(await posted('send')).toEqual([]);
    await page.keyboard.press('Enter');
    expect(await posted('send')).toEqual([{ type: 'send', text: 'one\n\n\nxtwo' }]);
    expect(await page.inputValue('#prompt')).toBe('');
    // Nothing typed: Enter neither sends nor leaves an empty line behind.
    await page.keyboard.press('Enter');
    expect(await posted('send')).toHaveLength(1);
    expect(await page.inputValue('#prompt')).toBe('');
  });

  it('does not send when Enter accepts what an input method suggests', async () => {
    await send({ type: 'state', state: viewState([]) });
    await page.fill('#prompt', 'にほんご');
    const enter = (isComposing: boolean) =>
      page.evaluate((c) => document.getElementById('prompt')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: c, bubbles: true, cancelable: true })), isComposing);
    // True: the page left the key to the input method.
    expect(await enter(true)).toBe(true);
    expect(await posted('send')).toEqual([]);
    expect(await enter(false)).toBe(false);
    expect(await posted('send')).toHaveLength(1);
  });
});

describe('empty conversation', () => {
  it('offers example tasks that fill the message box without sending, and goes away with the first message', async () => {
    await send({ type: 'state', state: viewState([]) });
    await page.getByRole('button', { name: 'Run the tests and fix any that fail' }).click();
    expect(await page.inputValue('#prompt')).toBe('Run the tests and fix any that fail.');
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('prompt');
    // The command goes in front of what is there: it only works at the start. Twice is the same as once.
    await page.getByRole('button', { name: 'Plan a change before making it' }).click();
    await page.getByRole('button', { name: 'Plan a change before making it' }).click();
    await expect.poll(() => page.inputValue('#prompt')).toBe('/plan Run the tests and fix any that fail.');
    expect(await posted('send')).toEqual([]);
    await send({ type: 'state', state: viewState([{ id: 'u1', kind: 'user', text: 'hi', ts: 1 }]) });
    await expect.poll(() => page.locator('.welcome').count()).toBe(0);
    expect(await page.getByRole('article', { name: 'You' }).count()).toBe(1);
  });
});

describe('model menu', () => {
  const withModels = (n: number, busy = false): ViewState => {
    const state = viewState([], busy);
    return { ...state, models: Array.from({ length: n }, (_, i) => ({ ...state.models[0]!, id: i ? `m${i}` : 'm', name: i ? `Model ${i}` : 'Model' })) };
  };
  const focused = () => page.evaluate(() => document.activeElement?.textContent?.trim() || document.activeElement?.getAttribute('aria-label'));

  it('chooses a model by keyboard, and only when one is picked', async () => {
    await send({ type: 'state', state: withModels(3) });
    await page.locator('#model').focus();
    await page.keyboard.press('Enter');
    await expect.poll(focused).toBe('Model');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    expect(await focused()).toBe('Model 2');
    expect(await posted('selectModel')).toEqual([]);
    await page.keyboard.press('Enter');
    expect(await posted('selectModel')).toEqual([{ type: 'selectModel', id: 'm2' }]);
    expect(await page.locator('.menu').count()).toBe(0);
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('model');
  });

  it('holds the settings of the selected model', async () => {
    await send({ type: 'state', state: withModels(1) });
    await page.click('#model');
    await page.getByLabel(/Runs on infrastructure I control/).click();
    await page.getByLabel(/Thinking/).click();
    await page.getByRole('button', { name: /Context size/ }).click();
    expect((await posted()).filter((m) => m.type.startsWith('setModel') || m.type === 'setContextSize')).toEqual([
      { type: 'setModelLocal', id: 'm', local: false },
      { type: 'setModelThinking', id: 'm', thinking: false },
      { type: 'setContextSize', id: 'm' },
    ]);
    expect(await page.locator('.menu').count()).toBe(0);
  });

  it('closes with Esc or a click elsewhere without stopping the agent, and cannot change the model while it works', async () => {
    await send({ type: 'state', state: withModels(2, true) });
    await page.click('#model');
    expect(await page.getByRole('button', { name: 'Model 1' }).isDisabled()).toBe(true);
    await page.keyboard.press('Escape');
    await expect.poll(() => page.locator('.menu').count()).toBe(0);
    await page.click('#model');
    await page.click('#prompt');
    await expect.poll(() => page.locator('.menu').count()).toBe(0);
    expect(await posted('stop')).toEqual([]);
  });

  it('moves the focus into the menu before the next key can arrive', async () => {
    await send({ type: 'state', state: withModels(12) });
    // Checked before the browser paints: keys typed until then would go to the button, where a space closes the menu.
    const label = await page.evaluate(async () => {
      document.getElementById('model')!.click();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      return document.activeElement?.getAttribute('aria-label');
    });
    expect(label).toBe('Filter models');
  });

  it('filters a long list', async () => {
    await send({ type: 'state', state: withModels(3) });
    await page.click('#model');
    expect(await page.getByLabel('Filter models').count()).toBe(0);
    await page.keyboard.press('Escape');
    await send({ type: 'state', state: withModels(12) });
    await page.click('#model');
    await page.keyboard.type('model 11');
    await expect.poll(() => page.locator('.menu-models .menu-item').allTextContents()).toEqual(['Model 11']);
    await page.keyboard.type('x');
    await expect.poll(() => page.textContent('.menu-models')).toBe('No models match.');
  });
});

describe('steering while the agent works', () => {
  it('queues a message with Enter or Queue while the agent works, and shows it with Edit and Remove', async () => {
    await send({ type: 'state', state: viewState([], true) });
    await page.click('#prompt');
    expect(await page.getAttribute('#prompt', 'placeholder')).toMatch(/Steer the agent/);
    // With nothing typed there is only Stop; typing adds Queue next to it.
    expect(await page.getByRole('button', { name: 'Queue', exact: true }).count()).toBe(0);
    await page.keyboard.type('use tabs');
    await expect.poll(() => page.getByRole('button', { name: 'Queue', exact: true }).count()).toBe(1);
    expect(await page.getByRole('button', { name: 'Stop' }).count()).toBe(1);
    await page.keyboard.press('Enter');
    expect(await posted('send')).toEqual([{ type: 'send', text: 'use tabs' }]);
    expect(await page.inputValue('#prompt')).toBe('');
    expect(await posted('stop')).toEqual([]);

    await send({ type: 'state', state: { ...viewState([], true), queued: [{ id: 'q1', text: 'use tabs' }] } });
    await page.waitForSelector('.queued');
    expect(await page.textContent('.queued')).toMatch(/use tabs.*Sent to the agent before its next step\./s);
    await page.getByRole('button', { name: 'Edit' }).click();
    await page.getByRole('button', { name: 'Remove queued message: use tabs' }).click();
    expect(await posted('unqueue')).toEqual([
      { type: 'unqueue', id: 'q1', edit: true },
      { type: 'unqueue', id: 'q1', edit: false },
    ]);
  });

  it('says a queued message waits for an open approval, and does not queue commands', async () => {
    await send({ type: 'state', state: { ...viewState([approval('t9')], true), queued: [{ id: 'q1', text: 'stop editing a.txt' }] } });
    await page.waitForSelector('.queued');
    expect(await page.textContent('.queued-note')).toBe('Sent once you answer the request above.');
    await page.click('#prompt');
    await page.keyboard.type('/compact');
    await page.keyboard.press('Enter');
    expect(await posted('send')).toEqual([]);
    expect(await page.textContent('.composer .hint')).toBe('Commands work once the agent stops');
    expect(await page.getByRole('button', { name: 'Queue', exact: true }).isDisabled()).toBe(true);
  });
});

describe('chat view polish', () => {
  /** What VS Code does when the view is hidden and shown again: a fresh page, the same saved state, the state again. */
  async function hideAndShow(state: ViewState): Promise<void> {
    await page.reload();
    await page.waitForFunction(() => (window as unknown as { posted: { type: string }[] }).posted.some((m) => m.type === 'ready'));
    await send({ type: 'state', state });
  }
  const question: TranscriptItem = {
    id: 'q1',
    kind: 'question',
    ts: 3,
    status: 'open',
    questions: [
      { question: 'Which database?', options: ['Postgres', 'SQLite'] },
      { question: 'Anything else?' },
    ],
  };
  const finishedTool: TranscriptItem = { id: 't9', kind: 'tool', ts: 1, tool: 'run_command', title: 'Run the tests', status: 'done', output: 'all 12 passed' };

  it('keeps a half-answered question, a reason being typed for a denial and expanded cards through hiding the view', async () => {
    const state = viewState([finishedTool, approval('t1'), question], true);
    await send({ type: 'state', state });
    await page.getByRole('button', { name: /Run the tests/ }).click();
    await page.getByLabel('SQLite').check();
    await page.getByPlaceholder('Your answer').fill('use migrations');
    await page.getByRole('button', { name: 'Deny with feedback…' }).click();
    await page.getByPlaceholder('Tell the agent what to do instead').fill('use the clean script instead');

    await hideAndShow(state);
    await page.waitForSelector('.question');
    expect(await page.getByLabel('SQLite').isChecked()).toBe(true);
    expect(await page.getByPlaceholder('Your answer').inputValue()).toBe('use migrations');
    expect(await page.getByPlaceholder('Tell the agent what to do instead').inputValue()).toBe('use the clean script instead');
    expect(await page.getByRole('button', { name: /Run the tests/ }).getAttribute('aria-expanded')).toBe('true');
    expect(await page.textContent('.tool-body')).toContain('all 12 passed');

    // Once answered, what was kept for them is dropped.
    await page.getByRole('button', { name: 'Send and deny' }).click();
    await page.getByRole('button', { name: 'Answer' }).click();
    const kept = await page.evaluate(() => JSON.parse(sessionStorage.getItem('vscode-state') ?? '{}').ui ?? {});
    expect(Object.keys(kept).sort()).toEqual(['t9:open']);
  });

  it('does not move the keyboard to Allow for a request that was already open when the view is shown again', async () => {
    await send({ type: 'state', state: viewState([], true) });
    await hideAndShow(viewState([approval('t4')], true));
    await page.waitForSelector('.approval');
    // Give the focus effect its chance, then check it did not take focus: one keypress would approve it unread.
    await page.waitForTimeout(200);
    expect(await page.evaluate(() => document.activeElement?.textContent?.trim())).not.toBe('Allow');
    await page.keyboard.press('Enter');
    expect(await posted('approve')).toEqual([]);
    // A request that arrives after that is new, and takes focus as before.
    const other: TranscriptItem = { ...(approval('t5') as ToolCardItem), title: 'Install the dependencies', input: 'npm install' };
    await send({ type: 'state', state: viewState([approval('t4'), other], true) });
    await expect.poll(() => page.evaluate(() => document.activeElement?.closest('.tool')?.querySelector('.tool-title')?.textContent)).toBe('Install the dependencies');
    expect(await page.evaluate(() => document.activeElement?.textContent?.trim())).toBe('Allow');
  });

  it('lets a request that arrives after the view is shown again take focus, also on a card that was already there', async () => {
    // Found in review: a card still preparing when the view reloaded counted as "already open" when its request came.
    const preparing: TranscriptItem = { ...(approval('t6') as ToolCardItem), status: 'pending', approval: undefined };
    await send({ type: 'state', state: viewState([], true) });
    await hideAndShow(viewState([preparing], true));
    await page.waitForSelector('.tool');
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await send({ type: 'state', state: viewState([approval('t6')], true) });
    await expect.poll(() => page.evaluate(() => document.activeElement?.textContent?.trim())).toBe('Allow');
  });

  it('shows streamed text as it arrives, and the whole answer when it ends, while earlier items stay as they are', async () => {
    const earlier: TranscriptItem = { id: 'a0', kind: 'assistant', ts: 1, streaming: false, reasoning: '', text: 'An **earlier** answer.' };
    const live: TranscriptItem = { id: 'a1', kind: 'assistant', ts: 2, streaming: true, reasoning: '', text: '' };
    await send({ type: 'state', state: viewState([earlier, live], true) });
    await page.waitForSelector('.msg-body');
    const earlierNode = await page.evaluateHandle(() => document.querySelector('.msg-body'));
    for (let i = 0; i < 30; i++) await send({ type: 'delta', id: 'a1', kind: 'content', text: `word${i} ` });
    // Throttled, but never stuck: the last piece shows within the throttle interval, while still streaming.
    await expect.poll(() => page.locator('.msg-assistant').nth(1).locator('.msg-body').textContent(), { timeout: 2000 }).toContain('word29');
    await send({ type: 'state', state: viewState([earlier, { ...live, streaming: false, text: `${Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ')} **done**` }]) });
    await expect.poll(() => page.locator('.msg-assistant').nth(1).locator('strong').textContent()).toBe('done');
    // The earlier answer's element was left alone.
    expect(await page.evaluate((n) => n === document.querySelector('.msg-body'), earlierNode)).toBe(true);
  });

  it('offers Copy and Insert at cursor on the code blocks of a finished answer, and only on those', async () => {
    const answer = (streaming: boolean): TranscriptItem => ({
      id: 'a1',
      kind: 'assistant',
      ts: 1,
      streaming,
      reasoning: '',
      text: 'Run this:\n\n```ts\nconst x = 1 < 2;\nconsole.log(x);\n```\n\nNot a button: <button data-code-action="insert">Insert</button>',
    });
    await send({ type: 'state', state: viewState([answer(true)], true) });
    await page.waitForSelector('pre.code');
    expect(await page.locator('button[data-code-action]').count()).toBe(0);
    await send({ type: 'state', state: viewState([answer(false)]) });
    await page.waitForSelector('button[data-code-action]');
    // Only the renderer's own two buttons: the model's <button> stays text.
    expect(await page.locator('button[data-code-action]').count()).toBe(2);
    expect(await page.textContent('.msg-body')).toContain('<button data-code-action="insert">Insert</button>');
    // Names start with the visible label and say which code; the trailing line break of the block is left out.
    await page.getByRole('button', { name: 'Copy ts code' }).click();
    await page.getByRole('button', { name: 'Insert at cursor: ts code, into the editor' }).click();
    expect(await posted('copyText')).toEqual([{ type: 'copyText', text: 'const x = 1 < 2;\nconsole.log(x);' }]);
    expect(await posted('insertCode')).toEqual([{ type: 'insertCode', text: 'const x = 1 < 2;\nconsole.log(x);' }]);
    // Copy confirms, also to screen readers; Insert moves to the editor, which shows the result.
    const copy = page.locator('button[data-code-action="copy"]');
    expect(await copy.textContent()).toBe('Copied');
    expect(await copy.getAttribute('aria-label')).toBe('Copied');
    expect(await page.locator('button[data-code-action="insert"]').textContent()).toBe('Insert at cursor');
  });

  it('offers no code buttons on an empty block or on a block the answer was cut off in', async () => {
    const answer = (text: string): TranscriptItem => ({ id: 'a1', kind: 'assistant', ts: 1, streaming: false, stopped: true, reasoning: '', text });
    await send({ type: 'state', state: viewState([answer('Empty:\n\n```\n```\n\nFull:\n\n```py\nprint(1)\n```\n\nCut off:\n\n```js\nconst half = ')]) });
    await page.waitForSelector('button[data-code-action]');
    // Only the complete, non-empty Python block.
    expect(await page.locator('button[data-code-action]').count()).toBe(2);
    expect(await page.locator('button[data-code-action="copy"]').getAttribute('aria-label')).toBe('Copy py code');
  });

  it('puts the buttons on the complete block, not the cut-off one, when a fence is indented in a list', async () => {
    // An indented fence was not counted, so the cut-off index pointed at the wrong block.
    const text = '1. Step one:\n\n    ```bash\n    npm test\n    ```\n\nThen:\n\n```js\nconst b =';
    await send({ type: 'state', state: viewState([{ id: 'a1', kind: 'assistant', ts: 1, streaming: false, stopped: true, reasoning: '', text }]) });
    await page.waitForSelector('button[data-code-action]');
    expect(await page.locator('button[data-code-action]').count()).toBe(2);
    expect(await page.locator('button[data-code-action="copy"]').getAttribute('aria-label')).toBe('Copy bash code');
  });

  it('opens a card collapsed by the user when its approval arrives while the view is hidden', async () => {
    // The saved "collapsed" won over the approval, hiding the diff next to Apply.
    const running: TranscriptItem = { ...(approval('t7') as ToolCardItem), status: 'running', approval: undefined, input: 'echo hi' };
    await send({ type: 'state', state: viewState([running], true) });
    const head = page.getByRole('button', { name: /Delete the build folder/ });
    await expect.poll(() => head.getAttribute('aria-expanded')).toBe('true');
    await head.click();
    expect(await head.getAttribute('aria-expanded')).toBe('false');
    await hideAndShow(viewState([approval('t7')], true));
    await expect.poll(() => page.getByRole('button', { name: /Delete the build folder/ }).getAttribute('aria-expanded')).toBe('true');
    expect(await page.textContent('.tool-body')).toContain('rm -rf build');
  });
});
