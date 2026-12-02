#!/usr/bin/env node
// Elephant CLI 2 reads a property's files at the top of its folder; the transforms write <id>/data/.
// Moves <dir>/<id>/data/* to <dir>/<id>/ and removes data/. Usage: node flatten.mjs <properties dir>
import { readdirSync, renameSync, rmdirSync, existsSync } from 'node:fs';
const dir = process.argv[2];
let n = 0;
for (const id of readdirSync(dir)) {
  const d = `${dir}/${id}/data`;
  if (!existsSync(d)) continue;
  for (const f of readdirSync(d)) renameSync(`${d}/${f}`, `${dir}/${id}/${f}`);
  rmdirSync(d); n++;
}
console.log(`flattened ${n} properties`);
