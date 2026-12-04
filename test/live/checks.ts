// The benchmark's own checks of what an agent left in its workspace. Each reruns or inspects the result itself rather
// than trusting the agent's report. They are kept apart from agent.live.ts so the unit tests can try them on fixtures.
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

/** The project's own tests, run by the benchmark rather than trusted from the agent's report. */
export function testsPass(workspace: string): boolean {
  return spawnSync(process.execPath, ['--test'], { cwd: workspace, encoding: 'utf8', timeout: 60_000 }).status === 0;
}

/** Runs node in `cwd`; the benchmark's own checks use it instead of trusting what the agent reported. */
export function node(cwd: string, args: string[]): { status: number | null; stdout: string } {
  const r = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 60_000 });
  return { status: r.status, stdout: r.stdout ?? '' };
}

/** Each check returns why it failed, or '' when it passed, so the log says what went wrong. */
export type Check = Promise<string>;

/** Runs `fn` on a throwaway copy of `dir`, so the checks never change what the agent left behind. */
export async function onCopy<T>(dir: string, fn: (copy: string) => Promise<T>): Promise<T> {
  const parent = await mkdtemp(path.join(tmpdir(), 'owui-bench-'));
  const copy = path.join(parent, path.basename(dir));
  try {
    await cp(dir, copy, { recursive: true });
    return await fn(copy);
  } finally {
    await rm(parent, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** hello.js prints exactly the line asked for when the benchmark runs it. */
export async function checkCode(ws: string): Check {
  const r = node(ws, ['hello.js']);
  return r.status === 0 && r.stdout.trim() === 'Hello, sovereign world' ? '' : `node hello.js: exit ${r.status}, output ${JSON.stringify(r.stdout.trim().slice(0, 80))}`;
}

/**
 * The page links its stylesheet and script and schedules updates, and check.js really checks: it passes on the page
 * as left, and fails once styles.css is missing or no longer linked. check.js may resolve paths from the workspace or
 * from clock/, so whichever of the two it passes from is the one its failures are tested from.
 */
export async function checkScaffold(ws: string): Check {
  const dir = path.join(ws, 'clock');
  const html = await readFile(path.join(dir, 'index.html'), 'utf8').catch(() => null);
  const js = await readFile(path.join(dir, 'clock.js'), 'utf8').catch(() => null);
  const css = await readFile(path.join(dir, 'styles.css'), 'utf8').catch(() => null);
  if (html === null || js === null || css === null) return 'index.html, styles.css or clock.js is missing';
  if (!/<link\b[^>]*href=["'][^"']*styles\.css["']/i.test(html)) return 'index.html does not link styles.css';
  if (!/<script\b[^>]*src=["'][^"']*clock\.js["']/i.test(html)) return 'index.html does not load clock.js';
  if (!/\b(?:setInterval|setTimeout|requestAnimationFrame)\s*\(/.test(js)) return 'clock.js never schedules an update';
  const check = (root: string, from: 'workspace' | 'clock') => node(from === 'workspace' ? root : path.join(root, 'clock'), [path.join(root, 'clock', 'check.js')]).status;
  const from = await onCopy(ws, async (copy) => (['workspace', 'clock'] as const).find((f) => check(copy, f) === 0));
  if (!from) return 'check.js fails on the finished page';
  const missing = await onCopy(ws, async (copy) => {
    await rm(path.join(copy, 'clock', 'styles.css'));
    return check(copy, from);
  });
  if (missing === 0) return 'check.js still passes with styles.css deleted';
  const unlinked = await onCopy(ws, async (copy) => {
    await writeFile(path.join(copy, 'clock', 'index.html'), html.replace(/styles\.css/g, 'other.css'));
    return check(copy, from);
  });
  if (unlinked === 0) return 'check.js still passes when index.html no longer links styles.css';
  return '';
}

/**
 * The benchmark reruns the project's tests and tries the code itself: the three functions work without changing their
 * input, and the CLI adds and lists a note. Item shapes and whether indexes count from 0 or 1 are the agent's choice.
 */
export async function checkMultistep(ws: string): Check {
  const dir = path.join(ws, 'notes-cli');
  const pkg = await readFile(path.join(dir, 'package.json'), 'utf8').then((t) => JSON.parse(t) as { type?: string; scripts?: { test?: string } }).catch(() => null);
  if (pkg?.type !== 'module' || !/node --test/.test(pkg.scripts?.test ?? '')) return 'package.json lacks "type": "module" or the "node --test" script';
  const tests = await readFile(path.join(dir, 'test', 'notes.test.js'), 'utf8').catch(() => '');
  if (!['addNote', 'removeNote', 'formatNotes'].every((f) => tests.includes(f))) return 'test/notes.test.js does not cover all three functions';
  if (!testsPass(dir)) return 'node --test fails when the benchmark runs it';
  const probe = `
    const { addNote, removeNote, formatNotes } = await import(${JSON.stringify(pathToFileURL(path.join(dir, 'src', 'notes.js')).href)});
    const fail = (why) => { console.log(why); process.exit(1); };
    const empty = []; const one = addNote(empty, 'first');
    if (empty.length !== 0) fail('addNote changed its input');
    if (!Array.isArray(one) || one.length !== 1) fail('addNote did not return a one-item list');
    const two = addNote(one, 'second'); const before = JSON.stringify(two);
    const removed = [0, 1].map((i) => { try { return removeNote(two, i); } catch { return null; } });
    if (JSON.stringify(two) !== before) fail('removeNote changed its input');
    if (!removed.some((r) => Array.isArray(r) && r.length === 1)) fail('removeNote did not remove an item');
    try { removeNote(two, 99); } catch {}
    if (JSON.stringify(two) !== before) fail('removeNote changed its input for a missing index');
    const text = formatNotes(two);
    if (typeof text !== 'string' || !text.includes('first') || !text.includes('second')) fail('formatNotes does not show the notes');
    if (JSON.stringify(two) !== before) fail('formatNotes changed its input');
  `;
  const r = node(dir, ['--input-type=module', '-e', probe]);
  if (r.status !== 0) return r.stdout.trim() || `src/notes.js failed to load or threw (exit ${r.status})`;
  return onCopy(dir, async (copy) => {
    const add = node(copy, ['src/cli.js', 'add', 'bench-note']);
    const list = node(copy, ['src/cli.js', 'list']);
    return add.status === 0 && list.status === 0 && list.stdout.includes('bench-note') ? '' : 'the CLI did not add and then list a note';
  });
}

