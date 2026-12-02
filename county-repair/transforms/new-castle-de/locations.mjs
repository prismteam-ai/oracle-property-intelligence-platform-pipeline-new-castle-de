// New Castle County, DE: situs coordinates. Base_Layers/4 (address points, source/addresses) carries
// one point per county address, keyed by ADDRKEY; a parcel row names its primary address by ADDRKY.
// The point is written as its own geometry record (latitude, longitude, the address layer's page
// request) linked to the parcel's address by address_has_geometry, so the parcel records keep their
// own request. No coordinate is computed: a parcel whose ADDRKY has no point gets none.
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { link } from '../engine.mjs';
import { sourceRequest } from './transform.mjs';

/** Map(ADDRKEY -> { lat, lon, url }) */
export async function loadAddressPoints(file) {
  const by = new Map();
  for await (const l of createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity })) {
    if (!l) continue;
    const r = JSON.parse(l);
    const a = r.feature.properties; const g = r.feature.geometry;
    if (a.ADDRKEY == null || g?.type !== 'Point') continue;
    const [lon, lat] = g.coordinates;
    if (Number.isFinite(lat) && Number.isFinite(lon)) by.set(Number(a.ADDRKEY), { lat, lon, url: r.source_url });
  }
  return by;
}

/** Adds geometry_point.json + address_has_geometry when the address point exists. Returns true if written. */
export function addAddressPoint({ files, county, id, point }) {
  if (!point || !files['address.json']?.unnormalized_address) return false;
  files['geometry_point.json'] = { source_http_request: sourceRequest(point.url), request_identifier: id, latitude: point.lat, longitude: point.lon };
  files['relationship_address_geometry.json'] = { from: link('address.json'), to: link('geometry_point.json') };
  county.address_has_geometry = link('relationship_address_geometry.json');
  return true;
}

// Zoning: the district the parcel's county address point lies in. Municipal zoning
// (Zoning/MapServer/4, ZONE without its CORP_ID prefix) inside a town, else county zoning
// (Zoning/MapServer/6, CODE). Derived by point-in-polygon on the county's own layers; a parcel with no
// address point, or a point in no district, gets no zoning. The county notes these maps may lag the
// official zoning maps of its Department of Land Use.
function rings(g) {
  if (g?.type === 'Polygon') return g.coordinates;
  if (g?.type === 'MultiPolygon') return g.coordinates.flat();
  return [];
}
export function inside(rs, x, y) {
  let c = false;
  for (const r of rs) for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i], [xj, yj] = r[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}
export async function polygons(file, zoneOf) {
  const out = [];
  for await (const l of createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity })) {
    if (!l) continue;
    const f = JSON.parse(l).feature;
    const rs = rings(f.geometry); const zone = zoneOf(f.properties);
    if (!rs.length || !zone) continue;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const r of rs) for (const [x, y] of r) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    out.push({ rs, zone, box: [x0, y0, x1, y1] });
  }
  return out;
}
/** (lon, lat) -> zoning code or null. */
export async function loadZoning(sourceDir) {
  const town = await polygons(`${sourceDir}/zoning-town/rows.ndjson.gz`, (p) => {
    const z = String(p['GIS_ADM.TownZoning_Polys.ZONE'] ?? '').trim(); const corp = String(p['GIS_ADM.TownZoning_Polys.CORP_ID'] ?? '');
    return (z.startsWith(corp) ? z.slice(corp.length) : z).trim() || null;
  });
  const county = await polygons(`${sourceDir}/zoning-county/rows.ndjson.gz`, (p) => String(p.CODE ?? '').trim() || null);
  const find = (list, x, y) => list.find((p) => x >= p.box[0] && x <= p.box[2] && y >= p.box[1] && y <= p.box[3] && inside(p.rs, x, y))?.zone ?? null;
  const at = (lon, lat) => find(town, lon, lat) ?? find(county, lon, lat);
  at.sizes = { town: town.length, county: county.length };
  return at;
}
