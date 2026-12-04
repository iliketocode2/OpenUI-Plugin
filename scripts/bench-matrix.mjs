#!/usr/bin/env node
// Runs the live agent tasks for several models, several times each, against a real Open WebUI, and appends one JSON
// line per run to a results file. Rounds go model by model, so each model loads once per round, and every task of a
// round runs before the next round starts, so a run stopped early still has the same number of runs for each task.
// Rerunning with the same results file skips the runs it already has. Needs OWUI_API_KEY, and the variables
// `npm run smoke:agent` reads (OWUI_BASE_URL, OWUI_CONTEXT, OWUI_THINKING). Usage:
//   OWUI_MODELS=qwen3.5:9b,qwen3.6:27b OWUI_TASKS=code,bugfix OWUI_RUNS=5 node scripts/bench-matrix.mjs bench/results/<name>.jsonl
// Draw the charts with `node scripts/bench-charts.mjs bench/results/<name>.jsonl`.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outFile = process.argv[2];
if (!outFile || !process.env.OWUI_API_KEY || !process.env.OWUI_MODELS) {
  process.stdout.write('Usage: OWUI_API_KEY=… OWUI_MODELS=a,b [OWUI_TASKS=…] [OWUI_RUNS=5] node scripts/bench-matrix.mjs <results.jsonl>\n');
  process.exit(2);
}
const models = process.env.OWUI_MODELS.split(',').map((m) => m.trim()).filter(Boolean);
const tasks = (process.env.OWUI_TASKS ?? 'code,scaffold,multistep,todo,bugfix,refactor').split(',').map((t) => t.trim()).filter(Boolean);
const runs = Math.max(1, Number(process.env.OWUI_RUNS ?? 5));
/** A run that takes longer than this is stopped and counted as a failure. */
const timeoutMs = Number(process.env.OWUI_RUN_TIMEOUT_MIN ?? 30) * 60_000;
const logDir = join(root, 'out', 'bench-logs');
mkdirSync(logDir, { recursive: true });
mkdirSync(dirname(outFile), { recursive: true });

const done = new Set();
if (existsSync(outFile)) {
  for (const line of readFileSync(outFile, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const r = JSON.parse(line);
    if (r.kind === 'run') done.add(`${r.model}|${r.task}|${r.run}`);
  }
} else {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const git = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
  const ollama = spawnSync('ollama', ['--version'], { encoding: 'utf8' }).stdout?.trim().split('\n').at(-1) ?? '';
  const version = await fetch(`${(process.env.OWUI_BASE_URL ?? 'http://localhost:8090').replace(/\/+$/, '')}/api/version`)
    .then((r) => r.json())
    .then((j) => j.version)
    .catch(() => 'unknown');
  writeFileSync(
    outFile,
    `${JSON.stringify({
      kind: 'meta',
      started: new Date().toISOString(),
      extension: pkg.version,
      commit: git,
      openWebUI: version,
      ollama,
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      context: Number(process.env.OWUI_CONTEXT ?? 16384),
      thinking: process.env.OWUI_THINKING === '1',
      models,
      tasks,
      runs,
    })}\n`,
  );
}

for (let run = 1; run <= runs; run++) {
  for (const model of models) {
    for (const task of tasks) {
      const key = `${model}|${task}|${run}`;
      if (done.has(key)) continue;
      const started = Date.now();
      const r = spawnSync(process.execPath, [join(root, 'scripts', 'live-agent.mjs')], {
        cwd: root,
        env: { ...process.env, OWUI_MODEL: model, OWUI_TASK: task, OWUI_WARM: '1' },
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 64 * 1024 * 1024,
      });
      const stdout = r.stdout ?? '';
      const safe = `${model}-${task}-${run}`.replace(/[^\w.-]+/g, '_');
      writeFileSync(join(logDir, `${safe}.log`), `${stdout}\n${r.stderr ?? ''}`);
      const line = stdout.split('\n').find((l) => l.startsWith('metrics-json: '));
      const warm = /warm-up: ([\d.]+)s/.exec(stdout);
      const timedOut = r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGTERM';
      const metrics = line
        ? JSON.parse(line.slice('metrics-json: '.length))
        : { task, pass: false, seconds: Math.round((Date.now() - started) / 1000), modelTurns: null, outputTokens: null, toolCalls: null, todoWrite: null, todoAccepted: null, todoUpdates: null, todoHints: null, todoHintsFollowed: null, failedTools: null, maxCallsPerTurn: null };
      const record = { kind: 'run', model, run, ...metrics, task, warmSeconds: warm ? Number(warm[1]) : null, exit: r.status, timedOut, finished: new Date().toISOString() };
      appendFileSync(outFile, `${JSON.stringify(record)}\n`);
      process.stdout.write(`[${record.finished}] ${model} ${task} run ${run}: ${record.pass ? 'PASS' : timedOut ? 'TIMEOUT' : 'FAIL'} ${record.seconds}s\n`);
    }
  }
}
process.stdout.write(`done: ${outFile}\n`);
