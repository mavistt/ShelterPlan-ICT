# ShelterPlan Competition Evidence & Cost-Effectiveness V2

## Phase 2A — Cost Model and Abstract Effectiveness Model

**Audit date:** 2026-12-05  
**Model status:** measurement specification backed by existing evidence; no monetary estimate is published.  
**Data status:** `DEMO_ONLY`; all abstract recovery values below are scenario units, not RMB.

## Executive summary

This model separates two questions that must not be mixed:

1. **What does it cost to run and maintain the ShelterPlan system?** This requires data-preparation, routing/OD, optimization, LLM, infrastructure, storage, and human-operation measurements. The current repository has partial runtime/resource observations but no complete price basis.
2. **How effective is a recovery intervention under a limited abstract budget?** The current Shiqi run can answer this at scenario level using served population, service rate, marginal gain, and Greedy/MIP agreement. It cannot translate an abstract unit into a real financial amount.

The safe current result is therefore:

> ShelterPlan has a measured resource baseline and a measured scenario-level abstract recovery curve. It does not yet have an auditable monetary cost-per-analysis or cost-per-additional-resident result.

## 1. Model boundaries

### 1.1 System operating cost

The system cost model is decomposed as:

```text
C_total(period)
= C_one_time_setup
  + C_recurring(period)
  + Σ C_analysis(run_i)
```

Where:

```text
C_one_time_setup
= data_acquisition_setup
  + preprocessing_pipeline_setup
  + deployment_and_integration

C_recurring(period)
= compute_and_network(period)
  + data_refresh(period)
  + storage_and_backup(period)
  + software_or_API_licenses(period)
  + maintenance_and_support(period)

C_analysis(run)
= data_preparation(run)
  + OD_or_routing(run)
  + solver(run)
  + LLM_or_agent(run)
  + trace_storage(run)
  + human_review(run)
```

The current evidence supplies some elapsed-time, memory, token, call-count, and artifact-size inputs. It does not supply the price coefficients needed to convert them to money.

### 1.2 Recovery investment effectiveness

For an abstract intervention budget `B`:

```text
ΔServed(B) = Served(B) - Served(0)

ServiceRate(B) = Served(B) / ScenarioDemand

ResidentsPerAbstractUnit(B) = ΔServed(B) / B       (B > 0)

AbstractUnitPerAdditionalResident(B) = B / ΔServed(B)   (ΔServed(B) > 0)
```

These are calculated indicators. They are not monetary values unless a separately validated mapping from one abstract unit to a real intervention cost is supplied. No such mapping is present in the current evidence.

## 2. Cost dimensions and available inputs

| Dimension | Formula input | Current value/status | Classification | Source or next measurement |
|---|---|---|---|---|
| Demand workload | Number of positive demand nodes | 7,965 | Measured | [docs/module_b/REAL_DATA_EXPERIMENTS.md](../../docs/module_b/REAL_DATA_EXPERIMENTS.md) |
| Shelter workload | Number of included shelters | 24 | Measured | Same source |
| OD workload | Number of OD rows | 191,160 | Measured | Same source |
| Loader time | `T_loader` | 2.486 s | Measured | Same source |
| Baseline solver time | `T_solver` | 0.154 s | Measured | Same source |
| Sampled peak memory | `RSS_peak` | 498,167,808 bytes ≈ 475.2 MiB | Measured | Same source; sampled every 10 ms |
| LLM resource | calls, tokens, latency | Recorded for local Module C runs | Measured | [docs/module_c/HARNESS_V1_REPORT.md](../../docs/module_c/HARNESS_V1_REPORT.md), [docs/module_c/HARNESS_V2_2_REPORT.md](../../docs/module_c/HARNESS_V2_2_REPORT.md) |
| Hardware/API price | `p_compute`, `p_llm`, `p_routing` | Not supplied | Unknown | Must come from invoice, official price, or explicit local-cost assumption |
| Human time | `T_human` | Not supplied | Unknown | Timed Phase 2B observation |
| Storage/backup | bytes × retention × price | File bytes/hashes are recorded; price/retention not complete | Partial | `sources/source_manifest.json` and Phase 2B storage log |

## 3. Workload-normalized resource indicators

These indicators make the existing run easier to compare with a future run. They are **normalizations of one observation**, not a claim of linear scaling.

| Indicator | Calculation | Result | Status |
|---|---|---:|---|
| Loader seconds per 1,000 demand nodes | `2.486 / 7,965 × 1,000` | 0.312 s / 1,000 demand nodes | Calculated from one run |
| Loader seconds per 100,000 OD rows | `2.486 / 191,160 × 100,000` | 1.300 s / 100,000 OD rows | Calculated from one run |
| Baseline LP seconds per 100,000 OD rows | `0.154 / 191,160 × 100,000` | 0.081 s / 100,000 OD rows | Calculated from one run |
| Sampled peak RSS | `498,167,808 / 1,048,576` | 475.2 MiB | Calculated unit conversion |

The loader and LP values may include fixed overhead. A future measurement must repeat the same workload at least enough times to report warm-up, median, tail latency, and variance before any scaling claim is made.

## 4. Existing abstract recovery-budget result

### 4.1 Inputs and assumptions

The current real-source Shiqi experiment records:

- Scenario demand: `110,205.741`.
- Baseline served population: `6,456.103`.
- A hypothetical option increases a selected shelter’s capacity by 25%.
- Each selected option has abstract cost `1`.
- Budgets tested: `0`, `1`, `3`, and `6`.
- Greedy and MIP were evaluated under the same scenario and option conditions.
- This intervention is a benchmark abstraction. It is not a repair design, a procurement plan, a road project, or a construction estimate.

### 4.2 Derived table

| Abstract budget `B` | Served | Gain vs `B=0` | Service rate | Gain / abstract unit | Abstract units / additional served |
|---:|---:|---:|---:|---:|---:|
| 0 | 6,456.103 | 0.000 | 5.8582% | — | — |
| 1 | 6,531.103 | 75.000 | 5.9263% | 75.0000 | 0.013333 |
| 3 | 6,581.103 | 125.000 | 5.9717% | 41.6667 | 0.024000 |
| 6 | 6,636.103 | 180.000 | 6.0216% | 30.0000 | 0.033333 |

The service-rate improvements relative to baseline are approximately `+0.0681`, `+0.1135`, and `+0.1634` percentage points for budgets 1, 3, and 6. These gains are scenario outputs, not population-wide estimates.

### 4.3 Interpretation

The curve shows diminishing marginal gain under the selected option set: the first abstract unit yields 75 additional served residents, while the sixth-unit budget averages 30 additional served residents per unit across the full budget. The result is useful for demonstrating transparent trade-offs and independent verification.

It is not valid to say:

- “one unit equals one shelter repair”;
- “one unit equals a fixed RMB amount”;
- “75 residents per unit is a field return on investment”;
- “the curve generalizes to all regions or disasters”.

## 5. Fair comparison model

The comparison target is **same workload, same task definition, same output verification, and same reporting boundary**. When a competitor price or capability cannot be verified, the field remains `unknown`.

| Comparator | What should be compared | Required resource/cost fields | Current status |
|---|---|---|---|
| ShelterPlan local pipeline | Data preparation → OD/travel matrix → solver → verifier → trace/report | Wall time, CPU/RAM, storage, human time, local hardware or cloud price | Partial measurements available; monetary coefficient unknown |
| External routing/OD API | Same OD workload and travel-time semantics | Request count, provider price, rate limits, retry/failure cost, latency, storage | Provider and price not fixed; do not invent |
| QGIS/ArcGIS workflow | Same map/coverage result and same analyst task | License tier, extensions, analyst time, preprocessing, export/verification steps | Must be measured from a declared version/licensing plan |
| Manual/spreadsheet workflow | Same input, allocation decision, and validation checklist | Analyst time, error/rework count, spreadsheet/tool cost | Not measured; do not use “manual is free” as a claim |
| Flat Tool Agent / Fixed Workflow | Same model, task, data, tools, solver, verifier, and budget | Tokens, calls, latency, failures, human correction, monetary price | Fair paired run still pending |
| Composite Skill + Harness | Same conditions as the other Agent arms | Same fields as Flat/Fixed plus planning/skill overhead | Current local evidence is not yet a paired fair comparison |

For each comparator, report both resource measurements and an evidence status. “Unavailable” is a valid result; it is preferable to a fabricated price or capability statement.

## 6. Monetary conversion policy

No monetary conversion is published in Phase 2A.

If a later phase introduces money, it must declare:

1. currency and price date;
2. hardware/cloud/API/model SKU;
3. whether tax, egress, storage, support, and human labor are included;
4. workload denominator, such as one analysis, 1,000 demand nodes, or 100,000 OD rows;
5. whether the value is invoice-measured, officially priced, or an explicitly labelled estimate;
6. sensitivity bounds for uncertain coefficients.

The conversion would then be explicit, for example:

```text
MoneyPerAnalysis
= Σ(resource_quantity_j × unit_price_j)
  + human_hours × labor_rate
  + allocated recurring costs
```

The current repository lacks the `unit_price_j`, labor rate, and allocation policy. Therefore the result is `unknown`, not zero.

## 7. Recommended reporting denominators

Every future cost-effectiveness table should include at least:

- per analysis run;
- per 1,000 positive demand nodes;
- per 100,000 OD rows;
- per month or per year for recurring operation, if an actual deployment period is defined;
- additional served population per abstract budget unit for recovery experiments;
- if money becomes available, monetary cost per additional served resident with the intervention definition stated.

The denominator must be printed beside the numerator. A runtime without its workload, or a cost without its period, is not an auditable comparison.

## 8. Model decision

**Current model status: `RESOURCE_BASELINE_READY / ABSTRACT_EFFECTIVENESS_READY / MONETARY_MODEL_INPUTS_MISSING`.**

The existing evidence is sufficient for a competition slide explaining the distinction between system cost and recovery effectiveness. It is not sufficient for a slide claiming a financial ROI or a competitor price advantage. Phase 2B should collect the missing inputs using the protocol in [phase2a_measurement_plan.md](./phase2a_measurement_plan.md).

