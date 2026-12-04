#!/usr/bin/env node
// Runs the live agent tasks for several models, several times each, against a real Open WebUI, and appends one JSON
// line per run to a results file. Rounds go model by model, so each model loads once per round, and every task of a
// round runs before the next round starts, so a run stopped early still has the same number of runs for each task.
// Rerunning with the same results file skips the runs it already has. Needs OWUI_API_KEY, and the variables
// `npm run smoke:agent` reads (OWUI_BASE_URL, OWUI_CONTEXT, OWUI_THINKING). Usage:
//   OWUI_MODELS=qwen3.5:9b,qwen3.6:27b OWUI_TASKS=code,bugfix OWUI_RUNS=5 node scripts/bench-matrix.mjs bench/results/<name>.jsonl
// Draw the charts with `node scripts/bench-charts.mjs bench/results/<name>.jsonl`.
//
// So that the numbers mean what they say:
// - It refuses to start with uncommitted changes (OWUI_ALLOW_DIRTY=1 overrides), so the commit it records is the code
//   that ran, and refuses to resume a results file started at another commit or with other settings. The bundle is
//   built once, at the start.
// - Each run is stopped, with every process it started, after OWUI_RUN_TIMEOUT_MIN (default 30) minutes, which counts
//   as a failure, or after OWUI_STALL_MIN (default 15) minutes without any output, which means the run's process froze
//   (it writes a line a minute while alive; a hung server is caught by the session's own timeouts and reported).
// - A run that ends in a server or connection error, or stalls, or crashes before reporting, says nothing about the
//   model: it is logged as an `infra` line, the server is waited for, and the run is retried (OWUI_INFRA_RETRIES,
//   default 3). If it still fails, the benchmark stops, and rerunning it later carries on from there.
// - The results record the machine (OWUI_HARDWARE adds a note such as the GPU), the model digests, and for every run
//   the free memory before it and how much of the model sat in GPU memory, so slow runs can be explained.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cpus, freemem, totalmem } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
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
const timeoutMs = Number(process.env.OWUI_RUN_TIMEOUT_MIN ?? 30) * 60_000;
const stallMs = Number(process.env.OWUI_STALL_MIN ?? 15) * 60_000;
const infraRetries = Number(process.env.OWUI_INFRA_RETRIES ?? 3);
const baseUrl = (process.env.OWUI_BASE_URL ?? 'http://localhost:8090').replace(/\/+$/, '');
/** Ollama itself, for model digests and how much of a model is in GPU memory. Optional: failures are recorded as null. */
const ollamaUrl = (process.env.OLLAMA_URL ?? 'http://localhost:11434').replace(/\/+$/, '');
const logDir = join(root, 'out', 'bench-logs');
const liveJs = join(root, 'out', 'live', 'agent.live.js');
mkdirSync(logDir, { recursive: true });
mkdirSync(dirname(outFile), { recursive: true });

const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' }).stdout?.trim() ?? '';
// Uncommitted changes, apart from the results file this run writes.
const ownFile = relative(root, resolve(outFile)).replace(/\\/g, '/');
// Read untrimmed: each line starts with a two-letter status that can begin with a space (" M file").
const dirty = (spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root, encoding: 'utf8' }).stdout ?? '')
  .split('\n')
  .map((l) => l.slice(3).replace(/^.* -> /, '').trim())
  .filter((f) => f && f !== ownFile);
if (dirty.length && process.env.OWUI_ALLOW_DIRTY !== '1') {
  process.stdout.write(`Uncommitted changes, so the recorded commit would not be the code that ran:\n  ${dirty.join('\n  ')}\nCommit them, or set OWUI_ALLOW_DIRTY=1.\n`);
  process.exit(2);
}

const getJson = (url, init) =>
  fetch(url, { signal: AbortSignal.timeout(10_000), ...init })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);

/** How much of `model` is loaded into GPU memory, from 0 to 1, or null when Ollama can't be asked. */
async function gpuShare(model) {
  const ps = await getJson(`${ollamaUrl}/api/ps`);
  const m = ps?.models?.find((x) => x.name === model || x.model === model);
  return m && m.size ? Math.round((m.size_vram / m.size) * 100) / 100 : null;
}

const build = spawnSync(process.execPath, [join(root, 'scripts', 'live-agent.mjs')], { cwd: root, env: { ...process.env, OWUI_BUILD_ONLY: '1' }, encoding: 'utf8' });
if (build.status !== 0) {
  process.stdout.write(`Build failed:\n${build.stdout}${build.stderr}\n`);
  process.exit(1);
}

const done = new Set();
/** Server-problem attempts already logged per run, so a resumed benchmark gives its retry logs new names. */
const priorAttempts = new Map();
if (existsSync(outFile)) {
  const lines = readFileSync(outFile, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const meta = lines.find((l) => l.kind === 'meta');
  const head = git('rev-parse', '--short', 'HEAD');
  if (meta && meta.commit !== head && process.env.OWUI_ALLOW_DIRTY !== '1') {
    process.stdout.write(`${outFile} was started at commit ${meta.commit}, but HEAD is ${head}. Use a new results file, or set OWUI_ALLOW_DIRTY=1.\n`);
    process.exit(2);
  }
  // One results file, one set of settings: a resumed run with another context size or model list would mix them.
  const now = { context: Number(process.env.OWUI_CONTEXT ?? 16384), thinking: process.env.OWUI_THINKING === '1', models: models.join(','), tasks: tasks.join(',') };
  const then = { context: meta?.context, thinking: meta?.thinking, models: meta?.models?.join(','), tasks: meta?.tasks?.join(',') };
  const differ = Object.keys(now).filter((k) => now[k] !== then[k]);
  if (meta && differ.length) {
    process.stdout.write(`${outFile} was started with different settings (${differ.map((k) => `${k}: ${then[k]} then, ${now[k]} now`).join('; ')}). Use a new results file.\n`);
    process.exit(2);
  }
  for (const r of lines) {
    if (r.kind === 'run') done.add(`${r.model}|${r.task}|${r.run}`);
    else if (r.kind === 'infra') priorAttempts.set(`${r.model}|${r.task}|${r.run}`, (priorAttempts.get(`${r.model}|${r.task}|${r.run}`) ?? 0) + 1);
  }
} else {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const tags = await getJson(`${ollamaUrl}/api/tags`);
  writeFileSync(
    outFile,
    `${JSON.stringify({
      kind: 'meta',
      started: new Date().toISOString(),
      extension: pkg.version,
      commit: git('rev-parse', '--short', 'HEAD'),
      dirty,
      openWebUI: (await getJson(`${baseUrl}/api/version`))?.version ?? 'unknown',
      ollama: (await getJson(`${ollamaUrl}/api/version`))?.version ?? 'unknown',
      modelDigests: Object.fromEntries(models.map((m) => [m, tags?.models?.find((x) => x.name === m || x.model === m)?.digest?.slice(0, 12) ?? null])),
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      hardware: { cpu: cpus()[0]?.model?.trim() ?? 'unknown', cores: cpus().length, ramGB: Math.round(totalmem() / 2 ** 30), note: process.env.OWUI_HARDWARE ?? null },
      context: Number(process.env.OWUI_CONTEXT ?? 16384),
      thinking: process.env.OWUI_THINKING === '1',
      timeoutMin: timeoutMs / 60_000,
      stallMin: stallMs / 60_000,
      models,
      tasks,
      runs,
    })}\n`,
  );
}

/** Stops a run and every process it started (the agent's shells and servers too). */
function killTree(pid) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
  else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

/**
 * Runs one task with its output going straight to a log file, not a pipe: a pipe held open by a process the run left
 * behind would keep the benchmark waiting long after the run was stopped.
 */
function runOnce(env, logPath) {
  return new Promise((finish) => {
    const fd = openSync(logPath, 'w');
    const started = Date.now();
    const child = spawn(process.execPath, [liveJs], { cwd: root, env, stdio: ['ignore', fd, fd], detached: process.platform !== 'win32', windowsHide: true });
    closeSync(fd);
    let stopped = null;
    let size = 0;
    let lastOutput = Date.now();
    const watch = setInterval(() => {
      const now = statSync(logPath).size;
      if (now !== size) {
        size = now;
        lastOutput = Date.now();
      }
      if (Date.now() - started > timeoutMs) stopped = 'timeout';
      else if (Date.now() - lastOutput > stallMs) stopped = 'stalled';
      if (stopped) {
        clearInterval(watch);
        killTree(child.pid);
      }
    }, 5_000);
    child.on('exit', (code) => {
      clearInterval(watch);
      finish({ code, stopped, seconds: Math.round((Date.now() - started) / 1000) });
    });
  });
}

/** Waits up to 15 minutes for Open WebUI to answer again after a server failure. */
async function waitForServer() {
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 30_000));
    if (await getJson(`${baseUrl}/api/version`)) return true;
  }
  return false;
}

for (let run = 1; run <= runs; run++) {
  for (const model of models) {
    for (const task of tasks) {
      if (done.has(`${model}|${task}|${run}`)) continue;
      for (let attempt = 1; ; attempt++) {
        const freeMemGB = Math.round((freemem() / 2 ** 30) * 10) / 10;
        const tries = (priorAttempts.get(`${model}|${task}|${run}`) ?? 0) + attempt;
        const safe = `${model}-${task}-${run}${tries > 1 ? `-retry${tries - 1}` : ''}`.replace(/[^\w.-]+/g, '_');
        const logPath = join(logDir, `${safe}.log`);
        // Failed runs leave their workspace here, named like the log, for auditing.
        const keepDir = join(root, 'out', 'bench-workspaces', safe);
        rmSync(keepDir, { recursive: true, force: true });
        const env = { ...process.env, OWUI_MODEL: model, OWUI_TASK: task, OWUI_WARM: '1', OWUI_VERBOSE: '1', OWUI_KEEP_WORKSPACE: keepDir };
        const r = await runOnce(env, logPath);
        const share = await gpuShare(model);
        const log = readFileSync(logPath, 'utf8');
        const line = log.split('\n').find((l) => l.startsWith('metrics-json: '));
        const metrics = line ? JSON.parse(line.slice('metrics-json: '.length)) : null;
        const warm = /warm-up: ([\d.]+)s/.exec(log);
        // The model's failure: it ran out of time, or it finished and the check failed. Anything else is the server's.
        const infra = r.stopped === 'stalled' ? 'no output for the stall limit' : metrics?.infraError ?? (!metrics && r.stopped !== 'timeout' ? `exited ${r.code} before reporting` : null);
        const finished = new Date().toISOString();
        if (infra) {
          appendFileSync(outFile, `${JSON.stringify({ kind: 'infra', model, task, run, attempt, reason: infra, log: relative(root, logPath), finished })}\n`);
          process.stdout.write(`[${finished}] ${model} ${task} run ${run}: SERVER PROBLEM (${infra}), attempt ${attempt}\n`);
          if (attempt > infraRetries || !(await waitForServer())) {
            process.stdout.write(`Stopping: the server still fails. Rerun the same command later to carry on.\n`);
            process.exit(3);
          }
          continue;
        }
        const record = {
          kind: 'run',
          model,
          run,
          ...(metrics ?? { pass: false, seconds: r.seconds, modelTurns: null, outputTokens: null, toolCalls: null, todoWrite: null, todoAccepted: null, todoUpdates: null, failedTools: null, maxCallsPerTurn: null, why: 'timed out' }),
          task,
          // A run that reported its result before the limit hit finished its work; only its cleanup was cut short.
          timedOut: r.stopped === 'timeout' && !metrics,
          warmSeconds: warm ? Number(warm[1]) : null,
          freeMemGB,
          gpuShare: share,
          attempts: attempt,
          keptWorkspace: existsSync(keepDir) && !(metrics?.pass ?? false) ? relative(root, keepDir) : null,
          exit: r.code,
          finished,
        };
        appendFileSync(outFile, `${JSON.stringify(record)}\n`);
        process.stdout.write(`[${finished}] ${model} ${task} run ${run}: ${record.pass ? 'PASS' : record.timedOut ? 'TIMEOUT' : `FAIL (${record.why ?? 'see log'})`} ${record.seconds}s\n`);
        break;
      }
    }
  }
}
process.stdout.write(`done: ${outFile}\n`);
