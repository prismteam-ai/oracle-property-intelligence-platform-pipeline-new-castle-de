// Shared part of the county PERMITS transforms (Property_Improvement data group).
//
// A permits transform only (1) reads its permit source and (2) maps each permit to a
// property_improvement record keyed by the county's parcel id. Everything about the property itself
// (parcel, address, property, Seed) is NOT rebuilt here: this module runs the county's own County
// transform (its command line, with its own --pins / --accts option) for the parcels that have
// permits and takes the five identity files it writes. The Seed (the property ID) is therefore
// the one the County group already carries for that parcel, by construction; the runner then
// checks it against the county's exported tables.
//
// Decision 2026-11-14: no contractor, company, person, licence or owner data in a permits group.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { dirname } from 'node:path';
import { link } from './engine.mjs';

export const MANIFEST_URL = 'https://lexicon.elephant.xyz/api/manifest';
export const str = (v) => (v == null ? null : String(v).replace(/\s+/g, ' ').trim() || null);
export const tally = (o, k) => { o[k] = (o[k] ?? 0) + 1; };

export async function groupCids() {
  const manifest = await (await fetch(MANIFEST_URL)).json();
  const cid = (name) => manifest[name]?.ipfsCid ?? (() => { throw new Error(`data group ${name} not in manifest`); })();
  return { seed: cid('Seed'), pi: cid('Property_Improvement') };
}

/** A property_improvement record. Only source values; required keys are always present. */
export function permit({ request, id, number = null, type = null, status = null, action = null, issued = null, completed = null, applied = null, finaled = null, closed = null, fee = null, extra = {} }) {
  if (!request?.url || !id) throw new Error(`permit without request or identifier (${id})`);
  return {
    source_http_request: request,
    request_identifier: String(id),
    permit_number: number,
    improvement_type: type,
    improvement_status: status,
    ...(action ? { improvement_action: action } : {}),
    completion_date: completed,
    contractor_type: null,
    permit_required: true,
    ...(applied ? { application_received_date: applied } : {}),
    ...(issued ? { permit_issue_date: issued } : {}),
    ...(finaled ? { final_inspection_date: finaled } : {}),
    ...(closed ? { permit_close_date: closed } : {}),
    // lexicon: fee is a positive amount with at most 2 decimals; a zero, negative (refund / credit)
    // or sub-cent value is not a fee and is not written
    ...(Number.isFinite(fee) && fee > 0 && Math.abs(Math.round(fee * 100) - fee * 100) < 1e-6 ? { fee } : {}),
    ...extra,
  };
}

const CONTRACTOR_KEYS = /contractor|licen[sc]e|company|owner|applicant|phone|email/i;

/**
 * Write the per-property directories.
 *  out            output directory (properties/)
 *  byParcel       Map(parcel id -> [{ record, sort }]): the permits to write, per parcel id as the
 *                 county transform names its property directories
 *  county         { transform, source, flag ('--pins' | '--accts'), heapGb }: the County transform to run
 *  groups         { seed, pi } data-group CIDs
 *  sample         N (pick a varied sample) or null
 *  features       (id, permits) -> string[] used to pick a varied sample
 * Returns { properties, permits, unjoined: [{id, n}], files, addressless }.
 */
export function writeProperties({ out, byParcel, county, groups, sample = null, features = () => [] }) {
  rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true });
  const tmpRoot = `${dirname(out)}/county-identity.tmp`;
  rmSync(tmpRoot, { recursive: true, force: true });
  const SEED_FILES = ['parcel.json', 'address.json', 'relationship_address_parcel.json', 'property.json', `${groups.seed}.json`];
  let wanted = [...byParcel.keys()].sort();
  if (sample) {
    // varied candidates (3x), the first N that the county transform produces are written
    const cand = wanted.filter((id) => byParcel.get(id).length <= 40).map((id) => [id, new Set(features(id, byParcel.get(id)))]);
    const seen = new Set(); const pick = [];
    while (pick.length < sample * 3 && cand.length) {
      let best = 0, bestScore = -1;
      for (let i = 0; i < cand.length && i < 200000; i++) { let s = 0; for (const f of cand[i][1]) if (!seen.has(f)) s++; if (s > bestScore) { best = i; bestScore = s; } }
      const [id, f] = cand.splice(best, 1)[0]; f.forEach((x) => seen.add(x)); pick.push(id);
    }
    wanted = pick;
  }
  const res = { properties: 0, permits: 0, files: 0, addressless: 0, max_permits_on_a_parcel: 0, unjoined: [] };
  const CHUNK = 20000; // ids per county-transform run: keeps the --pins argument well under the OS argument-size limit
  for (let i = 0; i < wanted.length; i += CHUNK) {
    const ids = wanted.slice(i, i + CHUNK);
    const tmp = `${tmpRoot}/c${i}`;
    execFileSync('node', [`--max-old-space-size=${(county.heapGb ?? 8) * 1024}`, county.transform, county.source, tmp, county.flag ?? '--pins', ids.join(',')],
      { stdio: ['ignore', 'ignore', 'inherit'], maxBuffer: 1 << 28 });
    const made = new Set(existsSync(tmp) ? readdirSync(tmp) : []);
    for (const id of ids) {
      const ps = byParcel.get(id);
      if (!made.has(id)) { if (!sample) res.unjoined.push({ id, n: ps.length }); continue; }
      if (sample && res.properties >= sample) continue;
      const files = {};
      for (const f of SEED_FILES) {
        const p = `${tmp}/${id}/data/${f}`;
        if (!existsSync(p)) throw new Error(`county transform wrote no ${f} for ${id}`);
        files[f] = JSON.parse(readFileSync(p, 'utf8'));
      }
      if (files['address.json'].unnormalized_address == null) res.addressless++;
      const rels = [];
      ps.sort((x, y) => (x.sort < y.sort ? -1 : x.sort > y.sort ? 1 : 0)).forEach(({ record }, k) => {
        const n = k + 1;
        for (const key of Object.keys(record)) if (key !== 'contractor_type' && CONTRACTOR_KEYS.test(key)) throw new Error(`permit ${record.request_identifier} carries ${key}: contractor / owner data is not written`);
        files[`property_improvement_${n}.json`] = record;
        files[`relationship_property_property_improvement_${n}.json`] = { from: link('property.json'), to: link(`property_improvement_${n}.json`) };
        rels.push(link(`relationship_property_property_improvement_${n}.json`));
      });
      files[`${groups.pi}.json`] = { label: 'Property Improvement', relationships: { property_has_property_improvement: rels } };
      const dir = `${out}/${id}/data`; mkdirSync(dir, { recursive: true });
      for (const [f, v] of Object.entries(files)) { writeFileSync(`${dir}/${f}`, JSON.stringify(v) + '\n'); res.files++; }
      res.properties++; res.permits += ps.length; res.max_permits_on_a_parcel = Math.max(res.max_permits_on_a_parcel, ps.length);
    }
    rmSync(tmp, { recursive: true, force: true });
  }
  rmSync(tmpRoot, { recursive: true, force: true });
  return res;
}

/** unjoined.ndjson.gz next to the properties directory. */
export function writeUnjoined(out, rows) {
  writeFileSync(`${dirname(out)}/unjoined.ndjson.gz`, gzipSync(rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '')));
}

/** Distribution of the mapped fields of the permits to be written. */
export function distribution(byParcel) {
  const d = { type: {}, action: {}, status: {}, no_issue_date: 0, no_completion_date: 0, no_permit_number: 0, issue_year_min: null, issue_year_max: null };
  for (const ps of byParcel.values()) for (const { record: r } of ps) {
    tally(d.type, r.improvement_type ?? 'null'); tally(d.action, r.improvement_action ?? 'null'); tally(d.status, r.improvement_status ?? 'null');
    if (!r.permit_issue_date) d.no_issue_date++; else { const y = r.permit_issue_date.slice(0, 4); if (!d.issue_year_min || y < d.issue_year_min) d.issue_year_min = y; if (!d.issue_year_max || y > d.issue_year_max) d.issue_year_max = y; }
    if (!r.completion_date) d.no_completion_date++;
    if (!r.permit_number) d.no_permit_number++;
  }
  return d;
}
