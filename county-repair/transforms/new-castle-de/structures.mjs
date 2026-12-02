// New Castle County, DE: building records, joined to the parcel by parcel id (with suffix). Sources
// (fetch.mjs): the worded building layers CustomMaps/Historic_Properties (source/buildings-*: one
// layer per year-built band and use, values in words, YEAR_BUILT set) and Base_Layers/6 "Structures"
// (source/structures: the same schema with two-letter codes, decoded from the pairs both list; see
// loadStructures). Every record written from a building row carries that row's own page request.
//
// Outlines on one parcel often repeat the same assessment attributes, so rows are merged on their
// attribute values (one building per distinct set). One building: property -> structure, utility,
// room layouts. Several: property -> Building layout i -> structure i and room layouts; utility from
// the first building.
import { createReadStream, readdirSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { link } from '../engine.mjs';
import { sourceRequest } from './transform.mjs';

const str = (v) => (v == null ? null : String(v).replace(/\s+/g, ' ').trim() || null);
const int = (v) => (Number.isInteger(v) && v > 0 && v < 200 ? v : null);
const year = (v) => (Number.isInteger(v) && v >= 1700 && v <= 2027 ? v : null);
const nulls = (keys) => Object.fromEntries(keys.map((k) => [k, null]));
export const UNMAPPED = {};
const tally = (k, v) => { (UNMAPPED[k] ??= {})[v] = (UNMAPPED[k][v] ?? 0) + 1; };

const STRUCTURE_REQUIRED = [
  'architectural_style_type', 'attachment_type', 'exterior_wall_material_primary', 'exterior_wall_material_secondary',
  'exterior_wall_condition', 'exterior_wall_insulation_type', 'flooring_material_primary', 'flooring_material_secondary',
  'subfloor_material', 'flooring_condition', 'interior_wall_structure_material', 'interior_wall_surface_material_primary',
  'interior_wall_surface_material_secondary', 'interior_wall_finish_primary', 'interior_wall_finish_secondary',
  'interior_wall_condition', 'roof_covering_material', 'roof_underlayment_type', 'roof_structure_material', 'roof_design_type',
  'roof_condition', 'roof_age_years', 'gutters_material', 'gutters_condition', 'roof_material_type', 'foundation_type',
  'foundation_material', 'foundation_waterproofing', 'foundation_condition', 'ceiling_structure_material',
  'ceiling_surface_material', 'ceiling_insulation_type', 'ceiling_height_average', 'ceiling_condition', 'exterior_door_material',
  'interior_door_material', 'window_frame_material', 'window_glazing_type', 'window_operation_type', 'window_screen_material',
  'primary_framing_material', 'secondary_framing_material', 'structural_damage_indicators',
];
const UTILITY_REQUIRED = [
  'cooling_system_type', 'heating_system_type', 'public_utility_type', 'sewer_type', 'water_source_type', 'plumbing_system_type',
  'plumbing_system_type_other_description', 'electrical_panel_capacity', 'electrical_wiring_type', 'hvac_condensing_unit_present',
  'electrical_wiring_type_other_description', 'solar_panel_type', 'solar_panel_type_other_description', 'smart_home_features',
  'smart_home_features_other_description', 'hvac_unit_condition', 'hvac_unit_issues',
];
const LAYOUT_REQUIRED = [
  'flooring_material_type', 'size_square_feet', 'has_windows', 'window_design_type', 'window_material_type',
  'window_treatment_type', 'furnished', 'paint_condition', 'flooring_wear', 'clutter_level', 'visible_damage',
  'countertop_material', 'cabinet_style', 'fixture_finish_quality', 'design_style', 'natural_light_quality', 'decor_elements',
  'pool_type', 'pool_equipment', 'spa_type', 'safety_features', 'view_type', 'lighting_features', 'condition_issues',
  'pool_condition', 'pool_surface_type', 'pool_water_quality',
];

// Word values (as the county writes them in the Historic_Properties layers) -> lexicon values. A word
// with no lexicon value of the same meaning is counted, not mapped (e.g. ALUMINIUM OR VINYL: vinyl or
// metal siding; HOT AIR / HOTWATER: no heating_system_type of that meaning; STONE / SLATE: natural or
// manufactured is not stated).
const STYLE = { COLONIAL: 'Colonial', RANCH: 'Ranch', CONTEMP: 'Contemporary', TUDOR: 'Tudor', VICTORIAN: 'Victorian' };
const ATTACH = { 'TWHS INSIDE': 'Attached', 'TWHS END': 'Attached', 'ROW INSD': 'Attached', 'ROW END': 'Attached', 'HALF DPLX': 'SemiDetached' };
const ROOF_DESIGN = { GABLE: 'Gable', HIP: 'Hip', FLAT: 'Flat', GAMBREL: 'Gambrel', MANSARD: 'Mansard' };
// ASPHALT is asphalt composition roofing (shingle or roll; the county does not say which).
const ROOF_MATERIAL = { ASPHALT: 'Composition', METAL: 'Metal', TILE: 'Tile', SLATE: 'Stone', WOODSHNG: 'Wood' };
const ROOF_COVERING = { WOODSHNG: 'Wood Shingle' };
const EXT_WALL = { BRICK: 'Brick', STUCCO: 'Stucco', 'WOOD SIDING': 'Wood Siding', 'CONCRETE BLOCK': 'Concrete Block', 'FIBER CEMENT': 'Fiber Cement Siding' };
const EXT_ACCENT = { BRICK: 'Brick Accent', STONE: 'Stone Accent', STUCCO: 'Stucco Accent' };
const INT_WALL = { DRYWALL: 'Drywall', PLASTER: 'Plaster' };
const FLOOR = { CARPET: 'Carpet', HARDWOOD: 'Solid Hardwood', LINOLEUM: 'Linoleum' };
// HOT AIR is the county's forced warm-air (central furnace) heat.
const HEAT = { 'HEAT-PUMP': 'HeatPump', ELECTRIC: 'Electric', 'HOT AIR': 'Central' };
const FUEL = { GEOTHERMAL: 'Geothermal' };

function mapped(table, key, raw) {
  const v = str(raw);
  if (!v) return null;
  const m = table[v.toUpperCase()] ?? null;
  if (!m) tally(key, v);
  return m;
}

// Fields of one building record; Structures/6 names the first wall field EXT_WALL_TYP, the worded
// layers EXT_WALL_TYP_1.
const CODED = ['BSMT_FN_TYPE', 'BLDG_DESIGN', 'ROOF_TYPE', 'ROOF_MATERIAL', 'FOUNDATION_TYPE', 'EXT_WALL_TYP_1', 'EXT_WALL_TYP_2', 'HEAT_TYPE', 'AIR_COND', 'FLOOR_FINISH', 'INT_WALL_FINISH'];
const KEY = [...CODED, 'ATT_GARAGE_CAP', 'INTG_GARAGE_CAP', 'BSMT_GARAGE_CAP', 'BSMT_FN_TYPE', 'NUM_STORIES', 'YEAR_BUILT', 'TOTAL_ROOMS', 'NUM_BEDROOMS', 'FAMILY_RM_COUNT', 'FULL_BATHS', 'HALF_BATHS',
  'TOTL_FIXTURS', 'MAIN_FLOOR_AREA', 'TOT_ADJ_L_AREA', 'BSMT_PCT', 'SIGMAKEY'];
const hasData = (a) => KEY.some((k) => k !== 'SIGMAKEY' && a[k] != null && a[k] !== '' && a[k] !== 0);
const norm = (a) => ({ ...a, EXT_WALL_TYP_1: a.EXT_WALL_TYP_1 ?? a.EXT_WALL_TYP ?? null });
export const CODEBOOK = {};

async function* rows(file) {
  for await (const l of createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity })) if (l) yield JSON.parse(l);
}

/**
 * Map(parcel id -> [{a, url}]) of distinct buildings. The worded building layers (source/buildings-*,
 * CustomMaps/Historic_Properties: same schema, values in words, YEAR_BUILT set) are the record for a
 * parcel they list. A parcel only in Structures/6 takes its rows there, with each code replaced by the
 * word the county pairs it with: the code table is built from the buildings both layers list (joined
 * on SIGMAKEY), keeping a code only when one word accounts for at least 90% of at least 20 pairs.
 * Codes outside that table are counted, not decoded.
 */
export async function loadStructures(sourceDir) {
  const worded = new Map(); const bySigma = new Map();
  const dirs = readdirSync(sourceDir).filter((d) => d.startsWith('buildings-'));
  if (!dirs.length) throw new Error(`no worded building layers in ${sourceDir}`);
  for (const d of dirs) for await (const r of rows(`${sourceDir}/${d}/rows.ndjson.gz`)) {
    const a = norm(r.feature.attributes);
    const id = (str(a.PARCELID) ?? '') + (str(a.PARCEL_SUFFIX) ?? '');
    if (!id || !hasData(a)) continue;
    (worded.get(id) ?? worded.set(id, []).get(id)).push({ a, url: r.source_url });
    if (a.SIGMAKEY != null) bySigma.set(a.SIGMAKEY, a);
  }
  const coded = new Map(); const pairs = Object.fromEntries(CODED.map((f) => [f, {}]));
  for await (const r of rows(`${sourceDir}/structures/rows.ndjson.gz`)) {
    const a = norm(r.feature.attributes);
    const w = bySigma.get(a.SIGMAKEY);
    if (w) for (const f of CODED) { const c = str(a[f]), v = str(w[f]); if (c && v) { const p = (pairs[f][c] ??= {}); p[v] = (p[v] ?? 0) + 1; } }
    const id = str(a.PRCLID);
    if (!id || worded.has(id) || !hasData(a)) continue;
    (coded.get(id) ?? coded.set(id, []).get(id)).push({ a, url: r.source_url });
  }
  for (const f of CODED) {
    CODEBOOK[f] = {};
    for (const [c, ws] of Object.entries(pairs[f])) {
      const total = Object.values(ws).reduce((x, y) => x + y, 0);
      const [word, n] = Object.entries(ws).sort((x, y) => y[1] - x[1])[0];
      if (total >= 20 && n / total >= 0.9) CODEBOOK[f][c] = word;
    }
  }
  for (const list of coded.values()) for (const b of list) for (const f of CODED) { const c = str(b.a[f]); if (c && CODEBOOK[f][c]) b.a[f] = CODEBOOK[f][c]; }
  const by = new Map();
  for (const [id, list] of [...worded, ...coded]) {
    const seen = new Set(); const out = [];
    for (const b of list.sort((x, y) => (x.a.OBJECTID ?? 0) - (y.a.OBJECTID ?? 0))) {
      const k = JSON.stringify(KEY.filter((x) => x !== 'SIGMAKEY').map((x) => b.a[x]));
      if (!seen.has(k)) { seen.add(k); out.push(b); }
    }
    by.set(id, out);
  }
  by.stats = { worded_parcels: worded.size, coded_only_parcels: coded.size, codebook: CODEBOOK };
  return by;
}

// BSMT_PCT ('100%', '75%' or a number) and FOUNDATION_TYPE -> foundation_type.
function foundation(a) {
  const f = str(a.FOUNDATION_TYPE)?.toUpperCase();
  if (f === 'SLAB') return 'Slab on Grade';
  if (f === 'PIERS') return 'Pier and Beam';
  const pct = Number(String(a.BSMT_PCT ?? '').replace('%', ''));
  if (Number.isFinite(pct) && pct >= 100) return 'Full Basement';
  if (Number.isFinite(pct) && pct > 0 && pct < 100) return 'Partial Basement';
  if (f) tally('FOUNDATION_TYPE', f);
  return null;
}

function structureOf(a, base) {
  const s = {
    architectural_style_type: mapped(STYLE, 'BLDG_DESIGN', a.BLDG_DESIGN),
    attachment_type: ATTACH[str(a.BLDG_DESIGN)?.toUpperCase()] ?? null,
    roof_design_type: mapped(ROOF_DESIGN, 'ROOF_TYPE', a.ROOF_TYPE),
    roof_material_type: mapped(ROOF_MATERIAL, 'ROOF_MATERIAL', a.ROOF_MATERIAL),
    roof_covering_material: ROOF_COVERING[str(a.ROOF_MATERIAL)?.toUpperCase()] ?? null,
    foundation_type: foundation(a),
    exterior_wall_material_primary: mapped(EXT_WALL, 'EXT_WALL_TYP_1', a.EXT_WALL_TYP_1),
    exterior_wall_material_secondary: mapped(EXT_ACCENT, 'EXT_WALL_TYP_2', a.EXT_WALL_TYP_2),
    interior_wall_surface_material_primary: mapped(INT_WALL, 'INT_WALL_FINISH', a.INT_WALL_FINISH),
    flooring_material_primary: mapped(FLOOR, 'FLOOR_FINISH', a.FLOOR_FINISH),
  };
  const stories = typeof a.NUM_STORIES === 'number' && a.NUM_STORIES > 0 && a.NUM_STORIES < 100 ? a.NUM_STORIES : null;
  // MAIN_FLOOR_AREA: the main (ground) floor's area in square feet
  const base1 = Number.isInteger(a.MAIN_FLOOR_AREA) && a.MAIN_FLOOR_AREA > 0 && a.MAIN_FLOOR_AREA < 1_000_000 ? a.MAIN_FLOOR_AREA : null;
  if (!Object.values(s).some((v) => v != null) && stories == null && base1 == null) return null;
  return { ...base, ...nulls(STRUCTURE_REQUIRED), ...s, ...(stories != null ? { number_of_stories: stories } : {}), ...(base1 != null ? { finished_base_area: base1 } : {}) };
}

function utilityOf(a, base) {
  const hs = mapped(HEAT, 'HEAT_TYPE', a.HEAT_TYPE);
  const fuel = FUEL[str(a.HEAT_TYPE)?.toUpperCase()] ?? null;
  if (str(a.AIR_COND)) tally('AIR_COND', str(a.AIR_COND));
  const fixtures = Number.isInteger(a.TOTL_FIXTURS) && a.TOTL_FIXTURS > 0 && a.TOTL_FIXTURS < 1000 ? a.TOTL_FIXTURS : null;
  if (!hs && !fuel && fixtures == null) return null;
  return { ...base, ...nulls(UTILITY_REQUIRED), heating_system_type: hs, ...(fuel ? { heating_fuel_type: fuel } : {}), ...(fixtures != null ? { plumbing_fixture_count: fixtures } : {}) };
}

function roomsOf(a) {
  const out = [];
  const add = (n, t) => { for (let i = 0; i < (int(n) ?? 0); i++) out.push(t); };
  add(a.NUM_BEDROOMS, 'Bedroom'); add(a.FULL_BATHS, 'Full Bathroom'); add(a.HALF_BATHS, 'Half Bathroom / Powder Room'); add(a.FAMILY_RM_COUNT, 'Family Room');
  // one garage layout per garage kind the county records a capacity for (capacity has no lexicon field)
  if (int(a.ATT_GARAGE_CAP) || int(a.INTG_GARAGE_CAP)) out.push('Attached Garage');
  if (int(a.BSMT_GARAGE_CAP)) out.push('Lower Garage');
  // a basement when BSMT_PCT is above 0; finished unless the county records NO BASEMENT FINISH
  const pct = Number(String(a.BSMT_PCT ?? '').replace('%', ''));
  if (Number.isFinite(pct) && pct > 0) out.push(['Basement', !/^(NO BASEMENT FINISH|0)$/.test(String(a.BSMT_FN_TYPE ?? '0').trim())]);
  return out;
}

/**
 * Add a parcel's buildings to its files and County relationships. Returns the property fields the
 * buildings state (property_structure_built_year from the first building with a year).
 */
export function addBuildings({ files, county, id, buildings }) {
  if (!buildings?.length) return {};
  const baseOf = (b) => ({ source_http_request: sourceRequest(b.url), request_identifier: id });
  const rel = (name, from, to) => { files[name] = { from: link(from), to: link(to) }; return link(name); };
  const u = utilityOf(buildings[0].a, baseOf(buildings[0]));
  if (u) { files['utility.json'] = u; county.property_has_utility = rel('relationship_property_utility.json', 'property.json', 'utility.json'); }
  let li = 0;
  const addRooms = (b, parent, key, building) => {
    const counter = {};
    for (const room of roomsOf(b.a)) {
      const [t, finished] = Array.isArray(room) ? room : [room, true];
      counter[t] = (counter[t] ?? 0) + 1;
      const f = `layout_${++li}.json`;
      files[f] = { ...baseOf(b), ...nulls(LAYOUT_REQUIRED), is_finished: finished, is_exterior: false, space_type: t, space_type_index: building ? `${building}.${counter[t]}` : String(counter[t]) };
      (county[key] ??= []).push(rel(`relationship_${parent.replace('.json', '')}_layout_${li}.json`, parent, f));
    }
  };
  if (buildings.length === 1) {
    const b = buildings[0];
    const s = structureOf(b.a, baseOf(b));
    if (s) { files['structure.json'] = { ...s, number_of_buildings: 1 }; county.property_has_structure = rel('relationship_property_structure.json', 'property.json', 'structure.json'); }
    addRooms(b, 'property.json', 'property_has_layout');
  } else {
    buildings.forEach((b, i) => {
      const n = i + 1;
      const f = `layout_${++li}.json`;
      files[f] = { ...baseOf(b), ...nulls(LAYOUT_REQUIRED), is_finished: true, is_exterior: false, space_type: 'Building', space_type_index: String(n), building_number: n,
        ...(year(b.a.YEAR_BUILT) ? { built_year: b.a.YEAR_BUILT } : {}) };
      (county.property_has_layout ??= []).push(rel(`relationship_property_layout_${li}.json`, 'property.json', f));
      const s = structureOf(b.a, baseOf(b));
      if (s) {
        files[`structure_${n}.json`] = s;
        (county.layout_has_structure ??= []).push(rel(`relationship_layout_${li}_structure_${n}.json`, f, `structure_${n}.json`));
      }
      addRooms(b, f, 'layout_has_layout', n);
    });
  }
  const built = buildings.map((b) => year(b.a.YEAR_BUILT)).find(Boolean);
  return built ? { property_structure_built_year: built } : {};
}
