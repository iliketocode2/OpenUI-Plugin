import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { realPath } from '../../workspace/paths';
import { fail, ok, type Tool, type ToolContext, type ToolResult } from '../types';
import { changeSummary, computeDiff, countLines, decodeUtf8, plural } from './diffing';

/** The file's text, or undefined when it does not exist. Throws for folders and for files that are not UTF-8,
 * because decoding them as UTF-8 and writing them back would silently replace every non-UTF-8 character. */
async function readExisting(file: string, display: string): Promise<string | undefined> {
  let buf;
  try {
    const st = await stat(file);
    if (!st.isFile()) throw new Error(`${display} is not a file`);
    buf = await readFile(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  const text = decodeUtf8(buf);
  if (text === undefined) {
    throw new Error(`${display} is not UTF-8 text (it may be binary, or use an encoding such as Windows-1252 or UTF-16), so it can't be changed safely: writing it back would corrupt every character that isn't UTF-8. Ask the user to convert it to UTF-8 or to make this change themselves.`);
  }
  return text;
}

const BOM = '﻿';

/** Writing a file that is open with unsaved changes would make VS Code report a conflict on the next save, and the
 * user could keep their version without noticing that it discards the agent's change (or the reverse). */
function unsavedChanges(ctx: ToolContext, target: { absolute: string; display: string }): ToolResult | undefined {
  if (!ctx.hasUnsavedChanges?.(target.absolute)) return undefined;
  return fail(`${target.display} has unsaved changes in an editor. Ask the user to save or discard them, then read the file again and retry.`);
}

function usesCrlf(text: string): boolean {
  return /\r\n/.test(text) && !/(^|[^\r])\n/.test(text);
}

function toCrlf(text: string): string {
  return text.replace(/\r?\n/g, '\r\n');
}

interface WriteArgs {
  path: string;
  content: string;
}

export const writeFileTool: Tool<WriteArgs> = {
  name: 'write_file',
  category: 'edit',
  description:
    'Create or completely overwrite a file, creating parent folders. Prefer edit_file for small changes. To create several files, call write_file for each of them in the same turn.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Relative to the workspace root, or absolute.' },
      content: { type: 'string', description: 'The complete file content.' },
    },
    required: ['path', 'content'],
  },
  title: (a) => `Write ${a.path}`,
  async prepare(args, ctx) {
    const target = ctx.paths.resolve(args.path);
    // A write outside the workspace or to a file with secrets always asks the user. Until then the model may not learn
    // anything about that path ("is not a file", "not UTF-8", no permission, open in an editor), so those errors wait
    // until after the approval, unless the user already let read_file read it.
    const guarded = (target.zone === 'outside' || target.sensitive) && !ctx.approvedReads?.has(realPath(target.absolute));
    const unsaved = unsavedChanges(ctx, target);
    if (unsaved && !guarded) return unsaved;
    const existing = await readExisting(target.absolute, target.display).catch((e: Error) => e);
    if (existing instanceof Error && !guarded) return fail(existing.message);
    const unreadable = existing instanceof Error ? existing : undefined;
    const before = existing instanceof Error ? undefined : existing;
    let content = before !== undefined && usesCrlf(before) && !args.content.includes('\r\n') ? toCrlf(args.content) : args.content;
    // read_file hides a byte order mark, so the model never sends one; keep the file's.
    if (before?.startsWith(BOM) && !content.startsWith(BOM)) content = BOM + content;
    const lines = countLines(content);
    const diff = before === undefined ? computeDiff('', content) : computeDiff(before, content);
    // The card is shown to the user, not the model, so it may say what is wrong.
    const title = unreadable
      ? `Write ${target.display} — will fail: ${unreadable.message.split('. ')[0]}`
      : before === undefined
        ? `Write ${target.display} — ${plural(lines, 'line')}`
        : `Write ${target.display} — ${changeSummary(diff)}`;
    return {
      access: { kind: 'write', paths: [target] },
      card: { title, diff: diff.unified },
      preview: { absolute: target.absolute, display: target.display, before: before ?? '', after: content },
      async execute() {
        if (unreadable) return fail(unreadable.message);
        // The file can change while the approval is open; overwriting it would silently discard that work.
        const current = await readExisting(target.absolute, target.display);
        if (current !== before) {
          return fail(
            before === undefined
              ? `${target.display} was created on disk since the write was prepared. Read it and retry.`
              : `${target.display} changed on disk since the write was prepared. Read it again and retry.`,
          );
        }
        const unsavedNow = unsavedChanges(ctx, target);
        if (unsavedNow) return unsavedNow;
        await ctx.beforeWrite(target.absolute);
        await mkdir(path.dirname(target.absolute), { recursive: true });
        await writeFile(target.absolute, content, 'utf8');
        await ctx.afterWrite(target.absolute);
        return ok(before === undefined ? `Created ${target.display} (${plural(lines, 'line')}).` : `Overwrote ${target.display} (${plural(lines, 'line')}; ${changeSummary(diff).toLowerCase()}).`);
      },
    };
  },
};

interface EditArgs {
  path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}

function numbered(lines: string[], from: number): string {
  const width = String(from + lines.length).length;
  return lines.map((l, i) => `${String(from + i).padStart(width)}\t${l}`).join('\n');
}

function excerpt(text: string, around: number[], radius = 6): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.length <= 300) return numbered(lines, 1);
  const parts: string[] = [];
  for (const line of around.slice(0, 5)) {
    const start = Math.max(1, line - radius);
    parts.push(numbered(lines.slice(start - 1, line + radius), start));
  }
  if (!parts.length) parts.push(`${numbered(lines.slice(0, 150), 1)}\n… [${lines.length - 150} more lines; use read_file with offset]`);
  return parts.join('\n…\n');
}

function findAll(haystack: string, needle: string): number[] {
  const out: number[] = [];
  let i = haystack.indexOf(needle);
  while (i !== -1) {
    out.push(i);
    i = haystack.indexOf(needle, i + needle.length);
  }
  return out;
}

function closestLines(text: string, needle: string): number[] {
  const first = needle.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).find((l) => l.length > 3);
  if (!first) return [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const hits: number[] = [];
  lines.forEach((l, i) => {
    if (l.trim() === first || (first.length > 12 && l.includes(first.slice(0, Math.min(40, first.length))))) hits.push(i + 1);
  });
  return hits;
}

export const editFileTool: Tool<EditArgs> = {
  name: 'edit_file',
  category: 'edit',
  description:
    'Replace exact text in a file. old_string must match exactly, including whitespace, and occur once unless replace_all is true; include enough surrounding lines to make it unique.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      old_string: { type: 'string' },
      new_string: { type: 'string' },
      replace_all: { type: 'boolean' },
    },
    required: ['path', 'old_string', 'new_string'],
  },
  title: (a) => `Edit ${a.path}`,
  async prepare(args, ctx) {
    const target = ctx.paths.resolve(args.path);
    // Preparing an edit reads the file before anyone approves, and its errors ("not found", "occurs 3 times, lines …")
    // would tell the model what a file outside the workspace or with secrets contains, one guess at a time, without a
    // single prompt. So such a file is not looked at, not even whether it exists, until the user let read_file read it.
    if ((target.zone === 'outside' || target.sensitive) && !ctx.approvedReads?.has(realPath(target.absolute))) {
      return fail(
        `To edit ${target.display}, read it first with read_file, which asks the user because the file is ${target.zone === 'outside' ? 'outside the workspace' : 'one that may hold secrets'}. edit_file does not look into it before then.`,
      );
    }
    const unsaved = unsavedChanges(ctx, target);
    if (unsaved) return unsaved;
    const before = await readExisting(target.absolute, target.display).catch((e: Error) => e);
    if (before instanceof Error) return fail(before.message);
    if (before === undefined) return fail(`File not found: ${target.display}. Use write_file to create a new file.`);
    if (!args.old_string) return fail('old_string is empty. To create or replace a whole file, use write_file.');
    if (args.old_string === args.new_string) return fail('old_string and new_string are identical; nothing to change.');
    let oldStr = args.old_string;
    let newStr = args.new_string;
    let hits = findAll(before, oldStr);
    if (!hits.length && before.includes('\r\n') && !oldStr.includes('\r\n')) {
      oldStr = toCrlf(oldStr);
      newStr = toCrlf(newStr);
      hits = findAll(before, oldStr);
    }
    // These errors reach the model before any approval, so they may only quote files it could read without asking.
    const quote = (text: string) => (target.zone !== 'outside' && !target.sensitive ? text : '\nRead the file with read_file (this needs the user\'s approval) and retry.');
    if (!hits.length) {
      return fail(
        `old_string was not found in ${target.display}. It must match exactly, including whitespace.${quote(` Current content:\n${excerpt(before, closestLines(before, args.old_string))}`)}`,
      );
    }
    if (hits.length > 1 && !args.replace_all) {
      const lineNos = hits.map((h) => lineOf(before, h));
      return fail(
        `old_string occurs ${hits.length} times in ${target.display} (lines ${lineNos.join(', ')}). Add surrounding lines to make it unique, or set replace_all to true.${quote(`\n${excerpt(before, lineNos, 3)}`)}`,
      );
    }
    const after = args.replace_all ? before.split(oldStr).join(newStr) : before.slice(0, hits[0]!) + newStr + before.slice(hits[0]! + oldStr.length);
    const diff = computeDiff(before, after);
    const summary = changeSummary(diff);
    return {
      access: { kind: 'write', paths: [target] },
      card: { title: `Edit ${target.display} — ${summary}`, diff: diff.unified, summary },
      preview: { absolute: target.absolute, display: target.display, before, after },
      async execute() {
        const current = await readExisting(target.absolute, target.display).catch(() => undefined);
        if (current !== before) return fail(`${target.display} changed on disk since the edit was prepared. Read it again and retry.`);
        const unsavedNow = unsavedChanges(ctx, target);
        if (unsavedNow) return unsavedNow;
        await ctx.beforeWrite(target.absolute);
        await writeFile(target.absolute, after, 'utf8');
        await ctx.afterWrite(target.absolute);
        const count = args.replace_all ? ` (${hits.length} occurrence${hits.length === 1 ? '' : 's'})` : '';
        return ok(`Edited ${target.display}${count}: ${summary.toLowerCase()}.`);
      },
    };
  },
};
