#!/usr/bin/env node
// Tests the packaged extension, not the development build: unpacks the .vsix that `npm run package` made, launches the
// browser tool's Playwright from the unpacked copy (the package leaves parts of playwright-core out), then runs the VS
// Code integration tests against the unpacked extension. A file missing from the package fails here, not for users.
import { spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const vsix = resolve(process.argv[2] ?? join(root, `${pkg.name}-${pkg.version}.vsix`));
if (!existsSync(vsix)) {
  console.error(`${vsix} not found. Run npm run package first.`);
  process.exit(1);
}

// yauzl comes with @vscode/vsce (a dev dependency), so this needs nothing extra.
const yauzl = createRequire(createRequire(import.meta.url).resolve('@vscode/vsce/package.json'))('yauzl');

async function unzip(file, into) {
  const zip = await new Promise((ok, fail) => yauzl.open(file, { lazyEntries: true }, (e, z) => (e ? fail(e) : ok(z))));
  await new Promise((ok, fail) => {
    zip.on('error', fail);
    zip.on('end', ok);
    zip.on('entry', async (entry) => {
      try {
        const target = resolve(into, entry.fileName);
        if (!target.startsWith(resolve(into) + sep)) throw new Error(`Unsafe path in the package: ${entry.fileName}`);
        if (entry.fileName.endsWith('/')) {
          await mkdir(target, { recursive: true });
        } else {
          await mkdir(dirname(target), { recursive: true });
          const stream = await new Promise((ok2, fail2) => zip.openReadStream(entry, (e, s) => (e ? fail2(e) : ok2(s))));
          await pipeline(stream, createWriteStream(target));
        }
        zip.readEntry();
      } catch (e) {
        fail(e);
      }
    });
    zip.readEntry();
  });
}

const work = await mkdtemp(join(tmpdir(), 'owui-agent-vsix-'));
let code = 1;
try {
  await unzip(vsix, work);
  const extension = join(work, 'extension');
  console.log(`Unpacked ${vsix} to ${extension}`);

  // The browser tool, from the packaged playwright-core: launch the installed Chrome or Edge and take a screenshot.
  const playwright = createRequire(join(extension, 'package.json'))('playwright-core');
  let launched = false;
  const failures = [];
  for (const channel of ['chrome', 'msedge']) {
    let browser;
    try {
      browser = await playwright.chromium.launch({ channel, headless: true });
    } catch (e) {
      const message = String(e instanceof Error ? e.message : e).split('\n')[0];
      // Only a browser that is not installed is a reason to try the next one; anything else (a file the package left
      // out, for example) is what this check is for.
      if (!/doesn't exist|is not found|not installed|ENOENT/i.test(message)) throw new Error(`The packaged playwright-core could not launch ${channel}: ${message}`);
      failures.push(`${channel}: ${message}`);
      continue;
    }
    try {
      const page = await browser.newPage();
      await page.setContent('<h1>packaged</h1>');
      const png = await page.screenshot();
      if (png.length < 100) throw new Error('empty screenshot');
      console.log(`Packaged playwright-core drove ${channel}: OK`);
      launched = true;
    } finally {
      await browser.close();
    }
    break;
  }
  if (!launched) {
    if (process.env.CI) throw new Error(`No Chrome or Edge to test the packaged browser tool with (${failures.join('; ')}).`);
    console.warn(`No Chrome or Edge found, so the packaged browser tool was not checked (${failures.join('; ')}).`);
  }

  // The integration tests, against the unpacked extension instead of the repository.
  const r = spawnSync(process.execPath, [join(root, 'test', 'integration', 'run.mjs')], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, OWUI_TEST_EXTENSION_PATH: extension },
  });
  code = r.status ?? 1;
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  code = 1;
} finally {
  await rm(work, { recursive: true, force: true }).catch(() => undefined);
}
process.exit(code);
