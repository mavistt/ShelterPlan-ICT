# ShelterPlan Benchmark V3 baseline and reuse audit

Generated before the V3 execution run. This file records the source state and
the reuse boundary; it is not an instruction to change historical results.

## Confirmed source revisions

| Source | Revision | Role |
|---|---|---|
| `integration/composite-recovery-eval` | `94ae9c9c44a9275d1ceb4cd9c1d076a83463a9a1` | latest remote integration candidate inspected through the GitHub API |
| `feature/shelterplan-eval` | `9b6bd6729aff60a4c7cc7a0299169040295ce758` | latest Module A / Eval evidence source and V2 result package |
| local data package | `shelterplan_module_a_v2.0-demo__shiqi`, `shelterplan_module_a_v2.0-demo__east_district` | reused real-source DEMO_ONLY geographic data |

The two remote branches diverge. The V3 working copy uses the content of the
latest integration candidate and overlays only the already committed Module A
and V2 evidence assets needed for reproducible V3 runs. No B/C/D interface code
is changed by this V3 work.

## Reused assets

- `data/processed/regions/{shiqi,east_district}/`: manifests, demand nodes,
  shelters, walking network, OD matrices and existing map layers.
- `configs/module_a_v2_b/{shiqi,east_district}.yaml`: strict region and
  `data_version` bindings.
- `backend.adapters.a_reader`: read-only manifest and OD validation.
- `backend.engine`: LP assignment, diagnosis and HiGHS MIP budget solver.
- `backend.verifier.checks`: independent assignment and budget certificates.
- `reports/competition_v2/final/`: prior real-source runs, independent
  diagnosis GT and provenance; V3 does not overwrite or relabel them.

## Admission and known gaps

- `shiqi` and `east_district` are enabled for `DEMO_ONLY` experiments.
- `xiaolan` remains excluded because the admission summary marks the region
  disabled and not demo-eligible; V3 does not force it into the benchmark.
- WorldPop population is a modelled estimate; OSM is a static Geofabrik PBF
  snapshot; shelter coordinates, capacities and open status are not field
  verified. These statuses stay explicit in every V3 manifest and map layer.
- Cost and capacity-recovery projects are abstract benchmark units, not RMB or
  engineering estimates.
- Task 4 human workflow and real LLM three-arm trials require external model,
  participant or product access and are not represented as completed results.

## V3 scope

This branch is limited to geographic evidence, frozen scenarios, Task 1--3
baselines, independent diagnostics, HardBench cases, standard exports and
validation. PPT, charts and frontend work are intentionally out of scope.
