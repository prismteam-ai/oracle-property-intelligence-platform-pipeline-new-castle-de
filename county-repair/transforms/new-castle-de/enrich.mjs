// New Castle County, DE: property class, historic district and FEMA flood zone.
//  - Class: NCC_Basemap/52 PROP_CLASS (source/parcel-classes), the county's property class code per
//    parcel (Appendix A of its GIS data dictionary). Sets property_type, number_of_units,
//    number_of_units_type, structure_form, ownership_estate_type and build_status only where the class
//    states them (SFD = single family dwelling, 2FAM / 3FAM, MH = mobile home, condo, vacant land).
//  - Historic district: Zoning/3 historic overlay rows (source/historic-districts) list their parcel;
//    a listed parcel gets historic_designation true. Unlisted parcels get no value.
//  - Flood: FEMA National Flood Hazard Layer for DFIRM 10003C (source/flood-zones, flood-panels). The
//    zone and panel containing the parcel's county address point become a flood_storm_information
//    record carrying the FEMA zone page request. flood_insurance_required is FEMA's SFHA flag (zones A
//    and V: purchase is mandatory for federally backed mortgages).
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { link } from '../engine.mjs';
import { sourceRequest } from './transform.mjs';
import { inside, polygons } from './locations.mjs';

const str = (v) => (v == null ? null : String(v).replace(/\s+/g, ' ').trim() || null);
async function* rows(file) {
  for await (const l of createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity })) if (l) yield JSON.parse(l);
}

// Appendix A code -> property fields.
export function classFields(code) {
  const c = Number(code);
  if (!Number.isInteger(c)) return {};
  if (c === 0) return { property_type: 'VacantLand', build_status: 'VacantLand' };
  if (c >= 11 && c <= 16) return { property_type: 'SingleFamily', structure_form: 'SingleFamilyDetached', number_of_units: 1, number_of_units_type: 'One' };
  if (c >= 21 && c <= 26) return { property_type: '2Units', structure_form: 'Duplex', number_of_units: 2, number_of_units_type: 'Two' };
  if (c >= 31 && c <= 36) return { property_type: '3Units', structure_form: 'Triplex', number_of_units: 3, number_of_units_type: 'Three' };
  if (c >= 51 && c <= 55) return { property_type: 'MobileHome', structure_form: 'ManufacturedHomeOnLand' };
  if (c >= 61 && c <= 65) return { property_type: 'MobileHome' };
  if (c === 66) return { property_type: 'MobileHome', structure_form: 'ManufacturedHomeInPark' };
  if (c === 70) return { property_type: 'Condominium', ownership_estate_type: 'Condominium' };
  if (c === 101) return { property_type: 'MultiFamilyLessThan10', structure_form: 'MultiFamilyLessThan10' };
  if (c >= 111 && c <= 113) return { property_type: 'Apartment' };
  return {};
}

/** Map(PRCLID -> class code) */
export async function loadClasses(sourceDir) {
  const by = new Map();
  for await (const r of rows(`${sourceDir}/parcel-classes/rows.ndjson.gz`)) {
    const a = r.feature.attributes; const id = str(a.PRCLID); const c = str(a.PROP_CLASS);
    if (id && c) by.set(id, c);
  }
  return by;
}

/** Set of parcel ids in a historic overlay */
export async function loadHistoric(sourceDir) {
  const ids = new Set();
  for await (const r of rows(`${sourceDir}/historic-districts/rows.ndjson.gz`)) { const id = str(r.feature.properties.PARCELID); if (id) ids.add(id); }
  return ids;
}

const day = (ms) => (Number.isFinite(ms) && ms > 0 && ms < 4102444800000 ? new Date(ms).toISOString().slice(0, 10) : null);
/** (lon, lat) -> { zone, url, version, sfha, panel, effective } or null */
export async function loadFlood(sourceDir) {
  const zoneRows = [];
  const urls = new Map();
  for await (const r of rows(`${sourceDir}/flood-zones/rows.ndjson.gz`)) urls.set(r.feature.properties.OBJECTID, r.source_url);
  const zones = await polygons(`${sourceDir}/flood-zones/rows.ndjson.gz`, (p) => (str(p.FLD_ZONE) ? { zone: str(p.FLD_ZONE), subtype: str(p.ZONE_SUBTY), sfha: p.SFHA_TF === 'T', version: str(p.VERSION_ID), url: urls.get(p.OBJECTID) } : null));
  const panels = await polygons(`${sourceDir}/flood-panels/rows.ndjson.gz`, (p) => (str(p.FIRM_PAN) ? { panel: str(p.FIRM_PAN), effective: day(p.EFF_DATE) } : null));
  const find = (list, x, y) => list.find((p) => x >= p.box[0] && x <= p.box[2] && y >= p.box[1] && y <= p.box[3] && inside(p.rs, x, y))?.zone ?? null;
  const at = (lon, lat) => { const z = find(zones, lon, lat); if (!z) return null; const p = find(panels, lon, lat); return { ...z, panel: p?.panel ?? null, effective: p?.effective ?? null }; };
  at.sizes = { zones: zones.length, panels: panels.length };
  return at;
}

export function addFlood({ files, county, id, flood }) {
  if (!flood) return false;
  files['flood_storm_information.json'] = {
    source_http_request: sourceRequest(flood.url), request_identifier: id,
    community_id: null, panel_number: flood.panel, map_version: flood.version, effective_date: flood.effective,
    evacuation_zone: null, flood_zone: flood.zone, flood_insurance_required: flood.sfha, fema_search_url: null,
  };
  files['relationship_property_flood_storm_information.json'] = { from: link('property.json'), to: link('flood_storm_information.json') };
  county.property_has_flood_storm_information = link('relationship_property_flood_storm_information.json');
  return true;
}
