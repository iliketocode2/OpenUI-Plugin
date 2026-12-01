import MarkdownIt from 'markdown-it';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import go from 'highlight.js/lib/languages/go';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import kotlin from 'highlight.js/lib/languages/kotlin';
import markdown from 'highlight.js/lib/languages/markdown';
import php from 'highlight.js/lib/languages/php';
import plaintext from 'highlight.js/lib/languages/plaintext';
import powershell from 'highlight.js/lib/languages/powershell';
import python from 'highlight.js/lib/languages/python';
import ruby from 'highlight.js/lib/languages/ruby';
import rust from 'highlight.js/lib/languages/rust';
import shell from 'highlight.js/lib/languages/shell';
import sql from 'highlight.js/lib/languages/sql';
import swift from 'highlight.js/lib/languages/swift';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

const languages = {
  bash, c, cpp, csharp, css, diff, dockerfile, go, ini, java, javascript, json, kotlin, markdown,
  php, plaintext, powershell, python, ruby, rust, shell, sql, swift, typescript, xml, yaml,
};
for (const [name, lang] of Object.entries(languages)) hljs.registerLanguage(name, lang);

const md: InstanceType<typeof MarkdownIt> = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: false,
  highlight(code, lang) {
    const language = lang && hljs.getLanguage(lang) ? lang : undefined;
    const body = language ? hljs.highlight(code, { language, ignoreIllegals: true }).value : md.utils.escapeHtml(code);
    const label = lang ? `<span class="code-lang">${md.utils.escapeHtml(lang)}</span>` : '';
    // Inside the <pre>: markdown-it only keeps highlighter output that starts with one. The model's own text cannot
    // make these buttons (html is off, so any tag it writes is shown as text); the page acts only on these.
    blockIndex++;
    // No buttons on an empty block (Insert would only delete the selection), or on a block the answer was cut off in
    // (stopped or interrupted mid-block): its code is incomplete.
    const actions = codeActions && code.trim() !== '' && !(cutOffBlock === blockIndex) ? codeActionsFor(lang) : '';
    return `<pre class="code">${label}${actions}<code class="hljs">${body}</code></pre>`;
  },
});
md.disable(['image']);

// The model writes these links. Keep web, mail, in-page and relative ones; a command:, vscode: or other scheme stays
// plain text. A click is checked again before anything opens.
const defaultValidateLink = md.validateLink.bind(md);
md.validateLink = (url) => defaultValidateLink(url) && (/^(https?:|mailto:|#)/i.test(url.trim()) || !/^[a-z][a-z0-9+.-]*:/i.test(url.trim()));

/** Set while one render runs: whether its code blocks get Copy and Insert at cursor buttons, the number of the fenced
 * block being rendered, and which one (if any) the text ended inside of. */
let codeActions = false;
let blockIndex = 0;
let cutOffBlock = 0;

/** The buttons for one block. Each accessible name starts with the visible label (so voice control finds it) and says
 * which kind of code it is, as an answer often has several blocks. */
function codeActionsFor(lang: string): string {
  const kind = lang ? `${md.utils.escapeHtml(lang)} code` : 'code';
  return (
    '<span class="code-actions">' +
    `<button type="button" class="code-action" data-code-action="copy" aria-label="Copy ${kind}">Copy</button>` +
    `<button type="button" class="code-action" data-code-action="insert" aria-label="Insert at cursor: ${kind}, into the editor">Insert at cursor</button>` +
    '</span>'
  );
}

/** `codeActions` adds Copy and Insert at cursor to fenced code blocks: for a finished answer, not one still streaming. */
export function renderMarkdown(text: string, opts: { codeActions?: boolean } = {}): string {
  codeActions = !!opts.codeActions;
  blockIndex = 0;
  const closed = closeOpenFence(text);
  cutOffBlock = closed.cutOff;
  try {
    return md.render(closed.text);
  } finally {
    codeActions = false;
  }
}

/** The code of the block a code action button belongs to, as written (no highlighting markup), without the line break
 * Markdown keeps at its end: inserted in the middle of a line, it would split the line. */
export function codeOf(button: Element): string | undefined {
  const code = button.closest('pre')?.querySelector('code')?.textContent;
  return code === undefined || code === null ? undefined : code.replace(/\r?\n$/, '');
}

/** Closes a fence the text ends inside of (an answer still streaming, or cut off), so the rest is not shown as code.
 * `cutOff` is the number of that block among the fenced ones, or 0. */
function closeOpenFence(text: string): { text: string; cutOff: number } {
  // Any indentation: a fence inside a list item is indented 4 or more spaces, and is still rendered as a fenced block,
  // so counting only the ones at the margin would point the cut-off at the wrong block.
  const fences = text.match(/^[ \t]*(```|~~~)/gm);
  if (!fences || fences.length % 2 === 0) return { text, cutOff: 0 };
  return { text: `${text}\n${fences[fences.length - 1]!.trim()}`, cutOff: Math.ceil(fences.length / 2) };
}
