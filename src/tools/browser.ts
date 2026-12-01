import { mkdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import type { BrowserSession } from '../browser/session';
import { truncateMiddle } from './shell/output';
import { fail, ok, type Tool, type ToolContext, type ToolResult } from './types';

interface BrowserArgs {
  action: 'navigate' | 'screenshot' | 'read_text' | 'logs' | 'click' | 'type' | 'set_viewport' | 'set_color_scheme' | 'close';
  url?: string;
  text?: string;
  submit?: boolean;
  full_page?: boolean;
  selector?: string;
  width?: number;
  height?: number;
  scheme?: 'light' | 'dark';
}

let shotSeq = 0;

/** The origin of an http(s) URL, or undefined for other URLs (the browser refuses those itself). */
function originOf(raw: string): string | undefined {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

async function screenshot(ctx: ToolContext, fullPage: boolean): Promise<ToolResult> {
  const shot = await ctx.browser().screenshot(fullPage);
  await mkdir(ctx.scratchpad, { recursive: true });
  const file = path.join(ctx.scratchpad, `screenshot-${Date.now()}-${++shotSeq}.${shot.mime === 'image/png' ? 'png' : 'jpg'}`);
  await writeFile(file, shot.data);
  const base64 = shot.data.toString('base64');
  ctx.update({ image: `data:${shot.mime};base64,${base64}` });
  const where = `Saved to ${file} (${Math.round(shot.data.length / 1024)} KB).`;
  if (!ctx.modelVision) return ok(`${where} The selected model is not marked as vision-capable, so the image is not attached; describe what to check with read_text instead.`);
  return ok(`${where} The screenshot is attached to the next message.`, { images: [{ path: file, mime: shot.mime, base64 }] });
}

function withLogs(ctx: ToolContext, text: string): string {
  const logs = ctx.browser().drainLogs();
  return logs ? `${text}\n\n${truncateMiddle(logs, 6000).text}` : text;
}

export const browserTool: Tool<BrowserArgs> = {
  name: 'browser',
  category: 'command',
  description:
    'Headless browser for local web apps (localhost only; start the server with start_process first). Actions: navigate (url), screenshot (full_page), read_text (rendered text, optional selector), logs (console, errors, failed requests), click (selector), type (selector, text, submit presses Enter), set_viewport (width, height), set_color_scheme (light|dark), close.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['navigate', 'screenshot', 'read_text', 'logs', 'click', 'type', 'set_viewport', 'set_color_scheme', 'close'] },
      url: { type: 'string' },
      full_page: { type: 'boolean' },
      selector: { type: 'string', description: 'CSS selector, e.g. "#email" or "text=Sign in".' },
      text: { type: 'string' },
      submit: { type: 'boolean' },
      width: { type: 'integer', minimum: 200, maximum: 4000 },
      height: { type: 'integer', minimum: 200, maximum: 4000 },
      scheme: { type: 'string', enum: ['light', 'dark'] },
    },
    required: ['action'],
  },
  title: (a) =>
    a.action === 'navigate' ? `Browser: open ${a.url ?? ''}` : a.action === 'click' || a.action === 'type' ? `Browser: ${a.action} ${a.selector ?? ''}` : `Browser: ${a.action.replace('_', ' ')}`,
  async prepare(args, ctx) {
    // Ask once per local origin before the agent opens it, acts on it or reads it. A page can move itself to another
    // local port (a redirect, a link, the app's own code), so every action but navigate checks the page open now.
    const approved = ctx.browserOrigins ?? new Set<string>();
    const reads = args.action === 'read_text' || args.action === 'screenshot' || args.action === 'logs';
    const target = args.action === 'navigate' ? args.url : args.action === 'click' || args.action === 'type' || reads ? ctx.browser().currentUrl() : undefined;
    const origin = target ? originOf(target) : undefined;
    const needsApproval = origin !== undefined && !approved.has(origin);
    return {
      access: needsApproval ? { kind: 'browser', origin, action: args.action === 'navigate' ? 'open' : reads ? 'read' : 'interact' } : { kind: 'none' },
      async execute() {
        if (origin) approved.add(origin);
        const b = ctx.browser();
        // Pages (top level or framed) from local origins not allowed yet are not loaded at all.
        b.allowedOrigins = approved;
        // A failed action is checked too: Playwright's error (a timeout's call log) can quote the element it found.
        let result: ToolResult | undefined;
        let error: unknown;
        try {
          result = await act(b);
        } catch (e) {
          error = e;
        }
        const discarded = await disallowed(b);
        if (discarded) return discarded;
        if (error !== undefined) throw error;
        return result!;
      },
    };

    /** Closes the page and says why when it shows an origin the user hasn't allowed; the action's result is dropped. */
    async function disallowed(b: BrowserSession): Promise<ToolResult | undefined> {
      // A closed browser shows nothing.
      if (args.action === 'close') return undefined;
      // A redirect is followed without the browser's request check, and a page can move while an action waits for
      // its selector. Whatever the page is now, the agent only gets results from an allowed origin.
      const now = originOf(b.currentUrl() ?? '');
      if (now && !approved.has(now)) {
        await b.leave();
        ctx.update({ title: `Browser: the page moved to ${now} (not allowed)` });
        return fail(
          `The page moved to ${now}, which the user has not allowed the browser tool to use, so it was closed and the result of ${args.action} was discarded. If you need it, navigate to ${now} (the user will be asked), then repeat what you were doing.`,
        );
      }
      // The same when a frame inside the page (or the page itself, through a redirect) showed such an origin, during
      // this action or before it: its pixels and console output would be in this result.
      const loaded = b.unallowedLoads?.().find((o) => !approved.has(o));
      if (loaded) {
        await b.leave();
        ctx.update({ title: `Browser: the page loaded ${loaded} (not allowed)` });
        return fail(
          `The page loaded ${loaded} (in a frame or through a redirect), which the user has not allowed the browser tool to use, so the page was closed and the result of ${args.action} was discarded. If you need it, navigate to ${loaded} first (the user will be asked), then open the page again.`,
        );
      }
      return undefined;
    }

    async function act(b: BrowserSession) {
      switch (args.action) {
        case 'navigate': {
          if (!args.url) return fail('navigate needs a url.');
          const r = await b.navigate(args.url);
          // The user allowed the address the agent asked for; a redirect to another local origin needs its own yes.
          const landed = originOf(r.url);
          if (landed && !approved.has(landed)) {
            await b.leave();
            ctx.update({ title: `Browser: ${args.url} redirected to ${landed} (not allowed)` });
            return fail(
              `${args.url} redirected to ${r.url}. The user has not allowed the browser tool to use ${landed}, so the page was closed. If you need it, navigate to ${landed} first (the user will be asked), then open ${args.url} again.`,
            );
          }
          ctx.update({ title: `Browser: open ${r.url} — ${r.status ?? 'no status'}` });
          return ok(withLogs(ctx, `Loaded ${r.url} (HTTP ${r.status ?? 'unknown'}). Title: ${r.title || '(none)'}`));
        }
        case 'screenshot':
          return screenshot(ctx, !!args.full_page);
        case 'read_text': {
          const text = await b.text(args.selector);
          const t = truncateMiddle(text, 12_000);
          ctx.update({ output: t.text.slice(0, 4000) });
          return ok(withLogs(ctx, t.text || '(no visible text)'));
        }
        case 'logs': {
          const logs = b.drainLogs();
          ctx.update({ output: logs.slice(0, 4000) });
          return ok(logs || 'No console messages, errors or failed requests since the last check.');
        }
        case 'click':
        case 'type': {
          if (!args.selector) return fail(`${args.action} needs a selector.`);
          if (args.action === 'click') await b.click(args.selector);
          else {
            if (args.text === undefined) return fail('type needs text.');
            await b.type(args.selector, args.text, !!args.submit);
          }
          await new Promise((r) => setTimeout(r, 300));
          return ok(withLogs(ctx, `Done: ${args.action} ${args.selector}.`));
        }
        case 'set_viewport':
          if (!args.width || !args.height) return fail('set_viewport needs width and height.');
          await b.setViewport(args.width, args.height);
          return ok(`Viewport set to ${args.width}x${args.height}. Take a screenshot to see the result.`);
        case 'set_color_scheme':
          if (!args.scheme) return fail('set_color_scheme needs scheme: light or dark.');
          await b.setColorScheme(args.scheme);
          return ok(`Color scheme set to ${args.scheme}.`);
        case 'close':
          await b.close();
          return ok('Browser closed and its temporary profile deleted.');
      }
    }
  },
};
