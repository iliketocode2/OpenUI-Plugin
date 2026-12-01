import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { describeError, log } from '../../log';

/**
 * Windows has no process groups, and `taskkill /T` walks the tree from a process that is still running. A shell that
 * exits after starting something in the background (`start /b server`, `server &` in Git Bash, a detached child) leaves
 * that process orphaned, so stopping the shell's tree found nothing and the server kept running, holding its port.
 * An orphan still records its parent's process ID, though, and a child is always created after its parent, so the
 * processes a command left behind can be found from one snapshot of all processes, even after its shell is gone.
 */

export interface ProcessRow {
  pid: number;
  ppid: number;
  /** Creation time in ms since the epoch; NaN when Windows does not report one (system processes). */
  created: number;
}

/** A shell the agent started: its process ID and when it was started (Date.now() just before spawning). */
export interface TreeRoot {
  pid: number;
  startedAt: number;
  /** When the process is known to have been running, if later than startedAt (a file it wrote). */
  aliveAt?: number;
  /** When it was seen to exit. Its children were all created before then, which no process that later reused its ID
   * (or any of that process's children) can claim. */
  exitedAt?: number;
  /** The process that must have started it (Git Bash's real shell is started by the launcher we spawned). A process
   * with this ID but another parent is not ours, whatever its creation time. */
  parentPid?: number;
}

/** How much later than Node's clock Windows may record a process's creation: the process is created after Node noted
 * the time, and on a busy machine the gap can be seconds. */
const CLOCK_SLACK_MS = 2000;
/** How much earlier: none in principle (same clock, noted just before spawning), so only a little, as a process created
 * just before our shell (one that got the same ID) must not count as its child. */
const EARLY_SLACK_MS = 500;

/**
 * The processes in the trees of `roots`: each root still running, and every descendant, including orphans whose root
 * has exited. A process ID can be reused by an unrelated process once its owner exits, so a process only counts as a
 * child if it was created after its parent, and while the parent was running: before the root's exit, and before any
 * newer process that took over the parent's ID. Orphans of a process between them that also exited (shell → launcher,
 * gone → server) cannot be reached: Windows keeps no record of the missing link.
 */
export function treeMembers(rows: ProcessRow[], roots: TreeRoot[], self = process.pid): number[] {
  const byParent = new Map<number, ProcessRow[]>();
  const byPid = new Map<number, ProcessRow>();
  for (const r of rows) {
    if (!Number.isFinite(r.created)) continue;
    byPid.set(r.pid, r);
    const list = byParent.get(r.ppid);
    if (list) list.push(r);
    else byParent.set(r.ppid, [r]);
  }
  const out = new Set<number>();
  const visit = (pid: number, bornAfter: number, bornBefore: number) => {
    for (const child of byParent.get(pid) ?? []) {
      if (child.created < bornAfter || child.created >= bornBefore || child.pid === self || out.has(child.pid)) continue;
      out.add(child.pid);
      visit(child.pid, child.created, Infinity);
    }
  };
  for (const root of roots) {
    const row = byPid.get(root.pid);
    // Shells Node still holds open never get here: killTrees ends them with taskkill /T, whatever their creation time.
    const genuine =
      row !== undefined &&
      row.created >= root.startedAt - EARLY_SLACK_MS &&
      (root.parentPid === undefined || row.ppid === root.parentPid) &&
      row.created <= (root.aliveAt ?? root.startedAt) + CLOCK_SLACK_MS &&
      (root.exitedAt === undefined || row.created < root.exitedAt);
    if (genuine) {
      if (row.pid !== self) out.add(row.pid);
      visit(row.pid, row.created, Infinity);
    } else {
      // The root has exited. Its orphans were created while it ran: after it started, before it exited, and before any
      // newer process that has its ID now. Without a known exit time, the newer process is the only bound.
      visit(root.pid, root.startedAt - EARLY_SLACK_MS, Math.min(root.exitedAt ?? Infinity, row?.created ?? Infinity));
    }
  }
  return [...out];
}

function system32(file: string): string {
  return path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', file);
}

/** Each process as "pid ppid created", with the creation time as a Windows file time (UTC). It calls only a method of a
 * DateTime and names no type: machines locked down by policy run PowerShell in ConstrainedLanguage mode, which refuses
 * `[DateTimeOffset]::new(...)`, and the snapshot, so the whole sweep, then quietly did nothing. */
export const SNAPSHOT_SCRIPT =
  "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 'x' }) }";

/** 1601-01-01 (where Windows file times start) to 1970-01-01, in ms. */
const FILETIME_EPOCH_MS = 11_644_473_600_000n;

export function parseSnapshot(text: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\d+) (\d+) (\d+|x)$/.exec(line.trim());
    // File times count 100-ns intervals, beyond what a Number holds exactly.
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), created: m[3] === 'x' ? NaN : Number(BigInt(m[3]!) / 10_000n - FILETIME_EPOCH_MS) });
  }
  return rows;
}

/** Every process on the machine, or undefined when the snapshot failed. Takes about two seconds, mostly starting
 * PowerShell; asking CIM for fewer properties was measured not to help. */
export function snapshotProcesses(timeoutMs = 15_000): Promise<ProcessRow[] | undefined> {
  return new Promise((resolve) => {
    // Absolute paths: the extension host's own search order could otherwise pick up a planted powershell.exe.
    execFile(
      system32(path.join('WindowsPowerShell', 'v1.0', 'powershell.exe')),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', SNAPSHOT_SCRIPT],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        // PowerShell can exit non-zero over an error that leaves the list whole (one process that could not be read, for
        // example), so the rows are used anyway. Only a timeout or a full buffer cuts the list off, and could miss one.
        const cutOff = !!err && (err.killed || (err as { code?: unknown }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
        const rows = cutOff ? [] : parseSnapshot(String(stdout));
        // Nothing the agent's commands left running can be found or stopped then: say so in the log, not silently.
        if (!rows.length) log.warn(`Could not list processes, so what the agent's commands left running was not stopped: ${err ? describeError(err) : String(stderr).trim().slice(0, 300) || 'no output'}`);
        resolve(rows.length ? rows : undefined);
      },
    );
  });
}

/**
 * Forcibly ends these processes. With `tree`, taskkill also ends their descendants by walking the recorded parent IDs,
 * which does not check creation times: use it only for shells Node still holds open, whose trees are new. Members found
 * with treeMembers are passed one by one instead.
 */
export function killPids(pids: number[], { tree = false }: { tree?: boolean } = {}): Promise<void> {
  const chunks: number[][] = [];
  for (let i = 0; i < pids.length; i += 50) chunks.push(pids.slice(i, i + 50));
  return Promise.all(
    chunks.map(
      (chunk) =>
        new Promise<void>((resolve) => {
          const args = ['/F', ...(tree ? ['/T'] : []), ...chunk.flatMap((p) => ['/PID', String(p)])];
          execFile(system32('taskkill.exe'), args, { windowsHide: true, timeout: 15_000 }, () => resolve());
        }),
    ),
  ).then(() => undefined);
}
