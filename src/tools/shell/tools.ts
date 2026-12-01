import { mkdir } from 'node:fs/promises';
import * as path from 'node:path';
import { fail, ok, type Tool, type ToolContext } from '../types';
import { truncateMiddle } from './output';
import type { ShellSpec } from './shells';

const UPDATE_MS = 300;
const DISPLAY_CHARS = 6000;

/** The registry narrows this enum to the shells installed on this machine, or drops it when there is only one. */
function shellParam(): { type: 'string'; enum: string[]; description: string } {
  return { type: 'string', enum: ['gitbash', 'powershell', 'cmd', 'bash', 'zsh', 'sh'], description: 'Defaults to the configured shell.' };
}

function pickShell(ctx: ToolContext, requested: string | undefined): ShellSpec | string {
  if (requested) {
    const s = ctx.shells.get(requested);
    if (!s) return `Shell "${requested}" is not available. Available: ${ctx.shells.available().map((x) => x.id).join(', ')}.`;
    return s;
  }
  return ctx.shells.pick(ctx.settings.defaultShell);
}

interface RunArgs {
  command: string;
  description: string;
  shell?: string;
  cwd?: string;
  timeout_seconds?: number;
}

export const runCommandTool: Tool<RunArgs> = {
  name: 'run_command',
  category: 'command',
  description:
    'Run a command and wait for it to finish (builds, tests, linters, installs). No stdin: pass flags like --yes. For servers and watchers use start_process. ' +
    'It runs in the workspace root unless you set cwd, and relative paths in the command (and in scripts that use the current directory) resolve against that folder.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string' },
      description: { type: 'string', description: 'Five to ten words, shown to the user.' },
      shell: shellParam(),
      cwd: { type: 'string', description: 'Folder to run in. Defaults to the workspace root.' },
      timeout_seconds: { type: 'integer', minimum: 1, maximum: 3600 },
    },
    required: ['command', 'description'],
  },
  title: (a) => a.description || a.command,
  async prepare(args, ctx) {
    const shell = pickShell(ctx, args.shell);
    if (typeof shell === 'string') return fail(shell);
    const cwd = ctx.paths.resolve(args.cwd ?? '.');
    return {
      access: { kind: 'command', command: args.command, cwd, background: false },
      card: { title: args.description || args.command, input: args.command },
      execute: () => runCommand(args, shell, cwd.absolute, ranIn(cwd.display), ctx),
    };
  },
};

/** Named in every result, so the model can tell a wrong working folder from a broken script. */
function ranIn(display: string): string {
  return display === '.' ? 'the workspace root' : display;
}

async function runCommand(args: RunArgs, shell: ShellSpec, cwd: string, where: string, ctx: ToolContext) {
  const timeoutMs = Math.min(args.timeout_seconds ?? ctx.settings.commandTimeoutSeconds, 3600) * 1000;
  await mkdir(ctx.scratchpad, { recursive: true });
  const logPath = path.join(ctx.scratchpad, `cmd-${ctx.callId}.log`);
  const proc = ctx.processes.start(shell, args.command, cwd, args.description, { logPath, foreground: true });
  const show = () => tail(`${proc.output.all()}${proc.partial()}`);
  const live = throttle(() => ctx.update({ output: show() }), UPDATE_MS);
  const unwatch = ctx.processes.watch(proc.id, live.call);
  const outcome = await ctx.processes.wait(proc.id, timeoutMs, ctx.signal);
  if (outcome !== 'done') await ctx.processes.stop(proc.id);
  unwatch();
  live.cancel();
  ctx.processes.forget(proc.id);

  const t = truncateMiddle(proc.output.all().trimEnd(), ctx.settings.maxOutputChars);
  ctx.update({ output: tail(t.text), exitCode: proc.exitCode ?? null });
  if (outcome === 'aborted' || ctx.signal.aborted) return fail(`Command canceled by the user.\n${t.text}`);
  const timedOut = outcome === 'timeout';
  const status = `${timedOut ? `Timed out after ${timeoutMs / 1000}s and was killed.` : `Exit code ${proc.exitCode}.`} Ran in ${where}.`;
  const body = t.text ? `\n${t.text}` : '\n(no output)';
  const full = t.truncated ? `\n[Output truncated; the full output (${proc.output.length} characters) is in ${logPath}. Use read_file or grep on it.]` : '';
  const bg = proc.lingering && !timedOut
    ? `\n[The command exited, but a process it started in the background is still running; its later output is not captured. It is listed as ${proc.id}: stop it with the process tool (action "stop", id "${proc.id}") when it is no longer needed. Use start_process for servers and watchers.]`
    : '';
  const result = `${status}${body}${full}${bg}`;
  return proc.exitCode === 0 && !timedOut ? ok(result) : fail(result);
}

/** The end of the output, as shown on the tool card. */
function tail(text: string): string {
  return text.length > DISPLAY_CHARS ? `…\n${text.slice(-DISPLAY_CHARS)}` : text;
}

/** Runs `fn` at most once per `ms`, and once more at the end of a burst. */
function throttle(fn: () => void, ms: number): { call: () => void; cancel: () => void } {
  let last = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = () => {
    timer = undefined;
    last = Date.now();
    fn();
  };
  return {
    call: () => {
      if (Date.now() - last > ms) run();
      else timer ??= setTimeout(run, ms);
    },
    cancel: () => clearTimeout(timer),
  };
}

interface StartArgs {
  command: string;
  description: string;
  shell?: string;
  cwd?: string;
  wait_for?: string;
  wait_for_port?: number;
  wait_seconds?: number;
}

export const startProcessTool: Tool<StartArgs> = {
  name: 'start_process',
  category: 'command',
  description: 'Start a background process (dev server, watcher) and return its id; manage it with the process tool. Optionally wait for an output regex or a localhost port.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string' },
      description: { type: 'string', description: 'Five to ten words, shown to the user.' },
      shell: shellParam(),
      cwd: { type: 'string', description: 'Folder to run in. Defaults to the workspace root.' },
      wait_for: { type: 'string', description: 'Output regex, e.g. "ready|listening".' },
      wait_for_port: { type: 'integer', minimum: 1, maximum: 65535 },
      wait_seconds: { type: 'integer', minimum: 1, maximum: 600, description: 'Default 60.' },
    },
    required: ['command', 'description'],
  },
  title: (a) => a.description || a.command,
  async prepare(args, ctx) {
    const shell = pickShell(ctx, args.shell);
    if (typeof shell === 'string') return fail(shell);
    let pattern: RegExp | undefined;
    if (args.wait_for) {
      const checked = waitForPattern(args.wait_for);
      if (typeof checked === 'string') return fail(checked);
      pattern = checked;
    }
    const cwd = ctx.paths.resolve(args.cwd ?? '.');
    return {
      access: { kind: 'command', command: args.command, cwd, background: true },
      card: { title: `${args.description || args.command} (background)`, input: args.command },
      async execute() {
        const proc = ctx.processes.start(shell, args.command, cwd.absolute, args.description);
        let status = 'started';
        if (pattern || args.wait_for_port) {
          const opts: { pattern?: RegExp; port?: number; timeoutMs: number; signal?: AbortSignal } = { timeoutMs: (args.wait_seconds ?? 60) * 1000, signal: ctx.signal };
          if (pattern) opts.pattern = pattern;
          if (args.wait_for_port) opts.port = args.wait_for_port;
          status = await ctx.processes.waitFor(proc.id, opts);
        } else {
          await new Promise((r) => setTimeout(r, 1500));
        }
        const out = truncateMiddle(proc.output.sinceLastRead(), ctx.settings.maxOutputChars);
        ctx.update({ output: out.text.slice(-DISPLAY_CHARS) });
        const exited = proc.exitCode !== undefined;
        const where = `Started in ${ranIn(cwd.display)}.`;
        const head = exited
          ? `Process ${proc.id} exited with code ${proc.exitCode}. ${where}`
          : `Process ${proc.id} is running (${status === 'matched' ? 'output matched wait_for' : status === 'port' ? `port ${args.wait_for_port} is accepting connections` : status === 'timeout' ? 'still waiting: wait condition not met before timeout' : 'started'}). ${where}`;
        return exited ? fail(`${head}\n${out.text}`) : ok(`${head}\nOutput so far:\n${out.text || '(none)'}`);
      },
    };
  },
};

/**
 * JavaScript has no time limit for a regular expression, and wait_for is tested in the extension host against server
 * output, so a pattern that backtracks catastrophically (such as (a+)+$) would freeze VS Code. wait_for needs
 * little more than "ready|listening on", so patterns that can backtrack that way are refused.
 */
export function waitForPattern(source: string): RegExp | string {
  if (source.length > 200) return 'wait_for is too long; use a short pattern such as "ready|listening".';
  // A quantified group that contains a quantifier ((a+)+, (a|aa)*, (\w*)+), a back-reference, or a lookaround.
  if (/\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)\s*[+*{]/.test(source) || /\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)\s*[+*{]/.test(source)) {
    return 'wait_for repeats a group that can match in many ways, which can freeze the editor. Use a simple pattern such as "ready|listening on".';
  }
  if (/\\[1-9]|\\k<|\(\?<?[=!]/.test(source)) return 'wait_for may not use back-references or lookarounds. Use a simple pattern such as "ready|listening on".';
  try {
    return new RegExp(source, 'i');
  } catch (e) {
    return `wait_for is not a valid regex: ${(e as Error).message}`;
  }
}

interface ProcessArgs {
  action: 'output' | 'stop' | 'list';
  id?: string;
  all?: boolean;
}

export const processTool: Tool<ProcessArgs> = {
  name: 'process',
  category: 'read',
  description:
    'Manage background processes: those from start_process (p1, p2, …), and run_command calls that left a process running in the background (run1, run2, …), listed until it exits. "output" returns new output (all=true for everything buffered), "stop" stops one and its children, "list" lists them.',
  parameters: {
    type: 'object',
    properties: { action: { type: 'string', enum: ['output', 'stop', 'list'] }, id: { type: 'string' }, all: { type: 'boolean' } },
    required: ['action'],
  },
  title: (a) => (a.action === 'list' ? 'List background processes' : a.action === 'stop' ? `Stop ${a.id}` : `Read output of ${a.id}`),
  async prepare(args, ctx) {
    return {
      access: { kind: 'none' },
      async execute() {
        if (args.action === 'list') {
          const list = ctx.processes.list();
          if (!list.length) return ok('No background processes.');
          return ok(
            list
              .map((p) => `${p.id}\t${p.exitCode === undefined ? 'running' : p.lingering ? `exited (${p.exitCode}), left a process running` : `exited (${p.exitCode})`}\t${Math.round((Date.now() - p.startedAt) / 1000)}s\t${p.command}`)
              .join('\n'),
          );
        }
        if (!args.id) return fail(`id is required for action "${args.action}".`);
        const p = ctx.processes.get(args.id);
        if (!p) return fail(`No process with id ${args.id}. Use action "list".`);
        if (args.action === 'stop') {
          const stopped = await ctx.processes.stop(args.id, { confirm: true });
          if (!stopped) {
            // Said plainly, not "Stopped": the entry stays listed, and the model would otherwise tell the user it is gone.
            ctx.update({ title: `Could not stop ${p.id} (${p.description || p.command})` });
            return fail(
              `Process ${p.id} is still running${p.exitCode === undefined ? '' : ': its shell exited, but a process it left in the background could not be found to stop it (on Windows, one whose own parent has exited too)'}. It stays listed. Tell the user, who can close it themselves (for example, find the process that holds its port).`,
            );
          }
          ctx.update({ title: `Stopped ${p.id} (${p.description || p.command})` });
          return ok(`Stopped process ${p.id}.`);
        }
        const text = args.all ? p.output.all() : p.output.sinceLastRead();
        const t = truncateMiddle(text, ctx.settings.maxOutputChars);
        const state = p.exitCode === undefined ? 'running' : `exited with code ${p.exitCode}`;
        ctx.update({ title: `Output of ${p.id} (${p.description || p.command})`, output: t.text.slice(-DISPLAY_CHARS) });
        return ok(`Process ${p.id} is ${state}.\n${t.text || '(no new output)'}`);
      },
    };
  },
};
