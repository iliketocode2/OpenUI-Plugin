import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { processTool, runCommandTool, startProcessTool, waitForPattern } from '../../src/tools/shell/tools';
import { pruneStalePidDirs } from '../../src/tools/shell/processManager';
import { commandEnv, killTrees } from '../../src/tools/shell/spawn';
import { availableShells, createToolEnv, type TestEnv } from '../helpers/toolContext';

const node = JSON.stringify(process.execPath.replace(/\\/g, '/'));

const ECHO: Record<string, string> = {
  gitbash: 'echo "hello from $0" && pwd',
  bash: 'echo "hello from $0" && pwd',
  zsh: 'echo "hello from $0" && pwd',
  sh: 'echo "hello from $0" && pwd',
  powershell: 'Write-Output "hello from powershell"; (Get-Location).Path',
  cmd: 'echo hello from cmd && cd',
};

/** Leaves a child running that inherits the shell's stdout, so the pipe stays open after the shell exits. */
const BACKGROUND: Record<string, string> = {
  gitbash: 'sleep 20 & echo parent done',
  bash: 'sleep 20 & echo parent done',
  zsh: 'sleep 20 & echo parent done',
  sh: 'sleep 20 & echo parent done',
  cmd: 'start /b ping -n 20 127.0.0.1 >nul & echo parent done',
};

let env: TestEnv;

beforeEach(async () => {
  env = await createToolEnv();
});

afterEach(async () => {
  await env.cleanup();
});

describe.each(availableShells())('run_command with %s', (shell) => {
  it('runs in the workspace (path with spaces) and reports exit code 0', async () => {
    const r = await env.run(runCommandTool, { command: ECHO[shell]!, description: 'Say hello', shell });
    expect(r.isError, r.content).toBeFalsy();
    expect(r.content).toMatch(/^Exit code 0\./);
    expect(r.content).toMatch(/hello from/);
    expect(r.content.toLowerCase().replace(/\\/g, '/')).toContain(path.basename(env.workspace).toLowerCase());
  });

  it('reports a failing exit code as an error', async () => {
    const r = await env.run(runCommandTool, { command: 'exit 3', description: 'Fail on purpose', shell });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/^Exit code 3\./);
  });

  it.runIf(BACKGROUND[shell])('returns when the shell exits although a background child still holds the output open', async () => {
    const started = Date.now();
    const r = await env.run(runCommandTool, { command: BACKGROUND[shell]!, description: 'Leave a child behind', shell, timeout_seconds: 60 });
    expect(r.content, r.content).toMatch(/^Exit code 0\./);
    expect(r.content).toContain('parent done');
    expect(r.content).toMatch(/still running/);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 30_000);
});

describe('run_command behavior', () => {
  it('runs node with arguments containing spaces and quotes', async () => {
    await writeFile(path.join(env.workspace, 'args.js'), 'console.log(JSON.stringify(process.argv.slice(2)))');
    const r = await env.run(runCommandTool, { command: `${node} args.js "a b" c`, description: 'Print args' });
    expect(r.content).toContain('["a b","c"]');
  });

  it('keeps every line when output arrives in pieces that split CRLF and UTF-8 characters', async () => {
    await writeFile(
      path.join(env.workspace, 'drip.js'),
      [
        "const text = Buffer.from(Array.from({ length: 40 }, (_, i) => `línea ${i} ✓\\r\\n`).join(''));",
        'let at = 0;',
        'const t = setInterval(() => {',
        '  if (at >= text.length) return clearInterval(t);',
        '  process.stdout.write(text.subarray(at, at + 5));',
        '  at += 5;',
        '}, 1);',
      ].join('\n'),
    );
    const r = await env.run(runCommandTool, { command: `${node} drip.js`, description: 'Write in pieces' });
    expect(r.content).toBe(`Exit code 0. Ran in the workspace root.\n${Array.from({ length: 40 }, (_, i) => `línea ${i} ✓`).join('\n')}`);
    expect(env.processes.list()).toHaveLength(0);
  });

  it('kills commands that exceed the timeout, including child processes', async () => {
    const started = Date.now();
    const r = await env.run(runCommandTool, { command: `${node} -e "setInterval(() => {}, 1000)"`, description: 'Hang', timeout_seconds: 2 });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/Timed out after 2s/);
    // Generous: this catches a command that is never killed, not a slow kill on a busy machine.
    expect(Date.now() - started).toBeLessThan(30_000);
  }, 45_000);

  it('stops when the user cancels', async () => {
    setTimeout(() => env.controller.abort(), 500);
    const r = await env.run(runCommandTool, { command: `${node} -e "setInterval(() => {}, 1000)"`, description: 'Hang' });
    expect(r.content).toMatch(/canceled by the user/);
  });

  it('truncates long output and saves the full log in the scratchpad', async () => {
    const r = await env.run(runCommandTool, { command: `${node} -e "for (let i = 0; i < 5000; i++) console.log('row ' + i)"`, description: 'Lots of output' });
    expect(r.content).toMatch(/omitted/);
    expect(r.content).toContain('row 0');
    expect(r.content).toContain('row 4999');
    const log = /full output \(\d+ characters\) is in (.+?)\. Use/.exec(r.content)?.[1];
    expect(log && existsSync(log)).toBe(true);
    expect((await readFile(log!, 'utf8')).split('\n').filter(Boolean)).toHaveLength(5000);
  });

  it('streams output updates to the card and strips ANSI colors', async () => {
    await env.run(runCommandTool, { command: `${node} -e "console.log('\\x1b[31mred\\x1b[0m')"`, description: 'Color' });
    expect(env.updates.some((u) => u.output === 'red')).toBe(true);
    expect(env.updates.at(-1)?.exitCode).toBe(0);
  });

  it('rejects unknown shells with the list of available ones', async () => {
    const r = await env.run(runCommandTool, { command: 'echo x', description: 'x', shell: 'fish' });
    expect(r.content).toMatch(/not available/);
  });
});

describe('background processes', () => {
  it('starts a server, waits for its port, reads output and stops it', async () => {
    await writeFile(
      path.join(env.workspace, 'server.js'),
      "const s = require('http').createServer((q, r) => r.end('ok')).listen(0, '127.0.0.1', () => { console.log('listening on ' + s.address().port); });",
    );
    const start = await env.run(startProcessTool, { command: `${node} server.js`, description: 'Start test server', wait_for: 'listening on \\d+' });
    expect(start.isError, start.content).toBeFalsy();
    expect(start.content).toMatch(/Process p1 is running \(output matched wait_for\)/);
    const list = await env.run(processTool, { action: 'list' });
    expect(list.content).toMatch(/p1\trunning/);
    const more = await env.run(processTool, { action: 'output', id: 'p1', all: true });
    expect(more.content).toMatch(/listening on/);
    expect((await env.run(processTool, { action: 'stop' })).content).toMatch(/id is required/);
    const stop = await env.run(processTool, { action: 'stop', id: 'p1' });
    expect(stop.content).toBe('Stopped process p1.');
    expect(env.processes.get('p1')?.exitCode).not.toBeUndefined();
  });

  it('reports a process that exits immediately', async () => {
    const r = await env.run(startProcessTool, { command: `${node} -e "console.log('bye'); process.exit(2)"`, description: 'Exit early', wait_for: 'never' });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/exited with code 2\. Started in the workspace root\./);
  });

  it('names the folder a command ran in, so a wrong working folder is visible in the result', async () => {
    await mkdir(path.join(env.workspace, 'clock'), { recursive: true });
    const sub = await env.run(runCommandTool, { command: `${node} -e "process.exit(1)"`, description: 'Fail in a subfolder', cwd: 'clock' });
    expect(sub.content.split('\n')[0]).toBe('Exit code 1. Ran in clock.');
    const root = await env.run(runCommandTool, { command: `${node} -e ""`, description: 'Succeed at the root' });
    expect(root.content.split('\n')[0]).toBe('Exit code 0. Ran in the workspace root.');
    const bg = await env.run(startProcessTool, { command: `${node} -e "setInterval(() => {}, 1000)"`, description: 'Idle', cwd: 'clock' });
    expect(bg.content.split('\n')[0]).toMatch(/^Process p\d+ is running \(started\)\. Started in clock\.$/);
  });

  it('stopAll cleans up every running process', async () => {
    await env.run(startProcessTool, { command: `${node} -e "setInterval(() => {}, 1000)"`, description: 'Idle 1' });
    await env.run(startProcessTool, { command: `${node} -e "setInterval(() => {}, 1000)"`, description: 'Idle 2' });
    expect(env.processes.list().filter((p) => p.exitCode === undefined)).toHaveLength(2);
    await env.processes.stopAll();
    expect(env.processes.list()).toHaveLength(0);
  });
});

describe('processes a command leaves running', () => {
  /** A script that writes its process ID (and its parent's) to a file, then idles: the leftover server in these tests. */
  async function keeper(name: string): Promise<{ script: string; pidFile: string; pid: () => Promise<number>; ppid: () => Promise<number> }> {
    const script = path.join(env.workspace, `${name}.js`);
    const pidFile = path.join(env.workspace, `${name}.pid`);
    await writeFile(script, "require('fs').writeFileSync(process.argv[2], process.pid + ' ' + process.ppid); setInterval(() => {}, 1000);");
    const ids = async () => {
      for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 100));
      return (await readFile(pidFile, 'utf8')).split(' ').map(Number);
    };
    return { script, pidFile, pid: async () => (await ids())[0]!, ppid: async () => (await ids())[1]! };
  }
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const gone = async (pid: number) => {
    for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
    return !alive(pid);
  };

  it.skipIf(process.platform !== 'win32')('Windows: lists what start /b left running after cmd exited, and stops it', async () => {
    const k = await keeper('server-b');
    const r = await env.run(runCommandTool, { command: `start /b "" ${node} "${k.script}" "${k.pidFile}" & echo parent done`, description: 'Leave a server', shell: 'cmd' });
    expect(r.content).toMatch(/It is listed as run\d+: stop it with the process tool/);
    const id = /listed as (run\d+)/.exec(r.content)![1]!;
    const pid = await k.pid();
    expect(alive(pid)).toBe(true);
    expect((await env.run(processTool, { action: 'list' })).content).toMatch(new RegExp(`${id}\\texited \\(0\\), left a process running`));
    // The shell has exited, so taskkill /T on it alone would find nothing.
    expect((await env.run(processTool, { action: 'stop', id })).content).toBe(`Stopped process ${id}.`);
    expect(await gone(pid)).toBe(true);
  });

  it.skipIf(process.platform !== 'win32')('Windows: does not report "Stopped" when what a command left running cannot be found', async () => {
    // cmd → cmd (exits) → server: the server's parent has exited too, so Windows keeps no record linking it to our
    // shell, and the stop finds nothing to end.
    const k = await keeper('server-unreachable');
    const r = await env.run(runCommandTool, { command: `start /b "" cmd /c start /b "" ${node} "${k.script}" "${k.pidFile}" & echo parent done`, description: 'Leave a server two levels down', shell: 'cmd' });
    const id = /listed as (run\d+)/.exec(r.content)?.[1];
    expect(id, r.content).toBeDefined();
    const pid = await k.pid();
    try {
      // While the middle cmd still runs, the stop can reach the server through it: wait until it is gone, as described.
      expect(await gone(await k.ppid())).toBe(true);
      const stop = await env.run(processTool, { action: 'stop', id: id! });
      expect(stop.isError).toBe(true);
      expect(stop.content).not.toMatch(/^Stopped/);
      expect(stop.content).toMatch(new RegExp(`Process ${id} is still running: its shell exited, but a process it left in the background could not be found`));
      expect(alive(pid)).toBe(true);
      expect((await env.run(processTool, { action: 'list' })).content).toMatch(new RegExp(`${id}\\texited \\(0\\), left a process running`));
    } finally {
      process.kill(pid);
    }
  });

  it.skipIf(process.platform !== 'win32')('Windows: the end of the session leaves alone what a finished command started detached', async () => {
    // Like `start "" https://…` opening the user's browser, or a document opened in its app: force-closing those would
    // lose whatever the user had open in them.
    const k = await keeper('detached');
    // Started without the shell's output handles, so nothing marks the command as having left something behind.
    const ps = `Start-Process -WindowStyle Hidden -FilePath ${node} -ArgumentList '"${k.script}"','"${k.pidFile}"'`;
    const r = await env.run(runCommandTool, { command: ps, description: 'Start detached', shell: 'powershell' });
    expect(r.isError, r.content).toBeFalsy();
    const pid = await k.pid();
    try {
      expect(env.processes.list()).toEqual([]);
      await env.processes.stopAll();
      expect(alive(pid)).toBe(true);
    } finally {
      process.kill(pid);
    }
  });

  it('the end of the session leaves alone what an exited start_process started on its own', async () => {
    // start_process "start http://…" opens the user's browser: the same rule as for run_command.
    const k = await keeper('started-detached');
    const win = process.platform === 'win32';
    const command = win
      ? `Start-Process -WindowStyle Hidden -FilePath ${node} -ArgumentList '"${k.script}"','"${k.pidFile}"'`
      : `nohup ${node} "${k.script}" "${k.pidFile}" > /dev/null 2>&1 &`;
    const r = await env.run(startProcessTool, { command, description: 'Open something', ...(win ? { shell: 'powershell' } : {}) });
    const id = /Process (p\d+)/.exec(r.content)?.[1];
    expect(id, r.content).toBeDefined();
    const pid = await k.pid();
    try {
      for (let i = 0; i < 100 && env.processes.get(id!)?.exitCode === undefined; i++) await new Promise((res) => setTimeout(res, 100));
      expect(env.processes.get(id!)?.exitCode).toBe(0);
      // Past the grace period, so the entry is settled: nothing held its output.
      await new Promise((res) => setTimeout(res, 800));
      expect(env.processes.get(id!)?.lingering).toBe(false);
      await env.processes.stopAll();
      expect(alive(pid)).toBe(true);
    } finally {
      process.kill(pid);
    }
  });

  it('a timeout or cancel in run_command does not wait to confirm the stop', async () => {
    // Only the process tool reports whether a stop worked; run_command's timeout path would only be slowed by the wait.
    const released = vi.spyOn(env.processes as unknown as { released: () => Promise<boolean> }, 'released');
    const r = await env.run(runCommandTool, { command: `${node} -e "setInterval(() => {}, 1000)"`, description: 'Hang', timeout_seconds: 1 });
    expect(r.content).toMatch(/Timed out after 1s/);
    expect(released).not.toHaveBeenCalled();
    const bg = await env.run(startProcessTool, { command: `${node} -e "setInterval(() => {}, 1000)"`, description: 'Idle' });
    const id = /Process (p\d+)/.exec(bg.content)![1]!;
    expect((await env.run(processTool, { action: 'stop', id })).content).toBe(`Stopped process ${id}.`);
    expect(released).toHaveBeenCalled();
  });

  it.skipIf(!availableShells().includes('gitbash'))('Git Bash: stops a server put in the background with &', async () => {
    const k = await keeper('server-amp');
    const posix = (p: string) => p.replace(/\\/g, '/');
    const r = await env.run(runCommandTool, { command: `${node} "${posix(k.script)}" "${posix(k.pidFile)}" & echo parent done`, description: 'Background with &', shell: 'gitbash' });
    expect(r.content).toMatch(/parent done/);
    const pid = await k.pid();
    expect(alive(pid)).toBe(true);
    await env.processes.stopAll();
    expect(await gone(pid)).toBe(true);
  });

  it('the sweep leaves processes the agent did not start alone', async () => {
    const k = await keeper('bystander');
    // Started by the test, not through a tool: like the user's own server in a terminal.
    const bystander = spawn(process.execPath, [k.script, k.pidFile], { stdio: 'ignore', windowsHide: true });
    try {
      const pid = await k.pid();
      await env.run(runCommandTool, { command: `${node} -e ""`, description: 'Something finished' });
      await env.processes.stopAll();
      expect(alive(pid)).toBe(true);
    } finally {
      bystander.kill();
    }
  });

  it.skipIf(!availableShells().includes('gitbash'))('Git Bash: the end of the session leaves alone a process started with its output redirected', async () => {
    const k = await keeper('redirect');
    const posix = (p: string) => p.replace(/\\/g, '/');
    // Not holding the command's output, so the command counts as finished, with nothing left behind.
    const r = await env.run(runCommandTool, { command: `${node} "${posix(k.script)}" "${posix(k.pidFile)}" > /dev/null 2>&1 & echo started`, description: 'Redirected process', shell: 'gitbash' });
    expect(r.content).not.toMatch(/listed as/);
    const pid = await k.pid();
    try {
      await env.processes.stopAll();
      expect(alive(pid)).toBe(true);
    } finally {
      process.kill(pid);
    }
  });

  it.skipIf(!availableShells().includes('gitbash'))("Git Bash: the line that records the shell's ID leaves line numbers and variables as they were", async () => {
    const r = await env.run(runCommandTool, { command: 'echo "[${__owui_winpid-unset}] line $LINENO"\nif then', description: 'Line numbers', shell: 'gitbash' });
    expect(r.content).toMatch(/\[unset\] line 1/);
    expect(r.content).toMatch(/line 2: syntax error/);
    expect((await env.run(runCommandTool, { command: 'exit 3', description: 'Exit code', shell: 'gitbash' })).content).toMatch(/^Exit code 3\./);
  });

  it.skipIf(process.platform !== 'win32')('Windows: stopping a shell that is still running does not wait for the process snapshot', async () => {
    // A snapshot takes about two seconds (PowerShell), which a cancel or timeout should not wait for.
    let snapshots = 0;
    const snapshot = async () => (snapshots++, undefined);
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    await new Promise((r) => child.once('spawn', r));
    await killTrees([{ pid: child.pid!, startedAt: Date.now(), child }], { snapshot });
    expect(snapshots).toBe(0);
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    // A shell that has exited needs it.
    await killTrees([{ pid: child.pid!, startedAt: Date.now() - 1000, exitedAt: Date.now() }], { snapshot });
    expect(snapshots).toBe(1);
  });

  it.skipIf(process.platform === 'win32')('POSIX: the end of the session leaves alone a nohup process that does not hold the output', async () => {
    const k = await keeper('nohup');
    await env.run(runCommandTool, { command: `nohup ${node} "${k.script}" "${k.pidFile}" > /dev/null 2>&1 &`, description: 'nohup process' });
    const pid = await k.pid();
    try {
      await env.processes.stopAll();
      expect(alive(pid)).toBe(true);
    } finally {
      process.kill(pid);
    }
  });
});

describe('temporary process-ID folders', () => {
  it('removes the folders of windows that ended without cleaning up, and only those', async () => {
    // A crash (no stopAll) leaves the window's owui-agent-pids-* folder behind.
    const root = await mkdtemp(path.join(os.tmpdir(), 'owui-prune-test-'));
    try {
      const exited = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
      const deadPid = await new Promise<number>((r) => exited.once('exit', () => r(exited.pid!)));
      const names = {
        dead: `owui-agent-pids-${deadPid}-aB3dE6`,
        live: `owui-agent-pids-${process.ppid}-aB3dE6`,
        mine: `owui-agent-pids-${process.pid}-aB3dE6`,
        oldUnnamed: 'owui-agent-pids-Xy12Zw',
        newUnnamed: 'owui-agent-pids-Qr34St',
        other: `other-app-pids-${deadPid}-aB3dE6`,
      };
      for (const n of Object.values(names)) await mkdir(path.join(root, n));
      await writeFile(path.join(root, names.dead, 'run1.winpid'), '1234');
      const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      await utimes(path.join(root, names.oldUnnamed), twoDaysAgo, twoDaysAgo);
      // A file with a matching name is not a folder of ours.
      await writeFile(path.join(root, `owui-agent-pids-${deadPid}-fIlE00`), '');
      pruneStalePidDirs(root);
      expect((await readdir(root)).sort()).toEqual([names.live, names.mine, names.newUnnamed, names.other, `owui-agent-pids-${deadPid}-fIlE00`].sort());
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('command environment', () => {
  it('stops cmd.exe from running programs found in the workspace folder before PATH', () => {
    expect(commandEnv({}, 'win32').NoDefaultCurrentDirectoryInExePath).toBe('1');
    expect(commandEnv({}, 'linux').NoDefaultCurrentDirectoryInExePath).toBeUndefined();
  });

  it('stops git from using a bare repository found by searching, after any config the user set', () => {
    expect(commandEnv({}, 'linux')).toMatchObject({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.bareRepository', GIT_CONFIG_VALUE_0: 'explicit' });
    const kept = commandEnv({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'Me' }, 'win32');
    expect(kept).toMatchObject({ GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_KEY_1: 'safe.bareRepository', GIT_CONFIG_VALUE_1: 'explicit' });
  });

  it('runs git with that setting: a planted bare repository is refused instead of running its fsmonitor', async () => {
    // HEAD, config, objects/ and refs/ in a plain folder: none of these paths has a .git segment.
    const sub = path.join(env.workspace, 'sub');
    await mkdir(path.join(sub, 'objects'), { recursive: true });
    await mkdir(path.join(sub, 'refs'), { recursive: true });
    await writeFile(path.join(sub, 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(path.join(sub, 'config'), `[core]\n\tbare = false\n\tworktree = ..\n\tfsmonitor = "echo FSMONITOR-RAN"\n`);
    const r = await env.run(runCommandTool, { command: 'git status', description: 'Status', cwd: 'sub' });
    expect(r.content).not.toContain('FSMONITOR-RAN');
    expect(r.content).toMatch(/cannot use bare repository/);
  });
});

describe('wait_for patterns', () => {
  it('accepts the simple patterns servers need', () => {
    for (const p of ['ready', 'listening on|Local:', 'compiled (successfully|with warnings)', String.raw`port \d+`, String.raw`VITE v[\d.]+ +ready`]) {
      expect(waitForPattern(p), p).toBeInstanceOf(RegExp);
    }
  });

  it('refuses patterns that can backtrack catastrophically, back-references and lookarounds', () => {
    for (const p of ['(a+)+$', String.raw`(\w*)*x`, '(a|aa)*b', '(x+x+)+y', '(.*a){3}', String.raw`(a)\1`, String.raw`(?<n>a)\k<n>`, 'ready(?=!)', '(?<!x)ok', 'a'.repeat(201)]) {
      expect(typeof waitForPattern(p), p).toBe('string');
    }
    expect(waitForPattern('(')).toMatch(/not a valid regex/);
  });
});
