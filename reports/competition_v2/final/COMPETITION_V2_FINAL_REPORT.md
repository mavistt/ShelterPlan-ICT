# ShelterPlan Competition Benchmark V2 — Final Evidence Delivery

**Status:** `FINAL_EVIDENCE_PACKAGE_READY / DEMO_ONLY`  
**Generated from commit:** `7e1d110a13b24ed53e5ec15c53c638479e14a121`  
**Fresh real-source runs:** `5`; all `OPTIMAL / PASS_DEMO`  
**Data:** Shiqi Module A v2 release, `DEMO_ONLY`; shelter capacities, coordinates, and administrative boundary are not field-verified.

## Executive result

The three business questions were connected in one Shiqi scenario:

1. **Where are the gaps?** Route reachability exposes `43,108.5` scenario-demand persons, while the capacity-constrained ShelterPlan assessment serves `6,456.1`. The difference is the service gap hidden by capacity.
2. **Why do the gaps occur?** The current supported diagnosis separates `NO_LEGAL_CONNECTION` (`67,097.287` unserved population estimate) from `CAPACITY_COMPETITION_OR_INSUFFICIENCY` (`36,652.351`). A fixed 20-case synthetic GT gives the coverage-only method no cause label, while both label-producing methods are scored against independent GT.
3. **Where should limited recovery budget go?** After disabling the most-loaded site, the budget-6 ShelterPlan MIP row records `110.0` additional served persons versus the damaged baseline, with `PASS_DEMO` independent verification. The budget is an abstract comparison unit, not RMB.

## What was reused

- Existing Module A v2 Shiqi processed data, manifests, GeoJSON layers, and DEMO_ONLY policy.
- Existing Module B solver, verifier, diagnosis logic, hypothetical expansion options, and recovery budget configuration.
- Existing 40-case deterministic synthetic benchmark summary: 40/40 verified task success, 8/8 applicable safe rejection, 40/40 feasibility.
- Existing Stage 3 pilot: six scored B executions passed; two cases remain unscorable without Agent output.
- Existing Module C V1 local-model holdout comparison: baseline 3/14 vs Harness 6/14.
- Phase 2A cost inventory/model/measurement plan.

## What was actually run in this delivery

- Five fresh complete Module B real-source experiment runs, each loading the current data and executing baseline, sensitivity, disruption, reachability counterfactual, Greedy, and MIP budget paths.
- A same-scenario Task 1 reference comparison: route reachability, nearest shelter without capacity, nearest-plus-capacity greedy, and ShelterPlan service assessment.
- A fixed 20-case synthetic diagnosis experiment with independent ground truth: 10 cases per supported cause category.
- A same-damage Task 3 recovery comparison: no recovery/damaged baseline, simple priority, GreedyExpansion, and ShelterPlan MIP at budgets 0/1/3/6.
- Five repeated service-assessment, diagnosis, and disruption timing probes inside the final generation run, plus the five complete-run resource records.
- All figures generated from the final JSON/CSV artifacts by `scripts/generate_competition_v2_final.py`.

## Three-task result tables

| Task | Key result | Evidence |
|---|---|---|
| Where | Route-reachable population is higher than capacity-constrained served population; nearest-without-capacity has `38,894.6` persons of capacity overflow in the reference allocation | `tables/task1_service_gap_comparison.csv` |
| Why | Real Shiqi diagnosis uses only the two supported categories; synthetic GT records accuracy/macro-F1 per method | `tables/task2_diagnosis_metrics.csv`, `tables/task2_real_gap_population.csv` |
| Budget | Same damaged scenario, same candidates and constraints; budget curve includes simple priority, GreedyExpansion, and MIP | `tables/task3_budget_effectiveness.csv` |

## Self benchmark

The existing 40-case result is reported as a historical committed result, not rerun in this delivery. The formal current LLM Agent comparison remains unavailable; the historical local-model Harness comparison is shown separately and is not mixed with the 40-case verifier score.

## Cost and efficiency

The five fresh runs provide actual current-machine measurements for loader time, baseline solver time, sampled peak RSS, closure stress, and budget paths. Monetary system cost is not claimed because hardware/API pricing and human-operation time are not fully specified. Recovery budget units remain abstract.

## Competitor evidence

The competitor matrix distinguishes official product scope/pricing evidence from actual benchmark execution. Google Maps Routes/Route Matrix uses a pay-as-you-go SKU model; Amap documents route-planning web APIs and quota/upgrade rules; ArcGIS Online is a paid subscription/credits product; FEMA RAPT is a functional resilience-mapping reference. None of these products was run on the ShelterPlan benchmark, so no product is assigned a fabricated benchmark score.

Official sources are indexed in `tables/competitor_evidence.csv` and [SOURCE_INDEX.md](./SOURCE_INDEX.md).

## Limitations and uncompleted experiments

- All real-source outputs are `DEMO_ONLY`; no field-verified planning claim is made.
- Current shelter capacity and coordinates remain unverified; the boundary is not an authoritative administrative boundary.
- The three commercial/product comparators were not directly run on the benchmark.
- The current branch still has no new formal Flat Tool Agent / Fixed Workflow / Composite Agent paired run for this delivery. Historical Module C V1 results are explicitly labelled historical local-model evidence.
- The existing 40-case raw machine outputs are not regenerated or promoted here; the committed benchmark report remains the authoritative summary.
- No abstract recovery unit is converted to RMB, construction cost, or repair cost.

## Delivery paths

- Five PPT-ready groups: `figures/group1` through `figures/group5`.
- Tables and raw results: `tables` and `raw`.
- Plotting code: `code/generate_competition_v2_final.py`.
- Slide-ready Chinese/English handoff: `SLIDE_READY_SUMMARY.md`.

