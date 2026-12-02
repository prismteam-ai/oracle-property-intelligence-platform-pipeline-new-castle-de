# New Castle County, DE: County and permits data groups

Code and run records for the New Castle County, DE County group and property_improvement (permits)
group published in elephant-xyz/atlas#268. Moved here from prismteam-ai/county-repair-job (archived
Nov 30, 2026); `transforms/engine.mjs` and `transforms/permits-common.mjs` are copied unchanged from
that repo so the transforms run on their own.

## What it produced

- County group: 219,332 properties (203,894 parcels and 15,438 condominium, mobile-home and other
  units) with buildings and layouts, address points, zoning, property class, historic designation
  and FEMA flood zones.
- Permits group: 421,178 permits on 118,570 properties, deduplicated from the county's twelve
  permit layers.

## Run it

Needs Node 22 and Elephant CLI 2 (`ELEPHANT_CLI`, default `~/.local/elephant-cli-2/elephant-cli`).

```bash
node repair/new-castle-de/fetch.mjs            # every layer into repair/new-castle-de/source/ (gitignored)
repair/new-castle-de/convert-chain.sh county   # transform, hash + CAR, validate, export tables
repair/new-castle-de/convert-chain.sh permits
node repair/new-castle-de/convert-json.mjs new-castle-de
```

## Where the data is

Source downloads and outputs are archived in `s3://elephant-oracle-prepare/prepare/de/new-castle/`
(40 captures in the Oracle prepare-archive layout: GIS, FEMA and permit layers as `bulk`, CARs and
tables under `publish/derived`). CIDs are in `repair/*/convert-full.json` and `repair/*/publish.json`.
