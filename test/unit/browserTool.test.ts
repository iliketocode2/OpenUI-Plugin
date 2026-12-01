import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { WireMessage } from '../../src/owui/types';
import { createHarness, tools, type Harness } from '../helpers/agent';
import { MockOwui, sseChunks } from '../mock-owui/server';

const KEY = 'sk-browser';
const APP = `<!doctype html><html><head><title>Todo App</title></head><body>
<h1>Todos</h1><ul id="list"></ul><input id="new"><button id="add" onclick="const li=document.createElement('li');li.textContent=document.getElementById('new').value;document.getElementById('list').appendChild(li)">Add</button>
<script>console.error('hydration warning: mismatch'); fetch('https://telemetry.example.com/beacon');</script></body></html>`;

let app: http.Server;
let appUrl: string;
let mock: MockOwui;
let h: Harness | undefined;

beforeAll(async () => {
  app = http.createServer((_q, r) => r.writeHead(200, { 'Content-Type': 'text/html' }).end(APP));
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', () => r()));
  appUrl = `http://127.0.0.1:${(app.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  await new Promise<void>((r) => app.close(() => r()));
});

beforeEach(async () => {
  mock = new MockOwui({ apiKey: KEY });
  await mock.start();
});

afterEach(async () => {
  await h?.cleanup();
  h = undefined;
  await mock.stop();
});

const call = (name: string, args: object) => ({ kind: 'sse' as const, chunks: sseChunks({ content: '', toolCalls: [{ name, arguments: args }] }) });
const say = (content: string) => ({ kind: 'sse' as const, chunks: sseChunks({ content }) });
const body = (i: number) => mock.chatRequests()[i]!.body as { messages: WireMessage[]; tools?: { function: { name: string } }[] };

describe('browser tools in the agent loop', () => {
  it('opens a local app, interacts, reads logs and sends a screenshot to a vision model', async () => {
    h = await createHarness({ baseUrl: mock.baseUrl, apiKey: KEY, browser: true, mode: 'auto', vision: true, override: { vision: true } });
    mock.enqueue(
      call('browser', { action: 'navigate', url: appUrl }),
      call('browser', { action: 'type', selector: '#new', text: 'Ship phase e' }),
      call('browser', { action: 'click', selector: '#add' }),
      call('browser', { action: 'read_text', selector: '#list' }),
      call('browser', { action: 'screenshot' }),
      say('The todo was added and the page renders.'),
    );
    await h.session.send('check the app', h.ctx);
    expect(tools(h.session).map((t) => [t.tool, t.status])).toEqual([
      ['browser', 'done'],
      ['browser', 'done'],
      ['browser', 'done'],
      ['browser', 'done'],
      ['browser', 'done'],
    ]);
    const navResult = String(body(1).messages.at(-1)!.content);
    expect(navResult).toMatch(/Loaded http:\/\/127\.0\.0\.1:\d+\/ \(HTTP 200\)\. Title: Todo App/);
    expect(navResult).toContain('hydration warning: mismatch');
    expect(navResult).toMatch(/Blocked requests to non-local hosts:\n- https:\/\/telemetry\.example\.com\/beacon/);
    expect(String(body(4).messages.at(-1)!.content)).toBe('Ship phase e');
    const last = body(5).messages.at(-1)!;
    expect(last.role).toBe('user');
    expect(Array.isArray(last.content) && last.content.some((p) => p.type === 'image_url' && p.image_url.url.startsWith('data:image/png;base64,'))).toBe(true);
    expect(tools(h.session)[4]!.image).toMatch(/^data:image\/png;base64,/);
  }, 120_000);

  it('refuses non-local pages, and is refused in plan mode', async () => {
    h = await createHarness({ baseUrl: mock.baseUrl, apiKey: KEY, browser: true, mode: 'auto' });
    mock.enqueue(call('browser', { action: 'navigate', url: 'https://example.com/' }), say('ok'));
    await h.session.send('look', h.ctx);
    expect(body(0).tools!.map((t) => t.function.name)).toContain('browser');
    expect(String(body(1).messages.at(-1)!.content)).toMatch(/only opens local development servers/);
    h.setMode('plan');
    mock.enqueue(call('browser', { action: 'navigate', url: 'http://localhost:1/' }), say('ok'));
    await h.session.send('look again', h.ctx);
    expect(String(body(3).messages.at(-1)!.content)).toMatch(/not available in plan mode/);
  }, 60_000);

  it('never shows the agent another local app the user did not allow: not framed, not moved to, not redirected to', async () => {
    // Another app on this machine (an admin panel, a database UI) that the user never allowed the browser tool to use.
    const other = http.createServer((_q, r) => r.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Admin</title><p>OTHER-APP-SECRET</p><script>console.log("OTHER-APP-LOG")</script>'));
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', () => r()));
    const otherUrl = `http://127.0.0.1:${(other.address() as AddressInfo).port}/`;
    // The allowed app, with pages that try to reach it three ways.
    const pages: Record<string, (r: http.ServerResponse) => void> = {
      '/frame': (r) => r.writeHead(200, { 'Content-Type': 'text/html' }).end(`<title>Framed</title><p>allowed page</p><iframe src="${otherUrl}"></iframe>`),
      '/moves': (r) => r.writeHead(200, { 'Content-Type': 'text/html' }).end(`<title>Moves</title><p>allowed page</p><button id="go" onclick="location.href = '${otherUrl}'">Go</button>`),
      '/redirect': (r) => r.writeHead(302, { Location: otherUrl }).end(),
      // A frame whose own address is allowed but redirects to the other app (a single sign-on setup, an open redirect).
      '/frame-redirect': (r) => r.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>SSO</title><p>allowed page</p><iframe src="/redirect"></iframe>'),
      // The same frame, added after the page has loaded: it loads between two actions, not during one.
      '/late-frame': (r) =>
        r
          .writeHead(200, { 'Content-Type': 'text/html' })
          .end('<title>Late</title><p>allowed page</p><script>setTimeout(() => document.body.append(Object.assign(document.createElement("iframe"), { src: "/redirect" })), 500)</script>'),
      // A refused frame whose #fragment the app then changes (a client-side route): it still shows only our notice.
      '/frame-fragment': (r) =>
        r
          .writeHead(200, { 'Content-Type': 'text/html' })
          .end(`<title>Fragment</title><p>allowed page</p><iframe id="f" src="${otherUrl}"></iframe><script>setTimeout(() => { document.getElementById("f").src = "${otherUrl}#/route"; }, 500)</script>`),
    };
    const allowedApp = http.createServer((q, r) => (pages[q.url ?? ''] ?? ((res: http.ServerResponse) => res.writeHead(404).end()))(r));
    await new Promise<void>((r) => allowedApp.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(allowedApp.address() as AddressInfo).port}`;
    try {
      h = await createHarness({ baseUrl: mock.baseUrl, apiKey: KEY, browser: true, mode: 'auto' });
      mock.enqueue(
        call('browser', { action: 'navigate', url: `${base}/frame` }),
        call('browser', { action: 'read_text', selector: 'iframe >> internal:control=enter-frame >> body' }),
        call('browser', { action: 'navigate', url: `${base}/moves` }),
        call('browser', { action: 'click', selector: '#go' }),
        call('browser', { action: 'navigate', url: `${base}/redirect` }),
        call('browser', { action: 'logs' }),
        call('browser', { action: 'navigate', url: `${base}/frame-redirect` }),
        call('browser', { action: 'screenshot' }),
        call('browser', { action: 'navigate', url: `${base}/late-frame` }),
        // The model takes its time, and the frame loads meanwhile.
        { ...call('browser', { action: 'read_text' }), headersDelayMs: 1500 },
        // Again, but the agent then opens another page: that page is fine, and the frame's console output is gone.
        call('browser', { action: 'navigate', url: `${base}/late-frame` }),
        { ...call('browser', { action: 'navigate', url: `${base}/moves` }), headersDelayMs: 1500 },
        call('browser', { action: 'navigate', url: `${base}/frame-fragment` }),
        { ...call('browser', { action: 'read_text' }), headersDelayMs: 1500 },
        // A frame shows the other app, then the agent closes the browser: closing forgets what the page showed.
        call('browser', { action: 'navigate', url: `${base}/late-frame` }),
        { ...call('browser', { action: 'close' }), headersDelayMs: 1500 },
        call('browser', { action: 'read_text' }),
        say('done'),
      );
      await h.session.send('look', h.ctx);
      const results = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17].map((i) => String(body(i).messages.at(-1)!.content));
      // Changing only the refused frame's #fragment closed the allowed page.
      expect(results[13]).toMatch(/allowed page/);
      expect(results[15]).toMatch(/Browser closed/);
      expect(results[16]).toMatch(/No page is open/);
      // The "not loaded" page in the frame is ours: not reported as the app's server failing.
      expect(results[0]).not.toMatch(/HTTP 403/);
      // A frame that redirects is loaded without the request check, so the page is closed
      // instead (and nothing it showed is returned).
      expect(results[6]).toMatch(/The page loaded http:\/\/127\.0\.0\.1:\d+ \(in a frame or through a redirect\), which the user has not allowed the browser tool to use, so the page was closed/);
      expect(results[7]).not.toMatch(/OTHER-APP/);
      // A frame that loaded between two actions was forgotten before the second one.
      expect(results[8]).toMatch(/Loaded http:\/\/127\.0\.0\.1:\d+\/late-frame/);
      expect(results[9]).toMatch(/The page loaded http:\/\/127\.0\.0\.1:\d+ \(in a frame or through a redirect\).*the result of read_text was discarded/);
      expect(results[11]).toMatch(/Loaded http:\/\/127\.0\.0\.1:\d+\/moves/);
      for (const text of results) expect(text).not.toMatch(/OTHER-APP-SECRET|OTHER-APP-LOG|Title: Admin/);
      // The framed app was not loaded, and the frame says why.
      expect(results[0]).toMatch(/Pages not loaded because the user has not allowed their local address and port:\n- http:\/\/127\.0\.0\.1:\d+\//);
      expect(results[1]).toMatch(/Not loaded by OWUI Agent/);
      // A page that moves itself (here on a click) is not loaded either; the agent is told and the page is closed.
      expect(results[3]).toMatch(/The page moved to http:\/\/127\.0\.0\.1:\d+, which the user has not allowed the browser tool to use, so it was closed and the result of click was discarded/);
      // The redirect closed the page and said how to get there, and its logs were dropped with it.
      expect(results[4]).toMatch(/redirected to http:\/\/127\.0\.0\.1:\d+\/\. The user has not allowed the browser tool to use http:\/\/127\.0\.0\.1:\d+, so the page was closed/);
      // The user was only ever asked about the allowed app.
      expect(h.approvalsSeen.every((a) => a.approval?.question.includes(base))).toBe(true);
    } finally {
      // The browser keeps connections open, and close() would wait for them until the browser exits after the test.
      for (const s of [other, allowedApp]) {
        s.closeAllConnections();
        await new Promise<void>((r) => s.close(() => r()));
      }
    }
  }, 120_000);

  it('is not offered when disabled', async () => {
    h = await createHarness({ baseUrl: mock.baseUrl, apiKey: KEY, browser: false });
    mock.enqueue(say('ok'));
    await h.session.send('hi', h.ctx);
    expect(body(0).tools!.map((t) => t.function.name)).not.toContain('browser');
  });
});
