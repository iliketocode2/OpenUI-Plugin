import { structuredPatch } from 'diff';

export interface DiffSummary {
  unified: string;
  added: number;
  removed: number;
  /** Set when the change was too large to diff in time: the line counts before and after, instead of a diff. */
  rewrite?: { before: number; after: number };
}

const MAX_DIFF_LINES = 400;
// A diff of two large, very different files can take minutes and blocks the extension host (and so all of VS
// Code's extensions) while it runs. Past these limits the change is summarized by line counts instead.
const MAX_EDIT_LENGTH = 5000;
const DIFF_TIMEOUT_MS = 1500;

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The file's text, keeping a byte order mark, or undefined when the bytes are not valid UTF-8. */
export function decodeUtf8(buf: Uint8Array): string | undefined {
  try {
    return utf8.decode(buf);
  } catch {
    return undefined;
  }
}

export function computeDiff(before: string, after: string, context = 3): DiffSummary {
  const a = before.replace(/\r\n/g, '\n');
  const b = after.replace(/\r\n/g, '\n');
  // A new or emptied file needs no search, however large; the limits below would only hide its lines.
  if (!a !== !b) return oneSided(a ? a : b, a ? '-' : '+');
  const patch = structuredPatch('a', 'b', a, b, undefined, undefined, { context, maxEditLength: MAX_EDIT_LENGTH, timeout: DIFF_TIMEOUT_MS });
  if (!patch) {
    const rewrite = { before: countLines(a), after: countLines(b) };
    return { unified: `… Too large to show as a diff: ${plural(rewrite.before, 'line')} before, ${plural(rewrite.after, 'line')} after. Open the change in the diff view to compare.`, added: rewrite.after, removed: rewrite.before, rewrite };
  }
  let added = 0;
  let removed = 0;
  const lines: string[] = [];
  for (const h of patch.hunks) {
    lines.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`);
    for (const l of h.lines) {
      if (l.startsWith('+')) added++;
      else if (l.startsWith('-')) removed++;
      if (!l.startsWith('\\')) lines.push(l);
    }
  }
  const unified = lines.length > MAX_DIFF_LINES ? [...lines.slice(0, MAX_DIFF_LINES), `… ${lines.length - MAX_DIFF_LINES} more diff lines`].join('\n') : lines.join('\n');
  return { unified, added, removed };
}

function oneSided(text: string, sign: '+' | '-'): DiffSummary {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const n = lines.length;
  // The same output as structuredPatch, which starts both sides at line 1.
  const header = sign === '+' ? `@@ -1,0 +1,${n} @@` : `@@ -1,${n} +1,0 @@`;
  const total = n + 1;
  const shown = [header, ...lines.slice(0, MAX_DIFF_LINES - 1).map((l) => sign + l)];
  const unified = total > MAX_DIFF_LINES ? [...shown, `… ${total - MAX_DIFF_LINES} more diff lines`].join('\n') : shown.join('\n');
  return { unified, added: sign === '+' ? n : 0, removed: sign === '-' ? n : 0 };
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

export function changeSummary(d: DiffSummary): string {
  if (d.rewrite) return `Rewrote ${plural(d.rewrite.before, 'line')} as ${plural(d.rewrite.after, 'line')}`;
  if (!d.added && !d.removed) return 'No changes';
  const parts: string[] = [];
  if (d.added) parts.push(`Added ${plural(d.added, 'line')}`);
  if (d.removed) parts.push(`${d.added ? 'removed' : 'Removed'} ${plural(d.removed, 'line')}`);
  return parts.join(', ');
}

export function countLines(text: string): number {
  if (!text) return 0;
  const n = text.split(/\r?\n/).length;
  return /\r?\n$/.test(text) ? n - 1 : n;
}
