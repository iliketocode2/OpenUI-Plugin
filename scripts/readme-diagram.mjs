#!/usr/bin/env node
// Renders every assets/<name>.puml to assets/<name>-light.svg and <name>-dark.svg with the public PlantUML server
// (only the diagram text is sent; nothing is installed). GitHub can't render PlantUML in a README itself.
// Usage: node scripts/readme-diagram.mjs [name ...]   (no names: every diagram)
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const assets = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets');
const SERVER = 'https://www.plantuml.com/plantuml/svg/';
// Both diagrams are laid out left to right and come back well over this wide; a squashed render is far narrower.
const MIN_WIDTH = 800;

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

const names = process.argv.slice(2).length
  ? process.argv.slice(2)
  : readdirSync(assets).filter((f) => f.endsWith('.puml')).map((f) => f.slice(0, -'.puml'.length));

for (const diagram of names) {
  const source = readFileSync(path.join(assets, `${diagram}.puml`), 'utf8');
  for (const [name, dark] of [['light', 0], ['dark', 1]]) {
    const text = source.replace(/^@startuml.*$/m, (line) => `${line}\n!$DARK = ${dark}`);
    // The public server sometimes returns the same diagram squashed into a narrow column (its instances seem to
    // differ), without any error, so a render that is far too narrow is requested again.
    let svg = '';
    let width = 0;
    for (let attempt = 1; attempt <= 6 && width < MIN_WIDTH; attempt++) {
      const res = await fetch(SERVER + encode(text), { headers: { 'User-Agent': 'readme-diagram-script' } });
      svg = await res.text();
      if (!res.ok || !svg.includes('<svg') || /Syntax Error|Cannot find/i.test(svg)) {
        throw new Error(`PlantUML could not render the ${name} ${diagram} diagram (HTTP ${res.status}): ${svg.slice(0, 300)}`);
      }
      width = Number(/width="(\d+)px"/.exec(svg)?.[1] ?? 0);
    }
    if (width < MIN_WIDTH) {
      throw new Error(`The ${name} ${diagram} diagram kept coming back only ${width}px wide; try again later, or check assets/${diagram}.puml.`);
    }
    writeFileSync(path.join(assets, `${diagram}-${name}.svg`), svg);
    console.log(`wrote assets/${diagram}-${name}.svg (${width}px)`);
  }
}
