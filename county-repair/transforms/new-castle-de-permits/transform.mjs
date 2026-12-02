#!/usr/bin/env node
// New Castle County, DE, building permits: county GIS permit layers -> lexicon per-property
// directories for the Property_Improvement data group.
//
// Source: https://gis.nccde.org/agsserver/rest/services/CustomMaps/Permits/MapServer, fetched by
// repair/new-castle-de/fetch.mjs into source/permits-<n>/rows.ndjson.gz. Layer 3 is the county's
// full permit table (Closed / Open / Stop Work, 1998-06 to date, with application, issue, final and
// status fields); it is the record of each permit. Layers 0, 1, 2, 4, 5 and 11 (open, expired, new
// construction, ADU subsets) add only permits layer 3 does not hold. Layers 6-10 are parcel hold /
// release flags, not permits, and are not written. Unincorporated county plus the municipalities
// whose permits the county issues; Wilmington, Newark and other self-permitting towns are not in it.
//
// request_identifier = APNO (trimmed). Parcel: PRCLID (the County group's parcel id).
// Not written by decision (2026-11-14): owner (CNTCTLAST), contractor (CONTNAME, CONTRACTORNAME,
// CONTID). Declared valuation (DECLVLTN), certificate-of-occupancy date (COODTTM), expiry (EXPDTTM)
// and free-text COMMENTS have no lexicon field; the type is never read from COMMENTS.
// Usage: node transform.mjs <source dir> <out-dir> [--sample N]
import { createReadStream, existsSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { groupCids, permit, writeProperties, writeUnjoined, distribution, str, tally } from '../permits-common.mjs';

const HERE = import.meta.dirname;
// Epoch ms -> the calendar date in Delaware (America/New_York).
const DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
const day = (ms) => (Number.isFinite(ms) && ms > 0 ? DAY.format(new Date(ms)) : null);

// APDESC (the permit template's description) -> improvement_type. Any other TMPLTYPE USE permit
// (certificates of use, temporary events and sales) -> AdministrativeApproval.
export const TYPE = {
  'HVAC PERMIT': 'MechanicalHVAC',
  'PLUMBING PERMIT': 'Plumbing',
  'RESIDENTIAL ADDITION': 'BuildingAddition',
  'RESIDENTIAL DETACHED ADDITION': 'BuildingAddition',
  'COMMERCIAL TENANT FITOUT': 'CommercialConstruction',
  'COMMERCIAL BUILDING PERMIT': 'CommercialConstruction',
  'SINGLE FAMILY DWELLING': 'ResidentialConstruction',
  'SINGLE FAMILY BY HOMEOWNER': 'ResidentialConstruction',
  'MULTI-FAMILY RESIDENTIAL': 'ResidentialConstruction',
  'MODULAR HOME': 'ResidentialConstruction',
  'RESIDENTIAL RENOVATION/REPAIR': 'ResidentialConstruction',
  'DEMOLITION PERMIT': 'Demolition',
  'PRIVATE RESIDENT POOL/HOT TUB': 'PoolSpaInstallation',
  'PUBLIC POOL': 'PoolSpaInstallation',
  'MOBILE HOME PAD': 'MobileHomeRV',
  'MANUFACTURED HOME': 'MobileHomeRV',
  'TRAILER OR MOBILE UNIT': 'MobileHomeRV',
  'SEWER CONNECTION PERMIT': 'UtilitiesConnection',
  // scope not stated by one trade or structure type: the general type
  'SIGN PERMIT': 'GeneralBuilding',
  'RES PLUMB & HEAT REPLACEMENT': 'GeneralBuilding',
  'FARM STRUCTURE OR BUILDING': 'GeneralBuilding',
  'GOING OUT OF BUSINESS PERMIT': 'AdministrativeApproval',
  'ASSEMBLY USE BUILDING': 'AdministrativeApproval',
  'LINES AND GRADES': 'SiteDevelopment',
};
// Subset-layer APTYPE (layers 0, 1, 2, 4, 5, 11) -> improvement_type, for permits not in layer 3.
export const APTYPE = {
  HVAC: 'MechanicalHVAC', PLUMBING: 'Plumbing', RESADDTN: 'BuildingAddition', COMMFITOUT: 'CommercialConstruction',
  COMMBLDG: 'CommercialConstruction', SIGN: 'GeneralBuilding', 'SFD DEVEL': 'ResidentialConstruction', 'SFD NONDEV': 'ResidentialConstruction',
  'MULTI RES': 'ResidentialConstruction', DEMOLITION: 'Demolition', POOLPRVATE: 'PoolSpaInstallation', POOLPUBLIC: 'PoolSpaInstallation',
};
// WORKTYPE -> improvement_action.
export const ACTION = {
  'NEW CONSTRUCTION': 'New', 'NEW BUILDING': 'New', REPLACEMENT: 'Replacement', 'BUILDING ADDITION': 'Addition',
  'RESIDENTIAL DETACHED ADDTN': 'Addition', 'TENANT FITOUT': 'Alteration', 'BUILDING RENOVATION': 'Alteration',
};
// STAT -> improvement_status. An Open permit with an issue date is Permitted, without one Planned.
const status = (stat, issued) => (stat === 'Closed' ? 'Completed' : stat === 'Stop Work' ? 'OnHold' : stat === 'Open' ? (issued ? 'Permitted' : 'Planned') : null);

const SUBSET_LAYERS = [0, 1, 11, 2, 4, 5];
const requestOf = (() => {
  const cache = new Map();
  return (url) => {
    let r = cache.get(url);
    if (!r) { const u = new URL(url); const mv = {}; for (const [k, v] of u.searchParams) (mv[k] ??= []).push(v); r = { method: 'GET', url: `${u.origin}${u.pathname}`, multiValueQueryString: mv }; cache.set(url, r); }
    return r;
  };
})();

async function* rows(file) {
  for await (const l of createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity })) if (l) yield JSON.parse(l);
}

if (process.argv[1] === import.meta.filename) {
  const [src, out, ...rest] = process.argv.slice(2);
  if (!src || !out) { console.error('usage: node transform.mjs <source dir> <out-dir> [--sample N]'); process.exit(1); }
  const sample = rest.includes('--sample') ? Number(rest[rest.indexOf('--sample') + 1]) : null;
  const groups = await groupCids();

  const byParcel = new Map(); const unjoined = []; const drop = { no_parcel: 0, no_permit_number: 0 };
  const held = new Set(); const ids = new Map(); const unmapped = { APDESC: {}, APTYPE: {}, WORKTYPE: {}, STAT: {} };
  const counts = { layer3_rows: 0, layer3_repeated_rows: 0, subset_rows: 0, subset_added: 0, subset_already_in_layer3: 0 };
  const add = (a, url, layer, record) => {
    const pid = str(a.PRCLID);
    const num = str(a.APNO);
    if (!num) { drop.no_permit_number++; unjoined.push({ layer, parcel: pid, reason: 'no_permit_number' }); return; }
    if (!pid) { drop.no_parcel++; unjoined.push({ layer, permit: num, reason: 'no_parcel' }); return; }
    // one APNO on several rows of a parcel: keep request_identifier unique per property
    const seen = ids.get(`${pid}|${num}`) ?? 0; ids.set(`${pid}|${num}`, seen + 1);
    const id = seen ? `${num}-${a.APKEY ?? seen}` : num;
    const r = record(id, num);
    (byParcel.get(pid) ?? byParcel.set(pid, []).get(pid)).push({ record: r, sort: `${r.permit_issue_date ?? r.application_received_date ?? ''}|${id}` });
  };

  // 1. layer 3: the permit table. It repeats a permit once per unit of its parcel (identical rows but
  // for the row ids); one record is kept per (PRCLID, APNO, APKEY), the first row.
  const kept = new Set();
  for await (const r of rows(`${src}/permits-3/rows.ndjson.gz`)) {
    const a = r.feature.attributes; counts.layer3_rows++;
    const once = `${str(a.PRCLID)}|${str(a.APNO)}|${a.APKEY ?? ''}`;
    if (kept.has(once)) { counts.layer3_repeated_rows++; continue; }
    kept.add(once);
    held.add(`${str(a.PRCLID)}|${str(a.APNO)}`);
    const desc = str(a.APDESC), stat = str(a.STAT), work = str(a.WORKTYPE);
    const type = TYPE[desc] ?? (str(a.TMPLTYPE) === 'USE' ? 'AdministrativeApproval' : null);
    if (!type && desc) tally(unmapped.APDESC, desc);
    if (work && !ACTION[work]) tally(unmapped.WORKTYPE, work);
    const issued = day(a.ISSDTTM);
    const st = status(stat, issued);
    if (!st && stat) tally(unmapped.STAT, stat);
    add(a, r.source_url, 3, (id, num) => permit({
      request: requestOf(r.source_url), id, number: num, type, action: ACTION[work] ?? null, status: st,
      applied: day(a.APDTTM), issued, finaled: day(a.FINDTTM), completed: st === 'Completed' ? day(a.FINDTTM) : null,
    }));
  }
  // 2. subset layers: only permits layer 3 does not hold
  for (const n of SUBSET_LAYERS) {
    const file = `${src}/permits-${n}/rows.ndjson.gz`;
    if (!existsSync(file)) throw new Error(`missing ${file}`);
    for await (const r of rows(file)) {
      const a = r.feature.attributes; counts.subset_rows++;
      const k = `${str(a.PRCLID)}|${str(a.APNO)}`;
      if (held.has(k)) { counts.subset_already_in_layer3++; continue; }
      held.add(k); counts.subset_added++;
      const t = APTYPE[str(a.APTYPE)] ?? null;
      if (!t && str(a.APTYPE)) tally(unmapped.APTYPE, str(a.APTYPE));
      // ISSDTTM is a date string (MM/DD/YYYY) on layer 2 and epoch ms elsewhere
      const iss = typeof a.ISSDTTM === 'string' ? a.ISSDTTM.replace(/^(\d\d)\/(\d\d)\/(\d{4})$/, '$3-$1-$2') : day(a.ISSDTTM);
      const issued = /^\d{4}-\d\d-\d\d$/.test(iss ?? '') ? iss : null;
      // open-permit layers: issued and open; other subsets state no status
      const st = [0, 1, 11].includes(n) ? (issued ? 'Permitted' : 'Planned') : null;
      add(a, r.source_url, n, (id, num) => permit({ request: requestOf(r.source_url), id, number: num, type: t, status: st, applied: day(a.APDTTM), issued }));
    }
  }

  const dist = distribution(byParcel);
  const res = writeProperties({
    out, byParcel, groups, sample,
    county: { transform: path.resolve(HERE, '../new-castle-de/transform.mjs'), source: path.resolve(HERE, '../../repair/new-castle-de/source/rows.ndjson.gz'), flag: '--pins', heapGb: 12 },
    features: (id, ps) => ps.flatMap(({ record: r }) => [`type:${r.improvement_type}`, `action:${r.improvement_action}`, `status:${r.improvement_status}`, `issued:${!!r.permit_issue_date}`, `n:${Math.min(ps.length, 5)}`]),
  });
  let notInCounty = 0;
  for (const x of res.unjoined) { notInCounty += x.n; unjoined.push({ parcel: x.id, permits: x.n, reason: 'parcel_not_in_county_parcels_layer' }); }
  writeUnjoined(out, unjoined);
  const candidates = [...byParcel.values()].reduce((s, l) => s + l.length, 0) + drop.no_parcel + drop.no_permit_number;
  const dropped = drop.no_parcel + drop.no_permit_number + notInCounty;
  console.log(JSON.stringify({
    source: src, ...counts, candidates,
    permits_joined: sample ? null : candidates - dropped, permits_unjoined: sample ? null : dropped,
    unjoined_by_reason: sample ? null : { ...drop, parcel_not_in_county_parcels_layer: notInCounty },
    join_rate_pct: sample ? null : Number((((candidates - dropped) / candidates) * 100).toFixed(3)),
    parcels_with_permits: byParcel.size, properties: res.properties, permits: res.permits, max_permits_on_a_parcel: res.max_permits_on_a_parcel, files: res.files,
    addressless_parcels: res.addressless, unmapped,
    coverage: { jurisdictions_included: ['New Castle County permit system (unincorporated county and the towns it permits), 1998-06 to date'], not_covered: ['Wilmington', 'Newark', 'other municipalities that issue their own permits'] },
    all_candidates: dist, seed_group: groups.seed, property_improvement_group: groups.pi,
  }));
}
