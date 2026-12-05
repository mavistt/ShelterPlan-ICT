# ShelterPlan Benchmark V3 standard export

This package was generated in `all` mode with 24 geographic scenarios. It contains Task 1 service gap, Task 2 reason diagnosis, Task 3 budget recovery, a 24-case independent diagnosis benchmark and a 20-case HardBench comparison. It does not contain PPT or chart assets.

## Reproduce

```powershell
python -m benchmark.competition_v3.run_v3 --mode scenario --scenario-id v3-shiqi-none-r20-t15
python -m benchmark.competition_v3.run_v3 --mode all
python -m benchmark.competition_v3.run_v3 --validate-only
```

The runner reads the immutable Module A v2 bundles through `backend.adapters.a_reader`, binds every scenario to `region_id + data_version`, uses real OD edges and the existing LP/HiGHS solver, then applies the independent verifier. Costs for recovery projects are abstract benchmark units; they are not RMB.

## Core files

- `manifest.json`: provenance, data versions, source hashes, run configuration and output hashes.
- `scenarios.csv`: frozen geographic scenario registry.
- `service_comparison.csv`: B0 reachability, B1 nearest-capacity greedy and B2 ShelterPlan LP.
- `gap_reasons.csv`: mutually exclusive reason decomposition for unserved people.
- `recovery_comparison.csv` and `recovery_projects.csv`: fixed-candidate B1/B2/B3 budget comparison.
- `maps/<scenario_id>/`: EPSG:4326 demand, gaps, shelters, projects and map metadata.
- `maps/base/`: admitted source boundary and OSM road layer with attribution.
- `hardbench_results.csv`: all 20 synthetic HardBench cases and all retained method rows.
- `raw/`: per-scenario assignments, diagnosis cases and provenance evidence.
- `validation_report.md`: people conservation, capacities, budgets, coordinate ranges, joins and retained failures.

## Interpretation limits

`DEMO_ONLY` is preserved. WorldPop is a modelled population estimate, OSM is a static snapshot, and shelter coordinates, capacities and current open status are not field verified. The analysis boundary is not an official administrative boundary. A `PASS_DEMO` verifier certificate means the mathematical result is internally consistent for the demo data, not that the data are operationally verified.

Task 4 workflow and real-LLM trials are exported as explicit `NOT_RUN` records because no participant/model authorization is available in this data-only run.
