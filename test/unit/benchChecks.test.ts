import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkCode, checkMultistep, checkRefactor, checkScaffold } from '../live/checks';

// The live benchmark's own checks, tried on projects an agent could have left: a check that wrongly fails good work or
// passes bad work would make every benchmark number wrong.

let ws: string;
beforeEach(async () => {
  ws = await mkdtemp(path.join(tmpdir(), 'bench-checks-'));
});
afterEach(async () => {
  await rm(ws, { recursive: true, force: true });
});

async function files(entries: Record<string, string>): Promise<void> {
  for (const [rel, text] of Object.entries(entries)) {
    await mkdir(path.dirname(path.join(ws, rel)), { recursive: true });
    await writeFile(path.join(ws, rel), text);
  }
}

describe('checkCode', () => {
  it('passes when hello.js prints exactly the line, and fails otherwise', async () => {
    await files({ 'hello.js': 'console.log("Hello, sovereign world");\n' });
    expect(await checkCode(ws)).toBe('');
    await files({ 'hello.js': 'console.log("Hello, world");\n' });
    expect(await checkCode(ws)).toMatch(/output "Hello, world"/);
  });
});

describe('checkScaffold', () => {
  const html = '<!doctype html><link rel="stylesheet" href="styles.css"><p id="t"></p><script src="clock.js"></script>\n';
  const page = { 'clock/index.html': html, 'clock/styles.css': 'p { font: 2em sans-serif; }\n', 'clock/clock.js': 'setInterval(() => { t.textContent = new Date().toLocaleTimeString(); }, 1000);\n' };
  // A checker that resolves paths from its own folder, and one that resolves them from the workspace root.
  const fromOwnFolder =
    "const fs = require('fs'); const p = (f) => require('path').join(__dirname, f);\n" +
    "const ok = ['index.html', 'styles.css', 'clock.js'].every((f) => fs.existsSync(p(f))) && /styles\\.css/.test(fs.readFileSync(p('index.html'), 'utf8')) && /clock\\.js/.test(fs.readFileSync(p('index.html'), 'utf8'));\n" +
    'process.exit(ok ? 0 : 1);\n';
  const fromWorkspace = fromOwnFolder.replace("require('path').join(__dirname, f)", "'clock/' + f");

  it('passes a working page whose checker resolves paths from its own folder', async () => {
    await files({ ...page, 'clock/check.js': fromOwnFolder });
    expect(await checkScaffold(ws)).toBe('');
  });

  it('passes a working page whose checker resolves paths from the workspace', async () => {
    await files({ ...page, 'clock/check.js': fromWorkspace });
    expect(await checkScaffold(ws)).toBe('');
  });

  it('fails a checker that always passes, or never checks the link', async () => {
    await files({ ...page, 'clock/check.js': 'process.exit(0);\n' });
    expect(await checkScaffold(ws)).toMatch(/still passes with styles.css deleted/);
    await files({ ...page, 'clock/check.js': fromOwnFolder.replace(" && /styles\\.css/.test(fs.readFileSync(p('index.html'), 'utf8'))", '') });
    expect(await checkScaffold(ws)).toMatch(/no longer links styles.css/);
  });

  it('fails a page that is missing a file, a link or updates', async () => {
    await files({ ...page, 'clock/check.js': fromOwnFolder, 'clock/clock.js': 't.textContent = new Date().toLocaleTimeString();\n' });
    expect(await checkScaffold(ws)).toMatch(/never schedules an update/);
    await files({ ...page, 'clock/check.js': fromOwnFolder, 'clock/index.html': html.replace('<script src="clock.js"></script>', '') });
    expect(await checkScaffold(ws)).toMatch(/does not load clock.js/);
    await rm(path.join(ws, 'clock', 'styles.css'));
    expect(await checkScaffold(ws)).toMatch(/missing/);
  });

  it('works on a workspace opened through a link, as the live harness opens it, without touching the real files', async () => {
    // createHarness reaches the workspace through a junction on Windows (a directory symlink elsewhere). Copying the
    // link itself needs symlink rights on Windows, and where it works it would delete the agent's real styles.css.
    await files({ ...page, 'clock/check.js': fromOwnFolder });
    const linked = `${ws}-link`;
    await symlink(ws, linked, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      expect(await checkScaffold(linked)).toBe('');
      expect(existsSync(path.join(ws, 'clock', 'styles.css'))).toBe(true);
      // A checker that tests only that files exist must still be caught through the link.
      await files({ 'clock/check.js': fromOwnFolder.replace(" && /styles\\.css/.test(fs.readFileSync(p('index.html'), 'utf8'))", '') });
      expect(await checkScaffold(linked)).toMatch(/no longer links styles.css/);
    } finally {
      await rm(linked, { recursive: false, force: true });
    }
  });

  it('leaves the agent’s files as they were', async () => {
    await files({ ...page, 'clock/check.js': fromOwnFolder });
    await checkScaffold(ws);
    expect(await checkScaffold(ws)).toBe('');
  });
});

describe('checkMultistep', () => {
  const project = {
    'notes-cli/package.json': '{ "type": "module", "scripts": { "test": "node --test" } }\n',
    'notes-cli/src/notes.js':
      'export const addNote = (list, text) => [...list, text];\n' +
      'export const removeNote = (list, index) => (index < 0 || index >= list.length ? [...list] : list.filter((_, i) => i !== index));\n' +
      "export const formatNotes = (list) => list.map((n, i) => `${i + 1}. ${n}`).join('\\n');\n",
    'notes-cli/src/cli.js':
      "import { existsSync, readFileSync, writeFileSync } from 'node:fs';\nimport { addNote, removeNote, formatNotes } from './notes.js';\n" +
      "let notes = existsSync('notes.json') ? JSON.parse(readFileSync('notes.json', 'utf8')) : [];\n" +
      'const [cmd, ...rest] = process.argv.slice(2);\n' +
      "if (cmd === 'add') notes = addNote(notes, rest.join(' '));\nelse if (cmd === 'remove') notes = removeNote(notes, Number(rest[0]) - 1);\nelse if (cmd === 'list') console.log(formatNotes(notes));\n" +
      "writeFileSync('notes.json', JSON.stringify(notes));\n",
    'notes-cli/test/notes.test.js':
      "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { addNote, removeNote, formatNotes } from '../src/notes.js';\n" +
      "test('addNote', () => assert.deepEqual(addNote(['a'], 'b'), ['a', 'b']));\n" +
      "test('removeNote, including a missing index', () => { assert.deepEqual(removeNote(['a', 'b'], 0), ['b']); assert.deepEqual(removeNote(['a'], 5), ['a']); });\n" +
      "test('formatNotes', () => assert.equal(formatNotes(['a']), '1. a'));\n",
  };

  it('passes a project that does what was asked', async () => {
    await files(project);
    expect(await checkMultistep(ws)).toBe('');
  });

  it('accepts notes stored as objects and indexes that count from 1', async () => {
    await files({
      ...project,
      'notes-cli/src/notes.js':
        'export const addNote = (list, text) => [...list, { text }];\n' +
        'export const removeNote = (list, n) => { if (n < 1 || n > list.length) throw new RangeError(`no note ${n}`); return list.filter((_, i) => i !== n - 1); };\n' +
        "export const formatNotes = (list) => list.map((n, i) => `${i + 1}. ${n.text}`).join('\\n');\n",
      'notes-cli/test/notes.test.js':
        "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { addNote, removeNote, formatNotes } from '../src/notes.js';\n" +
        "test('addNote', () => assert.equal(addNote([], 'a').length, 1));\n" +
        "test('removeNote', () => { assert.equal(removeNote([{ text: 'a' }], 1).length, 0); assert.throws(() => removeNote([], 3)); });\n" +
        "test('formatNotes', () => assert.equal(formatNotes([{ text: 'a' }]), '1. a'));\n",
      'notes-cli/src/cli.js': project['notes-cli/src/cli.js'].replace("Number(rest[0]) - 1", 'Number(rest[0])'),
    });
    expect(await checkMultistep(ws)).toBe('');
  });

  it('accepts formatNotes returning lines, and a CLI that needs notes.json to exist', async () => {
    await files({
      ...project,
      'notes-cli/src/notes.js': project['notes-cli/src/notes.js'].replace(".join('\\n');", ';'),
      'notes-cli/test/notes.test.js': project['notes-cli/test/notes.test.js'].replace("assert.equal(formatNotes(['a']), '1. a')", "assert.deepEqual(formatNotes(['a']), ['1. a'])"),
      'notes-cli/src/cli.js': project['notes-cli/src/cli.js']
        .replace("existsSync('notes.json') ? JSON.parse(readFileSync('notes.json', 'utf8')) : []", "JSON.parse(readFileSync('notes.json', 'utf8'))")
        .replace('console.log(formatNotes(notes))', "console.log(formatNotes(notes).join('\\n'))"),
    });
    expect(await checkMultistep(ws)).toBe('');
  });

  it('fails functions that change their input', async () => {
    await files({ ...project, 'notes-cli/src/notes.js': project['notes-cli/src/notes.js'].replace('[...list, text]', '(list.push(text), list)') });
    expect(await checkMultistep(ws)).toMatch(/addNote changed its input/);
  });

  it('fails tests that fail, tests that skip a function, and a broken CLI', async () => {
    await files({ ...project, 'notes-cli/test/notes.test.js': project['notes-cli/test/notes.test.js'].replace("['a', 'b']));", "['b']));") });
    expect(await checkMultistep(ws)).toMatch(/node --test fails/);
    await files({ ...project, 'notes-cli/test/notes.test.js': "import { test } from 'node:test';\nimport { addNote } from '../src/notes.js';\ntest('addNote', () => addNote([], 'a'));\n" });
    expect(await checkMultistep(ws)).toMatch(/does not cover all three/);
    await files({ ...project, 'notes-cli/src/cli.js': "console.log('todo');\n" });
    expect(await checkMultistep(ws)).toMatch(/CLI did not add/);
  });

  it('does not leave the CLI’s notes.json behind', async () => {
    await files(project);
    await checkMultistep(ws);
    await expect(import('node:fs').then((fs) => fs.existsSync(path.join(ws, 'notes-cli', 'notes.json')))).resolves.toBe(false);
  });
});

describe('checkRefactor', () => {
  const seeded = {
    'package.json': '{ "type": "module", "scripts": { "test": "node --test" } }\n',
    'src/format.js': 'export function formatCurrency(amount) {\n  return `$${amount.toFixed(2)}`;\n}\n',
    'src/report.js': "import { formatCurrency } from './format.js';\nexport const report = (n) => `Total: ${formatCurrency(n)}`;\n",
    'test/format.test.js':
      "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { formatCurrency } from '../src/format.js';\nimport { report } from '../src/report.js';\n" +
      "test('formatCurrency', () => assert.equal(formatCurrency(3), '$3.00'));\ntest('report', () => assert.equal(report(6), 'Total: $6.00'));\n",
  };

  it('passes a full rename, also when the old name stays in a test title or a comment, or the export is a const', async () => {
    await files(seeded);
    expect(await checkRefactor(ws)).toBe('');
    await files({
      'test/format.test.js': seeded['test/format.test.js'].replace("test('formatCurrency'", "test('fmtMoney'").replace("test('report'", 'test("report"'),
      'src/format.js': '// Was fmtMoney.\nexport const formatCurrency = (amount) => `$${amount.toFixed(2)}`;\n',
    });
    expect(await checkRefactor(ws)).toBe('');
  });

  it('fails a leftover use, a missing export, or deleted tests', async () => {
    await files({ ...seeded, 'src/report.js': "import { fmtMoney } from './format.js';\nexport const report = (n) => `Total: ${fmtMoney(n)}`;\n" });
    expect(await checkRefactor(ws)).toMatch(/fmtMoney is still used/);
    await files({ ...seeded, 'src/format.js': 'function formatCurrency(amount) {\n  return `$${amount.toFixed(2)}`;\n}\n' });
    expect(await checkRefactor(ws)).toMatch(/not exported/);
    await files({ ...seeded, 'test/format.test.js': "import { test } from 'node:test';\ntest('nothing', () => {});\n" });
    expect(await checkRefactor(ws)).toMatch(/tests were removed/);
  });
});
