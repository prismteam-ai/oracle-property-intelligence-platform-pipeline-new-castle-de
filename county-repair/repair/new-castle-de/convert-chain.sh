#!/bin/zsh
# New Castle DE, one data group: full transform -> flatten (Elephant CLI 2 layout) -> packed hash + CAR
# -> validate CAR -> export-tables -> convert-full.json. Stops at the first failed check.
# Usage: repair/new-castle-de/convert-chain.sh county|permits
set -u
GROUP=$1
REPO=${0:A:h:h:h}
CLI=${ELEPHANT_CLI:-$HOME/.local/elephant-cli-2/elephant-cli}
case $GROUP in
  county) SLUG=new-castle-de; T=$REPO/transforms/new-castle-de/transform.mjs; SRC=$REPO/repair/new-castle-de/source/rows.ndjson.gz ;;
  permits) SLUG=new-castle-de-permits; T=$REPO/transforms/new-castle-de-permits/transform.mjs; SRC=$REPO/repair/new-castle-de/source ;;
  *) echo "usage: $0 county|permits"; exit 1 ;;
esac
W=$REPO/repair/$SLUG/convert-full
say() { echo "$(date -u +%FT%TZ) $*"; }
fail() { say "STOP: $*"; exit 2; }

rm -rf $W && mkdir -p $W
say "transform $GROUP"
node --max-old-space-size=12288 $T $SRC $W/properties > $W/transform.out 2> $W/transform.err || fail "transform exit $? ($(tail -3 $W/transform.err))"
tail -1 $W/transform.out > $W/transform.json
say "transform: $(python3 -c "import json;d=json.load(open('$W/transform.json'));print(d.get('properties'), 'properties')")"
node $REPO/repair/new-castle-de/flatten.mjs $W/properties || fail "flatten"

say "hash + CAR (packed)"
$CLI --json hash $W/properties --output-zip $W/hashed --output-csv $W/hash.csv --output-car $W/county.car > $W/hash.json 2> $W/hash.log || fail "hash exit $? ($(tail -3 $W/hash.log))"
ROOT=$(python3 -c "import json;d=json.load(open('$W/hash.json'));print(d.get('car_root') or d.get('root') or d.get('car',{}).get('root',''))")
[[ -n "$ROOT" ]] || fail "no CAR root in hash.json"
say "CAR root $ROOT"

say "validate CAR"
$CLI validate $W/county.car --output-csv $W/car-errors.csv > $W/car-validate.log 2>&1 || fail "CAR validate exit $? ($(tail -3 $W/car-validate.log))"
[[ $(wc -l < $W/car-errors.csv) -le 1 ]] || fail "car-errors.csv has rows"

say "export tables"
$CLI --json export-tables $W/county.car --output $W/tables > $W/export.json 2> $W/export.log || fail "export-tables exit $? ($(tail -3 $W/export.log))"
say "DONE $(cat $W/export.json | head -c 400)"
rm -rf $W/properties $W/hashed
