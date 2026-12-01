import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PathGuard, isSensitivePath, realPath } from '../../src/workspace/paths';

let base: string;
let ws: string;
let scratch: string;
let guard: PathGuard;

beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'owui paths '));
  ws = path.join(base, 'my workspace');
  scratch = path.join(base, 'scratch pad');
  await mkdir(path.join(ws, 'src'), { recursive: true });
  await mkdir(scratch, { recursive: true });
  await writeFile(path.join(ws, 'src', 'a.ts'), '');
  guard = new PathGuard(() => [ws], scratch);
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('PathGuard', () => {
  it('resolves relative paths against the workspace root, including paths with spaces', () => {
    const r = guard.resolve('src/a.ts');
    expect(r.zone).toBe('workspace');
    expect(r.absolute).toBe(path.join(ws, 'src', 'a.ts'));
    expect(r.display).toBe('src/a.ts');
    expect(guard.resolve('./new folder/file.txt').zone).toBe('workspace');
  });

  it('classifies the scratchpad and the outside world', () => {
    expect(guard.resolve(path.join(scratch, 'x.js')).zone).toBe('scratchpad');
    expect(guard.resolve('../outside.txt').zone).toBe('outside');
    expect(guard.resolve(path.join(base, 'my workspace-evil', 'x')).zone).toBe('outside');
  });

  it('detects traversal out of the workspace', () => {
    expect(guard.resolve('src/../../my workspace/src/a.ts').zone).toBe('workspace');
    expect(guard.resolve('src/../../../etc/passwd').zone).toBe('outside');
  });

  it.runIf(process.platform === 'win32')('compares case-insensitively on Windows', () => {
    expect(guard.resolve(path.join(ws.toUpperCase(), 'SRC', 'A.TS')).zone).toBe('workspace');
  });

  it('follows symlinks that point outside the workspace', async () => {
    const outside = path.join(base, 'secret');
    await mkdir(outside, { recursive: true });
    const link = path.join(ws, 'link');
    try {
      await symlink(outside, link, 'junction');
    } catch {
      return;
    }
    expect(guard.resolve('link/file.txt').zone).toBe('outside');
  });

  // macOS opens /var through /private/var and Windows can open a folder by its 8.3 name (C:\Users\RUNNER~1), so the
  // path VS Code reports for a workspace is often not its real path. Junctions need no special rights on Windows.
  it('shows workspace-relative names when the workspace and scratchpad are opened through a link', async () => {
    const linkedWs = path.join(base, 'ws via link');
    const linkedScratch = path.join(base, 'scratch via link');
    await symlink(ws, linkedWs, process.platform === 'win32' ? 'junction' : 'dir');
    await symlink(scratch, linkedScratch, process.platform === 'win32' ? 'junction' : 'dir');
    const linked = new PathGuard(() => [linkedWs], linkedScratch);
    const real = realPath(path.join(ws, 'src', 'a.ts'));

    for (const p of [path.join(linkedWs, 'src', 'a.ts'), path.join(ws, 'src', 'a.ts'), real, path.join(linkedWs, 'src', 'new.ts')]) {
      const r = linked.classify(p);
      expect(r.zone, p).toBe('workspace');
      expect(r.display, p).toMatch(/^src\/(a|new)\.ts$/);
    }
    expect(linked.resolve('src/a.ts').display).toBe('src/a.ts');
    expect(linked.classify(realPath(path.join(scratch, 'x.js'))).display).toBe('<scratchpad>/x.js');
    expect(linked.classify(path.join(linkedScratch, 'x.js')).display).toBe('<scratchpad>/x.js');
  });

  it('follows dangling links, whose target a write would create outside the workspace', async () => {
    // Junctions need no special rights on Windows; elsewhere a plain directory symlink does the same.
    const missingDir = path.join(base, 'not yet', 'dir');
    const dirLink = path.join(ws, 'dangling-dir');
    await symlink(missingDir, dirLink, process.platform === 'win32' ? 'junction' : 'dir');
    expect(guard.resolve('dangling-dir').zone).toBe('outside');
    expect(guard.resolve('dangling-dir/new.txt').zone).toBe('outside');
    expect(guard.resolve('dangling-dir/new.txt').absolute).toBe(path.join(ws, 'dangling-dir', 'new.txt'));

    // A link to a missing file inside the workspace stays inside, and its target's name still counts.
    const fileLink = path.join(ws, 'later.txt');
    try {
      await symlink(path.join(ws, '.env.later'), fileLink, 'file');
    } catch {
      return; // creating file symlinks needs Developer Mode or admin rights on Windows
    }
    expect(guard.resolve('later.txt').zone).toBe('workspace');
    expect(guard.resolve('later.txt').sensitive).toBe(true);
  });

  it.runIf(process.platform === 'win32')('rejects NTFS alternate data streams', () => {
    expect(() => guard.resolve('.env::$DATA')).toThrow(/":"/);
    expect(() => guard.resolve('notes.txt:hidden')).toThrow(/":"/);
    expect(guard.resolve(path.join(ws, 'src', 'a.ts')).zone).toBe('workspace');
    expect(guard.resolve(`\\\\?\\${path.join(ws, 'src', 'a.ts')}`).zone).toBe('workspace');
  });

  it('refuses UNC and device paths on Windows before touching them, but allows long local paths', () => {
    const win = new PathGuard(() => [ws], scratch, 'win32');
    for (const p of ['\\\\attacker.example\\share\\x', '//attacker.example/share/x', '\\\\?\\UNC\\host\\share\\x', '\\\\.\\pipe\\x', '\\\\?\\GLOBALROOT\\x']) {
      expect(() => win.resolve(p), p).toThrow(/Network and device paths/);
    }
    if (process.platform === 'win32') expect(win.resolve(`\\\\?\\${path.join(ws, 'src', 'a.ts')}`).zone).toBe('workspace');
  });

  it('refuses names ending in a dot or space on Windows, which Windows would silently strip', () => {
    const win = new PathGuard(() => [ws], scratch, 'win32');
    for (const p of ['.vscode./tasks.json', '.owui /memory/MEMORY.md', 'src/a.ts.', 'src. /a.ts']) expect(() => win.resolve(p), p).toThrow(/end in a dot or a space/);
    expect(win.resolve('./src/../src/a.ts').zone).toBe('workspace');
    expect(guard.resolve('../outside.txt').zone).toBe('outside');
  });

  it('marks Git, VS Code and OWUI Agent configuration as control paths', () => {
    for (const f of ['.git/config', '.git/hooks/pre-commit', '.vscode/settings.json', 'sub/.git/config', '.owui/memory/MEMORY.md', '.owui/skills/x/SKILL.md', 'AGENTS.md', 'agents.md', 'packages/web/AGENTS.md']) expect(guard.resolve(f).control, f).toBe(true);
    for (const f of ['.gitignore', '.github/workflows/ci.yml', 'src/a.ts', 'docs/.vscodeignore', '.owuirc', 'MY_AGENTS.md', 'AGENTS.md.bak', 'AGENTS.md/notes.txt']) expect(guard.resolve(f).control, f).toBe(false);
  });

  it('protects the file the workspace AGENTS.md really is, under whatever name it is reached', async () => {
    // Found in review: AGENTS.md hard-linked (or linked) to CLAUDE.md, and an edit of CLAUDE.md applied without asking.
    await writeFile(path.join(ws, 'CLAUDE.md'), 'Use pnpm.');
    expect(guard.resolve('CLAUDE.md').control).toBe(false);
    await link(path.join(ws, 'CLAUDE.md'), path.join(ws, 'AGENTS.md'));
    try {
      expect(guard.resolve('CLAUDE.md')).toMatchObject({ control: true, instructions: true });
      expect(guard.resolve('AGENTS.md')).toMatchObject({ control: true, instructions: true });
      expect(guard.resolve('README.md').instructions).toBeUndefined();
    } finally {
      await rm(path.join(ws, 'AGENTS.md'), { force: true });
      await rm(path.join(ws, 'CLAUDE.md'), { force: true });
    }
  });

  it("does not treat an AGENTS.md in the scratchpad as instructions, unless it is the workspace's", async () => {
    // Found in the 0.7.0 review: writing <scratchpad>/AGENTS.md asked for approval, though no session loads it.
    const scratchAgents = path.join(scratch, 'notes', 'AGENTS.md');
    expect(guard.resolve(scratchAgents)).toMatchObject({ zone: 'scratchpad', control: false });
    expect(guard.resolve(scratchAgents).instructions).toBeUndefined();
    // Git and VS Code configuration in the scratchpad still asks, as before.
    expect(guard.resolve(path.join(scratch, '.git', 'config')).control).toBe(true);
    // A hard link in the scratchpad to the workspace's AGENTS.md is that file.
    await writeFile(path.join(ws, 'AGENTS.md'), 'Use pnpm.');
    const hard = path.join(scratch, 'copy.md');
    await link(path.join(ws, 'AGENTS.md'), hard);
    try {
      expect(guard.resolve(hard)).toMatchObject({ zone: 'scratchpad', control: true, instructions: true });
    } finally {
      await rm(hard, { force: true });
      await rm(path.join(ws, 'AGENTS.md'), { force: true });
    }
  });

  it('treats a link to a sensitive file as sensitive', async () => {
    await writeFile(path.join(ws, '.env'), 'SECRET=1');
    const link = path.join(ws, 'notes.txt');
    try {
      await symlink(path.join(ws, '.env'), link, 'file');
    } catch {
      return; // creating file symlinks needs Developer Mode or admin rights on Windows
    }
    expect(guard.resolve('notes.txt').sensitive).toBe(true);
  });

  it('flags sensitive files', () => {
    for (const f of ['.env', '.env.local', 'config/.env.production', 'id_rsa', 'cert.pem', 'server.key', '.npmrc', 'home/.ssh/config', 'credentials']) {
      expect(isSensitivePath(f), f).toBe(true);
    }
    for (const f of ['env.ts', 'src/environment.ts', 'keys.ts', 'README.md']) expect(isSensitivePath(f), f).toBe(false);
  });
});
