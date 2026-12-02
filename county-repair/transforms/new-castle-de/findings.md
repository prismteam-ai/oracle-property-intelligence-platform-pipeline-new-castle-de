# New Castle County, DE: re-mining findings

Status (2026-11-11): the transform and per-row provenance pass on bounded samples. The team-kit
readiness preflight is BLOCKED, so the full-county fetch and the full conversion have not been run.
Nothing has been published. `config/transforms.json` carries a `publish_hold` until the decisions
below are made.

## Why re-mine
The only submission, #1 adamkalamchi (prismteam-ai/oracle-property-intelligence-platform-pipeline-new-castle-de,
PR #1), published leads.json (6,361 rows) and permits.json (254 rows) with no request URL per row
(config/provenance.json, level none). Its pipeline/load_sources.py built parcels from a local owner CSV
and a parcel-point shapefile, neither in git and neither with a request trail.

## Source
- Layer: https://gis.nccde.org/agsserver/rest/services/BaseMaps/Base_Layers/MapServer/0 ("Parcels"), the
  county tax-parcel polygon layer with owner, situs, class and lot fields. ArcGIS 11.5, anonymous,
  maxRecordCount 1000, supports pagination.
- Count: 203,900 features. Delaware FirstMap DE_StateParcels_SP_Public/0 has 203,895 New Castle parcels,
  the same geometry.
- Licence / terms: none published (copyrightText empty). gis.nccde.org/robots.txt returns 404. FirstMap
  republishes the parcels "as is". www3.newcastlede.gov/robots.txt disallows /parcel/Details/, so those
  pages were not read. Human decision needed on publication rights.

## Fetcher and provenance (repair/new-castle-de/fetch.mjs)
- One request at a time, 1.5-2 s apart, retries with backoff, resumable.
- Page request:
  `query?where=1=1&outFields=*&returnGeometry=true&outSR=4326&orderByFields=NEW_OID,PRCLID&resultOffset=<n>&resultRecordCount=1000&f=geojson`
- Each page body is saved byte for byte (gzipped) in source/pages/, with a .meta.json (request_url,
  fetched_at, status, content type, bytes, sha256, rows).
- source/rows.ndjson.gz has one line per row: {source_url, fetched_at, page_offset, row_in_page, feature}.
  source_url is the string passed to fetch(), stored when the request is made, never rebuilt.
- Resume reuses a page only when its recorded request is identical. --rebuild-only re-derives
  rows.ndjson.gz from the saved pages and checks each sha256.
- Ordering trap: ESRI_OID is generated and NOT unique (55 repeats in the first 25,000 rows, 233 in the
  7,900 probe rows), so paging by it alone can skip or repeat rows. The first attempt paged by ESRI_OID;
  it was stopped and moved to source/superseded-esri-oid-order/, and nothing from it is used. The fetcher
  now orders by NEW_OID,PRCLID, unique in every probed row.
- Captured: 8 probe pages (offsets 0, 30k, 60k, 90k, 120k, 150k, 180k, 203k), 7,900 rows. The last page
  has 900 rows, which matches the 203,900 total.
- Audit: for all 25 sample properties, source_http_request equals the page's recorded request, and the
  saved body contains the property's PRCLID.
- Full run: 204 requests of about 1.7 MB (~350 MB), about 12 minutes.

## Readiness preflight (team kit)
Catalog: repair/new-castle-de/new-castle-de-sources.yaml. Report: repair/new-castle-de/readiness.json
(exit 1, BLOCKED).
- parcel: BLOCKED. GIS 203,900 vs assessed 214,788 = 5.1% (threshold 2%). The 214,788 is the 2024 Tyler
  reassessment total as summarised by a third party, not the county roll; the official roll was not
  reachable. Likely cause, unproven: condo and unit parcels without their own polygon (Base_Layers/5
  "Unit Properties" has 40,049 unit points).
- permit: BLOCKED. 16 jurisdictions (unincorporated plus 15 municipalities) not classified; permits are
  out of scope for this parcel job.
- destination: NOT_APPLICABLE. enrichment: PASS. catalog_metadata: PASS.

## Field mapping (Seed + County)
- PRCLID -> parcel/property parcel_identifier, request_identifier, folder name. 10-digit string, leading
  zeros kept; equals PARCELNO and SHORTPRCL on every probed row.
- ADDRESS, PROPCITY, PROPSTATE, PROPZIP -> unnormalized_address "<ADDRESS>, <CITY>, DE <zip5>", plus
  city_name, state_code, postal_code and plus_four_postal_code. No ADDRESS -> null. "0 OFF <street>"
  situs (204 of 7,900 rows have STNO 0) is the county's own text and is kept.
- LOT, BLOCK -> address.lot, address.block. SUBDIV -> property.subdivision.
- PROPCLASS -> property_usage_type: RESIDENTIAL, EXEMPT RESIDENTIAL, APARTMENT -> Residential;
  COMMERCIAL, EXEMPT COMMERCIAL -> Commercial; INDUSTRIAL -> Industrial; FARMLAND -> Agricultural;
  UTILITY -> Utility. An unknown class stays null and is counted (0 in the probes). property_type is
  LandParcel for every parcel.
- LOTSZ -> lot_size_acre. LOTDPTH and LOTFRONTAG -> lot_length_feet and lot_width_feet (positive integers
  only; 0 is written as null).
- Geometry (WGS84) -> one geometry per polygon part, outer ring (30 of 7,900 are MultiPolygon). No
  centroid is invented.
- CNTCTLAST -> person or company on sales_history_1 with a null date (the Nassau pattern;
  person/company_has_property are deprecated). Only the first owner before "&" becomes a person.
  Unparsed names (158 of 7,900) get no owner entity.
- OWN* fields -> owner mailing address (address_2).

Not mapped:
- No lexicon home: INCORP, TAXAREA, TRACT/TOWNSHIP, AREA (grid code), PLANMEDIA, ATLASPAGE, MAPNO, EXPDATE.
- Already in ADDRESS: STNO, STNAME, PREDIR, POSTDIR, SUFFIX.
- Keys and metadata: PRCLKEY, HANSENKEY, PRCLKY, ADDRKY, ESRI_OID, NEW_OID, PRIMADDR, created_date,
  last_edited_date.

## Lexicon gaps
- address.county_name has no Delaware county, so it is left out (the submitter hit the same).
- The layer has no sale date or price, no assessed value and no year built. Year built and roof data are
  in Base_Layers/6 Structures, a candidate follow-up.

## Identity, duplicates and dropped rows
- Every PRCLID in the probes is unique.
- Guard: a blank PRCLID becomes NOPRCLID-<NEW_OID>; a repeated one becomes <PRCLID>-DUP<n>-<NEW_OID>. Both
  are listed in the run summary; none occurred.
- No rows dropped. No address-less parcels in the probes; the engine writes a null address that still
  carries the row's own request.

## Validation (elephant-cli 1.58.1, live manifest)
- Sample of 25: validate 25/25, 0 error rows. CAR 440 blocks,
  root baguqeerape7e4bqhispoihlbrph53qat775ofv3jc5y7fzgmss5737ui2nta, passed. 19 tables. 25 distinct
  property IDs.
- All 7,900 probe rows: CAR 141,311 blocks, root baguqeera3c53ul3kyaudzfpe2g72q27nvjlvh4u7jrjdfxrrccddcy5xdquq,
  0 errors. 19 tables. 7,900 distinct property IDs.
- Groups: Seed bafkreibhurphpjdq33ysit57jtzmdldgngepsdbsw4vm7esawth2ezgaxu,
  County bafkreia6tjziby3upxmidymud5iusd32urrztslgrudkwysc7ydmxoekuq.

## Next steps
1. Human: resolve the parcel and permit checks (official roll count or an approved exception) and decide
   publication rights.
2. Then run fetch.mjs (it reuses the probe pages) and convert.mjs new-castle-de --sample 25 and --full.
   Run fetch.mjs first: convert.mjs downloads source.url if rows.ndjson.gz is missing, which would fetch
   the layer's metadata page instead of the rows.

## Decisions (2026-11-10)
- Parcel check: exception approved. Publish the 203,900 mapped parcels (~95% of assessed) as a
  parcel-only County group; the gap (likely unit parcels without their own polygon) is documented above.
  Permits are out of scope, so the permit check does not apply.
- Publication: approved. Public, anonymous county GIS layer with no published licence; the county is
  cited as the source on every record.
