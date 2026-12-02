// New Castle County, DE: suffixed tax parcels (condominium, mobile-home and other units, PRCLID =
// 10-digit parcel + 5-character suffix) that have no polygon in Parcels/0. Same sources and request
// form as the live County group: Base_Layers/4 address points and /5 unit properties (where
// CHAR_LENGTH(PRCLID)>10 OR PRCLID<>PARCELID) and /7 mobile lots (PRCLID + SUFFIX). A unit is taken
// from the first of 4, 5, 7 that lists it; a PRCLID already in Parcels/0 is not a unit.
// Written: property (type from the suffix letter), parcel, address (situs, point coordinates, unit
// designator), buildings from Structures/6 when listed, Seed. No owner, lot polygon or geometry:
// these layers carry none.
import { createReadStream, existsSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { propertyCore } from '../engine.mjs';
import { sourceRequest } from './transform.mjs';
import { addBuildings } from './structures.mjs';
import { classFields, addFlood } from './enrich.mjs';

const str = (v) => (v == null ? null : String(v).replace(/\s+/g, ' ').trim() || null);
// Suffix letter -> property_type. C condominium, M mobile home; the county publishes no meaning for
// the other letters (L, T, U, I, X), so those are a Unit.
const TYPE = { C: 'Condominium', M: 'MobileHome' };
const UNIT = /^(?:APT|UNIT|STE|LOT|TRLR|#)\s*(.+)$/i;

/** Rows of the unit layers, one per unit PRCLID not in `parcels` (a Set), in layer order. */
export async function loadUnits(dir, parcels) {
  const out = new Map();
  for (const name of ['unit-addresses', 'unit-properties', 'mobile-lots']) {
    const file = `${dir}/${name}/rows.ndjson.gz`;
    if (!existsSync(file)) throw new Error(`unit source missing: ${file}`);
    for await (const l of createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity })) {
      if (!l) continue;
      const r = JSON.parse(l);
      const a = r.feature.properties;
      const id = name === 'mobile-lots' ? (str(a.PRCLID) ?? '') + (str(a.SUFFIX) ?? '') : str(a.PRCLID);
      if (!id || id.length !== 15 || parcels.has(id) || out.has(id)) continue;
      out.set(id, { ...r, layer: name });
    }
  }
  return out;
}

export function transformUnit(row, id, groups, buildings = null, _point = null, zoneAt = null, extra = {}) {
  const a = row.feature.properties;
  const base = { source_http_request: sourceRequest(row.source_url), request_identifier: id };
  const files = {}; const county = {}; const seed = {};
  const street = str(a.ADDRESS);
  const city = str(a.CITY);
  const zip = Number.isInteger(a.ZIPCODE) ? String(a.ZIPCODE).padStart(5, '0') : null;
  const [lon, lat] = row.feature.geometry?.type === 'Point' ? row.feature.geometry.coordinates : [];
  const unit = str(a.STSUB2)?.match(UNIT)?.[1] ?? null;
  propertyCore({
    files, seed, county, base, parcelId: id,
    property: { property_type: TYPE[id[10]] ?? 'Unit', property_legal_description_text: null },
    address: {
      unnormalized_address: street ? [street, city, ['DE', zip].filter(Boolean).join(' ')].filter(Boolean).join(', ') : null,
      ...(street && city && /^[A-Z\s\-']+$/.test(city) ? { city_name: city } : {}),
      ...(street && zip ? { postal_code: zip } : {}),
      ...(street ? { state_code: 'DE' } : {}),
      ...(street && unit ? { unit_identifier: unit } : {}),
      ...(street && Number.isFinite(lat) && Number.isFinite(lon) ? { latitude: lat, longitude: lon } : {}),
      ...(str(a.LOT_NUM) ? { lot: str(a.LOT_NUM) } : {}),
    },
  });
  const zone = zoneAt && Number.isFinite(lat) && Number.isFinite(lon) ? zoneAt(lon, lat) : null;
  if (zone) files['property.json'].zoning = zone;
  // a unit's class (e.g. 070 residential condo) adds to the suffix type; the suffix keeps property_type
  const { property_type: _t, ...cls } = classFields(extra.cls);
  Object.assign(files['property.json'], cls, extra.historic ? { historic_designation: true } : {});
  const flood = addFlood({ files, county, id, flood: extra.floodAt && Number.isFinite(lat) && Number.isFinite(lon) ? extra.floodAt(lon, lat) : null });
  Object.assign(files['property.json'], addBuildings({ files, county, id, buildings }));
  files[`${groups.seed}.json`] = { label: 'Seed', relationships: seed };
  files[`${groups.county}.json`] = { label: 'County', relationships: county };
  return { files, stats: { owner: 'none', usage: null, buildings: buildings?.length ?? 0, zoning: !!zone, flood } };
}
