import { spawn, type ChildProcess } from 'node:child_process';
import { killPids, snapshotProcesses, treeMembers, type ProcessRow } from './processTree';
import type { ShellSpec } from './shells';

export function commandEnv(base: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.VSCODE_IPC_HOOK_CLI;
  // Git finds a bare repository (HEAD, config, objects/, refs/ in a plain folder) without a .git folder, so files the
  // agent may write without asking could plant a config whose core.fsmonitor runs a program on "git status". Only use
  // a bare repository when one is named explicitly. Config from the environment counts as protected, so git honors it.
  // safe.bareRepository needs Git 2.38 or later; older versions ignore it and stay unprotected. The cost: git run
  // inside a real bare repository (repo.git) needs --git-dir. Appended after any config the user already set.
  const n = Math.max(0, Number.parseInt(env.GIT_CONFIG_COUNT ?? '0', 10) || 0);
  return {
    ...env,
    GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${n}`]: 'safe.bareRepository',
    [`GIT_CONFIG_VALUE_${n}`]: 'explicit',
    // cmd.exe looks for a program in the current folder before PATH, so an approved "git status" would run a git.bat
    // that the repository ships. This makes cmd.exe (and CreateProcess) search PATH only.
    ...(platform === 'win32' ? { NoDefaultCurrentDirectoryInExePath: '1' } : {}),
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GCM_INTERACTIVE: 'never',
    NO_UPDATE_NOTIFIER: '1',
    // npm assumes --yes when stdin is not a terminal, which would let npx download and run packages without asking.
    npm_config_yes: 'false',
    PYTHONUNBUFFERED: '1',
    PYTHONIOENCODING: 'utf-8',
    FORCE_COLOR: '0',
  };
}

export function spawnShell(shell: ShellSpec, command: string, cwd: string): ChildProcess {
  return spawn(shell.executable, shell.args(command), {
    cwd,
    env: commandEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: shell.verbatim,
    detached: process.platform !== 'win32',
  });
}

/** A shell the agent started, running or not, whose whole tree should be stopped. */
export interface KillTarget {
  pid: number;
  /** Date.now() just before the shell was spawned; tells its orphans from processes that reused its ID. */
  startedAt: number;
  /** When it is known to have been running, if later than startedAt. */
  aliveAt?: number;
  /** When it was seen to exit; see TreeRoot.exitedAt. */
  exitedAt?: number;
  /** See TreeRoot.parentPid. */
  parentPid?: number;
  /** The shell itself, while the process manager still holds it. */
  child?: ChildProcess;
}

const isRunning = (child: ChildProcess | undefined): child is ChildProcess => !!child && child.exitCode === null && child.signalCode === null;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref());

/**
 * Stops each target's shell and everything it started, including what it left running after it exited.
 * POSIX: every shell leads its own process group (spawned detached), and background children stay in that group.
 * Windows: a shell still running has its tree ended at once with taskkill /T, as a cancel should not wait. Everything
 * else (a shell that exited, Git Bash's real shell, finished commands) is found from one snapshot of all processes (see
 * processTree.ts), which takes about two seconds, and ended by exact process ID.
 */
export async function killTrees(targets: KillTarget[], { graceMs = 2000, snapshot = snapshotProcesses }: { graceMs?: number; snapshot?: () => Promise<ProcessRow[] | undefined> } = {}): Promise<void> {
  const live = targets.filter((t) => isRunning(t.child));
  const exited = Promise.all(live.map((t) => new Promise<void>((r) => (isRunning(t.child) ? t.child!.once('exit', () => r()) : r()))));
  if (process.platform === 'win32') {
    const fast = live.length ? killPids(live.map((t) => t.pid), { tree: true }) : Promise.resolve();
    const rest = targets.filter((t) => !isRunning(t.child));
    if (rest.length) {
      const rows = await snapshot();
      const handled = new Set(live.map((t) => t.pid));
      const pids = rows ? treeMembers(rows, rest).filter((p) => !handled.has(p)) : [];
      if (pids.length) await killPids(pids);
    }
    await fast;
    for (const t of live) if (isRunning(t.child)) t.child.kill();
    await Promise.race([exited, sleep(1000)]);
    return;
  }
  // Once a shell has exited, its ID can be reused, and a new process with it may lead a group of its own (any job in a
  // terminal does). Only signal the group while no process has that ID, so it can only be the shell's. A PID cannot be
  // reused while a process group still has its number, so the group found then is the shell's.
  const ours = (t: KillTarget) => isRunning(t.child) || !processExists(t.pid);
  const signalGroups = (signal: NodeJS.Signals, only: KillTarget[]) => {
    for (const t of only) {
      if (!ours(t)) continue;
      try {
        process.kill(-t.pid, signal);
      } catch {
        if (isRunning(t.child)) t.child.kill(signal);
      }
    }
  };
  signalGroups('SIGTERM', targets);
  // Give the processes in each group the grace period to shut down cleanly (servers, databases), not just the shell.
  const deadline = Date.now() + graceMs;
  let remaining = targets.filter((t) => ours(t) && groupExists(t.pid));
  while (remaining.length && Date.now() < deadline) {
    await sleep(100);
    remaining = remaining.filter((t) => ours(t) && groupExists(t.pid));
  }
  signalGroups('SIGKILL', remaining);
  await Promise.race([exited, sleep(500)]);
}

/** A process with this ID exists (possibly another one that reused it). */
export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function groupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
