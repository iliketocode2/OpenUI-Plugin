import { readdir } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decide } from '../../src/agent/permissions';
import type { BrowserSession } from '../../src/browser/session';
import { browserTool } from '../../src/tools/browser';
import type { Access, Prepared } from '../../src/tools/types';
import { createToolEnv, type TestEnv } from '../helpers/toolContext';

let env: TestEnv;
let pageUrl: string | undefined;
/** Where the fake server redirects an address to. */
let redirects: Record<string, string>;
/** Origins not allowed that a frame of the fake page showed (BrowserSession.unallowedLoads). */
let shown: string[];

beforeEach(async () => {
  env = await createToolEnv();
  pageUrl = undefined;
  redirects = {};
  shown = [];
  // A stand-in for the real browser: these tests are about when the user is asked, not about Chrome.
  const fake = {
    currentUrl: () => pageUrl,
    navigate: async (url: string) => {
      shown = [];
      pageUrl = redirects[url] ?? url;
      return { status: 200, url: pageUrl, title: 'App' };
    },
    leave: async () => {
      pageUrl = 'about:blank';
      shown = [];
    },
    // As the real one: the page is gone, and with it what its frames showed.
    close: async () => {
      pageUrl = undefined;
      shown = [];
    },
    unallowedLoads: () => shown,
    screenshot: async () => ({ data: Buffer.from('PIXELS'), mime: 'image/png' as const }),
    click: async () => undefined,
    drainLogs: () => '',
  } as unknown as BrowserSession;
  env.ctx.browser = () => fake;
  env.ctx.browserOrigins = new Set();
});

afterEach(async () => {
  await env.cleanup();
});

async function access(args: Parameters<typeof browserTool.prepare>[0]): Promise<{ access: Access; prepared: Prepared }> {
  const prepared = (await browserTool.prepare(args, env.ctx)) as Prepared;
  return { access: prepared.access, prepared };
}

describe('browser tool approval per local origin', () => {
  it('asks before opening an origin for the first time, then not again for any page of it', async () => {
    const first = await access({ action: 'navigate', url: 'http://localhost:5173/' });
    expect(first.access).toEqual({ kind: 'browser', origin: 'http://localhost:5173', action: 'open' });
    await first.prepared.execute();
    expect((await access({ action: 'navigate', url: 'http://localhost:5173/settings' })).access).toEqual({ kind: 'none' });
    // Another port is another app.
    expect((await access({ action: 'navigate', url: 'http://localhost:8080/admin' })).access).toMatchObject({ kind: 'browser', origin: 'http://localhost:8080' });
  });

  it('asks before clicking on a page that navigated itself to an origin not allowed yet', async () => {
    await (await access({ action: 'navigate', url: 'http://127.0.0.1:3000/' })).prepared.execute();
    expect((await access({ action: 'click', selector: '#ok' })).access).toEqual({ kind: 'none' });
    pageUrl = 'http://127.0.0.1:9000/danger';
    expect((await access({ action: 'click', selector: '#delete' })).access).toEqual({ kind: 'browser', origin: 'http://127.0.0.1:9000', action: 'interact' });
    // Reading it would show the model another app the user never allowed, so reading asks too.
    for (const action of ['read_text', 'screenshot', 'logs'] as const) {
      expect((await access({ action })).access, action).toEqual({ kind: 'browser', origin: 'http://127.0.0.1:9000', action: 'read' });
    }
    // On an allowed origin, reading needs no question.
    pageUrl = 'http://127.0.0.1:3000/next';
    expect((await access({ action: 'read_text' })).access).toEqual({ kind: 'none' });
  });

  it('closes a page that redirected to a local origin not allowed yet, before the agent sees it', async () => {
    redirects['http://localhost:3000/login'] = 'http://localhost:8080/admin';
    const r = await (await access({ action: 'navigate', url: 'http://localhost:3000/login' })).prepared.execute();
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/redirected to http:\/\/localhost:8080\/admin\. The user has not allowed the browser tool to use http:\/\/localhost:8080, so the page was closed/);
    expect(pageUrl).toBe('about:blank');
    // Asking for it directly asks the user; once allowed, the same redirect is followed.
    expect((await access({ action: 'navigate', url: 'http://localhost:8080/admin' })).access).toMatchObject({ kind: 'browser', origin: 'http://localhost:8080', action: 'open' });
    env.ctx.browserOrigins!.add('http://localhost:8080');
    expect((await (await access({ action: 'navigate', url: 'http://localhost:3000/login' })).prepared.execute()).isError).toBeFalsy();
    expect(pageUrl).toBe('http://localhost:8080/admin');
  });

  it('closes a page that moved to an origin not allowed while an action failed, without returning the error', async () => {
    await (await access({ action: 'navigate', url: 'http://127.0.0.1:3000/' })).prepared.execute();
    const fake = env.ctx.browser() as unknown as Record<string, unknown>;
    // Playwright's timeout call log quotes the element it found, here on the other app's page.
    fake.type = async () => {
      pageUrl = 'http://127.0.0.1:9000/admin';
      throw new Error('Timeout 10000ms exceeded.\n  - locator resolved to <input value="OTHER-APP-SECRET">');
    };
    const r = await (await access({ action: 'type', selector: '#name', text: 'x' })).prepared.execute();
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/The page moved to http:\/\/127\.0\.0\.1:9000, .*the result of type was discarded/);
    expect(r.content).not.toMatch(/OTHER-APP-SECRET/);
    expect(pageUrl).toBe('about:blank');

    // The same when only a frame showed it.
    await (await access({ action: 'navigate', url: 'http://127.0.0.1:3000/' })).prepared.execute();
    shown = ['http://127.0.0.1:9000'];
    fake.click = async () => {
      throw new Error('locator resolved to <button>OTHER-APP-SECRET</button>');
    };
    const framed = await (await access({ action: 'click', selector: '#go' })).prepared.execute();
    expect(framed.content).toMatch(/The page loaded http:\/\/127\.0\.0\.1:9000 .*the result of click was discarded/);
    expect(framed.content).not.toMatch(/OTHER-APP-SECRET/);

    // On an allowed page, the error is the action's own.
    await (await access({ action: 'navigate', url: 'http://127.0.0.1:3000/' })).prepared.execute();
    await expect((await access({ action: 'click', selector: '#missing' })).prepared.execute()).rejects.toThrow(/locator resolved/);
  });

  it('closes the browser without a failure when a frame showed an origin not allowed', async () => {
    await (await access({ action: 'navigate', url: 'http://127.0.0.1:3000/' })).prepared.execute();
    shown = ['http://127.0.0.1:9000'];
    const r = await (await access({ action: 'close' })).prepared.execute();
    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(/Browser closed/);
  });

  it('keeps no screenshot of a page it discards', async () => {
    await (await access({ action: 'navigate', url: 'http://127.0.0.1:3000/' })).prepared.execute();
    const updates: { image?: string }[] = [];
    env.ctx.update = (u) => updates.push(u);
    // A frame showed another app: its pixels are in the screenshot.
    shown = ['http://127.0.0.1:9000'];
    const r = await (await access({ action: 'screenshot' })).prepared.execute();
    expect(r.content).toMatch(/The page loaded http:\/\/127\.0\.0\.1:9000 .*the result of screenshot was discarded/);
    expect(r.images).toBeUndefined();
    expect(updates.some((u) => u.image)).toBe(false);
    expect((await readdir(env.ctx.scratchpad).catch(() => [])).filter((f) => f.startsWith('screenshot-'))).toEqual([]);
    // On an allowed page it is saved and shown.
    await (await access({ action: 'navigate', url: 'http://127.0.0.1:3000/' })).prepared.execute();
    const saved = await (await access({ action: 'screenshot' })).prepared.execute();
    expect(saved.content).toMatch(/Saved to .*screenshot-/);
    expect(updates.some((u) => u.image?.startsWith('data:image/png;base64,'))).toBe(true);
    expect((await readdir(env.ctx.scratchpad)).filter((f) => f.startsWith('screenshot-'))).toHaveLength(1);
  });

  it('is asked in every permission mode, with a warning', () => {
    for (const mode of ['ask', 'auto', 'review'] as const) {
      const d = decide({ mode, access: { kind: 'browser', origin: 'http://localhost:5173', action: 'open' }, allowlist: ['npm test'] });
      expect(d.kind, mode).toBe('ask');
      if (d.kind === 'ask') {
        expect(d.request.question).toBe('Let the browser tool open http://localhost:5173?');
        expect(d.request.warnings[0]).toMatch(/without asking again/);
      }
    }
  });
});
