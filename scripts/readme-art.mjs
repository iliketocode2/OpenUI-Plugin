#!/usr/bin/env node
// Draws the README's logo (assets/logo.svg). The diagram comes from assets/how-it-works.puml (scripts/readme-diagram.mjs)
// and the screenshots from scripts/readme-shots.mjs. Usage: node scripts/readme-art.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets');
fs.mkdirSync(OUT, { recursive: true });

const SANS = "ui-sans-serif, -apple-system, 'Segoe UI', Inter, Roboto, Helvetica, Arial, sans-serif";

/** The chat bubble with ">UI" from the extension's icon (assets/icon.svg, without its plate), drawn in that
 * icon's 256-unit grid scaled to `size`, with the grid's top-left corner at x, y. */
function logo(x, y, size) {
  const s = size / 256;
  return `<g transform="translate(${x} ${y}) scale(${s})">
    <path d="M56 68h144a20 20 0 0 1 20 20v76a20 20 0 0 1-20 20h-84l-36 30v-30h-24a20 20 0 0 1-20-20V88a20 20 0 0 1 20-20z" fill="#2f8cff"/>
    <g fill="none" stroke="#ffffff" stroke-width="14" stroke-linecap="round" stroke-linejoin="round"><path d="M66 106l20 18-20 18"/><path d="M110 104v24a17 17 0 0 0 34 0v-24"/><path d="M174 104v41"/></g>
  </g>`;
}

/** The logo at the top of the README: the extension's icon and its name in white on the icon's navy plate.
 * One version for every theme: a light/dark pair follows the operating system's color scheme, not GitHub's theme
 * setting, so a transparent logo could show dark text on GitHub's dark page. */
function logoMark() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="760" height="200" viewBox="0 0 760 200" role="img" aria-label="OWUI Agent">
  <defs>
    <linearGradient id="plate" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#1f2a44"/>
      <stop offset="1" stop-color="#0f1626"/>
    </linearGradient>
  </defs>
  <rect width="760" height="200" rx="36" fill="url(#plate)"/>
  ${logo(15, 1, 180)}
  <text x="194" y="128" font-family="${SANS}" font-size="92" font-weight="700" letter-spacing="-3" fill="#ffffff">OWUI Agent</text>
</svg>
`;
}

fs.writeFileSync(path.join(OUT, 'logo.svg'), logoMark());
console.log('wrote assets/logo.svg');
