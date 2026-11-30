import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CheckpointManager } from '../../src/checkpoints/checkpoints';
import { realPath } from '../../src/workspace/paths';

let base: string;
let ws: string;
let m: CheckpointManager;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'owui checkpoints '));
  // The project is opened through a link, as on CI: macOS reaches the temp folder through /var → /private/var and
  // Windows through an 8.3 name (RUNNER~1). Checkpoints report each file by its real path. Junctions need no rights.
  await mkdir(path.join(base, 'real project'), { recursive: true });
  ws = path.join(base, 'my project');
  await symlink(path.join(base, 'real project'), ws, process.platform === 'win32' ? 'junction' : 'dir');
  m = new CheckpointManager(path.join(base, 'backups'));
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const file = (rel: string) => path.join(ws, rel);
/** How checkpoints report a file: by its real path. */
const real = (rel: string) => realPath(file(rel));

/** Does what the write tools do: back up, write, record the result. */
async function agentWrite(rel: string, content: string): Promise<void> {
  await m.recordBeforeWrite(file(rel));
  await writeFile(file(rel), content);
  await m.recordAfterWrite(file(rel));
}

describe('CheckpointManager with one file reached by two paths', () => {
  it.runIf(process.platform === 'win32' || process.platform === 'darwin')('treats paths that differ only in case as one file', async () => {
    await mkdir(file('src'));
    await writeFile(file('src/A.ts'), 'original');
    const cp1 = m.begin('one');
    await agentWrite('src/A.ts', 'first edit');
    m.begin('two');
    await agentWrite('SRC/a.ts', 'second edit');
    expect((await m.plan(cp1.id)).map((c) => path.basename(c.absolute))).toEqual(['A.ts']);
    await m.rewind(cp1.id);
    expect(await readFile(file('src/A.ts'), 'utf8')).toBe('original');
  });

  it('treats a path through a folder link as the file it points to', async () => {
    await mkdir(file('real'));
    await writeFile(file('real/f.txt'), 'original');
    await symlink(file('real'), file('link'), process.platform === 'win32' ? 'junction' : 'dir');
    const cp1 = m.begin('one');
    await agentWrite('link/f.txt', 'first edit');
    m.begin('two');
    await agentWrite('real/f.txt', 'second edit');
    await m.rewind(cp1.id);
    expect(await readFile(file('real/f.txt'), 'utf8')).toBe('original');
  });
});

describe('CheckpointManager', () => {
  it('restores and deletes only the files the agent wrote, across several checkpoints', async () => {
    await writeFile(file('a.txt'), 'v1');
    const cp1 = m.begin('one');
    await agentWrite('a.txt', 'v2');
    await agentWrite('created.txt', 'c');
    m.begin('two');
    await agentWrite('a.txt', 'v3');
    await writeFile(file('untracked-by-agent.txt'), 'u');
    expect(m.agentChangesSince(cp1.id).map((c) => [path.basename(c.absolute), c.action]).sort()).toEqual([
      ['a.txt', 'restore'],
      ['created.txt', 'delete'],
    ]);
    const r = await m.rewind(cp1.id);
    expect(r).toMatchObject({ restored: [real('a.txt')], deleted: [real('created.txt')], skipped: [], failed: [] });
    expect(await readFile(file('a.txt'), 'utf8')).toBe('v1');
    expect(existsSync(file('created.txt'))).toBe(false);
    expect(existsSync(file('untracked-by-agent.txt'))).toBe(true);
    expect(m.list()).toHaveLength(0);
  });

  it('never deletes or overwrites a file it could not back up', async () => {
    await writeFile(file('big.bin'), '');
    await truncate(file('big.bin'), 21 * 1024 * 1024);
    const cp = m.begin('big');
    await agentWrite('big.bin', 'replaced');
    const plan = await m.plan(cp.id);
    expect(plan).toEqual([{ absolute: real('big.bin'), action: 'skip' }]);
    const r = await m.rewind(cp.id);
    expect(r.skipped).toEqual([real('big.bin')]);
    expect(r.deleted).toEqual([]);
    expect(await readFile(file('big.bin'), 'utf8')).toBe('replaced');
    expect(await m.revertFile(cp.id, file('big.bin'))).toBe(false);
  });

  it('flags files changed after the agent last wrote them', async () => {
    await writeFile(file('mine.txt'), 'orig');
    const cp = m.begin('edit');
    await agentWrite('mine.txt', 'agent');
    await agentWrite('new.txt', 'agent made this');
    await agentWrite('untouched.txt', 'agent');
    expect((await m.plan(cp.id)).filter((c) => c.changedSince)).toEqual([]);
    await writeFile(file('mine.txt'), 'agent, then the user');
    await writeFile(file('new.txt'), 'user kept working here');
    const flagged = (await m.plan(cp.id)).filter((c) => c.changedSince).map((c) => path.basename(c.absolute));
    expect(flagged.sort()).toEqual(['mine.txt', 'new.txt']);
  });

  it('reports a file it could not restore instead of claiming success', async () => {
    const cp = m.begin('dir');
    await agentWrite('gone.txt', 'x');
    await rm(file('gone.txt'));
    await mkdir(file('gone.txt'));
    await writeFile(path.join(file('gone.txt'), 'inside'), 'blocks rm');
    const r = await m.rewind(cp.id);
    expect(r.deleted).toEqual([]);
    expect(r.failed).toEqual([real('gone.txt')]);
  });

  it('keeps the checkpoints after a failed restore, so the user can retry once the file is free', async () => {
    const cp = m.begin('dir');
    await agentWrite('gone.txt', 'x');
    await rm(file('gone.txt'));
    await mkdir(file('gone.txt'));
    await writeFile(path.join(file('gone.txt'), 'inside'), 'blocks rm');
    expect((await m.rewind(cp.id)).failed).toEqual([real('gone.txt')]);
    expect(m.get(cp.id)).toBeDefined();
    await rm(file('gone.txt'), { recursive: true });
    await writeFile(file('gone.txt'), 'x');
    const retry = await m.rewind(cp.id);
    expect([retry.deleted, retry.failed]).toEqual([[real('gone.txt')], []]);
    expect(m.get(cp.id)).toBeUndefined();
  });

  it('can keep the checkpoints, so later rewind points still work after a code-only rewind', async () => {
    await writeFile(file('f.txt'), 'v0');
    const cp1 = m.begin('one');
    await agentWrite('f.txt', 'v1');
    const cp2 = m.begin('two');
    await agentWrite('f.txt', 'v2');
    await m.rewind(cp1.id, { keepCheckpoints: true });
    expect(await readFile(file('f.txt'), 'utf8')).toBe('v0');
    expect(m.get(cp2.id)).toBeDefined();
    await m.rewind(cp2.id);
    expect(await readFile(file('f.txt'), 'utf8')).toBe('v1');
  });

  it('reverts a single file to its state before the checkpoint', async () => {
    await writeFile(file('x.txt'), 'orig');
    const cp = m.begin('r');
    await agentWrite('x.txt', 'new');
    await agentWrite('x.txt', 'newer');
    expect(await m.revertFile(cp.id, file('x.txt'))).toBe(true);
    expect(await readFile(file('x.txt'), 'utf8')).toBe('orig');
    expect(await m.revertFile(cp.id, file('never-touched.txt'))).toBe(false);
  });

  it('survives serialization, including sessions saved before change tracking existed', async () => {
    await writeFile(file('s.txt'), 'orig');
    const cp = m.begin('s');
    await agentWrite('s.txt', 'agent');
    const saved = m.serialize();
    const restored = new CheckpointManager(path.join(base, 'backups'));
    restored.restore(saved);
    await writeFile(file('s.txt'), 'user');
    expect((await restored.plan(cp.id))[0]).toMatchObject({ action: 'restore', changedSince: true });
    const legacy = new CheckpointManager(path.join(base, 'backups'));
    legacy.restore(saved.map(({ written: _omit, ...rest }) => ({ ...rest, sha: 'abc' }) as never));
    expect((await legacy.plan(cp.id))[0]).toEqual({ absolute: real('s.txt'), action: 'restore' });
  });
});
