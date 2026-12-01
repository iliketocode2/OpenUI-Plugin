import type { ChildProcess } from 'node:child_process';
import { createWriteStream, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { Readable } from 'node:stream';
import { probeLoopbackPort } from '../../net/loopback';
import { OutputBuffer, OutputDecoder } from './output';
import type { ShellSpec } from './shells';
import { killTrees, processExists, spawnShell, type KillTarget } from './spawn';

export interface ManagedProcess {
  id: string;
  command: string;
  description: string;
  cwd: string;
  shell: string;
  startedAt: number;
  /** undefined while the shell runs; null when a signal ended it. */
  exitCode: number | null | undefined;
  /** The shell exited, but a process it left in the background still holds its output open. */
  lingering: boolean;
  /** Started by run_command; listed only while something it left in the background is running. */
  foreground: boolean;
  output: OutputBuffer;
  /** The unfinished last line of output, for live display. */
  partial(): string;
}

interface Entry extends ManagedProcess {
  child: ChildProcess;
  /** Git Bash on Windows: where the shell wrote its own Windows process ID (see start). */
  winpidFile?: string;
  /** When the shell was seen to exit. */
  exitedAt?: number;
  /** run_command is done with it, but it stays listed while what it left in the background runs. */
  forgotten?: boolean;
  /** Something it started held its output after the shell exited: the sign that it left a process running on purpose. */
  lingered?: boolean;
  /** Resolves once the output is complete: when the streams close, or shortly after the shell exits. */
  done: Promise<void>;
  /** Resolves when nothing holds the output any more (also what the shell left in the background has exited), or the
   * shell failed to start. */
  closed: Promise<void>;
  listeners: Set<() => void>;
}

export interface StartOptions {
  /** Also write the raw output to this file. */
  logPath?: string;
  /** A command the caller waits for and then forgets (run_command); it is not listed with the background processes. */
  foreground?: boolean;
}

export type WaitResult = 'done' | 'timeout' | 'aborted';

const BUFFER_CHARS = 200_000;
/** How long to wait for output to finish after the shell exits. 'close' waits for every process holding stdout or
 * stderr, so a child left running in the background (`cmd &`, `start /b`) would otherwise hold it forever. */
const CLOSE_GRACE_MS = 500;
/** How much of the latest output a wait_for pattern is tested against. */
const WAIT_FOR_WINDOW = 16_000;
/** Kill targets of finished commands remembered for the sweep when the session ends; older ones are assumed to have
 * nothing left. */
const FINISHED_LIMIT = 300;
/** How long stop waits for the output to close once what held it was killed. */
const STOP_CLOSE_WAIT_MS = 2000;

/** Starts, watches and stops every command the agent runs, in the foreground or the background. */
export class ProcessManager {
  private readonly procs = new Map<string, Entry>();
  /** Shells of finished run_command calls that left something holding their output (`start /b server`, `server &`),
   * for the sweep when the session ends: what they left may have started more that does not hold it. Commands that
   * left nothing holding their output are not swept. What they started on its own (`start "" https://…` opening the
   * user's browser, a document opened in its app, a daemon the user's terminals share) is no longer the agent's, and
   * stopping it could lose the user's work. */
  private finished: KillTarget[] = [];
  private seq = 0;
  private foregroundSeq = 0;
  /** Holds the files Git Bash writes its Windows process ID to: a temporary folder of this window's own (not the
   * scratchpad, where the agent could forge one), created when first needed and removed by stopAll. */
  private winpidDir: string | undefined;
  private stopping: Promise<void> | undefined;

  start(shell: ShellSpec, command: string, cwd: string, description: string, opts: StartOptions = {}): ManagedProcess {
    const id = opts.foreground ? `run${++this.foregroundSeq}` : `p${++this.seq}`;
    // Git Bash (bin\bash.exe) starts usr\bin\bash.exe, which forks a copy for `server &` and exits. Both are gone
    // once the command returns, so the left-over server cannot be traced back to the shell we spawned. The real shell
    // records its own Windows process ID first, which gives the sweep the missing link (see killTrees).
    const winpidFile = process.platform === 'win32' && shell.id === 'gitbash' ? this.winpidPath(id) : undefined;
    // Builtins only (no extra process), on the command's first line so bash's line numbers in errors stay right.
    const script = winpidFile
      ? `{ read -r __owui_winpid </proc/$$/winpid && printf '%s' "$__owui_winpid" >${bashQuote(winpidFile.split(path.sep).join('/'))}; unset __owui_winpid; } 2>/dev/null; ${command}`
      : command;
    const startedAt = Date.now();
    const child = spawnShell(shell, script, cwd);
    const output = new OutputBuffer(BUFFER_CHARS);
    const listeners = new Set<() => void>();
    const notify = () => listeners.forEach((l) => l());
    const log = opts.logPath ? createWriteStream(opts.logPath) : undefined;
    log?.on('error', () => undefined);
    // One decoder per stream, so a half-written stdout line never merges with a stderr line.
    const streams: [Readable | null, OutputDecoder][] = [
      [child.stdout, new OutputDecoder()],
      [child.stderr, new OutputDecoder()],
    ];
    let settled = false;
    for (const [stream, decoder] of streams) {
      stream?.on('data', (d: Buffer) => {
        if (!settled) log?.write(d);
        const text = decoder.push(d);
        if (text) output.push(text);
        notify();
      });
    }
    const entry: Entry = {
      id,
      command,
      description,
      cwd,
      shell: shell.label,
      startedAt,
      exitCode: undefined,
      lingering: false,
      foreground: !!opts.foreground,
      output,
      partial: () => streams.map(([, d]) => d.partial).filter(Boolean).join('\n'),
      child,
      ...(winpidFile ? { winpidFile } : {}),
      listeners,
      closed: new Promise((resolve) => {
        child.once('close', () => resolve());
        child.once('error', () => resolve());
      }),
      done: new Promise((resolve) => {
        const settle = () => {
          if (settled) return;
          settled = true;
          for (const [, decoder] of streams) {
            const rest = decoder.flush();
            if (rest) output.push(rest);
          }
          log?.end();
          notify();
          resolve();
        };
        child.once('close', () => {
          // Also after the grace period: the process left in the background has exited and closed the output.
          if (entry.lingering && entry.forgotten) this.retire(entry);
          entry.lingering = false;
          settle();
        });
        child.once('error', (err) => {
          output.push(`\n[failed to start ${shell.label}: ${err.message}]\n`);
          entry.exitCode ??= -1;
          entry.exitedAt ??= Date.now();
          settle();
        });
        child.once('exit', (code, signal) => {
          entry.exitCode = code ?? (signal ? null : 0);
          entry.exitedAt = Date.now();
          notify();
          setTimeout(() => {
            if (settled) return;
            // Keep reading (a full pipe would block the leftover process), but stop it holding the extension open.
            entry.lingering = true;
            entry.lingered = true;
            for (const [stream] of streams) (stream as { unref?: () => void } | null)?.unref?.();
            settle();
          }, CLOSE_GRACE_MS).unref();
        });
      }),
    };
    this.procs.set(id, entry);
    return entry;
  }

  get(id: string): ManagedProcess | undefined {
    return this.procs.get(id);
  }

  /** Background processes, for the process tool: those from start_process, and run_command calls that left
   * something running in the background (until it exits). */
  list(): ManagedProcess[] {
    return [...this.procs.values()].filter((p) => !p.foreground || p.lingering);
  }

  /** Calls `listener` whenever the process produces output or exits; returns a function that unsubscribes. */
  watch(id: string, listener: () => void): () => void {
    const entry = this.procs.get(id);
    entry?.listeners.add(listener);
    return () => entry?.listeners.delete(listener);
  }

  /** Waits until the process has exited and its output is complete. */
  async wait(id: string, timeoutMs: number, signal?: AbortSignal): Promise<WaitResult> {
    const entry = this.procs.get(id);
    if (!entry) return 'done';
    if (signal?.aborted) return 'aborted';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        entry.done.then(() => 'done' as const),
        new Promise<WaitResult>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), timeoutMs);
        }),
        new Promise<WaitResult>((resolve) => {
          onAbort = () => resolve('aborted');
          signal?.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  async waitFor(id: string, opts: { pattern?: RegExp; port?: number; timeoutMs: number; signal?: AbortSignal }): Promise<'matched' | 'port' | 'exited' | 'timeout' | 'aborted'> {
    const entry = this.procs.get(id);
    if (!entry) return 'exited';
    const deadline = Date.now() + opts.timeoutMs;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (r: 'matched' | 'port' | 'exited' | 'timeout' | 'aborted') => {
        if (settled) return;
        settled = true;
        entry.listeners.delete(check);
        clearInterval(portTimer);
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        resolve(r);
      };
      const check = () => {
        // Only the recent output: earlier output was checked when it arrived, and testing everything again on every
        // chunk would get slower the longer a chatty server runs.
        if (opts.pattern && opts.pattern.test(`${entry.output.all()}${entry.partial()}`.slice(-WAIT_FOR_WINDOW))) finish('matched');
        else if (entry.exitCode !== undefined) finish('exited');
      };
      const onAbort = () => finish('aborted');
      const portTimer = setInterval(() => {
        if (opts.port !== undefined) void probeLoopbackPort(opts.port).then((up) => up && finish('port'));
      }, 500);
      const timer = setTimeout(() => finish('timeout'), Math.max(0, deadline - Date.now()));
      entry.listeners.add(check);
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      check();
    });
  }

  /** Stops the process and everything it started, also after its shell exited (see killTrees). With `confirm` (the
   * process tool, which reports the result), it also waits for what held the output to let go, and returns false when
   * the shell or such a process is still running: one Windows cannot trace back to the shell (its parent exited too),
   * for example. Without it (a timeout or cancel in run_command), it returns as soon as the kill is done. */
  async stop(id: string, { confirm = false }: { confirm?: boolean } = {}): Promise<boolean> {
    const entry = this.procs.get(id);
    if (!entry) return false;
    await this.kill([entry]);
    if (!confirm) return true;
    if (entry.exitCode === undefined) return false;
    if (await this.released(entry)) return true;
    // Still held: the snapshot may have failed or missed it (a busy machine). One more try, on this failure path only.
    await this.kill([entry]);
    return this.released(entry);
  }

  /** Whether nothing holds the output any more, waiting a moment: what held it closes it as it exits after the kill. */
  private async released(entry: Entry): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([entry.closed, new Promise((r) => (timer = setTimeout(r, STOP_CLOSE_WAIT_MS)))]);
    clearTimeout(timer);
    return !entry.lingering;
  }

  /** Drops a finished run_command call from the table. One that left something running stays listed, so the process
   * tool can stop it, until that exits; the session-end sweep covers it either way. */
  forget(id: string): void {
    const entry = this.procs.get(id);
    if (!entry) return;
    entry.forgotten = true;
    if (!entry.lingering) this.retire(entry);
  }

  /** Moves a finished command from the table, to the list the session-end sweep goes through if it left something
   * holding its output (see finished). */
  private retire(entry: Entry): void {
    if (this.procs.get(entry.id) !== entry) return;
    this.procs.delete(entry.id);
    // A shell still running here was stopped (a timeout, a cancel) but had not exited yet: it may still leave something.
    if (!entry.lingered && entry.exitCode !== undefined) return;
    this.finished.push(...this.targets(entry, false));
    if (this.finished.length > FINISHED_LIMIT) this.finished.splice(0, this.finished.length - FINISHED_LIMIT);
  }

  /** Stops every process the agent started in this session, and whatever they left running. A second call while one
   * runs (closing VS Code right after a new session) waits for the same one instead of finding nothing to stop.
   * A process whose shell exited is swept only if something it left held the output, as for finished commands (see
   * finished): what it started on its own (start_process "start http://…" opening the user's browser) is left alone. */
  stopAll(): Promise<void> {
    this.stopping ??= (async () => {
      const entries = [...this.procs.values()].filter((e) => e.exitCode === undefined || e.lingered);
      const finished = this.finished;
      this.procs.clear();
      this.finished = [];
      try {
        await this.kill(entries, finished);
      } finally {
        this.stopping = undefined;
        if (this.winpidDir) {
          try {
            rmSync(this.winpidDir, { recursive: true, force: true });
          } catch {
            // Left for the system's temporary-file cleanup.
          }
          this.winpidDir = undefined;
        }
      }
    })();
    return this.stopping;
  }

  /** The shell, and for Git Bash the real shell behind it, as roots for killTrees. */
  private targets(e: Entry, withChild: boolean): KillTarget[] {
    const out: KillTarget[] = [];
    const exited = e.exitedAt !== undefined ? { exitedAt: e.exitedAt } : {};
    if (e.child.pid !== undefined) out.push({ pid: e.child.pid, startedAt: e.startedAt, ...exited, ...(withChild ? { child: e.child } : {}) });
    if (e.winpidFile) {
      try {
        const winpid = Number.parseInt(readFileSync(e.winpidFile, 'utf8').trim(), 10);
        // The file's time proves the shell was running then, however long Git Bash took to start.
        // The bash behind the launcher exits before the launcher does, so the launcher's exit bounds its children too.
        // And it was started by the launcher we spawned: a recorded ID that names another process is not trusted.
        if (winpid > 0) out.push({ pid: winpid, startedAt: e.startedAt, aliveAt: statSync(e.winpidFile).mtimeMs, ...exited, ...(e.child.pid !== undefined ? { parentPid: e.child.pid } : {}) });
      } catch {
        // Not written (the shell failed to start, or the command replaced it before the first line ran).
      }
    }
    return out;
  }

  private winpidPath(id: string): string | undefined {
    try {
      if (!this.winpidDir) {
        if (!prunedPidDirs) {
          prunedPidDirs = true;
          pruneStalePidDirs();
        }
        // Named after this process, so a later one can tell when it is gone (see pruneStalePidDirs).
        this.winpidDir = mkdtempSync(path.join(tmpdir(), `${PID_DIR_PREFIX}${process.pid}-`));
      }
      return path.join(this.winpidDir, `${id}.winpid`);
    } catch {
      return undefined;
    }
  }

  private async kill(entries: Entry[], extra: KillTarget[] = []): Promise<void> {
    const targets: KillTarget[] = [...extra];
    // A shell still running has its whole tree reachable through taskkill /T; the real Git Bash behind it is only needed
    // (and only costs the process snapshot) once the launcher has exited.
    for (const e of entries) {
      const running = e.exitCode === undefined && !e.lingering;
      targets.push(...this.targets(e, true).slice(0, running ? 1 : undefined));
    }
    if (!targets.length) return;
    await killTrees(targets);
    const running = entries.filter((e) => e.exitCode === undefined);
    if (running.length) await Promise.race([Promise.all(running.map((e) => e.done)), new Promise((r) => setTimeout(r, 3000).unref())]);
  }
}

const PID_DIR_PREFIX = 'owui-agent-pids-';
/** owui-agent-pids-<owner pid>-<mkdtemp's 6 characters>; folders made before 0.7.1 have no owner. */
const PID_DIR = new RegExp(`^${PID_DIR_PREFIX}(?:(\\d+)-)?[A-Za-z0-9]{6}$`);
const DAY_MS = 24 * 60 * 60 * 1000;
let prunedPidDirs = false;

/**
 * Removes the temporary process-ID folders that a VS Code window which ended without stopAll (a crash, a killed
 * extension host) left in `root`. Only this extension's folders (owui-agent-pids-<owner pid>-<6 characters>), and only
 * when the process that made one is gone. A folder from before the owner was in the name is removed once it is a day
 * old. Another window's live folder is never touched, as its sweep still needs those files.
 */
export function pruneStalePidDirs(root = tmpdir(), now = Date.now()): void {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    const m = PID_DIR.exec(name);
    if (!m) continue;
    const dir = path.join(root, name);
    try {
      const st = lstatSync(dir);
      if (!st.isDirectory()) continue;
      const owner = m[1] === undefined ? undefined : Number(m[1]);
      if (owner === process.pid) continue;
      if (owner === undefined ? now - st.mtimeMs < DAY_MS : processExists(owner)) continue;
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // In use, or already gone.
    }
  }
}

/** A single-quoted bash word. */
function bashQuote(text: string): string {
  return `'${text.split("'").join(`'"'"'`)}'`;
}
