#!/usr/bin/env node
// Renders assets/how-it-works.puml to assets/how-it-works-light.svg and how-it-works-dark.svg with the public PlantUML
// server (only the diagram text is sent; nothing is installed). GitHub can't render PlantUML in a README itself.
// Usage: node scripts/readme-diagram.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const assets = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets');
const SERVER = 'https://www.plantuml.com/plantuml/svg/';

/** PlantUML's text encoding: raw deflate, then base64 with its own alphabet. */
function encode(text) {
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_';
  const data = deflateRawSync(Buffer.from(text, 'utf8'), { level: 9 });
  let out = '';
  for (let i = 0; i < data.length; i += 3) {
    const [b1, b2 = 0, b3 = 0] = [data[i], data[i + 1], data[i + 2]];
    out += alphabet[b1 >> 2] + alphabet[((b1 & 0x3) << 4) | (b2 >> 4)] + alphabet[((b2 & 0xf) << 2) | (b3 >> 6)] + alphabet[b3 & 0x3f];
  }
  return out;
}

const source = readFileSync(path.join(assets, 'how-it-works.puml'), 'utf8');
for (const [name, dark] of [['light', 0], ['dark', 1]]) {
  const text = source.replace(/^@startuml.*$/m, (line) => `${line}\n!$DARK = ${dark}`);
  // The public server sometimes returns the same diagram squashed into a narrow column (its instances seem to differ),
  // without any error, so a render that is far too narrow is requested again.
  let svg = '';
  let width = 0;
  for (let attempt = 1; attempt <= 6 && width < 800; attempt++) {
    const res = await fetch(SERVER + encode(text), { headers: { 'User-Agent': 'readme-diagram-script' } });
    svg = await res.text();
    if (!res.ok || !svg.includes('<svg') || /Syntax Error|Cannot find/i.test(svg)) {
      throw new Error(`PlantUML could not render the ${name} diagram (HTTP ${res.status}): ${svg.slice(0, 300)}`);
    }
    width = Number(/width="(\d+)px"/.exec(svg)?.[1] ?? 0);
  }
  if (width < 800) throw new Error(`The ${name} diagram kept coming back only ${width}px wide; try again later, or check assets/how-it-works.puml.`);
  writeFileSync(path.join(assets, `how-it-works-${name}.svg`), svg);
  console.log(`wrote assets/how-it-works-${name}.svg`);
}
