#!/usr/bin/env bash
# Refresh Valhalla's Peru street data from Geofabrik and rebuild its routing tiles.
# While it rebuilds (a few minutes) the backend falls back to OSRM. If the build
# fails, the previous tiles are restored.
# Usage: app_backend/infra/refresh-valhalla.sh [--check]
set -euo pipefail

C=fastgo-geo-valhalla-1
URL=https://download.geofabrik.de/south-america/peru/peru-latest.osm.pbf
PBF=/custom_files/peru-latest.osm.pbf
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

remote=$(date -j -f '%a, %d %b %Y %T %Z' \
  "$(curl -fsSIL "$URL" | awk -F': ' 'tolower($1)=="last-modified"{print $2}' | tr -d '\r')" +%s)
local_ts=$(docker exec "$C" stat -c %Y "$PBF")
echo "geofabrik: $(date -r "$remote" '+%F %R')  local: $(date -r "$local_ts" '+%F %R')"
if (( remote <= local_ts )); then echo "Already up to date."; exit 0; fi
[[ "${1:-}" == "--check" ]] && { echo "Update available."; exit 0; }

curl -fL --retry 3 -o "$TMP/peru.osm.pbf" "$URL"
size=$(stat -f %z "$TMP/peru.osm.pbf")
(( size > 100000000 )) || { echo "Download too small ($size bytes), aborting."; exit 1; }

before=$(curl -fs localhost:8002/status | python3 -c 'import json,sys;print(json.load(sys.stdin)["tileset_last_modified"])')
docker exec "$C" sh -c 'rm -rf /custom_files/tiles_prev && mkdir /custom_files/tiles_prev &&
  mv /custom_files/valhalla_tiles /custom_files/valhalla_tiles.tar /custom_files/file_hashes.txt /custom_files/tiles_prev/'
docker cp "$TMP/peru.osm.pbf" "$C:$PBF"
docker restart "$C" >/dev/null

for _ in $(seq 1 120); do  # up to 60 min
  sleep 30
  now=$(curl -fs localhost:8002/status 2>/dev/null |
    python3 -c 'import json,sys;print(json.load(sys.stdin)["tileset_last_modified"])' 2>/dev/null || true)
  if [[ -n "$now" && "$now" != "$before" ]]; then
    docker exec "$C" rm -rf /custom_files/tiles_prev
    echo "Valhalla rebuilt: tiles from $(date -r "$now" '+%F %R')."
    exit 0
  fi
done

echo "Rebuild did not finish; restoring previous tiles."
docker exec "$C" sh -c 'rm -rf /custom_files/valhalla_tiles /custom_files/valhalla_tiles.tar &&
  mv /custom_files/tiles_prev/* /custom_files/ && rmdir /custom_files/tiles_prev'
docker restart "$C" >/dev/null
exit 1
