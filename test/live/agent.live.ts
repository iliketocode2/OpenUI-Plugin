import { cp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { setLogger } from '../../src/log';
import { createHarness, tools } from '../helpers/agent';
import { type Check, checkCode, checkMultistep, checkRefactor, checkScaffold, testsPass } from './checks';

const BASE = (process.env.OWUI_BASE_URL ?? 'http://localhost:8090').replace(/\/+$/, '');
const MODEL = process.env.OWUI_MODEL ?? 'qwen3.6:27b';
const KEY = process.env.OWUI_API_KEY;
const CONTEXT = Number(process.env.OWUI_CONTEXT ?? 16384);
const THINKING = process.env.OWUI_THINKING === '1';
const TASKS = ['code', 'scaffold', 'multistep', 'todo', 'bugfix', 'refactor', 'hi', 'web'] as const;
const TASK: (typeof TASKS)[number] = TASKS.find((t) => t === process.env.OWUI_TASK) ?? 'code';
/** OWUI_WARM=1 warms the model up first, as the extension does when it connects, and times it separately. */
const WARM = process.env.OWUI_WARM === '1';
/** The extension's default step limit (owuiAgent.agent.maxIterations), not the test harness's lower one. */
const MAX_ITERATIONS = Number(process.env.OWUI_MAX_ITERATIONS ?? 50);
const PROMPTS = {
  hi: 'hi',
  // A correctness check of the task list, not a speed benchmark: small models rarely start a list on their own.
  todo:
    'Keep a task list with todo_write while you work. Create three files: a.txt containing "a", b.txt containing "b" and c.txt containing "c". ' +
    'Then run node -e "console.log(require(\'fs\').readdirSync(\'.\').filter(f => f.endsWith(\'.txt\')).sort().join(\',\'))" to check them, and report.',
  multistep:
    'In a new folder notes-cli, build a small Node.js project without installing any packages: ' +
    'package.json with "type": "module" and a test script "node --test"; src/notes.js exporting addNote(list, text), removeNote(list, index) and formatNotes(list), all without mutating their input; ' +
    'src/cli.js that reads notes from notes.json, applies "add <text>", "remove <n>" or "list" from process.argv, and writes the file back; ' +
    'and test/notes.test.js covering all three functions, including removing an index that does not exist. ' +
    'Run npm test inside notes-cli, fix any failures, and finish with a short report.',
  code: 'Create a file hello.js that prints exactly "Hello, sovereign world", run it with node to verify the output, then give a two-line report of what you built and tested.',
  scaffold:
    'In a new folder clock, create a small static page that shows the current time: index.html, styles.css and clock.js, updating every second. ' +
    'Then write clock/check.js, a node script that exits with code 1 unless all three files exist and index.html links styles.css and clock.js. Run it with node to verify, then report briefly.',
  web: 'Use web_search to find the official Vitest documentation page about mocking modules, then use web_fetch to read it. Answer in two sentences: how does vi.mock handle being written below the imports? Cite the URL you read.',
  bugfix:
    'The tests in this project fail. Run npm test, find and fix the bugs in src/cart.js without changing the tests, ' +
    'run npm test again until it passes, and report briefly what was wrong.',
  refactor:
    'Rename the function fmtMoney to formatCurrency everywhere in this project (its definition and every use, including the tests), ' +
    'keeping its behavior the same. Run npm test to confirm, and report briefly.',
};

const PACKAGE_JSON = '{\n  "name": "bench",\n  "type": "module",\n  "scripts": { "test": "node --test" }\n}\n';

/** Projects the bugfix and refactor tasks start from. The checks below rerun the tests themselves. */
const SEEDS: Partial<Record<(typeof TASKS)[number], Record<string, string>>> = {
  bugfix: {
    'package.json': PACKAGE_JSON,
    'src/cart.js':
      '// Prices are in dollars. Each item is { name, price, qty }.\n' +
      'export function total(items) {\n  return items.reduce((sum, item) => sum + item.price, 0);\n}\n\n' +
      '// Takes `percent` off `amount`, rounded to cents.\n' +
      'export function applyDiscount(amount, percent) {\n  return amount - percent;\n}\n',
    'test/cart.test.js':
      "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total, applyDiscount } from '../src/cart.js';\n\n" +
      "test('total multiplies price by quantity', () => assert.equal(total([{ name: 'a', price: 2.5, qty: 2 }, { name: 'b', price: 1, qty: 3 }]), 8));\n" +
      "test('total of an empty cart is 0', () => assert.equal(total([]), 0));\n" +
      "test('applyDiscount takes a percentage', () => assert.equal(applyDiscount(200, 15), 170));\n" +
      "test('applyDiscount rounds to cents', () => assert.equal(applyDiscount(9.99, 10), 8.99));\n",
  },
  refactor: {
    'package.json': PACKAGE_JSON,
    'src/format.js':
      'export function fmtDate(date) {\n  return date.toISOString().slice(0, 10);\n}\n\n' +
      'export function fmtMoney(amount) {\n  return `$${amount.toFixed(2)}`;\n}\n',
    'src/invoice.js':
      "import { fmtMoney } from './format.js';\n\n" +
      'export function invoiceLine(item) {\n  return `${item.name}: ${fmtMoney(item.price * item.qty)}`;\n}\n',
    'src/report.js':
      "import { fmtDate, fmtMoney } from './format.js';\nimport { invoiceLine } from './invoice.js';\n\n" +
      'export function report(date, items) {\n  const total = items.reduce((sum, item) => sum + item.price * item.qty, 0);\n' +
      "  return [`Report ${fmtDate(date)}`, ...items.map(invoiceLine), `Total: ${fmtMoney(total)}`].join('\\n');\n}\n",
    'test/format.test.js':
      "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { fmtMoney } from '../src/format.js';\nimport { report } from '../src/report.js';\n\n" +
      "test('fmtMoney', () => assert.equal(fmtMoney(3), '$3.00'));\n" +
      "test('report', () => assert.equal(report(new Date('2026-01-02T00:00:00Z'), [{ name: 'Tea', price: 2, qty: 3 }]), 'Report 2026-01-02\\nTea: $6.00\\nTotal: $6.00'));\n",
  },
};

async function seed(workspace: string, files: Record<string, string>): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(workspace, rel)), { recursive: true });
    await writeFile(path.join(workspace, rel), text);
  }
}

async function main(): Promise<void> {
  if (!KEY) {
    process.stdout.write('OWUI_API_KEY is not set.\n');
    process.exit(2);
  }
  const h = await createHarness({ baseUrl: BASE, apiKey: KEY, mode: 'auto', allowlist: ['node'], web: TASK === 'web', maxIterations: MAX_ITERATIONS, modelId: MODEL, stallMs: 300_000, firstResponseMs: 1_200_000, maxRetries: 1, override: { contextSize: CONTEXT, thinking: THINKING }, realEnvironment: true });
  // The extension's own timing lines, for a summary that can be compared between prompt versions.
  let modelTurns = 0;
  let outputTokens = 0;
  setLogger({
    info: (m) => {
      const turn = /, \d+ prompt \+ (\d+) output tokens, \d+ tool call/.exec(m);
      if (turn) {
        modelTurns++;
        outputTokens += Number(turn[1]);
      } else if (/~\d+ prompt tokens \(estimated\), \d+ tool call/.test(m)) {
        modelTurns++;
      }
      if (process.env.OWUI_VERBOSE) process.stdout.write(`  log: ${m}\n`);
    },
    warn: (m) => process.stdout.write(`  warn: ${m}\n`),
    error: (m) => process.stdout.write(`  error: ${m}\n`),
  });
  let started = Date.now();
  let last = 0;
  const timer = setInterval(() => {
    const items = h.session.transcript;
    for (const item of items.slice(last)) {
      if (item.kind === 'tool' && item.status !== 'pending' && item.status !== 'running') {
        process.stdout.write(`  [${Math.round((Date.now() - started) / 1000)}s] ${item.status.padEnd(9)} ${item.title}\n`);
        last = items.indexOf(item) + 1;
      } else if (item.kind !== 'tool' && !(item.kind === 'assistant' && item.streaming)) {
        last = items.indexOf(item) + 1;
      } else break;
    }
  }, 500);
  // A line a minute while this process is alive, so scripts/bench-matrix.mjs can tell a long model turn (which writes
  // nothing until it ends) from a run that has frozen. A hung server is caught by the session's own stall timeouts.
  const heartbeat = setInterval(() => process.stdout.write(`  [${Math.round((Date.now() - started) / 1000)}s] alive\n`), 60_000);
  try {
    process.stdout.write(`Live agent run (${TASK}) → ${BASE} model=${MODEL} context=${CONTEXT} thinking=${THINKING}\n`);
    if (WARM) {
      await h.session.warmUp(h.ctx);
      process.stdout.write(`warm-up: ${((Date.now() - started) / 1000).toFixed(1)}s\n`);
      started = Date.now();
    }
    const seeded = SEEDS[TASK];
    if (seeded) await seed(h.workspace, seeded);
    await h.session.send(PROMPTS[TASK], h.ctx);
    clearInterval(timer);
    const cards = tools(h.session);
    for (const c of cards.slice(last)) process.stdout.write(`  ${c.status.padEnd(9)} ${c.title}\n`);
    const content = await readFile(path.join(h.workspace, 'hello.js'), 'utf8').catch(() => '(missing)');
    const final = h.session.transcript.filter((t) => t.kind === 'assistant').at(-1);
    const errors = h.session.transcript.filter((t) => t.kind === 'error' || t.kind === 'warning').map((t) => (t as { text: string }).text);
    const finalText = final && 'text' in final ? final.text : '';
    // Every tool call the model made, in order, with the turn it was in and the result it got back.
    const wire = h.session.wireMessages();
    const results = new Map(wire.filter((m) => m.role === 'tool').map((m) => [m.tool_call_id, typeof m.content === 'string' ? m.content : JSON.stringify(m.content)]));
    const calls = wire
      .filter((m) => m.role === 'assistant')
      .flatMap((m, turn) => (m.tool_calls ?? []).map((c) => ({ turn, name: c.function.name, args: c.function.arguments, result: results.get(c.id) ?? '' })));
    // Only calls the tool accepted: a refused todo_write (no list yet, item out of range) changed nothing.
    const todoCalls = calls.filter((c) => c.name === 'todo_write' && c.result.startsWith('Task list ('));
    // `"update": null` beside a full list is dropped before the tool runs, so only a real value counts as an update.
    const isUpdate = (args: string) => {
      try {
        const u = (JSON.parse(args) as { update?: unknown }).update;
        return Array.isArray(u) || typeof u === 'string';
      } catch {
        return false;
      }
    };
    const todoUpdates = todoCalls.filter((c) => isUpdate(c.args)).length;
    // The first call that did the work, by whichever tool the model chose for it.
    const firstWork = calls.find((c) => c.name === 'write_file' || c.name === 'edit_file' || c.name === 'run_command');
    const filesMade = async () => {
      for (const name of ['a', 'b', 'c']) {
        if ((await readFile(path.join(h.workspace, `${name}.txt`), 'utf8').catch(() => '')).trim() !== name) return false;
      }
      return true;
    };
    const checkTodo = async (): Check => {
      // The list was kept while working: created no later than the turn of the first file write or command, changed
      // again in a later turn, and ends complete, with the three files really made. Whether changes used `update` or
      // resent the list is a matter of speed, not correctness, so it is reported as todoUpdates rather than failing the
      // run. (Compaction could hide early calls; this task is far too short to trigger it.)
      if (!todoCalls.length) return 'no task list was kept';
      if (!firstWork) return 'no file was written and no command was run';
      if (todoCalls[0]!.turn > firstWork.turn) return 'the list was created after the work started';
      if (!todoCalls.some((c) => c.turn > firstWork.turn)) return 'the list never changed after the work started';
      if (!h.session.todos.length || !h.session.todos.every((t) => t.status === 'completed')) return 'the list does not end complete';
      return (await filesMade()) ? '' : 'a.txt, b.txt or c.txt is missing or wrong';
    };
    const checkBugfix = async (): Check => {
      // Fixed for real: the untouched tests pass when the benchmark runs them.
      if ((await readFile(path.join(h.workspace, 'test', 'cart.test.js'), 'utf8').catch(() => '')) !== SEEDS.bugfix?.['test/cart.test.js']) return 'the tests were changed';
      return testsPass(h.workspace) ? '' : 'the tests fail when the benchmark runs them';
    };
    const why: string =
      TASK === 'bugfix'
        ? await checkBugfix()
        : TASK === 'refactor'
          ? await checkRefactor(h.workspace)
          : TASK === 'scaffold'
            ? await checkScaffold(h.workspace)
            : TASK === 'multistep'
              ? await checkMultistep(h.workspace)
              : TASK === 'todo'
                ? await checkTodo()
                : TASK === 'code'
                  ? await checkCode(h.workspace)
                  : TASK === 'web'
                    ? cards.some((c) => c.tool === 'web_search' && c.status === 'done') && cards.some((c) => c.tool === 'web_fetch' && c.status === 'done') && /vitest\.dev/i.test(finalText)
                      ? ''
                      : 'no completed web_search and web_fetch, or no vitest.dev citation'
                    : cards.length === 0 && finalText.trim().length > 0
                      ? ''
                      : 'expected a plain reply without tool calls';
    // A server or connection failure says nothing about the model: the benchmark retries those runs instead of counting them.
    // Only a failed run can be the server's fault: a run that recovered from a blip and passed counts as a pass. Errors
    // about the model's own output (a tool call Ollama couldn't parse) stay the model's.
    const serverProblem =
      /Request to .* failed|stream failed|HTTP 5\d\d|Cannot connect|ECONNREFUSED|ECONNRESET|fetch failed|socket hang up|terminated|runner has (?:unexpectedly )?stopped|did not start responding within|sent nothing for \d+s/i;
    const infraError = why ? (errors.find((e) => serverProblem.test(e) && !/error parsing tool call/i.test(e)) ?? null) : null;
    const ran = why === '';
    if (TASK === 'web') process.stdout.write(`approvals: ${h.approvalsSeen.map((a) => `${a.tool}(${a.approval?.editable?.value ?? ''})`).join(', ')}\n`);
    if (TASK === 'code') process.stdout.write(`\nhello.js: ${JSON.stringify(content.trim())}\n`);
    if (TASK === 'todo') {
      const forms = calls
        .filter((c) => c.name === 'todo_write')
        .map((c) => `${isUpdate(c.args) ? 'update' : 'full list'}${c.result.startsWith('Task list (') ? '' : ' (refused)'}`);
      process.stdout.write(`todo_write calls: ${forms.join(', ') || 'none'}; final statuses: ${h.session.todos.map((t) => t.status).join(', ') || 'none'}\n`);
    }
    process.stdout.write(`final: ${JSON.stringify(final && 'text' in final ? final.text.trim().slice(0, 300) : '')}\n`);
    if (errors.length) process.stdout.write(`notices:\n${errors.map((e) => `  - ${e}`).join('\n')}\n`);
    if (why) process.stdout.write(`check: ${why}\n`);
    if (infraError) process.stdout.write(`server error: ${infraError}\n`);
    process.stdout.write(`\n${ran ? 'PASS' : 'FAIL'}: ${cards.length} tool calls in ${Math.round((Date.now() - started) / 1000)}s; usage=${JSON.stringify(h.session.usage)}\n`);
    process.stdout.write(
      `metrics: ${modelTurns} model turns, ${outputTokens} output tokens, ${cards.length} tool calls (${cards.filter((c) => c.tool === 'todo_write').length} todo_write), ${Math.round((Date.now() - started) / 1000)}s\n`,
    );
    const batches = h.session.wireMessages().flatMap((m) => (m.role === 'assistant' && m.tool_calls?.length ? [m.tool_calls.length] : []));
    process.stdout.write(
      `metrics-json: ${JSON.stringify({
        task: TASK,
        pass: ran,
        why: why || null,
        infraError,
        seconds: Math.round((Date.now() - started) / 1000),
        modelTurns,
        outputTokens,
        toolCalls: cards.length,
        todoWrite: cards.filter((c) => c.tool === 'todo_write').length,
        todoAccepted: todoCalls.length,
        todoUpdates,
        failedTools: cards.filter((c) => c.status === 'error').length,
        maxCallsPerTurn: Math.max(0, ...batches),
      })}\n`,
    );
    // A failed run's workspace is kept where OWUI_KEEP_WORKSPACE says (scripts/bench-matrix.mjs sets it per run), so the
    // failure can be audited after the harness deletes the original.
    const keep = process.env.OWUI_KEEP_WORKSPACE;
    if (!ran && keep) {
      await rm(keep, { recursive: true, force: true });
      await cp(await realpath(h.workspace), keep, { recursive: true }).catch((e: unknown) => process.stdout.write(`  could not keep the workspace: ${String(e)}\n`));
      process.stdout.write(`kept workspace: ${keep}\n`);
    }
    process.exitCode = ran ? 0 : 1;
  } finally {
    clearInterval(timer);
    clearInterval(heartbeat);
    setLogger(undefined);
    await h.cleanup();
  }
}

void main();
