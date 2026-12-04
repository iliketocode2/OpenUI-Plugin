import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { changeSummary, computeDiff } from '../../src/tools/fs/diffing';
import { readFileTool } from '../../src/tools/fs/read';
import { globTool, grepTool } from '../../src/tools/fs/search';
import { editFileTool, writeFileTool } from '../../src/tools/fs/write';
import { todoWriteTool, viewImageTool, askUserTool } from '../../src/tools/interactive';
import type { TodoItem } from '../../src/shared/protocol';
import { realPath } from '../../src/workspace/paths';
import { createToolEnv, testRipgrep, type TestEnv } from '../helpers/toolContext';

let env: TestEnv;

beforeEach(async () => {
  env = await createToolEnv();
});

afterEach(async () => {
  await env.cleanup();
});

describe('read_file', () => {
  it('returns numbered lines with ranges and a continuation hint', async () => {
    await writeFile(path.join(env.workspace, 'a.txt'), Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n'));
    const r = await env.run(readFileTool, { path: 'a.txt', offset: 5, limit: 3 });
    expect(r.content).toBe('5\tline 5\n6\tline 6\n7\tline 7\n[23 more lines; continue with offset=8]');
    expect(env.updates.at(-1)?.title).toBe('Read a.txt — lines 5–7 of 30');
  });

  it('stops at a whole line within the output budget and continues exactly there', async () => {
    // The test context's budget is 4000 characters; 1000 lines of about 100 characters cannot fit.
    await writeFile(path.join(env.workspace, 'big.txt'), Array.from({ length: 1000 }, (_, i) => `row ${i + 1} ${'x'.repeat(90)}`).join('\n'));
    const first = await env.run(readFileTool, { path: 'big.txt' });
    expect(first.content.length).toBeLessThan(4100);
    const next = Number(/continue with offset=(\d+)\]$/.exec(first.content)?.[1]);
    const lastShown = first.content.split('\n').at(-2)!;
    expect(lastShown).toMatch(new RegExp(`^\\s*${next - 1}\\trow ${next - 1} x+$`));
    const second = await env.run(readFileTool, { path: 'big.txt', offset: next });
    expect(second.content.split('\n')[0]).toMatch(new RegExp(`^\\s*${next}\\trow ${next} `));
  });

  it('handles missing, binary, image and empty files', async () => {
    expect((await env.run(readFileTool, { path: 'nope.txt' })).isError).toBe(true);
    await writeFile(path.join(env.workspace, 'bin.dat'), Buffer.from([1, 2, 0, 3]));
    expect((await env.run(readFileTool, { path: 'bin.dat' })).content).toMatch(/binary/);
    await writeFile(path.join(env.workspace, 'pic.png'), 'x');
    expect((await env.run(readFileTool, { path: 'pic.png' })).content).toMatch(/view_image/);
    await writeFile(path.join(env.workspace, 'empty.txt'), '');
    expect((await env.run(readFileTool, { path: 'empty.txt' })).content).toBe('(empty file)');
  });

  it('strips a BOM and reads CRLF files', async () => {
    await writeFile(path.join(env.workspace, 'crlf.txt'), '﻿a\r\nb\r\n');
    expect((await env.run(readFileTool, { path: 'crlf.txt' })).content).toBe('1\ta\n2\tb');
  });
});

describe('read_file on a directory', () => {
  it('lists directories first with a trailing slash', async () => {
    await mkdir(path.join(env.workspace, 'src'));
    await writeFile(path.join(env.workspace, 'b.txt'), '');
    await writeFile(path.join(env.workspace, 'a.txt'), '');
    expect((await env.run(readFileTool, { path: '.' })).content).toBe('src/\na.txt\nb.txt');
  });
});

describe('write_file', () => {
  it('creates files and parent folders, with a line-count title', async () => {
    const r = await env.run(writeFileTool, { path: 'src/components/File.tsx', content: 'a\nb\nc\n' });
    expect(r.content).toMatch(/Created src\/components\/File.tsx \(3 lines\)/);
    expect(r.card?.title).toBe('Write src/components/File.tsx — 3 lines');
    expect(await readFile(path.join(env.workspace, 'src', 'components', 'File.tsx'), 'utf8')).toBe('a\nb\nc\n');
  });

  it('keeps CRLF line endings when overwriting a CRLF file', async () => {
    await writeFile(path.join(env.workspace, 'w.txt'), 'one\r\ntwo\r\n');
    const r = await env.run(writeFileTool, { path: 'w.txt', content: 'one\nTWO\n' });
    expect(r.card?.title).toBe('Write w.txt — Added 1 line, removed 1 line');
    expect(await readFile(path.join(env.workspace, 'w.txt'), 'utf8')).toBe('one\r\nTWO\r\n');
  });

  it('reports writes outside the workspace as write access for the policy', async () => {
    const outside = path.join(env.scratchpad, '..', 'owui-outside-test.txt');
    const prepared = await writeFileTool.prepare({ path: outside, content: 'x' }, env.ctx);
    expect('access' in prepared && prepared.access.kind === 'write' && prepared.access.paths[0]!.zone).toBe('outside');
  });

  it('tells the model nothing about a file that needs approval until the user approves the write', async () => {
    // Prepare runs before approval, and its errors said whether an outside path is a folder
    // or a file that is not UTF-8.
    const dir = path.join(env.scratchpad, '..', `owui-outside-dir-${Date.now()}`);
    const legacy = path.join(env.scratchpad, '..', `owui-outside-legacy-${Date.now()}.txt`);
    await mkdir(dir);
    await writeFile(legacy, Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    await mkdir(path.join(env.workspace, '.env'));
    type Prepared = { access?: unknown; card?: { title: string }; execute(): Promise<{ content: string; isError?: boolean }> };
    try {
      for (const p of [dir, legacy, '.env']) {
        const prepared = (await writeFileTool.prepare({ path: p, content: 'x' }, env.ctx)) as Prepared & { content?: string };
        // No error before approval: the write goes to the user, who sees why it will fail.
        expect(prepared.content, p).toBeUndefined();
        expect(prepared.access, p).toBeDefined();
        expect(prepared.card!.title, p).toMatch(/will fail/);
        // After the user approves, the error is reported and nothing is written.
        const r = await prepared.execute();
        expect(r.isError, p).toBe(true);
        expect(r.content, p).toMatch(/is not a file|is not UTF-8/);
      }
      expect(await readFile(legacy)).toEqual(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
      // A workspace file is not guarded, so its error still comes straight back.
      await mkdir(path.join(env.workspace, 'folder'));
      expect((await env.run(writeFileTool, { path: 'folder', content: 'x' })).content).toMatch(/is not a file/);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(legacy, { force: true });
    }
  });

  it('edit_file quotes an outside file once the user approved reading it, without sending the model back to read_file', async () => {
    const file = path.join(env.scratchpad, '..', `owui-outside-edit-${Date.now()}.txt`);
    await writeFile(file, 'alpha\nbeta\n');
    try {
      const refused = (await editFileTool.prepare({ path: file, old_string: 'gamma', new_string: 'delta' }, env.ctx)) as { content?: string };
      expect(refused.content).toMatch(/read it first with read_file/);
      env.ctx.approvedReads!.add(realPath(file));
      const r = (await editFileTool.prepare({ path: file, old_string: 'gamma', new_string: 'delta' }, env.ctx)) as { content?: string };
      expect(r.content).toMatch(/old_string was not found[\s\S]*Current content:[\s\S]*alpha/);
      expect(r.content).not.toMatch(/needs the user's approval/);
    } finally {
      await rm(file, { force: true });
    }
  });

  it('says on the approval card that a guarded write will fail when an editor has unsaved changes to the file', async () => {
    const file = path.join(env.workspace, '.env');
    await writeFile(file, 'A=1\n');
    env.ctx.hasUnsavedChanges = (absolute) => absolute === file;
    type Prepared = { content?: string; card?: { title: string }; execute(): Promise<{ content: string; isError?: boolean }> };
    const prepared = (await writeFileTool.prepare({ path: '.env', content: 'A=2\n' }, env.ctx)) as Prepared;
    expect(prepared.content).toBeUndefined();
    expect(prepared.card!.title).toBe('Write .env — will fail: it has unsaved changes in an editor');
    expect((await prepared.execute()).content).toMatch(/unsaved changes/);
    expect(await readFile(file, 'utf8')).toBe('A=1\n');
  });

  // The user can edit or create the file while the approval is open; overwriting it would lose that work silently.
  it('refuses to overwrite a file that changed, or appeared, after the write was prepared', async () => {
    type Prepared = { execute(): Promise<{ content: string; isError?: boolean }> };
    const target = path.join(env.workspace, 'w2.txt');
    await writeFile(target, 'v1\n');
    const changed = (await writeFileTool.prepare({ path: 'w2.txt', content: 'agent\n' }, env.ctx)) as Prepared;
    await writeFile(target, 'v1 edited by the user\n');
    const r1 = await changed.execute();
    expect(r1.isError).toBe(true);
    expect(r1.content).toMatch(/changed on disk/);
    expect(await readFile(target, 'utf8')).toBe('v1 edited by the user\n');

    const created = (await writeFileTool.prepare({ path: 'w3.txt', content: 'agent\n' }, env.ctx)) as Prepared;
    await writeFile(path.join(env.workspace, 'w3.txt'), 'made by the user\n');
    const r2 = await created.execute();
    expect(r2.isError).toBe(true);
    expect(await readFile(path.join(env.workspace, 'w3.txt'), 'utf8')).toBe('made by the user\n');
  });
});

describe('files that are not UTF-8, and byte order marks', () => {
  // "café" in Windows-1252: 0xE9 is not valid UTF-8, so decoding it as UTF-8 and writing it back would turn it into U+FFFD.
  const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);

  it('refuses to write or edit a file that is not UTF-8, and leaves it unchanged', async () => {
    const file = path.join(env.workspace, 'legacy.txt');
    await writeFile(file, latin1);
    const edit = await env.run(editFileTool, { path: 'legacy.txt', old_string: 'caf', new_string: 'CAF' });
    expect(edit.isError).toBe(true);
    expect(edit.content).toMatch(/legacy\.txt is not UTF-8 text/);
    const write = await env.run(writeFileTool, { path: 'legacy.txt', content: 'new\n' });
    expect(write.isError).toBe(true);
    expect(await readFile(file)).toEqual(latin1);
  });

  it('read_file says when a file is not UTF-8', async () => {
    await writeFile(path.join(env.workspace, 'legacy.txt'), latin1);
    expect((await env.run(readFileTool, { path: 'legacy.txt' })).content).toMatch(/^\[legacy\.txt is not UTF-8 text;.*\]\n1\tcaf�$/);
    await writeFile(path.join(env.workspace, 'ok.txt'), 'café\n');
    expect((await env.run(readFileTool, { path: 'ok.txt' })).content).toBe('1\tcafé');
  });

  it('keeps a byte order mark when writing or editing', async () => {
    const file = path.join(env.workspace, 'bom.cs');
    await writeFile(file, '﻿class A {}\r\n');
    await env.run(editFileTool, { path: 'bom.cs', old_string: 'class A', new_string: 'class B' });
    expect(await readFile(file, 'utf8')).toBe('﻿class B {}\r\n');
    const r = await env.run(writeFileTool, { path: 'bom.cs', content: 'class C {}\n' });
    expect(r.card?.title).toBe('Write bom.cs — Added 1 line, removed 1 line');
    expect(await readFile(file, 'utf8')).toBe('﻿class C {}\r\n');
  });
});

describe('files with unsaved changes in an editor', () => {
  it('refuses to write or edit them, before approval and again when applying', async () => {
    const file = path.join(env.workspace, 'open.ts');
    await writeFile(file, 'const a = 1;\n');
    let dirty = true;
    env.ctx.hasUnsavedChanges = (absolute) => dirty && absolute === file;
    for (const r of [
      await env.run(editFileTool, { path: 'open.ts', old_string: '1', new_string: '2' }),
      await env.run(writeFileTool, { path: 'open.ts', content: 'x\n' }),
    ]) {
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/open\.ts has unsaved changes in an editor/);
    }
    // The user starts typing while the approval is open.
    dirty = false;
    const prepared = (await editFileTool.prepare({ path: 'open.ts', old_string: '1', new_string: '2' }, env.ctx)) as { execute(): Promise<{ content: string; isError?: boolean }> };
    dirty = true;
    expect((await prepared.execute()).content).toMatch(/unsaved changes/);
    expect(await readFile(file, 'utf8')).toBe('const a = 1;\n');
    // Other files are not affected.
    expect((await env.run(writeFileTool, { path: 'other.ts', content: 'x\n' })).isError).toBeFalsy();
  });
});

describe('diffs of large changes', () => {
  it('summarizes a rewrite of a large file by line counts instead of blocking', () => {
    const before = Array.from({ length: 30000 }, (_, i) => `old line ${i}`).join('\n');
    const after = Array.from({ length: 30000 }, (_, i) => `new line ${i}`).join('\n');
    const started = Date.now();
    const d = computeDiff(before, after);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(d.rewrite).toEqual({ before: 30000, after: 30000 });
    expect(changeSummary(d)).toBe('Rewrote 30000 lines as 30000 lines');
    expect(d.unified).toMatch(/Too large to show as a diff/);
  });

  it('still diffs small edits in large files, and creating or emptying a file line by line', () => {
    const lines = Array.from({ length: 30000 }, (_, i) => `line ${i}`);
    const edited = [...lines];
    edited[15000] = 'changed';
    const d = computeDiff(lines.join('\n'), edited.join('\n'));
    expect(d.rewrite).toBeUndefined();
    expect([d.added, d.removed]).toEqual([1, 1]);

    const created = computeDiff('', lines.join('\n'));
    expect([created.added, created.removed, created.rewrite]).toEqual([30000, 0, undefined]);
    expect(created.unified.split('\n')[0]).toBe('@@ -1,0 +1,30000 @@');
    expect(created.unified.split('\n').at(-1)).toBe('… 29601 more diff lines');
    // The shortcut gives the same output as the diff library for small files.
    for (const [a, b] of [['', 'x\ny\n'], ['', 'x\ny'], ['x\ny\n', ''], ['x', '']] as const) {
      const fast = computeDiff(a, b);
      const slow = computeDiff(`same\n${a}`, `same\n${b}`);
      expect(fast.unified.split('\n').slice(1), JSON.stringify([a, b])).toEqual(slow.unified.split('\n').slice(1).filter((l) => l !== ' same'));
    }
  });
});

describe('edit_file', () => {
  const file = () => path.join(env.workspace, 'e.ts');

  it('replaces a unique match and summarizes the change', async () => {
    await writeFile(file(), 'const a = 1;\nconst b = 2;\n');
    const r = await env.run(editFileTool, { path: 'e.ts', old_string: 'const b = 2;', new_string: 'const b = 3;\nconst c = 4;' });
    expect(r.isError).toBeFalsy();
    expect(r.card?.title).toBe('Edit e.ts — Added 2 lines, removed 1 line');
    expect(r.card?.diff).toContain('+const c = 4;');
    expect(await readFile(file(), 'utf8')).toBe('const a = 1;\nconst b = 3;\nconst c = 4;\n');
  });

  it('returns the current content when nothing matches', async () => {
    await writeFile(file(), 'function hello() {\n  return 1;\n}\n');
    const r = await env.run(editFileTool, { path: 'e.ts', old_string: 'return 2;', new_string: 'return 3;' });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('was not found');
    expect(r.content).toContain('2\t  return 1;');
  });

  it('never quotes files that need approval to read, because prepare runs before approval', async () => {
    const outside = path.join(env.scratchpad, '..', `owui-outside-${Date.now()}.txt`);
    await writeFile(outside, 'TOP-SECRET-OUTSIDE\n');
    await writeFile(path.join(env.workspace, '.env'), 'API_KEY=SECRET-DOTENV\nAPI_KEY=SECRET-DOTENV\n');
    try {
      for (const [p, old] of [[outside, 'zzzz'], ['.env', 'zzzz'], ['.env', 'API_KEY=SECRET-DOTENV']] as const) {
        const r = await editFileTool.prepare({ path: p, old_string: old, new_string: 'x' }, env.ctx);
        expect('content' in r && r.isError, p).toBe(true);
        expect('content' in r && r.content, p).not.toMatch(/SECRET/);
        expect('content' in r && r.content, p).toMatch(/read_file/);
      }
      // Found in review: the errors themselves answered questions ("not found", "occurs 2 times, lines 1, 2"), so a
      // model could test guesses about a secret without a single prompt. Before the user lets read_file read the file,
      // every attempt gets the same answer, whether the file exists and whatever old_string is.
      const answer = async (p: string, old: string) => {
        const r = await editFileTool.prepare({ path: p, old_string: old, new_string: 'x' }, env.ctx);
        return 'content' in r ? r.content : 'asked for approval';
      };
      const missing = path.join(env.scratchpad, '..', `owui-missing-${Date.now()}.txt`);
      expect(await answer(outside, 'TOP-SECRET')).toBe(await answer(outside, 'zzzz'));
      expect((await answer(missing, 'zzzz')).replace(missing, outside)).toBe(await answer(outside, 'zzzz'));
      expect(await answer('.env', 'API_KEY=SECRET-DOTENV')).toBe(await answer('.env', 'nothing like it'));
      // Once read_file has run on it (which asks the user), the edit is prepared as usual and asks for approval.
      await env.run(readFileTool, { path: outside });
      expect(await answer(outside, 'TOP-SECRET-OUTSIDE')).toBe('asked for approval');
      expect(await answer('.env', 'zzzz')).toMatch(/read it first with read_file/);
    } finally {
      await rm(outside, { force: true });
    }
  });

  it('refuses ambiguous matches unless replace_all is set', async () => {
    await writeFile(file(), 'x();\nx();\n');
    const r = await env.run(editFileTool, { path: 'e.ts', old_string: 'x();', new_string: 'y();' });
    expect(r.content).toMatch(/occurs 2 times .*lines 1, 2/);
    const all = await env.run(editFileTool, { path: 'e.ts', old_string: 'x();', new_string: 'y();', replace_all: true });
    expect(all.content).toMatch(/2 occurrences/);
    expect(await readFile(file(), 'utf8')).toBe('y();\ny();\n');
  });

  it('matches LF old_string against a CRLF file and keeps CRLF', async () => {
    await writeFile(file(), 'a\r\nb\r\nc\r\n');
    const r = await env.run(editFileTool, { path: 'e.ts', old_string: 'a\nb', new_string: 'a\nB' });
    expect(r.isError).toBeFalsy();
    expect(await readFile(file(), 'utf8')).toBe('a\r\nB\r\nc\r\n');
  });

  it('refuses to apply if the file changed after the edit was prepared', async () => {
    await writeFile(file(), 'v1\n');
    const prepared = await editFileTool.prepare({ path: 'e.ts', old_string: 'v1', new_string: 'v2' }, env.ctx);
    await writeFile(file(), 'v1 changed by someone\n');
    const r = await (prepared as { execute(): Promise<{ content: string; isError?: boolean }> }).execute();
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/changed on disk/);
  });

  it('rejects empty or no-op edits and missing files', async () => {
    await writeFile(file(), 'x\n');
    expect((await env.run(editFileTool, { path: 'e.ts', old_string: '', new_string: 'y' })).content).toMatch(/write_file/);
    expect((await env.run(editFileTool, { path: 'e.ts', old_string: 'x', new_string: 'x' })).content).toMatch(/identical/);
    expect((await env.run(editFileTool, { path: 'missing.ts', old_string: 'x', new_string: 'y' })).content).toMatch(/not found/);
  });
});

describe.runIf(testRipgrep())('glob and grep', () => {
  beforeEach(async () => {
    env.ctx.ripgrep = testRipgrep();
    await mkdir(path.join(env.workspace, 'src', 'deep dir'), { recursive: true });
    await mkdir(path.join(env.workspace, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(path.join(env.workspace, '.gitignore'), 'node_modules\n');
    await writeFile(path.join(env.workspace, 'src', 'a.ts'), 'export const needle = 1;\n');
    await writeFile(path.join(env.workspace, 'src', 'deep dir', 'b.ts'), 'const x = "Needle";\nconst needle = 2;\n');
    await writeFile(path.join(env.workspace, 'src', 'c.md'), 'needle in docs\n');
    await writeFile(path.join(env.workspace, 'node_modules', 'pkg', 'index.ts'), 'needle\n');
  });

  it('finds files by pattern and skips ignored folders', async () => {
    const r = await env.run(globTool, { pattern: '**/*.ts' });
    expect(r.content.split('\n')).toEqual(['src/a.ts', 'src/deep dir/b.ts']);
  });

  it('searches contents with line numbers, globs and case options', async () => {
    const content = await env.run(grepTool, { pattern: 'needle', glob: '*.ts' });
    const lines = content.content.split('\n').sort();
    expect(lines).toEqual(['src/a.ts:1:export const needle = 1;', 'src/deep dir/b.ts:2:const needle = 2;']);
    const files = await env.run(grepTool, { pattern: 'needle', output: 'files', ignore_case: true });
    expect(files.content.split('\n').sort()).toEqual(['src/a.ts', 'src/c.md', 'src/deep dir/b.ts']);
    expect((await env.run(grepTool, { pattern: 'zzz-nothing' })).content).toBe('No matches.');
  });

  it('returns matched text exactly, backslashes included', async () => {
    await writeFile(path.join(env.workspace, 'src', 're.ts'), 'const digits = /\\d+/;\nconst dir = "C:\\\\x";\n');
    const r = await env.run(grepTool, { pattern: 'digits|dir =', path: 'src' });
    expect(r.content.split('\n').sort()).toEqual(['re.ts:1:const digits = /\\d+/;', 're.ts:2:const dir = "C:\\\\x";']);
  });

  it('keeps directory-wide searches out of secrets files, even when the glob names them', async () => {
    await writeFile(path.join(env.workspace, '.gitignore'), 'node_modules\n.env\n');
    await writeFile(path.join(env.workspace, '.env'), 'API_KEY=SECRET\n');
    await writeFile(path.join(env.workspace, 'src', 'server.key'), 'SECRET\n');
    for (const args of [{ pattern: 'SECRET' }, { pattern: 'SECRET', glob: '.env' }, { pattern: 'SECRET', glob: '*.key' }]) {
      expect((await env.run(grepTool, args)).content, JSON.stringify(args)).toBe('No matches.');
    }
  });

  it('matches secrets files whatever their capitalization, as the approval check does', async () => {
    // Found in review: ripgrep's globs are case-sensitive, so these were searched (and quoted) without asking.
    await writeFile(path.join(env.workspace, '.ENV'), 'HUNTER2\n');
    await writeFile(path.join(env.workspace, 'Secrets.json'), 'HUNTER2\n');
    await writeFile(path.join(env.workspace, 'src', 'server.PEM'), 'HUNTER2\n');
    await writeFile(path.join(env.workspace, 'src', 'notes.txt'), 'HUNTER2\n');
    const r = await env.run(grepTool, { pattern: 'HUNTER2', output: 'files' });
    expect(r.content).toMatch(/notes\.txt/);
    expect(r.content).not.toMatch(/\.ENV|Secrets\.json|server\.PEM/);
  });
});

it('glob and grep fail clearly without ripgrep', async () => {
  env.ctx.ripgrep = undefined;
  expect((await env.run(globTool, { pattern: '*' })).content).toMatch(/ripgrep was not found/);
  expect((await env.run(grepTool, { pattern: 'x' })).content).toMatch(/ripgrep was not found/);
});

describe('interactive tools', () => {
  it('view_image attaches the image for vision models and refuses otherwise', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    await writeFile(path.join(env.workspace, 'shot.png'), png);
    const r = await env.run(viewImageTool, { path: 'shot.png' });
    expect(r.images?.[0]?.mime).toBe('image/png');
    expect(env.updates.at(-1)?.image).toMatch(/^data:image\/png;base64,/);
    env.ctx.modelVision = false;
    expect((await env.run(viewImageTool, { path: 'shot.png' })).isError).toBe(true);
  });

  it('todo_write publishes the list', async () => {
    const r = await env.run(todoWriteTool, { todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }] });
    expect(r.content).toMatch(/1\/2/);
    expect(env.todos.at(-1)).toHaveLength(2);
  });

  it('todo_write updates statuses by item number without resending the list', async () => {
    await env.run(todoWriteTool, { todos: [{ content: 'Scaffold', status: 'in_progress' }, { content: 'Build', status: 'pending' }, { content: 'Test', status: 'pending' }] });
    const before = env.todos.at(-1)!;
    const r = await env.run(todoWriteTool, { update: [{ item: 1, status: 'completed' }, { item: 2, status: 'in_progress' }] });
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe('Task list (1/3 done):\n1. [x] Scaffold\n2. [~] Build\n3. [ ] Test');
    expect(env.todos.at(-1)!.map((t) => t.status)).toEqual(['completed', 'in_progress', 'pending']);
    expect(before.map((t) => t.status)).toEqual(['in_progress', 'pending', 'pending']);
    expect(env.updates.at(-1)?.title).toBe('Task list — 1/3 done');
  });

  it('todo_write shows the update a status-only resend could have been, and only then', async () => {
    const e = await createToolEnv();
    try {
      const list = (s1: TodoItem['status'], s2: TodoItem['status'], s3: TodoItem['status']) => ({
        todos: [{ content: 'Scaffold', status: s1 }, { content: 'Build', status: s2 }, { content: 'Test', status: s3 }],
      });
      // The first list: nothing to compare with.
      expect((await e.run(todoWriteTool, list('in_progress', 'pending', 'pending'))).content).not.toMatch(/Next time/);
      // Same items, statuses changed: the hint lists exactly the changed items.
      const resent = await e.run(todoWriteTool, list('completed', 'in_progress', 'pending'));
      expect(resent.isError).toBeFalsy();
      expect(resent.content).toBe(
        'Task list (1/3 done):\n1. [x] Scaffold\n2. [~] Build\n3. [ ] Test\n' +
          'Only statuses changed. Next time send just the changes: {"update": [{"item":1,"status":"completed"},{"item":2,"status":"in_progress"}]}',
      );
      expect(e.todos.at(-1)!.map((t) => t.status)).toEqual(['completed', 'in_progress', 'pending']);
      // An identical resend changes nothing, so there is no update to suggest.
      expect((await e.run(todoWriteTool, list('completed', 'in_progress', 'pending'))).content).not.toMatch(/Next time/);
      // The update form itself gets no hint.
      expect((await e.run(todoWriteTool, { update: [{ item: 2, status: 'completed' }] })).content).not.toMatch(/Next time/);
      // Changing the steps is what `todos` is for: reworded, added or removed items get no hint.
      const reworded: { todos: TodoItem[] } = { todos: [{ content: 'Scaffold', status: 'completed' }, { content: 'Build the CLI', status: 'completed' }, { content: 'Test', status: 'in_progress' }] };
      expect((await e.run(todoWriteTool, reworded)).content).not.toMatch(/Next time/);
      expect((await e.run(todoWriteTool, { todos: [...reworded.todos, { content: 'Report', status: 'pending' }] })).content).not.toMatch(/Next time/);
      expect((await e.run(todoWriteTool, { todos: reworded.todos.slice(0, 2) })).content).not.toMatch(/Next time/);
    } finally {
      await e.cleanup();
    }
  });

  it('todo_write refuses an update without a list, out-of-range items, and ambiguous arguments', async () => {
    const e = await createToolEnv();
    try {
      expect((await e.run(todoWriteTool, { update: [{ item: 1, status: 'completed' }] })).content).toMatch(/no task list yet/);
      await e.run(todoWriteTool, { todos: [{ content: 'Only', status: 'pending' }] });
      expect((await e.run(todoWriteTool, { update: [{ item: 2, status: 'completed' }] })).content).toMatch(/1 item\(s\); there is no item 2/);
      expect((await e.run(todoWriteTool, { update: [{ item: 0, status: 'completed' }] })).isError).toBe(true);
      expect((await e.run(todoWriteTool, {})).content).toMatch(/either `todos`/);
      expect((await e.run(todoWriteTool, { todos: [], update: [] })).content).toMatch(/not both/);
      expect(e.todos).toHaveLength(1);
    } finally {
      await e.cleanup();
    }
  });

  it('ask_user returns the answers', async () => {
    const e = await createToolEnv({ answers: () => [['Supabase'], ['GitHub', 'Slack']] });
    try {
      const r = await e.run(askUserTool, {
        questions: [{ question: 'Backend?', options: ['Supabase', 'Firebase'] }, { question: 'Integrations?', options: ['GitHub', 'Slack'], multiSelect: true }],
      });
      expect(r.content).toBe('Q: Backend?\nA: Supabase\n\nQ: Integrations?\nA: GitHub, Slack');
    } finally {
      await e.cleanup();
    }
  });
});
