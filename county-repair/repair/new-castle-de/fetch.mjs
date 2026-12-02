#!/usr/bin/env node
// New Castle County, DE: fetch county GIS layers (gis.nccde.org, ArcGIS 11.5, anonymous) into
// repair/new-castle-de/source/<name>/. robots.txt on gis.nccde.org is 404; www3.newcastlede.gov
// (parcel Details, deeds, assessed values) is disallowed by its robots.txt and is not read.
//
// One request at a time, 1.5 s apart; 429/5xx/network errors back off (Retry-After honoured) up to
// 3 retries; 403, HTML or a challenge page stops the run. Each page body is saved gzipped with a
// receipt (exact URL, time, status, content type, bytes, sha256, rows). rows.ndjson.gz holds one line
// per feature: {source_url, fetched_at, page_offset, row_in_page, feature}. source_url is the string
// passed to fetch(), never rebuilt. A rerun reuses a page only when its recorded URL is identical.
//
// Usage: node repair/new-castle-de/fetch.mjs [layer names...]   (default: all)
import { mkdirSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const HERE = import.meta.dirname;
const GIS = 'https://gis.nccde.org/agsserver/rest/services';
const PAGE = 1000;
const FEMA = 'https://hazards.fema.gov/arcgis/rest/services/public/NFHL/MapServer';
const UNIT_WHERE = 'CHAR_LENGTH(PRCLID)>10 OR PRCLID<>PARCELID';
const PAUSE_MS = 1500;
const UA = 'county-repair-job new-castle-de fetch (public county GIS records)';

// parcels keeps the request form of the published County group (geojson, WGS84, NEW_OID,PRCLID order).
export const LAYERS = {
  parcels: { url: `${GIS}/BaseMaps/Base_Layers/MapServer/0`, order: 'NEW_OID,PRCLID', geometry: true, out: 'source' },
  // Suffixed parcels (condo, mobile-home and other units) that have no polygon in Parcels/0: address
  // points (4), unit properties (5) and mobile lots (7), in the request form the live County group used.
  'unit-addresses': { url: `${GIS}/BaseMaps/Base_Layers/MapServer/4`, order: 'OBJECTID', geometry: true, where: UNIT_WHERE },
  'unit-properties': { url: `${GIS}/BaseMaps/Base_Layers/MapServer/5`, order: 'OBJECTID', geometry: true, where: UNIT_WHERE },
  'mobile-lots': { url: `${GIS}/BaseMaps/Base_Layers/MapServer/7`, order: 'OBJECTID', geometry: true },
  structures: { url: `${GIS}/BaseMaps/Base_Layers/MapServer/6`, order: 'OBJECTID' },
  // Every address point (situs coordinates; joined to a parcel by ADDRKY = ADDRKEY) and zoning polygons
  // (unincorporated county and municipal), for point-in-polygon zoning of each address point.
  addresses: { url: `${GIS}/BaseMaps/Base_Layers/MapServer/4`, order: 'OBJECTID', geometry: true },
  'zoning-county': { url: `${GIS}/BaseMaps/Zoning/MapServer/6`, order: 'OBJECTID', geometry: true },
  'zoning-town': { url: `${GIS}/BaseMaps/Zoning/MapServer/4`, order: 'GIS_ADM.TownZoning_Polys.OBJECTID', geometry: true },
  // FEMA National Flood Hazard Layer, New Castle County's FIRM database (DFIRM_ID 10003C): flood hazard
  // zones and FIRM panels, for point-in-polygon flood zone of each address point.
  'flood-zones': { url: `${FEMA}/28`, order: 'OBJECTID', geometry: true, where: "DFIRM_ID LIKE '10003%'", page: 50, extra: { geometryPrecision: '6' } },
  'flood-panels': { url: `${FEMA}/3`, order: 'OBJECTID', geometry: true, where: "DFIRM_ID LIKE '10003%'" },
  // Property class code (Appendix A of the county's GIS data dictionary; the layer's own coded-value
  // domain) of every parcel, and historic district boundaries.
  'parcel-classes': { url: 'https://gis.nccde.org/entserver/rest/services/BaseMaps/NCC_Basemap/MapServer/52', order: 'OBJECTID' },
  'historic-districts': { url: `${GIS}/BaseMaps/Zoning/MapServer/3`, order: 'OBJECTID', geometry: true },
  // Building records by year-built band (CustomMaps/Historic_Properties): the Structures/6 schema with the
  // values written out in words and YEAR_BUILT set. Commercial and residential layers of each band.
  ...Object.fromEntries([1, 2, 4, 5, 7, 8, 10, 11, 13, 14, 16, 17].map((n) => [`buildings-${n}`, { url: `${GIS}/CustomMaps/Historic_Properties/MapServer/${n}`, order: 'OBJECTID' }])),
  ...Object.fromEntries([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((n) => [`permits-${n}`, { url: `${GIS}/CustomMaps/Permits/MapServer/${n}`, order: 'NEW_OID,OBJECTID' }])),
};

export function pageUrl(layer, offset) {
  const q = layer.geometry
    ? { where: layer.where ?? '1=1', outFields: '*', returnGeometry: 'true', outSR: '4326', orderByFields: layer.order, resultOffset: String(offset), resultRecordCount: String(layer.page ?? PAGE), f: 'geojson', ...(layer.extra ?? {}) }
    : { where: '1=1', outFields: '*', returnGeometry: 'false', orderByFields: layer.order, resultOffset: String(offset), resultRecordCount: String(PAGE), f: 'json' };
  return `${layer.url}/query?${new URLSearchParams(q)}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class Stop extends Error {}

async function get(url) {
  for (let attempt = 0; ; attempt++) {
    let res, body, err;
    const requested_at = new Date().toISOString();
    try {
      res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(180_000) });
      body = Buffer.from(await res.arrayBuffer());
    } catch (e) { err = e; }
    const type = res?.headers.get('content-type') ?? '';
    const head = body ? body.subarray(0, 2000).toString('utf8') : '';
    if (res && (res.status === 403 || /html/i.test(type) || /captcha|challenge|access denied/i.test(head))) throw new Stop(`stopped: ${res.status} ${type} at ${url}`);
    let json;
    if (res?.ok) {
      try { json = JSON.parse(body.toString('utf8')); } catch { err = new Error('response is not JSON'); }
      if (json?.error) err = new Error(`ArcGIS error ${json.error.code}: ${json.error.message}`);
    }
    if (res?.ok && json && !err) return { json, body, receipt: { url, requested_at, status: res.status, content_type: type, bytes: body.length, sha256: createHash('sha256').update(body).digest('hex'), retries: attempt } };
    if (attempt >= 3) throw new Stop(`gave up: ${res?.status ?? ''} ${err?.message ?? ''} at ${url}`);
    const after = Number(res?.headers.get('retry-after'));
    const wait = after > 0 ? after * 1000 : 5000 * 2 ** attempt;
    console.error(`retry ${attempt + 1}/3 in ${wait / 1000}s: ${res?.status ?? ''} ${err?.message ?? ''}`);
    await sleep(wait);
  }
}

async function fetchLayer(name, layer) {
  const dir = `${HERE}/${layer.out ?? `source/${name}`}`;
  mkdirSync(`${dir}/pages`, { recursive: true });
  const { json: c } = await get(`${layer.url}/query?${new URLSearchParams({ where: layer.where ?? '1=1', returnCountOnly: 'true', f: 'json' })}`);
  await sleep(PAUSE_MS);
  const lines = []; const seen = new Set(); let dups = 0, fetched = 0;
  const size = layer.page ?? PAGE;
  for (let offset = 0; offset < c.count; offset += size) {
    const url = pageUrl(layer, offset);
    const file = `${dir}/pages/${String(offset / size).padStart(5, '0')}`;
    let body, receipt;
    if (existsSync(`${file}.meta.json`) && JSON.parse(readFileSync(`${file}.meta.json`, 'utf8')).url === url) {
      receipt = JSON.parse(readFileSync(`${file}.meta.json`, 'utf8'));
      body = gunzipSync(readFileSync(`${file}.json.gz`));
      if (createHash('sha256').update(body).digest('hex') !== receipt.sha256) throw new Stop(`sha256 mismatch on saved page ${file}`);
    } else {
      ({ body, receipt } = await get(url));
      fetched++;
      await sleep(PAUSE_MS);
    }
    const page = JSON.parse(body.toString('utf8'));
    const feats = page.features ?? [];
    receipt.rows = feats.length;
    writeFileSync(`${file}.json.gz`, gzipSync(body));
    writeFileSync(`${file}.meta.json`, JSON.stringify(receipt) + '\n');
    feats.forEach((feature, i) => {
      const a = feature.properties ?? feature.attributes;
      const key = layer.order.split(',').map((k) => a[k]).join('|');
      if (seen.has(key)) dups++; else seen.add(key);
      lines.push(JSON.stringify({ source_url: url, fetched_at: receipt.requested_at, page_offset: offset, row_in_page: i, feature }));
    });
    if (!feats.length) break;
  }
  // gzip members of 50,000 lines each (one string for 585k permit rows exceeds V8's limit); readers
  // decompress concatenated members as one stream
  const parts = [];
  for (let i = 0; i < lines.length; i += 50_000) parts.push(gzipSync(lines.slice(i, i + 50_000).join('\n') + '\n'));
  writeFileSync(`${dir}/rows.ndjson.gz`, Buffer.concat(parts));
  const summary = { layer: layer.url, reported: c.count, rows: lines.length, duplicate_order_keys: dups, pages_fetched: fetched, finished_at: new Date().toISOString() };
  writeFileSync(`${dir}/summary.json`, JSON.stringify(summary, null, 2) + '\n');
  console.log(name, JSON.stringify(summary));
  if (lines.length !== c.count || dups) throw new Stop(`${name}: ${lines.length} rows vs ${c.count} reported, ${dups} duplicate keys`);
}

if (process.argv[1] === import.meta.filename) {
  const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(LAYERS);
  for (const n of names) {
    if (!LAYERS[n]) { console.error(`unknown layer ${n}`); process.exit(1); }
    try { await fetchLayer(n, LAYERS[n]); } catch (e) { console.error(e.message); process.exitCode = 2; if (!(e instanceof Stop)) throw e; }
  }
}
