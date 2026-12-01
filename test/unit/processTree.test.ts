import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SNAPSHOT_SCRIPT, parseSnapshot, treeMembers, type ProcessRow } from '../../src/tools/shell/processTree';

const T = 1_000_000;
const row = (pid: number, ppid: number, created: number): ProcessRow => ({ pid, ppid, created });
const sorted = (pids: number[]) => [...pids].sort((a, b) => a - b);

describe('treeMembers', () => {
  it('takes a running shell, its children and grandchildren, and nothing else', () => {
    const rows = [row(1, 0, 0), row(10, 1, T), row(11, 10, T + 100), row(12, 11, T + 200), row(20, 1, T + 50), row(13, 10, T + 300)];
    expect(sorted(treeMembers(rows, [{ pid: 10, startedAt: T - 5 }], 999))).toEqual([10, 11, 12, 13]);
  });

  it("finds what a shell left running after it exited, through the orphan's recorded parent", () => {
    // The shell (10) is gone; the server it started with `start /b` still names 10 as its parent.
    const rows = [row(1, 0, 0), row(11, 10, T + 100), row(12, 11, T + 200)];
    expect(sorted(treeMembers(rows, [{ pid: 10, startedAt: T }], 999))).toEqual([11, 12]);
  });

  it('ignores processes that only share a reused process ID', () => {
    // Shell 10 exited; an unrelated process later got ID 10 and started a child of its own (14). The orphan 11 was
    // created before the new 10, so it is the shell's; 14 is not.
    const rows = [row(10, 1, T + 5000), row(11, 10, T + 100), row(14, 10, T + 6000), row(15, 14, T + 7000)];
    expect(sorted(treeMembers(rows, [{ pid: 10, startedAt: T }], 999))).toEqual([11]);
    // A process created before the shell started cannot be its child, even when it names that ID as its parent.
    expect(treeMembers([row(16, 10, T - 60_000)], [{ pid: 10, startedAt: T }], 999)).toEqual([]);
    // Nor a grandchild created before the child it names.
    expect(sorted(treeMembers([row(11, 10, T + 100), row(17, 11, T + 50)], [{ pid: 10, startedAt: T }], 999))).toEqual([11]);
  });

  it('only takes orphans created while the shell ran, however often its ID was reused since', () => {
    // Found in review: shell 10 exited at T + 500. An hour later another program's launcher got ID 10, started a
    // helper (11) and exited too, so no process holds ID 10 any more. The helper is not ours.
    expect(treeMembers([row(11, 10, T + 3_600_000)], [{ pid: 10, startedAt: T, exitedAt: T + 500 }], 999)).toEqual([]);
    // ID 10 reused 100 ms after the shell exited, inside the clock slack: neither the new 10 nor its child is ours.
    const reused = [row(10, 1, T + 400), row(12, 10, T + 450)];
    expect(treeMembers(reused, [{ pid: 10, startedAt: T, exitedAt: T + 300 }], 999)).toEqual([]);
    // The shell's own orphan, created while it ran, is still found.
    expect(treeMembers([...reused, row(13, 10, T + 200)], [{ pid: 10, startedAt: T, exitedAt: T + 300 }], 999)).toEqual([13]);
  });

  it('trusts a recorded Git Bash ID only for a process our launcher started', () => {
    // Found in the final review: the agent could overwrite the ID file with a program the user started in the meantime.
    const rows = [row(50, 7777, T + 3_600_000), row(51, 50, T + 3_600_100)];
    const forged = { pid: 50, startedAt: T, aliveAt: T + 3_600_500, exitedAt: T + 3_700_000, parentPid: 10 };
    expect(treeMembers(rows, [forged], 999)).toEqual([]);
    // The real shell, started by the launcher (10), still counts.
    expect(sorted(treeMembers([row(50, 10, T + 300), row(51, 50, T + 400)], [{ ...forged, aliveAt: T + 350 }], 999))).toEqual([50, 51]);
  });

  it('does not take an orphan created just before the shell started', () => {
    // Found in the final review: a 2-second margin before the start let a reused ID's earlier child count as ours.
    expect(treeMembers([row(11, 10, T - 1500)], [{ pid: 10, startedAt: T, exitedAt: T + 500 }], 999)).toEqual([]);
    expect(treeMembers([row(11, 10, T + 10)], [{ pid: 10, startedAt: T, exitedAt: T + 500 }], 999)).toEqual([11]);
  });

  it('accepts a root that started late when it is known to have been running later (Git Bash writing its ID)', () => {
    // usr\bin\bash.exe started 5 s after the launcher on a slow machine, then wrote its ID at T + 5100.
    const rows = [row(30, 99, T + 5000), row(31, 30, T + 5050), row(32, 31, T + 5060)];
    expect(sorted(treeMembers(rows, [{ pid: 30, startedAt: T, aliveAt: T + 5100 }], 999))).toEqual([30, 31, 32]);
    // Without that, it would look like a process that reused the ID, and its children would be left alone.
    expect(treeMembers(rows, [{ pid: 30, startedAt: T }], 999)).toEqual([]);
  });

  it('never includes the extension host itself or processes without a creation time', () => {
    const rows = [row(10, 1, T), row(999, 10, T + 10), row(11, 10, NaN)];
    expect(treeMembers(rows, [{ pid: 10, startedAt: T }], 999)).toEqual([10]);
  });

  it('handles several roots from one snapshot without listing a process twice', () => {
    const rows = [row(10, 1, T), row(11, 10, T + 10), row(20, 1, T + 20), row(21, 20, T + 30)];
    const pids = treeMembers(rows, [{ pid: 10, startedAt: T }, { pid: 20, startedAt: T + 20 }, { pid: 10, startedAt: T }], 999);
    expect(sorted(pids)).toEqual([10, 11, 20, 21]);
  });
});

describe('parseSnapshot', () => {
  it('reads "pid ppid created" lines, with Windows file times, and marks unknown creation times', () => {
    // 1764500000000 ms after 1970 is 134089736000000000 in 100-ns intervals after 1601.
    expect(parseSnapshot('4 0 x\r\n1234 4 134089736000000000\r\n\r\nWARNING: noise\n5678 1234 134089736001239999\n')).toEqual([
      { pid: 4, ppid: 0, created: NaN },
      { pid: 1234, ppid: 4, created: 1764500000000 },
      { pid: 5678, ppid: 1234, created: 1764500000123 },
    ]);
  });
});

describe('the process snapshot', () => {
  const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const run = (script: string) =>
    new Promise<string>((resolve, reject) =>
      execFile(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (err, out) => (err ? reject(err) : resolve(out))),
    );
  const bornAt = Date.now() - process.uptime() * 1000;

  // Found in the 0.7.0 review: machines locked down by policy run PowerShell in ConstrainedLanguage mode, which refused
  // the snapshot, so nothing the agent's commands left running was ever stopped there.
  it.skipIf(process.platform !== 'win32').each(['FullLanguage', 'ConstrainedLanguage'])('lists this process with its creation time in %s mode', async (mode) => {
    const rows = parseSnapshot(await run(`$ExecutionContext.SessionState.LanguageMode = '${mode}'; ${SNAPSHOT_SCRIPT}`));
    const self = rows.find((r) => r.pid === process.pid);
    expect(self?.ppid).toBe(process.ppid);
    expect(Math.abs(self!.created - bornAt)).toBeLessThan(5000);
  }, 60_000);
});
