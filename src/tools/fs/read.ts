import { readdir, readFile, stat } from 'node:fs/promises';
import { fail, ok, type Tool, type ToolContext, type ToolResult } from '../types';
import { realPath } from '../../workspace/paths';
import { decodeUtf8 } from './diffing';

const DEFAULT_LIMIT = 2000;
const MAX_LINE = 2000;
const MAX_ENTRIES = 500;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|ico)$/i;

interface ReadArgs {
  path: string;
  offset?: number;
  limit?: number;
}

export const readFileTool: Tool<ReadArgs> = {
  name: 'read_file',
  category: 'read',
  description: 'Read a text file as numbered lines; use offset/limit for large files. On a directory, lists its entries (directories end with "/").',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Relative to the workspace root, or absolute.' },
      offset: { type: 'integer', minimum: 1, description: 'First line (1-based).' },
      limit: { type: 'integer', minimum: 1, description: `Lines to read (default ${DEFAULT_LIMIT}).` },
    },
    required: ['path'],
  },
  title: (a) => `Read ${a.path}`,
  async prepare(args, ctx) {
    const target = ctx.paths.resolve(args.path);
    return {
      access: { kind: 'read', paths: [target] },
      card: { title: `Read ${target.display}` },
      async execute() {
        // Reading such a file needs the user's approval; once given, edit_file may look into it too.
        if (target.zone === 'outside' || target.sensitive) ctx.approvedReads?.add(realPath(target.absolute));
        let st;
        try {
          st = await stat(target.absolute);
        } catch {
          return fail(`File not found: ${target.display}. Use glob to find the right path.`);
        }
        if (st.isDirectory()) return listDirectory(target.absolute, target.display, ctx);
        if (IMAGE_EXT.test(target.absolute)) return fail(`${target.display} is an image. ${ctx.modelVision ? 'Use view_image to look at it.' : 'The selected model cannot see images.'}`);
        if (st.size > 20 * 1024 * 1024) return fail(`${target.display} is ${(st.size / 1024 / 1024).toFixed(1)} MB; too large to read. Use grep to search it.`);
        const buf = await readFile(target.absolute);
        if (buf.subarray(0, 8000).includes(0)) return fail(`${target.display} looks like a binary file.`);
        const decoded = decodeUtf8(buf);
        const text = (decoded ?? buf.toString('utf8')).replace(/^﻿/, '');
        // Tell the model now, rather than at its first edit, that this file can't be changed.
        const notUtf8 = decoded === undefined ? `[${target.display} is not UTF-8 text; characters shown as � differ in the file, and write_file and edit_file refuse to change it.]\n` : '';
        const lines = text.split(/\r?\n/);
        if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
        const start = Math.max(1, args.offset ?? 1);
        const limit = args.limit ?? DEFAULT_LIMIT;
        const last = Math.min(lines.length, start + limit - 1);
        if (!lines.length || (lines.length === 1 && lines[0] === '')) {
          ctx.update({ title: `Read ${target.display} — empty file` });
          return ok('(empty file)');
        }
        if (start > lines.length) return fail(`${target.display} has only ${lines.length} lines; offset ${start} is past the end.`);
        // Stop at a whole line once the output budget is used, so the continuation offset below is exact.
        const width = String(last).length;
        const out: string[] = [];
        let used = 0;
        for (let n = start; n <= last; n++) {
          const l = lines[n - 1]!;
          const row = `${String(n).padStart(width)}\t${l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)}… [line truncated]` : l}`;
          if (out.length && used + row.length + 1 > ctx.settings.maxOutputChars) break;
          out.push(row);
          used += row.length + 1;
        }
        const end = start + out.length - 1;
        const body = out.join('\n');
        const range = start === 1 && end === lines.length ? `${lines.length} lines` : `lines ${start}–${end} of ${lines.length}`;
        ctx.update({ title: `Read ${target.display} — ${range}` });
        const more = end < lines.length ? `\n[${lines.length - end} more lines; continue with offset=${end + 1}]` : '';
        return ok(`${notUtf8}${body}${more}`);
      },
    };
  },
};

async function listDirectory(absolute: string, display: string, ctx: ToolContext): Promise<ToolResult> {
  let entries;
  try {
    entries = await readdir(absolute, { withFileTypes: true });
  } catch {
    return fail(`Directory not found: ${display}`);
  }
  const rows = entries
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    .sort((a, b) => Number(b.endsWith('/')) - Number(a.endsWith('/')) || a.localeCompare(b));
  const shown = rows.slice(0, MAX_ENTRIES);
  ctx.update({ title: `List ${display} — ${rows.length} entries` });
  const extra = rows.length > shown.length ? `\n[${rows.length - shown.length} more entries not shown]` : '';
  return ok(shown.length ? `${shown.join('\n')}${extra}` : '(empty directory)');
}
