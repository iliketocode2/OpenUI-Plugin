#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const out = join(root, `${pkg.name}-${pkg.version}.vsix`);
const node = process.execPath;
const bin = (name, ...rest) => join(root, 'node_modules', name, ...rest);

function run(label, args) {
  process.stdout.write(`\n> ${label}\n`);
  const r = spawnSync(node, args, { cwd: root, stdio: 'inherit' });
  if (r.status !== 0) {
    process.stderr.write(`${label} failed.\n`);
    process.exit(r.status ?? 1);
  }
}

run('third-party notices are current', [join(root, 'scripts', 'third-party-notices.mjs'), '--check']);
run('production build', [join(root, 'esbuild.mjs'), '--production']);
// The extension's page inside VS Code; README.md (the GitHub page) uses SVG images, which VS Code and vsce refuse.
const readme = 'docs/extension-page.md';
run('package', [bin('@vscode', 'vsce', 'vsce'), 'package', '--readme-path', readme, '--out', out]);

// What is really in the .vsix: `vsce ls` does not apply .vscodeignore to dependencies the way packaging does, so it
// listed files the package left out and missed ones it put in. yauzl comes with @vscode/vsce.
const yauzl = createRequire(bin('@vscode', 'vsce', 'package.json'))('yauzl');
// With OWUI_API_KEY set, each file's packaged content is read too, to check that the key is in none of them.
const key = process.env.OWUI_API_KEY;
const entries = await new Promise((ok, fail) =>
  yauzl.open(out, { lazyEntries: true }, (e, zip) => {
    if (e) return fail(e);
    const names = [];
    zip.on('error', fail);
    zip.on('entry', (entry) => {
      const item = { name: entry.fileName, size: entry.uncompressedSize, leaks: false };
      names.push(item);
      if (!key || entry.fileName.endsWith('/')) return zip.readEntry();
      zip.openReadStream(entry, (err, stream) => {
        if (err) return fail(err);
        const chunks = [];
        stream.on('data', (c) => chunks.push(c));
        stream.on('error', fail);
        stream.on('end', () => {
          item.leaks = Buffer.concat(chunks).includes(Buffer.from(key));
          zip.readEntry();
        });
      });
    });
    zip.on('end', () => ok(names));
    zip.readEntry();
  }),
);
// Inside the package, under extension/; vsce renames the readme, changelog and license.
const listing = entries.filter((e) => e.name.startsWith('extension/')).map((e) => e.name.slice('extension/'.length));
const required = ['package.json', 'readme.md', 'changelog.md', 'LICENSE.txt', 'THIRD_PARTY_NOTICES.md', 'dist/extension.js', 'dist/webview/main.js', 'dist/webview/styles.css', 'media/icon.svg', 'media/icon.png', 'examples/skills/dataviz/SKILL.md', 'examples/skills/dataviz/validate_palette.mjs', 'node_modules/playwright-core/package.json', 'node_modules/playwright-core/lib/coreBundle.js', 'node_modules/playwright-core/LICENSE', 'node_modules/playwright-core/NOTICE'];
const missing = required.filter((f) => !listing.includes(f));
// Source, tests, maps, and dependencies other than playwright-core; of that, the tools the browser tool never loads.
const forbidden = listing.filter(
  (f) => /\.map$|^src\/|^test\/|^webview\/src\/|^\.vscode|^out\/|\.vsix$|node_modules\/(?!playwright-core\/)|playwright-core\/(types|bin)\/|playwright-core\/lib\/(vite|tools|entry)\//.test(f),
);
const unpacked = entries.reduce((sum, e) => sum + e.size, 0);
const size = statSync(out).size;
process.stdout.write(`\n${out}\n${listing.length} files, ${(size / 1024 / 1024).toFixed(1)} MB (${(unpacked / 1024 / 1024).toFixed(1)} MB unpacked)\n`);
if (missing.length) process.stderr.write(`Missing from the package: ${missing.join(', ')}\n`);
if (forbidden.length) process.stderr.write(`Unexpected files in the package: ${forbidden.slice(0, 20).join(', ')}\n`);
if (key) {
  const leaked = entries.filter((e) => e.leaks).map((e) => e.name);
  if (leaked.length) {
    process.stderr.write(`These packaged files contain the OWUI_API_KEY value: ${leaked.join(', ')}\n`);
    process.exit(1);
  }
}
process.exit(missing.length || forbidden.length ? 1 : 0);
