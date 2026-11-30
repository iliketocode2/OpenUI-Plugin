#!/usr/bin/env node
// Screenshots of the real chat view for the README: the page built from webview/src, rendered in your installed
// Chrome or Edge in VS Code's Light Modern and Dark Modern colors, fed sample conversations. Nothing is downloaded.
// Usage: node scripts/readme-shots.mjs   (writes assets/shot-<scene>-<light|dark>.png)
import { readFile } from 'node:fs/promises';
import * as http from 'node:http';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { chromium } from 'playwright-core';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(root, 'assets');
const WIDTH = 400;
const HEIGHT = 640;

// VS Code 1.96 Light Modern and Dark Modern, for the --vscode-* variables the chat view uses.
const THEMES = {
  light: {
    class: 'vscode-light',
    vars: {
      'editor-background': '#ffffff', 'sideBar-background': '#f8f8f8', foreground: '#3b3b3b', descriptionForeground: '#3b3b3b',
      'disabledForeground': '#8f8f8f', 'focusBorder': '#005fb8', 'contrastBorder': 'transparent', 'widget-border': '#e5e5e5', 'panel-border': '#e5e5e5',
      'button-background': '#005fb8', 'button-foreground': '#ffffff', 'button-hoverBackground': '#0258a8', 'button-border': '#0000001a',
      'button-secondaryBackground': '#e5e5e5', 'button-secondaryForeground': '#3b3b3b', 'button-secondaryHoverBackground': '#cccccc',
      'input-background': '#ffffff', 'input-border': '#cecece', 'input-foreground': '#3b3b3b',
      'dropdown-background': '#ffffff', 'dropdown-border': '#cecece', 'dropdown-foreground': '#3b3b3b',
      'textLink-foreground': '#005fb8', 'textCodeBlock-background': '#f2f2f2', 'textBlockQuote-background': '#f8f8f8', 'textBlockQuote-border': '#e5e5e5',
      'errorForeground': '#e51400', 'editorWarning-foreground': '#bf8803', 'list-hoverBackground': '#f2f2f2', 'scrollbarSlider-background': '#64646466',
      'charts-blue': '#1a85ff', 'charts-green': '#388a34', 'charts-orange': '#d18616', 'charts-purple': '#652d90', 'charts-yellow': '#bf8803',
      'diffEditor-insertedLineBackground': '#9bb95540', 'diffEditor-insertedTextBackground': '#9ccc2c40', 'diffEditor-removedLineBackground': '#ff000033', 'diffEditor-removedTextBackground': '#ff000033',
      'gitDecoration-addedResourceForeground': '#587c0c', 'gitDecoration-deletedResourceForeground': '#ad0707', 'gitDecoration-modifiedResourceForeground': '#895503',
      'testing-iconPassed': '#388a34', 'editorCodeLens-foreground': '#919191', 'inputValidation-errorBackground': '#f2dede', 'inputValidation-warningBackground': '#f6f5d2',
      'symbolIcon-functionForeground': '#652d90', 'symbolIcon-keywordForeground': '#0000ff', 'symbolIcon-numberForeground': '#098658', 'symbolIcon-stringForeground': '#a31515', 'symbolIcon-variableForeground': '#001080',
    },
  },
  dark: {
    class: 'vscode-dark',
    vars: {
      'editor-background': '#1f1f1f', 'sideBar-background': '#181818', foreground: '#cccccc', descriptionForeground: '#9d9d9d',
      'disabledForeground': '#cccccc80', 'focusBorder': '#0078d4', 'contrastBorder': 'transparent', 'widget-border': '#313131', 'panel-border': '#2b2b2b',
      'button-background': '#0078d4', 'button-foreground': '#ffffff', 'button-hoverBackground': '#026ec1', 'button-border': '#ffffff12',
      'button-secondaryBackground': '#313131', 'button-secondaryForeground': '#cccccc', 'button-secondaryHoverBackground': '#3c3c3c',
      'input-background': '#313131', 'input-border': '#3c3c3c', 'input-foreground': '#cccccc',
      'dropdown-background': '#313131', 'dropdown-border': '#3c3c3c', 'dropdown-foreground': '#cccccc',
      'textLink-foreground': '#4daafc', 'textCodeBlock-background': '#2b2b2b', 'textBlockQuote-background': '#2b2b2b', 'textBlockQuote-border': '#616161',
      'errorForeground': '#f85149', 'editorWarning-foreground': '#cca700', 'list-hoverBackground': '#2a2d2e', 'scrollbarSlider-background': '#79797966',
      'charts-blue': '#3794ff', 'charts-green': '#89d185', 'charts-orange': '#d18616', 'charts-purple': '#b180d7', 'charts-yellow': '#cca700',
      'diffEditor-insertedLineBackground': '#9bb95533', 'diffEditor-insertedTextBackground': '#9ccc2c33', 'diffEditor-removedLineBackground': '#ff000033', 'diffEditor-removedTextBackground': '#ff000033',
      'gitDecoration-addedResourceForeground': '#81b88b', 'gitDecoration-deletedResourceForeground': '#c74e39', 'gitDecoration-modifiedResourceForeground': '#e2c08d',
      'testing-iconPassed': '#73c991', 'editorCodeLens-foreground': '#999999', 'inputValidation-errorBackground': '#5a1d1d', 'inputValidation-warningBackground': '#352a05',
      'symbolIcon-functionForeground': '#b180d7', 'symbolIcon-keywordForeground': '#569cd6', 'symbolIcon-numberForeground': '#b5cea8', 'symbolIcon-stringForeground': '#ce9178', 'symbolIcon-variableForeground': '#75beff',
    },
  },
};
const FONTS = {
  'font-family': "-apple-system, BlinkMacSystemFont, 'Segoe WPC', 'Segoe UI', system-ui, Ubuntu, 'Droid Sans', sans-serif",
  'font-size': '13px',
  'editor-font-family': "Consolas, 'Courier New', monospace",
  'editor-font-size': '13px',
};

const model = { id: 'qwen3.6:27b', name: 'qwen3.6:27b', local: true, vision: true, thinking: true, contextSize: 16384, contextSource: 'setting' };
function state(over) {
  return {
    sessionId: 's',
    connection: { baseUrl: 'http://localhost:8080', insecure: false, hasKey: true, status: 'ok', serverVersion: '0.8.0' },
    models: [model],
    selectedModel: model.id,
    busy: false,
    mode: 'ask',
    transcript: [],
    todos: [],
    sovereignty: 'local',
    noticeAcknowledged: true,
    web: { enabled: false, verification: 'unverified' },
    usage: { promptTokens: 6200, contextSize: 16384, contextSource: 'setting', estimated: false },
    ...over,
  };
}
const t = (n) => Date.UTC(2026, 10, 30, 14, 2, n);

const SCENES = {
  // The agent edited a file and now asks before running the tests.
  approve: state({
    busy: true,
    todos: [
      { content: 'Add the /health route', status: 'completed' },
      { content: 'Write a test for it', status: 'completed' },
      { content: 'Run the test suite', status: 'in_progress' },
    ],
    transcript: [
      { id: 'u1', kind: 'user', text: 'Add a /health endpoint that returns the version, with a test.', ts: t(0) },
      { id: 'a1', kind: 'assistant', text: 'I\'ll add the route next to the others, then a test.', reasoning: '', ts: t(4), streaming: false },
      { id: 't1', kind: 'tool', tool: 'read_file', title: 'Read src/server.ts — 48 lines', status: 'done', ts: t(5), durationMs: 12 },
      {
        id: 't2', kind: 'tool', tool: 'edit_file', title: 'Edit src/server.ts — Added 4 lines', status: 'done', ts: t(9), durationMs: 20,
        diff: "@@ -1,4 +1,5 @@\n import express from 'express';\n+import { version } from '../package.json';\n \n const app = express();\n@@ -21,3 +22,6 @@\n app.get('/users', listUsers);\n+app.get('/health', (_req, res) => {\n+  res.json({ status: 'ok', version });\n+});",
      },
      { id: 't3', kind: 'tool', tool: 'write_file', title: 'Write test/health.test.ts — 14 lines', status: 'done', ts: t(13), durationMs: 9 },
      { id: 't4', kind: 'tool', tool: 'run_command', title: 'Run the test suite', status: 'awaiting-approval', ts: t(15), input: 'npm test', approval: { kind: 'command', question: 'Run this command?', warnings: [], allowAlways: 'npm test' } },
    ],
  }),
  // Plan mode: read-only investigation, then a plan to approve.
  plan: state({
    mode: 'plan',
    transcript: [
      { id: 'u1', kind: 'user', text: '/plan How would you split src/server.ts into modules?', ts: t(0) },
      { id: 't1', kind: 'tool', tool: 'read_file', title: 'Read src/server.ts — 412 lines', status: 'done', ts: t(3), durationMs: 15 },
      { id: 't2', kind: 'tool', tool: 'grep', title: 'Search "app\\.(get|post)" — 14 matches in 1 file', status: 'done', ts: t(5), durationMs: 41 },
      {
        id: 'a1', kind: 'assistant', ts: t(30), streaming: false, reasoning: '',
        text: 'Here is the plan. Nothing has changed yet.\n\n1. **Move each resource\'s routes** into `src/routes/` (`users.ts`, `orders.ts`, `health.ts`), each exporting a router.\n2. **Pull the database setup** out into `src/db.ts`, so routes import it instead of creating connections.\n3. **Keep `src/server.ts`** to creating the app and mounting the routers.\n4. **Run `npm test`** after each step; the existing tests cover every route.\n\nShould I go ahead?',
      },
    ],
  }),
  // A finished run: the summary is filled in by the extension from what it recorded, not by the model.
  summary: state({
    transcript: [
      { id: 'u1', kind: 'user', text: 'The login form accepts an empty password. Fix it and add a test.', ts: t(0) },
      { id: 't1', kind: 'tool', tool: 'edit_file', title: 'Edit src/auth/validate.ts — Added 3 lines', status: 'done', ts: t(20), durationMs: 18 },
      { id: 't2', kind: 'tool', tool: 'edit_file', title: 'Edit test/auth.test.ts — Added 9 lines', status: 'done', ts: t(26), durationMs: 14 },
      { id: 't3', kind: 'tool', tool: 'run_command', title: 'Run the auth tests', status: 'done', ts: t(31), input: 'npm test -- auth', exitCode: 0, durationMs: 2400, output: ' ✓ rejects an empty password\n ✓ accepts a valid login\n\n Tests  2 passed (2)' },
      { id: 'a1', kind: 'assistant', ts: t(40), streaming: false, reasoning: '', text: '`validate()` now rejects an empty or whitespace-only password, and a new test covers it. Both auth tests pass.' },
      {
        id: 's1', kind: 'summary', ts: t(41), unverified: false, warnings: [],
        files: [
          { absolute: '/w/src/auth/validate.ts', display: 'src/auth/validate.ts', action: 'modified' },
          { absolute: '/w/test/auth.test.ts', display: 'test/auth.test.ts', action: 'modified' },
        ],
        commands: [{ command: 'npm test -- auth', status: 'done', exitCode: 0, background: false }],
      },
    ],
  }),
};

const build = await esbuild.build({
  entryPoints: [path.join(root, 'webview/src/main.tsx')],
  bundle: true, write: false, platform: 'browser', format: 'iife', target: 'es2022', jsx: 'automatic', jsxImportSource: 'preact', logLevel: 'warning',
});
const script = build.outputFiles[0].contents;
const styles = await readFile(path.join(root, 'webview/src/styles.css'));
// The extension's own page template, so the screenshots use the same markup.
const template = await esbuild.build({ entryPoints: [path.join(root, 'src/ui/html.ts')], bundle: true, write: false, platform: 'node', format: 'esm', logLevel: 'warning' });
const { renderHtml } = await import(`data:text/javascript;base64,${Buffer.from(template.outputFiles[0].contents).toString('base64')}`);

let origin = '';
const server = http.createServer((req, res) => {
  const html = renderHtml({ cspSource: origin, nonce: 'readmeshots', scriptUri: '/main.js', styleUri: '/styles.css' });
  if (req.url === '/main.js') return void res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(script);
  if (req.url === '/styles.css') return void res.writeHead(200, { 'Content-Type': 'text/css' }).end(styles);
  res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
origin = `http://127.0.0.1:${server.address().port}`;

let browser;
for (const channel of ['chrome', 'msedge']) {
  try {
    browser = await chromium.launch({ channel, headless: true });
    break;
  } catch {
    // try the next one
  }
}
if (!browser) throw new Error('Needs Google Chrome or Microsoft Edge.');
try {
  for (const [themeName, theme] of Object.entries(THEMES)) {
    for (const [scene, st] of Object.entries(SCENES)) {
      const context = await browser.newContext({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 2 });
      await context.route('**/*', (route) => (route.request().url().startsWith(origin) ? route.continue() : route.abort()));
      const page = await context.newPage();
      await page.addInitScript(() => {
        window.acquireVsCodeApi = () => ({ postMessage: () => undefined, getState: () => undefined, setState: () => undefined });
      });
      await page.goto(`${origin}/`);
      await page.evaluate(
        ({ vars, cls }) => {
          for (const [k, v] of Object.entries(vars)) document.documentElement.style.setProperty(`--vscode-${k}`, v);
          document.body.classList.add(cls);
        },
        { vars: { ...theme.vars, ...FONTS }, cls: theme.class },
      );
      await page.evaluate((s) => window.postMessage({ type: 'state', state: s }, '*'), st);
      await page.waitForTimeout(400);
      // Scroll to the end, as the view does while the agent works.
      await page.evaluate(() => document.querySelector('.transcript')?.scrollTo(0, 1e6));
      await page.waitForTimeout(150);
      await page.screenshot({ path: path.join(OUT, `shot-${scene}-${themeName}.png`) });
      await context.close();
      console.log(`wrote assets/shot-${scene}-${themeName}.png`);
    }
  }
} finally {
  await browser.close();
  server.close();
}
