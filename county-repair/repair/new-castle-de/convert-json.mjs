#!/usr/bin/env node
// Writes repair/<slug>/convert-full.json (the shape publish.mjs reads) from a convert-chain.sh run.
// Usage: node repair/new-castle-de/convert-json.mjs new-castle-de|new-castle-de-permits
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
const slug = process.argv[2];
const REPO = new URL('../../', import.meta.url).pathname;
const W = `${REPO}repair/${slug}/convert-full`;
const cfg = JSON.parse(readFileSync(`${REPO}config/transforms.json`, 'utf8'))[slug];
const t = JSON.parse(readFileSync(`${W}/transform.json`, 'utf8'));
const h = JSON.parse(readFileSync(`${W}/hash.json`, 'utf8'));
const x = JSON.parse(readFileSync(`${W}/export.json`, 'utf8'));
if (!h.ok || h.failed?.length || h.succeeded !== h.properties) throw new Error('hash did not succeed for every property');
const tables = readdirSync(`${W}/tables`).filter((f) => f !== 'tables.car');
const out = {
  county: slug, submission: cfg.submission, mode: 'full', started_at: statSync(`${W}/transform.json`).mtime.toISOString(),
  stages: {
    source: { file: `${REPO}repair/${slug}/source/${cfg.source.file}`, url: cfg.source.url },
    transform: t,
    car: { ok: true, root: h.car.root, file: `${W}/county.car`, blocks: h.car.blocks, layout: 'packed', data_groups: h.data_groups, packed: h.packed, not_packed: h.not_packed,
      summary: readFileSync(`${W}/car-validate.log`, 'utf8').trim().split('\n').slice(-1)[0] },
    tables: { root: x.root, tables, missing: [] },
  },
  ok: true, note: 'Built by repair/new-castle-de/convert-chain.sh with Elephant CLI 2 (build 94db3af): transform, flatten, packed hash, CAR validate, export-tables.',
  finished_at: new Date().toISOString(),
};
writeFileSync(`${REPO}repair/${slug}/convert-full.json`, JSON.stringify(out, null, 2) + '\n');
console.log(`${slug}: ${t.properties} properties, CAR ${h.car.root}, tables ${x.root}`);
