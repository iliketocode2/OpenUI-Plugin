import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decide } from '../../src/agent/permissions';
import type { BrowserSession } from '../../src/browser/session';
import { browserTool } from '../../src/tools/browser';
import type { Access, Prepared } from '../../src/tools/types';
import { createToolEnv, type TestEnv } from '../helpers/toolContext';

let env: TestEnv;
let pageUrl: string | undefined;

beforeEach(async () => {
  env = await createToolEnv();
  pageUrl = undefined;
  // A stand-in for the real browser: these tests are about when the user is asked, not about Chrome.
  const fake = {
    currentUrl: () => pageUrl,
    navigate: async (url: string) => {
      pageUrl = url;
      return { status: 200, url, title: 'App' };
    },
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
    // Reading and screenshots don't change anything, so they don't ask.
    expect((await access({ action: 'read_text' })).access).toEqual({ kind: 'none' });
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
