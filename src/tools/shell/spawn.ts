import { spawn, type ChildProcess } from 'node:child_process';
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

export function killTree(child: ChildProcess, graceMs = 2000): Promise<void> {
  return new Promise((resolve) => {
    if (child.pid === undefined) {
      resolve();
      return;
    }
    const pid = child.pid;
    if (child.exitCode !== null || child.signalCode !== null) {
      // The shell is gone, but on POSIX it led its own process group (detached), and children it left running in the
      // background are still in that group. Windows has no equivalent once the parent has exited.
      if (process.platform !== 'win32') {
        try {
          process.kill(-pid, 'SIGTERM');
        } catch {
          // no process left in the group
        }
      }
      resolve();
      return;
    }
    const done = () => resolve();
    child.once('exit', done);
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => child.kill());
      killer.on('exit', () => setTimeout(done, 200));
      return;
    }
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
    setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // already exited
      }
      done();
    }, graceMs).unref();
  });
}
