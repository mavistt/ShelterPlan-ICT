# ShelterPlan Competition Evidence & Cost-Effectiveness V2

## Phase 2A — Cost Evidence Inventory

**Audit date:** 2026-12-05  
**Scope:** read-only audit of the existing ShelterPlan repository, recorded experiments, and current remote branch heads.  
**Data policy:** all Module A data remains `DEMO_ONLY`; no original data, Manifest, GT, frozen benchmark case, B/C implementation, or historical report was changed for this audit.

## Executive conclusion

The repository already contains enough measured evidence to support a careful competition story, but not enough to claim a monetary deployment cost or a statistically fair Agent cost-effectiveness result.

What is currently defensible:

- A real-source, DEMO_ONLY Shiqi experiment measured the workload, solver runtime, peak sampled memory, service gaps, and a hypothetical recovery-budget curve.
- The recovery-budget curve supports an **abstract-unit effectiveness** analysis. It does not support RMB, engineering construction cost, or field impact claims.
- Module B has deterministic synthetic benchmark evidence and Module C has local-model token, call-count, and latency evidence. These are useful resource measurements, but they are not yet a paired Flat / Fixed / Composite monetary comparison.
- The current evidence supports the statement that ShelterPlan can expose a reproducible planning-and-verification workflow with traceable evidence. It does not support “lowest cost”, “saves X yuan”, “beats competitors”, or “field validated emergency planning”.

The next experiment may proceed as Phase 2B only after the measurement fields and fair comparison rules in [phase2a_measurement_plan.md](./phase2a_measurement_plan.md) are accepted.

## 1. Audit boundary and repository state

This audit uses the existing `feature/shelterplan-eval` worktree and the following recorded remote references. The branch table is an evidence locator, not a request to create or maintain more feature branches.

| Reference | Observed commit | Relevance to Phase 2A |
|---|---|---|
| `feature/shelterplan-eval` | `2f1e7afc67f0dfd1e6729839a8adbad5512d97af` | Current Eval/Module A evidence branch; source of this report |
| `integration/abc-shiqi-v2` | `14d686aa0043dad513eb9c165b873f04a6b5e80f` | Integration baseline recorded by the Eval manifest |
| `feat/composite-recovery-ui-bridge` | `b5781d4c336a42a5183cc696ab81e4e7fc5ac5bf` | B/C/D integration candidate; not used to infer cost results |
| `integration/composite-recovery-eval` | `94ae9c9c44a9275d1ceb4cd9c1d076a83463a9a1` | Historical integration candidate; not used to infer cost results |
| `feature/module-b` | `2dd03dcbc59127c3f5a28f2b694f527fe9658cab` | Historical B evidence source |
| `feature/module-c` | `2acf108ae1c97b7d321aa1c619c8d1716027af8f` | Historical C evidence source |
| `main` | `9a2b927932ac8e9e01b379735755087127afdbd9` | Stable reference; not used as an experiment result |

The repository contains ignored local run records under `outputs/module_b` and `outputs/module_c`; the committed reports are the durable evidence index. The Phase 2A reports do not promote an ignored machine output to a new benchmark result.

## 2. Evidence classification

Every item below is classified before it is used in a cost claim.

| Label | Meaning in this report |
|---|---|
| **Measured** | Directly recorded by a program, test harness, solver, profiler, or repository audit. |
| **Calculated** | Deterministically derived from measured values using a formula shown in the report. |
| **Estimated** | A scenario parameter or extrapolation that is not directly observed in the current run. It must be labelled as such. |
| **Unknown** | No auditable value is present in the current evidence. It must not be silently replaced by a price or assumption. |

## 3. Evidence inventory

| Evidence item | Classification | What is recorded | What it can support | What it cannot support | Source |
|---|---|---|---|---|---|
| Module A real-source baseline | Measured + DEMO_ONLY | 7,965 demand nodes; 24 shelters; 191,160 OD rows; estimated population 551,028.703; scenario demand 110,205.741; served 6,456.103; 2.486 s loader; 0.154 s baseline LP; sampled peak RSS 498,167,808 bytes | Reproducible workload and resource baseline for one configured data release | Real-world service quality, annual operating cost, construction cost, or field validity | [docs/module_b/REAL_DATA_EXPERIMENTS.md](../../docs/module_b/REAL_DATA_EXPERIMENTS.md), [docs/data_quality_a7.md](../../docs/data_quality_a7.md) |
| Module A gap diagnosis | Measured + DEMO_ONLY | 5,599 nodes / 67,097.287 persons with `NO_LEGAL_CONNECTION`; 2,035 nodes / 36,652.351 persons with `CAPACITY_COMPETITION_OR_INSUFFICIENCY` | The two-category service-gap story required by Competition Evidence V2 | Finer causal categories not validated by current GT; causal claims about roads, facilities, or policy | [docs/module_b/REAL_DATA_EXPERIMENTS.md](../../docs/module_b/REAL_DATA_EXPERIMENTS.md) |
| Recovery-budget curve | Measured execution + calculated indicators + estimated scenario parameters | Budgets 0, 1, 3, 6; 25% capacity increment per selected site; abstract cost 1 per option; Greedy and MIP both recorded; served 6,456.103 → 6,636.103 | Marginal service gain and diminishing-return analysis in abstract budget units | RMB, actual construction/repair work, dependent projects, or generalization beyond this scenario | [docs/module_b/REAL_DATA_EXPERIMENTS.md](../../docs/module_b/REAL_DATA_EXPERIMENTS.md) |
| Module B synthetic benchmark | Measured synthetic benchmark | 40 deterministic cases; SkillGraphVerifier verified task success 40/40; safe rejection 8/8 applicable; injected-fault recall 100%; false-positive clean 0; mean Greedy gap vs independent budget oracle 0.0481% | Verifier, guard, feasibility, and controlled optimization evidence | Real-user Agent cost, field performance, or LLM efficiency | [docs/module_b/BENCHMARK_EVALUATION.md](../../docs/module_b/BENCHMARK_EVALUATION.md) |
| Stage 3 pilot | Measured pilot execution | 8 frozen cases; 6 PASS and 2 UNSCORABLE; 6 actual B executions; LLM/Agent `NOT_RUN`; recorded case runtimes for successful B routes | B-side trace and solver execution evidence | Formal Agent score, VETS result, or cost comparison across Agent arms | [reports/stage3_pilot/stage3_pilot_report.md](../stage3_pilot/stage3_pilot_report.md) |
| Module C V1 local-model comparison | Measured local resource evidence | Gemma local model via Ollama; 24 NL cases; holdout 14; harness 6/14 vs baseline 3/14; calls, tokens, tool calls, and latency recorded; local RTX 4070 Laptop 8 GB | A reproducible local-model resource and workflow comparison | Cloud price, commercial API price, total human labor, or fair comparison with other Agent arms | [docs/module_c/HARNESS_V1_REPORT.md](../../docs/module_c/HARNESS_V1_REPORT.md) |
| Module C V2.2 | Measured regression/resource evidence | 244 tests passed; post-fix harness arm 41/47; baseline arm pending; tokens/case 1,118.5; calls/case 1.277; case latency p50/p95 7,614.3/22,642.6 ms | Current harness implementation and local resource fields | Paired Flat/Fixed/Composite causal comparison or monetary savings | [docs/module_c/HARNESS_V2_2_REPORT.md](../../docs/module_c/HARNESS_V2_2_REPORT.md) |
| Module A data-quality audit | Measured audit | 24 shelters unverified; approximate/unknown coordinates 24; capacity evidence missing 24; 7,965 demand nodes; 19 network components; 172,704 reachable OD pairs; 18,456 unreachable pairs | Honest boundary and data-risk disclosure | Real pilot acceptance, official shelter capacity, or emergency-readiness claim | [docs/data_quality_a7.md](../../docs/data_quality_a7.md), [docs/data_quality_pilot.md](../../docs/data_quality_pilot.md) |
| Source/processed artifact sizes | Measured repository metadata | Manifest records file bytes and hashes; two large raw inputs are LFS pointers in this checkout | Reproducibility and storage inventory | Cloud storage bill, backup bill, bandwidth, or update frequency | `sources/source_manifest.json` |

## 4. Existing cost-related measurements

### 4.1 System resource measurements

The strongest current system-cost evidence is a resource baseline for one real-source DEMO_ONLY workload:

| Resource dimension | Recorded value | Status | Interpretation |
|---|---:|---|---|
| Input workload | 7,965 demand nodes; 24 shelters; 191,160 OD rows | Measured | Fixed reference workload for normalization, not a universal workload size |
| Loader wall time | 2.486 s | Measured | One recorded run; not a scaling law |
| Baseline LP wall time | 0.154 s | Measured | One solver configuration and one scenario |
| Sampled peak RSS | 498,167,808 bytes, approximately 475.2 MiB | Measured | Sampling-based peak; not a complete process or host memory bill |
| Successful B case runtimes | 233.416–3,930.302 ms for selected Stage 3 cases | Measured | Mixed cases/routes; not directly interchangeable with the Module A baseline |
| LLM calls/tokens/latency | Recorded in Module C reports | Measured | Local-model resource counters; no monetary conversion |
| Electricity, cloud compute, paid API, storage, backup | Not recorded | Unknown | Must remain unknown until billing or an explicit price model is supplied |
| Human data review, incident response, maintenance | Not recorded | Unknown | Must be measured separately; cannot be inferred from wall time |

Derived workload-normalized indicators are shown in [phase2a_cost_model.md](./phase2a_cost_model.md). They are reporting normalizations, not evidence that runtime grows linearly with demand nodes or OD rows.

### 4.2 Recovery effectiveness measurements

The Shiqi recovery curve is an effectiveness experiment under a deliberately abstract intervention model. It records service volume, not money:

- Baseline: 6,456.103 served.
- Budget 1: 6,531.103 served, +75.000.
- Budget 3: 6,581.103 served, +125.000.
- Budget 6: 6,636.103 served, +180.000.
- The option cost is 1 abstract unit per selected option, with a hypothetical 25% capacity increment. The unit is not RMB and is not a construction estimate.
- Greedy and MIP were run under the same stated conditions; this supports a scenario-level algorithm comparison, not a universal claim that Greedy is always optimal.

## 5. Cost dimensions: current status

| Cost dimension | Current evidence | Status | Required before monetary claim |
|---|---|---|---|
| Data acquisition and licensing | Source files and provenance are recorded; no paid license invoice or agreement | Unknown | Source owner, license, acquisition time, and any paid fee |
| Data preparation | Loader runtime and repository artifact metadata | Measured resource only | Human time, update cadence, preprocessing CPU/RAM, and repeat runs |
| OD/routing generation | Existing OD row counts and matrix artifacts | Partial / measured output only | Generation wall time, API/request count, failures, provider price or local compute bill |
| Optimization | LP/B solver runtimes and statuses | Measured resource only | Repeated p50/p95, host cost basis, concurrency, and solver licensing status |
| LLM inference | Local model, tokens/calls/latency in Module C | Measured local resource only | Provider/model price, or a clearly labelled local hardware cost model |
| Infrastructure | RTX 4070 Laptop is recorded for V1; no complete deployment topology | Partial | CPU/GPU/VM/container hours, uptime, storage, network, backup |
| Storage and trace retention | File bytes/hashes and ignored run artifacts | Partial | Retention policy, backup copies, object-store price, transfer volume |
| Human operation | Not measured | Unknown | Timed data review, configuration, triage, and reporting tasks |
| Recovery investment | Abstract budget units and served-population curve | Measured + calculated under scenario assumptions | Real intervention cost, feasibility, dependencies, and field validation |

## 6. Claim audit

### Claims supported now

1. ShelterPlan can produce a reproducible DEMO_ONLY service-gap analysis from a versioned Module A release.
2. The current workflow distinguishes unreachable demand from capacity competition/insufficiency using the two categories supported by the existing evidence.
3. A fixed Shiqi scenario has a recorded abstract recovery-budget curve and independent Greedy/MIP result records.
4. The repository records useful computational resource indicators: loader time, solver time, sampled memory, LLM calls/tokens, and latency.
5. The reports preserve data-quality limitations and do not silently turn unverified shelter capacities into field-truth capacity.

### Claims not supported by the current evidence

- “ShelterPlan costs X RMB per analysis” or “saves X RMB per incident”.
- “ShelterPlan is cheaper than ArcGIS, a routing API, a spreadsheet, or another Agent.”
- “Each abstract budget unit corresponds to a construction, repair, or procurement amount.”
- “The 40-case synthetic benchmark is a real-user cost-effectiveness study.”
- “The VETS score is a formal Agent result.”
- “The model is validated for real emergency deployment.”

## 7. Phase 2A decision

**Decision: `COST_EVIDENCE_AUDITED / MONETARY_COST_NOT_YET_MEASURABLE`.**

The project is ready to define Phase 2B measurements, not to publish a monetary cost number. The next run must preserve the current scenario and data identity, record each resource dimension with units and run IDs, and keep recovery effectiveness separate from system operating cost.

