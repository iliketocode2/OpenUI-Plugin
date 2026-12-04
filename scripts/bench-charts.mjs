#!/usr/bin/env node
// Draws the benchmark charts from a results file written by scripts/bench-matrix.mjs, as light and dark SVGs in
// assets/, and prints a Markdown table of the same numbers for the README. Usage:
//   node scripts/bench-charts.mjs bench/results/<name>.jsonl
// Colors follow the model, never its position, so a chart with fewer models keeps each one's color. The light
// palette's orange and aqua sit below 3:1 on white, so every bar carries its value as text, and the table repeats it.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const file = process.argv[2];
if (!file) {
  process.stdout.write('Usage: node scripts/bench-charts.mjs <results.jsonl>\n');
  process.exit(2);
}
const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
const meta = lines.find((l) => l.kind === 'meta') ?? {};
const runs = lines.filter((l) => l.kind === 'run');

/** Validated categorical slots (scripts checked with the dataviz validator), one per model in a fixed order. */
const SLOTS = {
  light: ['#257de0', '#f47230', '#00b894', '#f2a600'],
  dark: ['#338ced', '#e76624', '#00a888', '#d28e05'],
};
const THEMES = {
  light: { page: '#ffffff', text: '#1f2a44', muted: '#5b6880', grid: '#e3e9f2', axis: '#c9d5e8' },
  dark: { page: '#0f1626', text: '#f2f5fa', muted: '#a3b0c8', grid: '#1f2a44', axis: '#34466e' },
};
const TASK_LABELS = {
  code: 'Hello world (1 file, run it)',
  scaffold: 'Static page + checker (4 files)',
  multistep: 'CLI + tests (4 files, npm test)',
  todo: 'Task list kept to the end',
  bugfix: 'Fix bugs until tests pass',
  refactor: 'Rename across 4 files',
  hi: 'Plain chat reply',
  web: 'Web search + fetch',
};

const models = meta.models ?? [...new Set(runs.map((r) => r.model))];
const tasks = (meta.tasks ?? [...new Set(runs.map((r) => r.task))]).filter((t) => runs.some((r) => r.task === t));
const present = models.filter((m) => runs.some((r) => r.model === m));
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const cell = (model, task) => {
  const rs = runs.filter((r) => r.model === model && r.task === task);
  const passed = rs.filter((r) => r.pass);
  return {
    runs: rs.length,
    passed: passed.length,
    rate: rs.length ? passed.length / rs.length : null,
    // Time to a correct result: failed runs say nothing about how long a correct answer takes.
    seconds: median(passed.map((r) => r.seconds)),
    turns: median(passed.map((r) => r.modelTurns).filter((x) => x != null)),
    failedTools: median(rs.map((r) => r.failedTools).filter((x) => x != null)),
  };
};

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const fmtTime = (s) => (s == null ? '' : s < 90 ? `${Math.round(s)} s` : `${(s / 60).toFixed(1)} min`);

/** Horizontal grouped bars: one group per task, one bar per model, with a value label at each bar's end. */
function chart({ theme, title, subtitle, value, label, max, ticks, tickLabel }) {
  const t = THEMES[theme];
  const colors = SLOTS[theme];
  const W = 900;
  const left = 250;
  const right = 70;
  const plotW = W - left - right;
  const bar = 12;
  const gap = 2;
  const groupGap = 18;
  const top = 96;
  const groupH = present.length * (bar + gap) - gap;
  const H = top + tasks.length * (groupH + groupGap) + 34;
  const x = (v) => left + (Math.min(v, max) / max) * plotW;
  const out = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Arial, Helvetica, sans-serif" role="img" aria-label="${esc(`${title}. ${subtitle}`)}">`);
  out.push(`<rect width="${W}" height="${H}" fill="${t.page}"/>`);
  out.push(`<text x="24" y="32" font-size="18" font-weight="bold" fill="${t.text}">${esc(title)}</text>`);
  out.push(`<text x="24" y="54" font-size="13" fill="${t.muted}">${esc(subtitle)}</text>`);
  // Legend: a swatch beside each model name, in the text color.
  let lx = 24;
  present.forEach((m) => {
    const i = models.indexOf(m);
    out.push(`<rect x="${lx}" y="66" width="12" height="12" rx="3" fill="${colors[i]}"/>`);
    out.push(`<text x="${lx + 18}" y="77" font-size="13" fill="${t.text}">${esc(m)}</text>`);
    lx += 18 + m.length * 7.4 + 28;
  });
  const plotBottom = H - 34;
  for (const tick of ticks) {
    out.push(`<line x1="${x(tick)}" y1="${top - 8}" x2="${x(tick)}" y2="${plotBottom}" stroke="${tick === 0 ? t.axis : t.grid}" stroke-width="1"/>`);
    out.push(`<text x="${x(tick)}" y="${plotBottom + 18}" font-size="12" fill="${t.muted}" text-anchor="middle">${esc(tickLabel(tick))}</text>`);
  }
  tasks.forEach((task, ti) => {
    const gy = top + ti * (groupH + groupGap);
    out.push(`<text x="${left - 14}" y="${gy + groupH / 2 + 4}" font-size="13" fill="${t.text}" text-anchor="end">${esc(TASK_LABELS[task] ?? task)}</text>`);
    present.forEach((m, mi) => {
      const c = cell(m, task);
      const v = value(c);
      const y = gy + mi * (bar + gap);
      const i = models.indexOf(m);
      if (v == null) {
        out.push(`<text x="${left + 6}" y="${y + bar - 2}" font-size="11" fill="${t.muted}">${esc(label(c))}</text>`);
        return;
      }
      const x1 = x(v);
      const w = Math.max(0, x1 - left);
      if (w > 0) {
        // Square at the baseline, 4px rounded at the data end.
        const r = Math.min(4, w, bar / 2);
        out.push(
          `<path d="M${left},${y} H${x1 - r} Q${x1},${y} ${x1},${y + r} V${y + bar - r} Q${x1},${y + bar} ${x1 - r},${y + bar} H${left} Z" fill="${colors[i]}"><title>${esc(`${m}, ${task}: ${label(c)}`)}</title></path>`,
        );
      }
      out.push(`<text x="${x1 + 6}" y="${y + bar - 2}" font-size="11" fill="${t.muted}">${esc(label(c))}</text>`);
    });
  });
  out.push('</svg>');
  return out.join('\n');
}

const hw = meta.hardware ? ` · ${meta.hardware.note ?? `${meta.hardware.cpu}, ${meta.hardware.ramGB} GB RAM`}` : '';
const subtitleBase = `${meta.runs ?? '?'} runs per model and task · OWUI Agent ${meta.extension ?? '?'} · Ollama ${String(meta.ollama ?? '?').replace(/^ollama version is /, '')} · context ${meta.context ?? '?'} · thinking ${meta.thinking ? 'on' : 'off'}${hw}`;
const maxSeconds = Math.max(60, ...present.flatMap((m) => tasks.map((t) => cell(m, t).seconds ?? 0)));
const step = maxSeconds <= 300 ? 60 : maxSeconds <= 900 ? 120 : maxSeconds <= 1800 ? 300 : 600;
const timeMax = Math.ceil(maxSeconds / step) * step;
const timeTicks = Array.from({ length: timeMax / step + 1 }, (_, i) => i * step);

for (const theme of ['light', 'dark']) {
  writeFileSync(
    join(root, 'assets', `bench-pass-${theme}.svg`),
    chart({
      theme,
      title: 'Tasks completed correctly',
      subtitle: `Share of runs the benchmark verified as correct. ${subtitleBase}`,
      value: (c) => (c.rate == null ? null : c.rate * 100),
      label: (c) => (c.rate == null ? 'not run' : `${c.passed}/${c.runs}`),
      max: 100,
      ticks: [0, 25, 50, 75, 100],
      tickLabel: (v) => `${v}%`,
    }),
  );
  writeFileSync(
    join(root, 'assets', `bench-time-${theme}.svg`),
    chart({
      theme,
      title: 'Time to a correct result',
      subtitle: `Median wall-clock time of the passing runs, model already loaded. ${subtitleBase}`,
      value: (c) => c.seconds,
      label: (c) => (c.seconds == null ? (c.runs ? 'no passing run' : 'not run') : fmtTime(c.seconds)),
      max: timeMax,
      ticks: timeTicks,
      tickLabel: (v) => (v === 0 ? '0' : `${v / 60} min`),
    }),
  );
}

// The same numbers as a Markdown table, for the README and for readers who can't see the charts.
const header = `| Task | ${present.map((m) => `${m} passed`).join(' | ')} | ${present.map((m) => `${m} median time`).join(' | ')} |`;
const sep = `|---|${present.map(() => '---:').join('|')}|${present.map(() => '---:').join('|')}|`;
const rows = tasks.map((task) => {
  const cs = present.map((m) => cell(m, task));
  return `| ${TASK_LABELS[task] ?? task} | ${cs.map((c) => `${c.passed}/${c.runs}`).join(' | ')} | ${cs.map((c) => fmtTime(c.seconds) || '–').join(' | ')} |`;
});
const totals = present.map((m) => {
  const rs = runs.filter((r) => r.model === m);
  return `${rs.filter((r) => r.pass).length}/${rs.length}`;
});
process.stdout.write([header, sep, ...rows, `| **All tasks** | ${totals.map((x) => `**${x}**`).join(' | ')} | ${present.map(() => '').join(' | ')} |`].join('\n') + '\n');
// How task lists were kept: status changes sent with `update`, out of all accepted todo_write calls after the first.
// Runs recorded before todoUpdates existed are left out rather than counted as zero.
for (const m of present) {
  const rs = runs.filter((r) => r.model === m && r.task === 'todo' && r.todoUpdates != null && r.todoAccepted != null);
  if (!rs.length) continue;
  const updates = rs.reduce((n, r) => n + r.todoUpdates, 0);
  const changes = rs.reduce((n, r) => n + Math.max(0, r.todoAccepted - 1), 0);
  const lists = rs.filter((r) => r.todoAccepted > 0).length;
  process.stdout.write(`\n${m} task list: created a list in ${lists} of ${rs.length} runs; ${updates} of ${changes} later todo_write calls used \`update\``);
}
process.stdout.write(`\n\nwrote assets/bench-pass-{light,dark}.svg and assets/bench-time-{light,dark}.svg\n`);
