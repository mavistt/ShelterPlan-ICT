# Full V3 map payload delivery

The complete 24-scenario map payload is generated locally under this directory:

`reports/competition_v3/final/maps/`

The GitHub branch carries the lightweight map metadata, shelter/project layers,
the complete first Shiqi map package (`v3-shiqi-none-r20-t15`) and the hashes of
all map files. Large repeated demand/gap GeoJSON layers and the full road-edge
layers are intentionally left as local/package payloads, following the V3
task book's instruction to provide a usable path for large map data rather than
inflate the Git history. They are not missing experiments: their exact byte
size and SHA-256 are recorded in `manifest.json`.

All map files use EPSG:4326 longitude/latitude and remain `DEMO_ONLY`.

The complete per-scenario raw execution payloads are also retained locally at
`reports/competition_v3/final/raw/scenario_runs/`. GitHub carries the first
complete raw scenario (`v3-shiqi-none-r20-t15.json.gz`) and the standardized
tables for all 24 scenarios; the remaining raw payloads are local-only package
files with their SHA-256 values recorded in `manifest.json`.
