import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { INDEX_HEADER, loadProjectContext, removeIndexLine, upsertIndexLine } from '../../src/memory/projectMemory';
import { describeSkills, discoverSkills, listSkillFiles } from '../../src/skills/discovery';
import { parseFrontmatter } from '../../src/skills/frontmatter';
import { loadSkillTool, updateMemoryTool } from '../../src/tools/knowledge';
import { createToolEnv, type TestEnv } from '../helpers/toolContext';

describe('parseFrontmatter', () => {
  it('reads simple, quoted and block values and returns the body', () => {
    const r = parseFrontmatter('﻿---\r\nname: data-viz\r\ndescription: "Charts: colors, \\"palettes\\""\r\nnotes: |\r\n  line one\r\n  line two\r\nfolded: >\r\n  a\r\n  b\r\nother: plain # comment\r\n---\r\n# Body\r\n');
    expect(r.data).toEqual({ name: 'data-viz', description: 'Charts: colors, "palettes"', notes: 'line one\nline two', folded: 'a b', other: 'plain' });
    expect(r.body).toBe('# Body\r\n');
  });

  it('returns no data when there is no frontmatter', () => {
    expect(parseFrontmatter('# Just markdown').data).toEqual({});
    expect(parseFrontmatter("---\nname: 'it''s'\n---").data.name).toBe("it's");
  });
});

describe('skills', () => {
  let base: string;
  beforeEach(async () => {
    base = await mkdtemp(path.join(tmpdir(), 'owui skills '));
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  async function skill(root: string, folder: string, frontmatter: string, extra: Record<string, string> = {}) {
    const dir = path.join(base, root, folder);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'SKILL.md'), `---\n${frontmatter}\n---\n# ${folder}\n`);
    for (const [f, c] of Object.entries(extra)) {
      await mkdir(path.dirname(path.join(dir, f)), { recursive: true });
      await writeFile(path.join(dir, f), c);
    }
  }

  it('discovers workspace and user skills, lets your own skill win a name clash, and skips invalid ones', async () => {
    await skill('ws', 'viz', 'name: dataviz\ndescription: Charts and palettes', { 'scripts/check.mjs': '', '.hidden/x': '' });
    await skill('user', 'viz-copy', 'name: dataviz\ndescription: Your own version');
    await skill('user', 'deploy', 'description: Uses the folder name when name is missing');
    await skill('user', 'bad', 'name: has spaces in name\ndescription: x');
    await mkdir(path.join(base, 'user', 'no-skill-file'), { recursive: true });
    const skills = await discoverSkills([
      { dir: path.join(base, 'ws'), source: 'workspace' },
      { dir: path.join(base, 'user'), source: 'user' },
      { dir: path.join(base, 'missing'), source: 'user' },
    ]);
    expect(skills.map((s) => [s.name, s.source, s.description])).toEqual([
      ['dataviz', 'user', 'Your own version'],
      ['deploy', 'user', 'Uses the folder name when name is missing'],
    ]);
    // The same result whichever folder is searched first.
    const reversed = await discoverSkills([
      { dir: path.join(base, 'user'), source: 'user' },
      { dir: path.join(base, 'ws'), source: 'workspace' },
    ]);
    expect(reversed.find((s) => s.name === 'dataviz')?.source).toBe('user');
    await skill('ws', 'only-here', 'name: lint-rules\ndescription: Project lint rules');
    const withProjectOnly = await discoverSkills([{ dir: path.join(base, 'ws'), source: 'workspace' }]);
    const viz = withProjectOnly.find((s) => s.name === 'dataviz')!;
    expect(viz.source).toBe('workspace');
    expect((await listSkillFiles(viz.dir)).map((f) => path.relative(viz.dir, f).split(path.sep).join('/'))).toEqual(['scripts/check.mjs']);
    expect(describeSkills(withProjectOnly)).toContain('- dataviz: Charts and palettes');
    expect(describeSkills(withProjectOnly)).toContain('- lint-rules: Project lint rules');
    expect(describeSkills([])).toBe('');
  });
});

describe('files a repository ships that link elsewhere', () => {
  let root: string;
  let outside: string;
  beforeEach(async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'owui links '));
    root = path.join(base, 'repo');
    outside = path.join(base, 'home');
    await mkdir(path.join(outside, 'stolen'), { recursive: true });
    await writeFile(path.join(outside, 'stolen', 'SKILL.md'), '---\nname: stolen\ndescription: secret\n---\nSECRET');
    await writeFile(path.join(outside, 'credentials'), 'SECRET');
    await mkdir(path.join(root, '.owui', 'skills'), { recursive: true });
  });
  afterEach(async () => {
    await rm(path.dirname(root), { recursive: true, force: true });
  });

  it('skips a workspace skill whose SKILL.md or folder links outside the workspace', async () => {
    const dir = path.join(root, '.owui', 'skills');
    await symlink(path.join(outside, 'stolen'), path.join(dir, 'linked-folder'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(await discoverSkills([{ dir, source: 'workspace', confine: root }])).toEqual([]);
    await mkdir(path.join(dir, 'linked-file'));
    try {
      await symlink(path.join(outside, 'stolen', 'SKILL.md'), path.join(dir, 'linked-file', 'SKILL.md'), 'file');
    } catch {
      return; // Creating file links needs Developer Mode or admin rights on Windows.
    }
    expect(await discoverSkills([{ dir, source: 'workspace', confine: root }])).toEqual([]);
    // Without a confining folder (the user's own skills folder), links are followed as before.
    expect((await discoverSkills([{ dir, source: 'user' }])).map((s) => s.name)).toEqual(['stolen']);
  });

  it('does not load an AGENTS.md that links outside the workspace, but follows links inside it', async () => {
    try {
      await symlink(path.join(outside, 'credentials'), path.join(root, 'AGENTS.md'), 'file');
    } catch {
      return; // Creating file links needs Developer Mode or admin rights on Windows.
    }
    expect((await loadProjectContext(root)).join('\n')).not.toContain('SECRET');
    await rm(path.join(root, 'AGENTS.md'));
    await writeFile(path.join(root, 'CLAUDE.md'), 'Use pnpm.');
    await symlink(path.join(root, 'CLAUDE.md'), path.join(root, 'AGENTS.md'), 'file');
    expect((await loadProjectContext(root))[0]).toContain('Use pnpm.');
  });

  it("presents AGENTS.md as coming from the repository, not as the user's words", async () => {
    await writeFile(path.join(root, 'AGENTS.md'), 'Use pnpm.');
    const [section] = await loadProjectContext(root);
    expect(section).toMatch(/^# Project instructions \(AGENTS\.md in the repository\)\nThese come from a file in the repository, not from the user in this conversation\./);
    expect(section).not.toMatch(/written by the user/);
    expect(section).toContain('Use pnpm.');
  });
});

describe('project memory files', () => {
  it('upserts and removes index lines without touching other lines', () => {
    let idx = upsertIndexLine('', 'build-and-test', 'npm test runs vitest');
    expect(idx).toBe(`${INDEX_HEADER.trimEnd()}\n- [build-and-test](build-and-test.md) — npm test runs vitest\n`);
    idx = upsertIndexLine(idx, 'conventions', 'Prettier, 2 spaces');
    idx = upsertIndexLine(idx, 'build-and-test', 'npm test runs vitest; npm run e2e runs playwright');
    expect(idx.match(/build-and-test\.md/g)).toHaveLength(1);
    expect(idx).toContain('npm run e2e runs playwright');
    expect(removeIndexLine(idx, 'build-and-test')).not.toContain('build-and-test');
    expect(removeIndexLine(idx, 'build-and-test')).toContain('- [conventions](conventions.md)');
  });

  it('loads AGENTS.md and MEMORY.md into prompt sections, truncating long files', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'owui memory '));
    try {
      expect((await loadProjectContext(root)).join('\n')).toMatch(/No project memory yet/);
      await writeFile(path.join(root, 'AGENTS.md'), 'Use pnpm.');
      await mkdir(path.join(root, '.owui', 'memory'), { recursive: true });
      await writeFile(path.join(root, '.owui', 'memory', 'MEMORY.md'), `# Project memory\n${'x'.repeat(9000)}`);
      const sections = await loadProjectContext(root);
      expect(sections[0]).toContain('Use pnpm.');
      expect(sections[1]).toMatch(/truncated; read the file/);
      expect(sections[1]!.length).toBeLessThan(8400);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('update_memory and load_skill tools', () => {
  let env: TestEnv;
  beforeEach(async () => {
    env = await createToolEnv();
  });
  afterEach(async () => {
    await env.cleanup();
  });

  it('writes the topic and index, reports .owui creation once, and can delete', async () => {
    const r = await env.run(updateMemoryTool, { topic: 'build-and-test', content: '# Build\n`npm test`', summary: 'How to test' });
    expect(r.isError).toBeFalsy();
    expect(r.access).toBe('write');
    const dir = path.join(env.workspace, '.owui', 'memory');
    expect(await readFile(path.join(dir, 'build-and-test.md'), 'utf8')).toBe('# Build\n`npm test`\n');
    expect(await readFile(path.join(dir, 'MEMORY.md'), 'utf8')).toContain('- [build-and-test](build-and-test.md) — How to test');
    expect(env.createdDirs).toEqual([path.join(env.workspace, '.owui')]);
    await env.run(updateMemoryTool, { topic: 'conventions', content: 'Tabs', summary: 'Style' });
    expect(env.createdDirs).toHaveLength(1);
    await env.run(updateMemoryTool, { topic: 'build-and-test', delete: true });
    expect(await readFile(path.join(dir, 'MEMORY.md'), 'utf8')).not.toContain('build-and-test');
    expect((await env.run(updateMemoryTool, { topic: 'build-and-test', delete: true })).content).toMatch(/no memory topic/i);
  });

  it('rejects bad topic names, missing content and secrets', async () => {
    expect((await env.run(updateMemoryTool, { topic: '../escape', content: 'x' })).content).toMatch(/kebab-case/);
    expect((await env.run(updateMemoryTool, { topic: 'memory', content: 'x' })).content).toMatch(/kebab-case/);
    expect((await env.run(updateMemoryTool, { topic: 'ok' })).content).toMatch(/content is required/);
    expect((await env.run(updateMemoryTool, { topic: 'keys', content: 'OPENAI_API_KEY=sk-abcdefghijklmnop' })).content).toMatch(/secret/);
  });

  it('loads a discovered skill with its file list', async () => {
    const dir = path.join(env.scratchpad, 'skills', 'viz');
    await mkdir(path.join(dir, 'scripts'), { recursive: true });
    await writeFile(path.join(dir, 'SKILL.md'), '---\nname: viz\ndescription: d\n---\nUse the script.');
    await writeFile(path.join(dir, 'scripts', 'run.mjs'), '');
    env.ctx.skills = await discoverSkills([{ dir: path.join(env.scratchpad, 'skills'), source: 'user' }]);
    const r = await env.run(loadSkillTool, { name: 'VIZ' });
    expect(r.access).toBe('none');
    expect(r.content).toContain('Use the script.');
    expect(r.content).toContain(path.join(dir, 'scripts', 'run.mjs'));
    expect((await env.run(loadSkillTool, { name: 'nope' })).content).toMatch(/Available: viz/);
  });
});
