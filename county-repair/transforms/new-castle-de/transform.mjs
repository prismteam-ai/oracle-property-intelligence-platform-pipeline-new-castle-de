#!/usr/bin/env node
// New Castle County, DE: re-mined county Parcels layer -> lexicon per-property directories
// (output contract: build-county-transform/reference/output-contract.md).
//
// Source: repair/new-castle-de/source/rows.ndjson.gz, written by repair/new-castle-de/fetch.mjs from
// https://gis.nccde.org/agsserver/rest/services/BaseMaps/Base_Layers/MapServer/0 (Parcels). Each line
// is one parcel feature plus `source_url`, the exact page request (ArcGIS query with resultOffset)
// that returned it, recorded when the request was made. That request is every entity's
// source_http_request; the parcel id (PRCLID) is the request_identifier.
//
// Data groups written: Seed (address -> parcel) and County (property, address, parcel, lot,
// geometry, current owner as person/company on an undated sales_history, owner mailing address,
// and the buildings of Base_Layers/6: structure, utility, room layouts, built year; see structures.mjs).
// Fields with no lexicon home are left out; see findings.md.
//
// Usage: node transform.mjs <rows.ndjson.gz> <out-dir> [--sample N | --pins a,b,c] [--no-structures] [--no-units]
import { createReadStream, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { link, propertyCore } from '../engine.mjs';
import { loadStructures, addBuildings, UNMAPPED } from './structures.mjs';
import { loadUnits, transformUnit } from './units.mjs';
import { loadAddressPoints, addAddressPoint, loadZoning } from './locations.mjs';
import { loadClasses, loadHistoric, loadFlood, classFields, addFlood } from './enrich.mjs';

const MANIFEST_URL = 'https://lexicon.elephant.xyz/api/manifest';

// The captured request: ArcGIS query URL -> lexicon form (url has no query string).
export function sourceRequest(sourceUrl) {
  const u = new URL(sourceUrl);
  const mv = {};
  for (const [k, v] of u.searchParams) (mv[k] ??= []).push(v);
  return { method: 'GET', url: `${u.origin}${u.pathname}`, multiValueQueryString: mv };
}

const str = (v) => (v == null ? null : String(v).replace(/\s+/g, ' ').trim() || null);
const posInt = (v) => (Number.isInteger(v) && v > 0 ? v : null);
const titleCase = (s) => s.toLowerCase().replace(/(^|[ \-',.])([a-z])/g, (_, p, c) => p + c.toUpperCase());

// PROPCLASS (assessment class) -> property_usage_type. Unknown classes stay null and are counted.
export const USAGE = {
  RESIDENTIAL: 'Residential',
  'EXEMPT RESIDENTIAL': 'Residential',
  APARTMENT: 'Residential',
  COMMERCIAL: 'Commercial',
  'EXEMPT COMMERCIAL': 'Commercial',
  INDUSTRIAL: 'Industrial',
  FARMLAND: 'Agricultural',
  UTILITY: 'Utility',
};

// Owner string (CNTCTLAST) -> company, or "LAST FIRST [MIDDLE]" before the first '&' -> person;
// anything else is not mapped (counted). Same rules as the Nassau transform.
const ORG = /(^\d)|\b(L ?L ?C|INC|CORP|CORPORATION|CO|COMPANY|L ?P|LLP|LTD|TRUST|TRUSTEES?|TR|BANK|ASSN|ASSOC|ASSOCIATES?|REALTY|HOLDINGS?|PROPERTIES|PROPERTY|DEVELOPMENT|DEV|MANAGEMENT|MGMT|GROUP|ENTERPRISES?|PARTNERS|PARTNERSHIP|CHURCH|TEMPLE|CONGREGATION|SOCIETY|FOUNDATION|AUTHORITY|DISTRICT|DIST|TOWN|VILLAGE|CITY|COUNTY|STATE|SCHOOL|UNIVERSITY|COLLEGE|HOSPITAL|CLUB|FUND|INSTITUTE|CENTER|RAILROAD|DEPT|DEPARTMENT|ELECTRIC|GAS|WATER|TELEPHONE|VERIZON|CONDO|CONDOMINIUM|HOMEOWNERS|HOA|ESTATE|ESTATES|SERVICES?|SYSTEMS?|NATIONAL|AMERICA|AMERICAN|UNITED|USA|INTERNATIONAL|INTL|ET AL|MAINTENANCE|CIVIC|COMMUNITY|ASSOCIATION|DELAWARE|DELMARVA|CONECTIV|AMTRAK|CONRAIL|UNKNOWN)\b/;
const NAME_TOKEN = /^[A-Z]+(['\-][A-Z]+)*$/;
const SUFFIX = { JR: 'Jr.', SR: 'Sr.', II: 'II', III: 'III', IV: 'IV' };
export function owner(raw) {
  const name = str(raw);
  if (!name) return null;
  if (ORG.test(name.toUpperCase())) return { kind: 'company', name };
  let suffix = null;
  const t = name.toUpperCase().split('&')[0].replace(/,/g, ' ').replace(/[()]/g, '').trim().split(/\s+/)
    .filter((x) => (SUFFIX[x] && !suffix ? ((suffix = SUFFIX[x]), false) : true));
  if (t.length < 2 || t.length > 3 || !t.every((x) => NAME_TOKEN.test(x))) return null;
  return { kind: 'person', last_name: titleCase(t[0]), first_name: titleCase(t[1]), middle_name: t[2] ? titleCase(t[2]) : null, suffix_name: suffix };
}

// Outer ring of each polygon part -> lexicon polygon points.
function polygons(g) {
  if (!g?.coordinates) return [];
  const parts = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
  return parts.map((p) => p[0].map(([lon, lat]) => ({ latitude: lat, longitude: lon }))).filter((r) => r.length >= 3);
}

const zip5 = (z) => str(z)?.match(/^(\d{5})/)?.[1] ?? null;
const zip4 = (z) => str(z)?.match(/^\d{5}-?(\d{4})$/)?.[1] ?? null;

/**
 * row: one line of rows.ndjson.gz. id: the unique identifier for this record (PRCLID, or a
 * suffixed form for a repeated/blank PRCLID; see main). groups: data-group root CIDs.
 */
export function transformRow(row, id, groups, buildings = null, point = null, zoneAt = null, extra = {}) {
  const p = row.feature.properties;
  const base = { source_http_request: sourceRequest(row.source_url), request_identifier: id };
  const files = {};
  const county = {};
  const seed = {};
  const stats = { owner: null, usage: null };

  const cls = str(p.PROPCLASS);
  stats.usage = cls && !USAGE[cls] ? cls : null;
  const street = str(p.ADDRESS);
  const city = str(p.PROPCITY);
  const state = str(p.PROPSTATE);
  propertyCore({
    files, seed, county, base, parcelId: str(p.PRCLID) ?? id,
    property: {
      property_type: 'LandParcel',
      property_legal_description_text: null,
      ...(cls && USAGE[cls] ? { property_usage_type: USAGE[cls] } : {}),
      ...(str(p.SUBDIV) ? { subdivision: str(p.SUBDIV) } : {}),
    },
    // An address-less parcel keeps unnormalized_address null (the engine still writes the address
    // so the Seed carries this record's own request).
    address: {
      unnormalized_address: street
        ? [street, city, [state, zip5(p.PROPZIP)].filter(Boolean).join(' ')].filter(Boolean).join(', ')
        : null,
      ...(street && city && /^[A-Z\s\-']+$/.test(city) ? { city_name: city } : {}),
      ...(street && zip5(p.PROPZIP) ? { postal_code: zip5(p.PROPZIP) } : {}),
      ...(street && zip4(p.PROPZIP) ? { plus_four_postal_code: zip4(p.PROPZIP) } : {}),
      ...(state && /^[A-Z]{2}$/.test(state) ? { state_code: state } : {}),
      ...(str(p.LOT) ? { lot: str(p.LOT) } : {}),
      ...(str(p.BLOCK) ? { block: str(p.BLOCK) } : {}),
    },
  });

  stats.point = addAddressPoint({ files, county, id, point });
  const zone = point && zoneAt ? zoneAt(point.lon, point.lat) : null;
  if (zone) { files['property.json'].zoning = zone; stats.zoning = true; }
  Object.assign(files['property.json'], classFields(extra.cls), extra.historic ? { historic_designation: true } : {});
  stats.flood = addFlood({ files, county, id, flood: point && extra.floodAt ? extra.floodAt(point.lon, point.lat) : null });

  // Buildings (structures.mjs): structure, utility, room layouts, built year.
  Object.assign(files['property.json'], addBuildings({ files, county, id, buildings }));
  stats.buildings = buildings?.length ?? 0;

  if (typeof p.LOTSZ === 'number' && p.LOTSZ > 0) {
    files['lot.json'] = {
      ...base, lot_size_acre: p.LOTSZ,
      lot_type: null, lot_length_feet: posInt(p.LOTDPTH), lot_width_feet: posInt(p.LOTFRONTAG), lot_area_sqft: null,
      landscaping_features: null, view: null, fencing_type: null, fence_height: null, fence_length: null,
      driveway_material: null, driveway_condition: null, lot_condition_issues: null,
    };
    files['relationship_property_lot.json'] = { from: link('property.json'), to: link('lot.json') };
    county.property_has_lot = link('relationship_property_lot.json');
  }

  const polys = polygons(row.feature.geometry);
  if (polys.length) {
    county.parcel_has_geometry = [];
    polys.forEach((poly, i) => {
      const f = `geometry_${i + 1}.json`;
      files[f] = { ...base, polygon: poly };
      files[`relationship_parcel_geometry_${i + 1}.json`] = { from: link('parcel.json'), to: link(f) };
      county.parcel_has_geometry.push(link(`relationship_parcel_geometry_${i + 1}.json`));
    });
  }

  // Current owner of record: one transfer to that owner, date not in the source.
  const o = owner(p.CNTCTLAST);
  stats.owner = o?.kind ?? (str(p.CNTCTLAST) ? 'unparsed' : 'none');
  if (o) {
    files['sales_history_1.json'] = { ...base, ownership_transfer_date: null };
    files['relationship_property_sales_history_1.json'] = { from: link('property.json'), to: link('sales_history_1.json') };
    county.property_has_sales_history = [link('relationship_property_sales_history_1.json')];
    const f = `${o.kind}_1.json`;
    files[f] = o.kind === 'company'
      ? { ...base, name: o.name, sunbiz_document_number: null }
      : { ...base, first_name: o.first_name, last_name: o.last_name, middle_name: o.middle_name, prefix_name: null,
          suffix_name: o.suffix_name, birth_date: null, us_citizenship_status: null, veteran_status: null };
    files[`relationship_sales_history_${o.kind}_1.json`] = { from: link('sales_history_1.json'), to: link(f) };
    county[`sales_history_has_${o.kind}`] = [link(`relationship_sales_history_${o.kind}_1.json`)];

    const line = [str(p.OWNADDR), str(p.OWNADDR2), str(p.OWNCITY), [str(p.OWNSTATE), str(p.OWNZIP)].filter(Boolean).join(' '), str(p.OWNCOUNTRY)]
      .filter(Boolean).join(', ');
    if (str(p.OWNADDR) || str(p.OWNCITY)) {
      files['address_2.json'] = { ...base, unnormalized_address: line };
      files[`relationship_${o.kind}_mailing_address_1.json`] = { from: link(f), to: link('address_2.json') };
      county[`${o.kind}_has_mailing_address`] = [link(`relationship_${o.kind}_mailing_address_1.json`)];
    }
  }

  files[`${groups.seed}.json`] = { label: 'Seed', relationships: seed };
  files[`${groups.county}.json`] = { label: 'County', relationships: county };
  return { files, stats };
}

// Varied sample: round-robin over (class, tax area, address present, owner kind, multipolygon).
function pickSample(rows, n) {
  const key = (r) => {
    const p = r.feature.properties;
    return [p.PROPCLASS, p.TAXAREA, !!str(p.ADDRESS), owner(p.CNTCTLAST)?.kind ?? 'x', r.feature.geometry?.type].join('|');
  };
  const buckets = new Map();
  for (const r of rows) { const k = key(r); if (!buckets.has(k)) buckets.set(k, []); buckets.get(k).push(r); }
  const lists = [...buckets.values()].sort((a, b) => a.length - b.length); // rare strata first
  const out = [];
  for (let i = 0; out.length < n && lists.some((l) => l.length > i); i++) for (const l of lists) if (l[i] && out.length < n) out.push(l[i]);
  return out;
}

// --- main ---
if (process.argv[1] === import.meta.filename) {
  const [src, out, ...rest] = process.argv.slice(2);
  if (!src || !out) { console.error('usage: node transform.mjs <rows.ndjson.gz> <out-dir> [--sample N | --pins a,b]'); process.exit(1); }
  const opt = (k) => (rest.includes(k) ? rest[rest.indexOf(k) + 1] : null);

  // Data-group root filenames come from the live manifest, never hardcoded.
  const manifest = await (await fetch(MANIFEST_URL)).json();
  const groupCid = (name) => manifest[name]?.ipfsCid ?? (() => { throw new Error(`data group ${name} not in manifest`); })();
  const groups = { seed: groupCid('Seed'), county: groupCid('County') };
  const sourceDir = new URL('../../repair/new-castle-de/source', import.meta.url).pathname;
  const buildingsBy = rest.includes('--no-structures') ? new Map() : await loadStructures(sourceDir);
  const points = await loadAddressPoints(`${sourceDir}/addresses/rows.ndjson.gz`);
  const zoneAt = await loadZoning(sourceDir);
  const classes = await loadClasses(sourceDir); const historic = await loadHistoric(sourceDir); const floodAt = await loadFlood(sourceDir);
  let withBuildings = 0, withPoint = 0, withZoning = 0, withFlood = 0, withClass = 0;

  // Read every row (a full county is ~204k rows; geometry dominates memory, so the sample path
  // keeps rows, the full path streams).
  const sampling = opt('--sample') || opt('--pins');
  const pins = opt('--pins') ? new Set(opt('--pins').split(',')) : null;
  const all = [];
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });

  // Identity: PRCLID is the parcel id. A blank PRCLID becomes NOPRCLID-<NEW_OID>; a repeated one
  // becomes <PRCLID>-DUP<n>-<NEW_OID>. Both are listed in the run summary; none are dropped.
  const seen = new Map(); const renamed = []; const usage = {}; const owners = {};
  let rows = 0, properties = 0, addressless = 0, units = 0;
  const parcelIds = new Set();
  const identify = (r) => {
    const p = r.feature.properties;
    const pid = str(p.PRCLID);
    let id = pid;
    if (!pid) { id = `NOPRCLID-${p.NEW_OID ?? r.page_offset + '-' + r.row_in_page}`; renamed.push({ id, reason: 'blank PRCLID', source_url: r.source_url }); }
    else if (seen.has(pid)) { seen.set(pid, seen.get(pid) + 1); id = `${pid}-DUP${seen.get(pid)}-${p.NEW_OID}`; renamed.push({ id, prclid: pid, reason: 'repeated PRCLID', source_url: r.source_url }); }
    else seen.set(pid, 1);
    return id;
  };
  const emit = (r) => {
    const unit = r.layer != null;
    const id = unit ? str(r.feature.properties.PRCLID) + (r.layer === 'mobile-lots' ? str(r.feature.properties.SUFFIX) : '') : identify(r);
    const { files, stats } = (unit ? transformUnit : transformRow)(r, id, groups, buildingsBy.get(id.slice(0, unit ? 15 : 10)) ?? buildingsBy.get(id), unit ? null : points.get(Number(r.feature.properties.ADDRKY)), zoneAt,
      { cls: classes.get(id.slice(0, unit ? 15 : 10)), historic: historic.has(id.slice(0, 10)), floodAt });
    if (stats.point) withPoint++;
    if (stats.flood) withFlood++;
    if (files['property.json'].property_type !== 'LandParcel' && !unit) withClass++;
    if (stats.zoning) withZoning++;
    if (unit) units++;
    if (stats.buildings) withBuildings++;
    if (stats.usage) usage[stats.usage] = (usage[stats.usage] ?? 0) + 1;
    owners[stats.owner] = (owners[stats.owner] ?? 0) + 1;
    if (files['address.json'].unnormalized_address == null) addressless++;
    const dir = `${out}/${id}/data`;
    mkdirSync(dir, { recursive: true });
    for (const [f, v] of Object.entries(files)) writeFileSync(`${dir}/${f}`, JSON.stringify(v, null, 2) + '\n');
    properties++;
  };

  const rl = createInterface({ input: createReadStream(src).pipe(createGunzip()), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    const r = JSON.parse(line);
    rows++;
    parcelIds.add(str(r.feature.properties.PRCLID));
    if (pins) { if (pins.has(str(r.feature.properties.PRCLID))) all.push(r); }
    else if (sampling) all.push(r);
    else emit(r);
  }
  if (sampling) for (const r of pins ? all : pickSample(all, Number(opt('--sample')))) emit(r);

  // Suffixed unit parcels (units.mjs) after the polygon parcels.
  const unitRows = rest.includes('--no-units') ? new Map() : await loadUnits(new URL('../../repair/new-castle-de/source', import.meta.url).pathname, parcelIds);
  let unitSample = sampling && !pins ? Math.max(1, Math.round(Number(opt('--sample')) / 5)) : Infinity;
  for (const [id, r] of unitRows) {
    if (pins && !pins.has(id)) continue;
    if (unitSample-- <= 0) break;
    emit(r);
  }

  console.log(JSON.stringify({
    source: src, rows_read: rows, properties, units_written: units, unit_parcels_available: unitRows.size, addressless, renamed_ids: renamed.length, renamed: renamed.slice(0, 50),
    unmapped_propclass: usage, owner_kinds: owners,
    structures: { parcels_with_buildings_source: buildingsBy.size, properties_with_buildings: withBuildings, ...(buildingsBy.stats ?? {}), unmapped_values: UNMAPPED },
    address_points: { loaded: points.size, properties_with_point: withPoint },
    zoning: { polygons: zoneAt.sizes, properties_with_zoning: withZoning },
    flood: { polygons: floodAt.sizes, properties_with_flood: withFlood },
    classes: { loaded: classes.size, parcels_typed_from_class: withClass, historic_parcels: historic.size }, seed_group: groups.seed, county_group: groups.county,
  }));
}
