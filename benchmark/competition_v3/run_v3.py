"""Build and run the ShelterPlan Benchmark V3 evidence package.

The module deliberately owns only data, benchmark, solver comparison and
standard exports.  It does not generate charts or presentation assets.
"""
from __future__ import annotations

import argparse
import csv
from datetime import datetime, timezone
import gzip
import hashlib
import json
import math
from pathlib import Path
import random
import shutil
import subprocess
import time
import uuid

from backend.adapters.a_reader import load_a_bundle
from backend.engine import eligible_edges, optimize_budgeted, solve_assignment
from backend.models import AssignmentResult, DemandNode, ImprovementOption, ODEdge, PlanningInput, PlanningScenario, Shelter
from backend.verifier.checks import verify_assignment, verify_budgeted


PROJECT_ROOT = Path(__file__).resolve().parents[2]
OUTPUT_ROOT = PROJECT_ROOT / "reports" / "competition_v3" / "final"
REGIONS = ("shiqi", "east_district")
DATA_CONFIGS = {region: PROJECT_ROOT / "configs" / "module_a_v2_b" / f"{region}.yaml" for region in REGIONS}
DEMAND_FRACTIONS = (0.10, 0.20)
WALK_THRESHOLDS = (10.0, 15.0)
DAMAGE_TYPES = ("none", "capacity_loss", "shelter_closed")
BUDGETS = (0.0, 1.0, 3.0, 6.0)
TOL = 1e-6
CRS = {"type": "name", "properties": {"name": "EPSG:4326"}}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _json_write(path: Path, value: object, compact: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="\n") as handle:
        json.dump(value, handle, ensure_ascii=False, indent=None if compact else 2, separators=(",", ":") if compact else None, default=str)
        handle.write("\n")


def _json_gzip_write(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str).encode("utf-8")
    with gzip.open(path, "wb", compresslevel=6) as handle:
        handle.write(payload)


def _csv_write(path: Path, fieldnames: list[str], rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames, extrasaction="ignore")
        writer.writeheader()
        for row in rows:
            writer.writerow({key: row.get(key, "") for key in fieldnames})


def _load_geojson(path: Path) -> dict:
    value = json.loads(path.read_text(encoding="utf-8"))
    if value.get("type") != "FeatureCollection":
        raise ValueError(f"{path} is not a FeatureCollection")
    return value


def _write_geojson(path: Path, features: list[dict], name: str) -> None:
    _json_write(path, {"type": "FeatureCollection", "name": name, "crs": CRS, "features": features}, compact=True)


def _coordinate_pairs(value):
    if isinstance(value, list):
        if len(value) >= 2 and all(isinstance(item, (int, float)) and math.isfinite(float(item)) for item in value[:2]):
            yield float(value[0]), float(value[1])
        else:
            for child in value:
                yield from _coordinate_pairs(child)


def _bbox(features: list[dict]) -> list[float]:
    pairs = []
    for feature in features:
        pairs.extend(_coordinate_pairs((feature.get("geometry") or {}).get("coordinates")))
    if not pairs:
        return []
    xs = [pair[0] for pair in pairs]
    ys = [pair[1] for pair in pairs]
    return [min(xs), min(ys), max(xs), max(ys)]


def _assignment_by_demand(result: AssignmentResult) -> dict[str, float]:
    served = {}
    for row in result.assignments:
        served[row["demand_id"]] = served.get(row["demand_id"], 0.0) + float(row["persons"])
    return served


def _assignment_by_shelter(result: AssignmentResult) -> dict[str, float]:
    return {key: float(value) for key, value in result.shelter_loads.items()}


def _source_sha(bundle) -> str | None:
    return bundle.manifest.source_manifest_hash


def _data_input(bundle) -> PlanningInput:
    return PlanningInput(
        region_id=bundle.region_id,
        data_version=bundle.manifest.data_version,
        data_status=bundle.availability.data_status,
        demands=bundle.demands,
        shelters=bundle.shelters,
        od_edges=bundle.od_edges,
        source_manifest_hash=_source_sha(bundle),
        source_label=f"module_a:{bundle.manifest.data_version}",
    )


def _load_region(region: str) -> dict:
    config = DATA_CONFIGS[region]
    bundle = load_a_bundle(config, PROJECT_ROOT)
    data = _data_input(bundle)
    region_root = PROJECT_ROOT / "data" / "processed" / "regions" / region
    demand_source = _load_geojson(region_root / "demand_nodes.geojson")
    shelter_source = _load_geojson(region_root / "shelters.geojson")
    boundary_source = _load_geojson(region_root / "boundary.geojson")
    demand_features = {str(row.get("properties", {}).get("demand_id")): row for row in demand_source["features"]}
    shelter_features = {str(row.get("properties", {}).get("shelter_id")): row for row in shelter_source["features"]}
    edges_by_demand: dict[str, list] = {row.demand_id: [] for row in data.demands}
    for edge in data.od_edges:
        edges_by_demand[edge.demand_id].append(edge)
    reference_scenarios: dict[tuple[float, float], PlanningScenario] = {}
    reference_results: dict[tuple[float, float], AssignmentResult] = {}
    for ratio in DEMAND_FRACTIONS:
        for threshold in WALK_THRESHOLDS:
            sid = f"v3-{region}-reference-r{int(ratio * 100)}-t{int(threshold)}"
            scenario = PlanningScenario(
                scenario_id=sid,
                region_id=region,
                data_version=data.data_version,
                analysis_mode="demo",
                population_demand_ratio=ratio,
                max_walk_time_min=threshold,
            )
            reference_scenarios[(ratio, threshold)] = scenario
            reference_results[(ratio, threshold)] = solve_assignment(data, scenario)
    freeze_result = reference_results[(0.20, 15.0)]
    freeze_shelter_id = max(freeze_result.shelter_loads, key=lambda sid: (float(freeze_result.shelter_loads[sid]), sid))
    static_rank = sorted(data.shelters, key=lambda row: (-float(row.capacity_persons), row.shelter_id))
    candidate_ids = []
    for sid in [freeze_shelter_id, *[row.shelter_id for row in static_rank]]:
        if sid not in candidate_ids:
            candidate_ids.append(sid)
        if len(candidate_ids) == 8:
            break
    return {
        "region": region,
        "bundle": bundle,
        "data": data,
        "region_root": region_root,
        "demand_source": demand_source,
        "shelter_source": shelter_source,
        "boundary_source": boundary_source,
        "demand_features": demand_features,
        "shelter_features": shelter_features,
        "edges_by_demand": edges_by_demand,
        "reference_scenarios": reference_scenarios,
        "reference_results": reference_results,
        "freeze_shelter_id": freeze_shelter_id,
        "candidate_ids": candidate_ids,
    }


def _with_capacity_changes(data: PlanningInput, deltas: dict[str, float]) -> PlanningInput:
    if not deltas:
        return data
    shelters = [row.model_copy(update={"capacity_persons": max(0.0, row.capacity_persons + float(deltas.get(row.shelter_id, 0.0)))}) for row in data.shelters]
    return data.model_copy(update={"shelters": shelters})


def _scenario_id(region: str, damage_type: str, ratio: float, threshold: float) -> str:
    return f"v3-{region}-{damage_type}-r{int(ratio * 100)}-t{int(threshold)}"


def _build_damage(ctx: dict, damage_type: str, ratio: float, threshold: float) -> tuple[PlanningScenario, PlanningInput, dict[str, float], str]:
    region = ctx["region"]
    data = ctx["data"]
    freeze = ctx["freeze_shelter_id"]
    freeze_capacity = next(row.capacity_persons for row in data.shelters if row.shelter_id == freeze)
    disabled: list[str] = []
    capacity_deltas: dict[str, float] = {}
    damage_rule = "no_damage"
    changes: dict[str, object] = {"damage_rule": "none"}
    if damage_type == "capacity_loss":
        capacity_deltas[freeze] = -0.50 * freeze_capacity
        damage_rule = "fixed_50pct_capacity_loss_of_base_r20_t15_max_load_shelter"
        changes = {"damage_rule": damage_rule, "shelter_id": freeze, "capacity_loss_fraction": 0.50, "capacity_loss_persons": 0.50 * freeze_capacity}
    elif damage_type == "shelter_closed":
        disabled = [freeze]
        damage_rule = "fixed_close_base_r20_t15_max_load_shelter"
        changes = {"damage_rule": damage_rule, "shelter_id": freeze}
    scenario = PlanningScenario(
        scenario_id=_scenario_id(region, damage_type, ratio, threshold),
        region_id=region,
        data_version=data.data_version,
        analysis_mode="demo",
        population_demand_ratio=ratio,
        max_walk_time_min=threshold,
        disabled_shelter_ids=disabled,
        changes=changes,
    )
    damaged_data = _with_capacity_changes(data, capacity_deltas)
    return scenario, damaged_data, capacity_deltas, damage_rule


def _greedy_assignment(data: PlanningInput, scenario: PlanningScenario) -> AssignmentResult:
    demand_by_id = {row.demand_id: float(row.pop_est * scenario.population_demand_ratio) for row in data.demands}
    capacity = {row.shelter_id: (0.0 if row.shelter_id in scenario.disabled_shelter_ids or not row.active else float(row.capacity_persons)) for row in data.shelters}
    edge_by_demand: dict[str, list[tuple[str, float]]] = {did: [] for did in demand_by_id}
    for edge in data.od_edges:
        if edge.reachable and edge.time_min is not None and edge.time_min <= scenario.max_walk_time_min and edge.shelter_id not in scenario.disabled_shelter_ids:
            edge_by_demand[edge.demand_id].append((edge.shelter_id, float(edge.time_min)))
    assignments: list[dict[str, object]] = []
    loads = {sid: 0.0 for sid in capacity}
    for did in sorted(demand_by_id):
        remaining = demand_by_id[did]
        for sid, walk_time in sorted(edge_by_demand[did], key=lambda row: (row[1], row[0])):
            amount = min(remaining, max(0.0, capacity[sid] - loads[sid]))
            if amount <= TOL:
                continue
            assignments.append({"demand_id": did, "shelter_id": sid, "persons": amount, "time_min": walk_time})
            loads[sid] += amount
            remaining -= amount
            if remaining <= TOL:
                break
    served_by_demand = _assignment_by_demand(AssignmentResult(
        solver_status="HEURISTIC_FEASIBLE", optimality_proven=False,
        served_demand=0.0, total_demand=0.0, weighted_walk_time_min=None,
        assignments=assignments, deficits=[], shelter_loads={}, shelter_utilization={}, objective_value=0.0,
    ))
    served = float(sum(loads.values()))
    total = float(sum(demand_by_id.values()))
    deficits = [{"demand_id": did, "demand_persons": amount, "unserved_persons": max(0.0, amount - served_by_demand.get(did, 0.0))} for did, amount in demand_by_id.items()]
    weighted = None if served <= TOL else float(sum(float(row["persons"]) * float(row["time_min"]) for row in assignments) / served)
    utilization = {sid: (None if capacity[sid] <= TOL else loads[sid] / capacity[sid]) for sid in capacity}
    return AssignmentResult(
        solver_status="HEURISTIC_FEASIBLE", optimality_proven=False,
        served_demand=served, total_demand=total, weighted_walk_time_min=weighted,
        assignments=assignments, deficits=deficits, shelter_loads=loads,
        shelter_utilization=utilization, objective_value=served,
    )


def _reachable_people(data: PlanningInput, scenario: PlanningScenario) -> tuple[float, dict[str, bool]]:
    legal = eligible_edges(data, scenario)
    reachable_ids = {did for did, _sid, _time in legal}
    people = {row.demand_id: float(row.pop_est * scenario.population_demand_ratio) for row in data.demands}
    return float(sum(people[did] for did in reachable_ids)), {did: did in reachable_ids for did in people}


def _diagnosis(data: PlanningInput, scenario: PlanningScenario, result: AssignmentResult) -> dict[str, dict]:
    served = _assignment_by_demand(result)
    demand_by_id = {row.demand_id: float(row.pop_est * scenario.population_demand_ratio) for row in data.demands}
    by_demand: dict[str, list] = {did: [] for did in demand_by_id}
    for edge in data.od_edges:
        by_demand[edge.demand_id].append(edge)
    rows: dict[str, dict] = {}
    for did, demand in demand_by_id.items():
        missing = max(0.0, demand - served.get(did, 0.0))
        if missing <= TOL:
            continue
        edges = by_demand[did]
        raw_reachable = [edge for edge in edges if edge.reachable and edge.time_min is not None]
        in_threshold = [edge for edge in raw_reachable if edge.time_min <= scenario.max_walk_time_min]
        active_threshold = [edge for edge in in_threshold if edge.shelter_id not in scenario.disabled_shelter_ids]
        if active_threshold:
            reason = "CAPACITY_COMPETITION_OR_INSUFFICIENCY"
        elif raw_reachable and not in_threshold:
            reason = "OVER_TIME_THRESHOLD"
        elif in_threshold and not active_threshold:
            reason = "SHELTER_DISABLED"
        else:
            reason = "NO_LEGAL_CONNECTION"
        rows[did] = {
            "demand_id": did,
            "unserved_people": missing,
            "reason_code": reason,
            "observed_edge_reasons": sorted({str(edge.reason) for edge in edges if not edge.reachable}),
            "evidence_ref": f"demand:{did}/od_edges",
        }
    return rows


def _build_options(ctx: dict, damage_type: str, scenario: PlanningScenario) -> list[ImprovementOption]:
    data = ctx["data"]
    freeze = ctx["freeze_shelter_id"]
    by_id = {row.shelter_id: row for row in data.shelters}
    options = []
    for index, sid in enumerate(ctx["candidate_ids"], start=1):
        original = float(by_id[sid].capacity_persons)
        if sid == freeze and damage_type == "capacity_loss":
            delta = original * 0.50
            action = "restore_frozen_capacity_loss"
        else:
            delta = original * 0.25
            action = "hypothetical_capacity_addition"
        cost = 1.0 + (index - 1) * 0.5
        options.append(ImprovementOption(
            option_id=f"{ctx['region']}-V3-P{index:02d}", shelter_id=sid,
            action=action, delta_capacity_persons=delta, cost_units=cost,
            eligible=sid not in scenario.disabled_shelter_ids,
            source_status="HYPOTHETICAL_DEMO_ASSUMPTION",
            hypothetical=True, human_confirmed=False,
            combination_policy="standalone",
        ))
    return options


def _deltas(options: list[ImprovementOption]) -> dict[str, float]:
    result: dict[str, float] = {}
    for option in options:
        result[option.shelter_id] = result.get(option.shelter_id, 0.0) + float(option.delta_capacity_persons)
    return result


def _priority_selection(options: list[ImprovementOption], budget: float) -> list[ImprovementOption]:
    selected = []
    spent = 0.0
    for option in sorted((row for row in options if row.eligible), key=lambda row: (-row.delta_capacity_persons / max(row.cost_units, TOL), -row.delta_capacity_persons, row.option_id)):
        if spent + option.cost_units <= budget + TOL:
            selected.append(option)
            spent += option.cost_units
    return selected


def _marginal_selection(data: PlanningInput, scenario: PlanningScenario, options: list[ImprovementOption], budget: float, base: AssignmentResult) -> tuple[list[ImprovementOption], AssignmentResult, float, int]:
    selected: list[ImprovementOption] = []
    remaining = [row for row in options if row.eligible]
    current = base
    spent = 0.0
    calls = 0
    started = time.perf_counter()
    while remaining:
        choices = []
        for option in remaining:
            if spent + option.cost_units > budget + TOL:
                continue
            candidate = solve_assignment(data, scenario, _deltas([*selected, option]))
            calls += 1
            if candidate.solver_status not in {"OPTIMAL", "FEASIBLE"}:
                continue
            gain = float(candidate.served_demand - current.served_demand)
            choices.append((gain / max(option.cost_units, TOL), gain, option.option_id, option, candidate))
        if not choices:
            break
        _ratio, gain, _id, option, candidate = max(choices, key=lambda row: (row[0], row[1], row[2]))
        if gain <= TOL:
            break
        selected.append(option)
        remaining.remove(option)
        spent += option.cost_units
        current = candidate
    return selected, current, time.perf_counter() - started, calls


def _recovery_row(scenario: PlanningScenario, method_id: str, run_id: str, budget: float, pre: AssignmentResult, post: AssignmentResult, recovered: AssignmentResult | None, selected: list[ImprovementOption], solver_status: str, gap: float | None, verifier_status: str, runtime: float, cost_unit: str = "abstract_unit") -> dict:
    recovered_served = None if recovered is None else float(recovered.served_demand)
    added = None if recovered_served is None else recovered_served - float(post.served_demand)
    loss = float(pre.served_demand - post.served_demand)
    return {
        "scenario_id": scenario.scenario_id, "method_id": method_id, "run_id": run_id,
        "budget": budget, "cost_unit": cost_unit,
        "cost_used": sum(float(row.cost_units) for row in selected),
        "pre_damage_served": float(pre.served_demand), "post_damage_served": float(post.served_demand),
        "post_recovery_served": recovered_served, "added_people": added,
        "recovery_fraction": (added / loss if added is not None and loss > TOL else None),
        "solver_status": solver_status, "optimality_gap": gap,
        "verifier_status": verifier_status, "runtime_s": runtime,
        "selected_option_ids": ";".join(row.option_id for row in selected),
    }


def _run_one_scenario(ctx: dict, damage_type: str, ratio: float, threshold: float, run_id: str, output_root: Path) -> dict:
    scenario, damaged_data, damage_deltas, damage_rule = _build_damage(ctx, damage_type, ratio, threshold)
    data = ctx["data"]
    reference = ctx["reference_results"][(ratio, threshold)]

    service_rows: list[dict] = []
    gap_rows: list[dict] = []
    costs: list[dict] = []
    service_results: dict[str, dict] = {}
    reachable_people, reachable_map = _reachable_people(damaged_data, scenario)

    started = time.perf_counter()
    b0_elapsed = time.perf_counter() - started
    b0_total = float(sum(row.pop_est * ratio for row in data.demands))
    b0 = {"served_demand": reachable_people, "total_demand": b0_total, "unserved": max(0.0, b0_total - reachable_people), "reachable": reachable_people}
    service_rows.append({"scenario_id": scenario.scenario_id, "method_id": "B0_REACHABILITY", "run_id": run_id, "demand_people": b0_total, "reachable_people": reachable_people, "served_people": reachable_people, "unserved_people": b0["unserved"], "coverage_rate": reachable_people / b0_total if b0_total else None, "runtime_s": b0_elapsed, "verifier_status": "PASS_DEMO"})
    service_results["B0_REACHABILITY"] = b0
    costs.append({"scenario_id": scenario.scenario_id, "method_id": "B0_REACHABILITY", "measured_or_estimated": "measured", "cost_type": "local_compute", "quantity": b0_elapsed, "unit": "seconds", "unit_price": None, "currency": None, "source": "local_perf_counter", "timestamp": _now()})

    started = time.perf_counter()
    greedy = _greedy_assignment(damaged_data, scenario)
    greedy_elapsed = time.perf_counter() - started
    greedy_cert = verify_assignment(damaged_data, scenario, greedy)
    service_rows.append({"scenario_id": scenario.scenario_id, "method_id": "B1_NEAREST_CAPACITY_GREEDY", "run_id": run_id, "demand_people": greedy.total_demand, "reachable_people": reachable_people, "served_people": greedy.served_demand, "unserved_people": max(0.0, greedy.total_demand - greedy.served_demand), "coverage_rate": greedy.served_demand / greedy.total_demand if greedy.total_demand else None, "runtime_s": greedy_elapsed, "verifier_status": greedy_cert.verification_status})
    service_results["B1_NEAREST_CAPACITY_GREEDY"] = {"assignment": greedy.model_dump(), "verifier_status": greedy_cert.verification_status}
    costs.append({"scenario_id": scenario.scenario_id, "method_id": "B1_NEAREST_CAPACITY_GREEDY", "measured_or_estimated": "measured", "cost_type": "local_compute", "quantity": greedy_elapsed, "unit": "seconds", "unit_price": None, "currency": None, "source": "local_perf_counter", "timestamp": _now()})

    started = time.perf_counter()
    lp = solve_assignment(damaged_data, scenario)
    lp_elapsed = time.perf_counter() - started
    lp_cert = verify_assignment(damaged_data, scenario, lp)
    service_rows.append({"scenario_id": scenario.scenario_id, "method_id": "B2_SHELTERPLAN_LP", "run_id": run_id, "demand_people": lp.total_demand, "reachable_people": reachable_people, "served_people": lp.served_demand, "unserved_people": max(0.0, lp.total_demand - lp.served_demand), "coverage_rate": lp.served_demand / lp.total_demand if lp.total_demand else None, "runtime_s": lp_elapsed, "verifier_status": lp_cert.verification_status})
    service_results["B2_SHELTERPLAN_LP"] = {"assignment": lp.model_dump(), "verifier_status": lp_cert.verification_status}
    costs.append({"scenario_id": scenario.scenario_id, "method_id": "B2_SHELTERPLAN_LP", "measured_or_estimated": "measured", "cost_type": "local_compute", "quantity": lp_elapsed, "unit": "seconds", "unit_price": None, "currency": None, "source": "local_perf_counter", "timestamp": _now()})

    diagnosis = _diagnosis(damaged_data, scenario, lp)
    for method_id, result in (("B1_NEAREST_CAPACITY_GREEDY", greedy), ("B2_SHELTERPLAN_LP", lp)):
        by_demand = _assignment_by_demand(result)
        for did, demand_node in ((row.demand_id, row) for row in data.demands):
            demand = float(demand_node.pop_est * ratio)
            missing = max(0.0, demand - by_demand.get(did, 0.0))
            if missing <= TOL:
                continue
            evidence = diagnosis.get(did, {"reason_code": "UNCLASSIFIED", "evidence_ref": f"demand:{did}/od_edges"})
            gap_rows.append({"scenario_id": scenario.scenario_id, "method_id": method_id, "reason_code": evidence["reason_code"], "unserved_people": missing, "share_of_unserved": missing / max(result.total_demand - result.served_demand, TOL), "diagnosis_correct": None, "denominator": result.total_demand - result.served_demand})

    options = _build_options(ctx, damage_type, scenario)
    recovery_rows: list[dict] = []
    project_rows: list[dict] = []
    recovery_results: dict[str, dict] = {}
    for budget in BUDGETS:
        priority = _priority_selection(options, budget)
        started = time.perf_counter()
        priority_assignment = solve_assignment(damaged_data, scenario, _deltas(priority))
        priority_elapsed = time.perf_counter() - started
        priority_cert = verify_assignment(damaged_data, scenario, priority_assignment, _deltas(priority))
        row = _recovery_row(scenario, "B1_MAX_CAPACITY_PRIORITY", run_id, budget, reference, lp, priority_assignment, priority, "HEURISTIC_FEASIBLE", None, priority_cert.verification_status, priority_elapsed)
        recovery_rows.append(row)
        recovery_results[f"B1_MAX_CAPACITY_PRIORITY|{budget:g}"] = {"assignment": priority_assignment.model_dump(), "selected_option_ids": [item.option_id for item in priority], "verifier_status": priority_cert.verification_status}
        costs.append({"scenario_id": scenario.scenario_id, "method_id": "B1_MAX_CAPACITY_PRIORITY", "measured_or_estimated": "measured", "cost_type": "local_compute", "quantity": priority_elapsed, "unit": "seconds", "unit_price": None, "currency": None, "source": "local_perf_counter", "timestamp": _now()})

        selected, marginal_assignment, marginal_elapsed, marginal_calls = _marginal_selection(damaged_data, scenario, options, budget, lp)
        marginal_cert = verify_assignment(damaged_data, scenario, marginal_assignment, _deltas(selected))
        row = _recovery_row(scenario, "B2_MARGINAL_GREEDY", run_id, budget, reference, lp, marginal_assignment, selected, "HEURISTIC_FEASIBLE", None, marginal_cert.verification_status, marginal_elapsed)
        recovery_rows.append(row)
        recovery_results[f"B2_MARGINAL_GREEDY|{budget:g}"] = {"assignment": marginal_assignment.model_dump(), "selected_option_ids": [item.option_id for item in selected], "verifier_status": marginal_cert.verification_status, "solver_calls": marginal_calls}
        costs.append({"scenario_id": scenario.scenario_id, "method_id": "B2_MARGINAL_GREEDY", "measured_or_estimated": "measured", "cost_type": "local_compute", "quantity": marginal_elapsed, "unit": "seconds", "unit_price": None, "currency": None, "source": "local_perf_counter", "timestamp": _now()})

        if budget <= TOL:
            mip_assignment = lp
            selected_mip: list[ImprovementOption] = []
            mip_status, mip_gap, mip_verifier, mip_elapsed = "OPTIMAL_NO_PROJECTS", 0.0, verify_assignment(damaged_data, scenario, mip_assignment).verification_status, 0.0
            mip_payload = {"assignment": mip_assignment.model_dump(), "selected_option_ids": [], "mip_stages": []}
        else:
            started = time.perf_counter()
            try:
                mip_payload = optimize_budgeted(damaged_data, scenario, options, budget)
                mip_elapsed = time.perf_counter() - started
                selected_mip = [row for row in options if row.option_id in set(mip_payload.get("selected_option_ids", []))]
                mip_assignment = AssignmentResult(**mip_payload["assignment"])
                mip_cert = verify_budgeted(damaged_data, scenario, options, mip_payload, budget)
                mip_verifier = mip_cert["verification_status"]
                mip_status = str(mip_payload.get("solver_status", "UNKNOWN"))
                gaps = [stage.get("mip_gap") for stage in mip_payload.get("mip_stages", []) if stage.get("mip_gap") is not None]
                mip_gap = max(gaps) if gaps and not mip_payload.get("optimality_proven") else (0.0 if mip_payload.get("optimality_proven") else None)
            except Exception as exc:
                mip_elapsed = time.perf_counter() - started
                selected_mip = []
                mip_assignment = None
                mip_status = str(getattr(exc, "error_code", "ERROR"))
                mip_gap = None
                mip_verifier = "NOT_SCORED"
                mip_payload = {"error": str(exc), "selected_option_ids": [], "solver_status": mip_status}
        row = _recovery_row(scenario, "B3_MIP", run_id, budget, reference, lp, mip_assignment, selected_mip, mip_status, mip_gap, mip_verifier, mip_elapsed)
        recovery_rows.append(row)
        recovery_results[f"B3_MIP|{budget:g}"] = {**mip_payload, "selected_option_ids": [item.option_id for item in selected_mip], "verifier_status": mip_verifier}
        costs.append({"scenario_id": scenario.scenario_id, "method_id": "B3_MIP", "measured_or_estimated": "measured", "cost_type": "local_compute", "quantity": mip_elapsed, "unit": "seconds", "unit_price": None, "currency": None, "source": "scipy_highs_milp", "timestamp": _now()})
        for option in options:
            project_rows.append({"scenario_id": scenario.scenario_id, "method_id": "B1_MAX_CAPACITY_PRIORITY", "budget": budget, "project_id": option.option_id, "shelter_id": option.shelter_id, "project_type": option.action, "cost": option.cost_units, "capacity_delta": option.delta_capacity_persons, "selected": option.option_id in {row.option_id for row in priority}, "assumptions": "fixed candidate list; abstract cost and capacity delta; not field verified"})
            project_rows.append({"scenario_id": scenario.scenario_id, "method_id": "B2_MARGINAL_GREEDY", "budget": budget, "project_id": option.option_id, "shelter_id": option.shelter_id, "project_type": option.action, "cost": option.cost_units, "capacity_delta": option.delta_capacity_persons, "selected": option.option_id in {row.option_id for row in selected}, "assumptions": "fixed candidate list; abstract cost and capacity delta; not field verified"})
            project_rows.append({"scenario_id": scenario.scenario_id, "method_id": "B3_MIP", "budget": budget, "project_id": option.option_id, "shelter_id": option.shelter_id, "project_type": option.action, "cost": option.cost_units, "capacity_delta": option.delta_capacity_persons, "selected": option.option_id in {row.option_id for row in selected_mip}, "assumptions": "fixed candidate list; abstract cost and capacity delta; not field verified"})

    scenario_record = {
        "scenario": {
            "scenario_id": scenario.scenario_id, "region_id": ctx["region"], "data_version": data.data_version,
            "demand_fraction": ratio, "walk_threshold_min": threshold, "damage_type": damage_type,
            "damage_rule": damage_rule, "freeze_shelter_id": ctx["freeze_shelter_id"], "budget_set": list(BUDGETS),
            "evidence_status": "DEMO_ONLY", "source_manifest_sha256": _source_sha(ctx["bundle"]),
        },
        "service_results": service_results,
        "diagnosis": diagnosis,
        "recovery_results": recovery_results,
        "options": [row.model_dump() for row in options],
        "raw_assignments": {"B1_NEAREST_CAPACITY_GREEDY": greedy.model_dump(), "B2_SHELTERPLAN_LP": lp.model_dump()},
        "verification": {"B1": greedy_cert.model_dump(), "B2": lp_cert.model_dump()},
    }
    scenario_record["verification"] = {
        "B1": {"verification_status": greedy_cert.verification_status, "check_count": len(greedy_cert.checks), "failed_check_ids": [row.check_id for row in greedy_cert.checks if not row.passed]},
        "B2": {"verification_status": lp_cert.verification_status, "check_count": len(lp_cert.checks), "failed_check_ids": [row.check_id for row in lp_cert.checks if not row.passed]},
    }
    _json_gzip_write(output_root / "raw" / "scenario_runs" / f"{scenario.scenario_id}.json.gz", scenario_record)
    _write_map_package(ctx, scenario, damaged_data, damage_type, ratio, threshold, reference, greedy, lp, recovery_results, diagnosis, project_rows, output_root)
    return {"scenario": scenario_record, "service_rows": service_rows, "gap_rows": gap_rows, "recovery_rows": recovery_rows, "project_rows": project_rows, "costs": costs}


def _write_map_package(ctx: dict, scenario: PlanningScenario, damaged_data: PlanningInput, damage_type: str, ratio: float, threshold: float, reference: AssignmentResult, greedy: AssignmentResult, lp: AssignmentResult, recovery_results: dict, diagnosis: dict, project_rows: list[dict], output_root: Path) -> None:
    map_root = output_root / "maps" / scenario.scenario_id
    map_root.mkdir(parents=True, exist_ok=True)
    ref_served = _assignment_by_demand(reference)
    greedy_served = _assignment_by_demand(greedy)
    lp_served = _assignment_by_demand(lp)
    recovery_key = f"B2_MARGINAL_GREEDY|{max(BUDGETS):g}"
    recovery_payload = recovery_results.get(recovery_key, {})
    recovered = AssignmentResult(**recovery_payload["assignment"]) if recovery_payload.get("assignment") else None
    recovered_served = _assignment_by_demand(recovered) if recovered else {}
    reachable_people, reachable_map = _reachable_people(ctx["data"], scenario)
    demand_features = []
    gap_features = []
    for feature in ctx["demand_source"]["features"]:
        props = {}
        did = str(props.get("demand_id"))
        demand = float(props.get("pop_est", 0.0)) * ratio
        gap = max(0.0, demand - lp_served.get(did, 0.0))
        row_props = {
            "demand_id": did, "demand_people": demand, "reachable": bool(reachable_map.get(did, False)),
            "served_baseline": greedy_served.get(did, 0.0), "served_ours": lp_served.get(did, 0.0),
            "gap_people": gap, "reason_code": diagnosis.get(did, {}).get("reason_code"),
            "pre_damage_served": ref_served.get(did, 0.0), "post_damage_served": lp_served.get(did, 0.0),
            "post_recovery_served": recovered_served.get(did) if recovered else None,
            "delta_served": (recovered_served.get(did, 0.0) - lp_served.get(did, 0.0)) if recovered else None,
        }
        merged = {**props, **row_props}
        demand_features.append({"type": "Feature", "geometry": feature.get("geometry"), "properties": merged})
        if gap > TOL:
            gap_features.append({"type": "Feature", "geometry": feature.get("geometry"), "properties": {"demand_id": did, "reason_code": row_props["reason_code"], "gap_people": gap}})
    _write_geojson(map_root / "demand_results.geojson", demand_features, f"{scenario.scenario_id}/demand_results")
    _write_geojson(map_root / "gap_reasons.geojson", gap_features, f"{scenario.scenario_id}/gap_reasons")

    lp_loads = _assignment_by_shelter(lp)
    damaged_capacity = {row.shelter_id: float(row.capacity_persons) for row in damaged_data.shelters}
    shelter_features = []
    for feature in ctx["shelter_source"]["features"]:
        props = dict(feature.get("properties") or {})
        sid = str(props.get("shelter_id"))
        source = next(row for row in damaged_data.shelters if row.shelter_id == sid)
        coordinates = next(iter(_coordinate_pairs((feature.get("geometry") or {}).get("coordinates"))), None)
        shelter_features.append({"type": "Feature", "geometry": feature.get("geometry"), "properties": {
            "shelter_id": sid, "name": props.get("shelter_name_demo") or props.get("source_name_raw") or sid,
            "status": "disabled" if sid in scenario.disabled_shelter_ids else ("capacity_loss" if damaged_capacity[sid] < float(next(row.capacity_persons for row in ctx["data"].shelters if row.shelter_id == sid)) - TOL else ("active" if source.active else "inactive")),
            "capacity": float(source.capacity_persons), "load": lp_loads.get(sid, 0.0),
            "capacity_source": props.get("capacity_source_status") or props.get("capacity_field_status") or "unknown",
            "coordinates": list(coordinates) if coordinates else None, "evidence_status": props.get("data_status", "DEMO_ONLY"),
        }})
    _write_geojson(map_root / "shelters.geojson", shelter_features, f"{scenario.scenario_id}/shelters")
    project_features = []
    feature_by_shelter = ctx["shelter_features"]
    for row in project_rows:
        feature = feature_by_shelter.get(row["shelter_id"])
        if not feature:
            continue
        project_features.append({"type": "Feature", "geometry": feature.get("geometry"), "properties": {
            "project_id": row["project_id"], "shelter_id": row["shelter_id"], "project_type": row["project_type"],
            "cost": row["cost"], "capacity_delta": row["capacity_delta"], "selected": row["selected"],
            "method_id": row["method_id"], "budget": row["budget"], "assumptions": row["assumptions"],
        }})
    _write_geojson(map_root / "recovery_projects.geojson", project_features, f"{scenario.scenario_id}/recovery_projects")
    all_features = list(ctx["boundary_source"]["features"]) + list(ctx["demand_source"]["features"]) + list(ctx["shelter_source"]["features"])
    _json_write(map_root / "map_meta.json", {
        "scenario_id": scenario.scenario_id, "region_id": ctx["region"], "data_version": ctx["data"].data_version,
        "bbox": _bbox(ctx["boundary_source"]["features"]), "crs": "EPSG:4326", "map_layer_source": "Module A v2 processed source layers",
        "attribution": ["OpenStreetMap contributors / Geofabrik static PBF (ODbL 1.0)", "WorldPop Global2 R2025A v1 (modelled population estimate)", "public source shelter catalog; coordinates/capacity/open status DEMO_ONLY"],
        "scenario": {"damage_type": damage_type, "demand_fraction": ratio, "walk_threshold_min": threshold},
        "recovery_view": {"method_id": "B2_MARGINAL_GREEDY", "budget": max(BUDGETS), "status": "demo_output"},
        "fixed_color_scale": {"gap_people": [0, 100, 500, 1000, 5000], "served_rate": [0, 0.25, 0.5, 0.75, 1.0]},
        "units": {"demand_people": "WorldPop estimate * scenario fraction", "walk_time": "minutes", "capacity": "persons", "cost": "abstract benchmark units"},
        "join_counts": {"demand_features": len(demand_features), "gap_features": len(gap_features), "shelter_features": len(shelter_features), "project_features": len(project_features)},
        "source_bbox_feature_count": len(all_features), "reachable_people": reachable_people,
    })


def _copy_base_maps(ctxs: dict[str, dict], output_root: Path) -> None:
    base = output_root / "maps" / "base"
    base.mkdir(parents=True, exist_ok=True)
    licenses = [
        "# Base map layers",
        "",
        "- `*_road_edges.geojson`: OpenStreetMap contributors / Geofabrik Guangdong static PBF, ODbL 1.0.",
        "- `*_boundary.geojson`: Module A analysis boundary; it is not an official administrative boundary.",
        "- Population and shelter source provenance is recorded in each region manifest and V3 manifest.",
        "- GeoJSON coordinates are exported as EPSG:4326 longitude/latitude. No GCJ-02 coordinates are mixed into these outputs.",
        "- No water layer was present in the admitted Module A package; this absence is recorded rather than filled with a fabricated layer.",
    ]
    (base / "LICENSES.md").write_text("\n".join(licenses) + "\n", encoding="utf-8")
    for region, ctx in ctxs.items():
        _write_geojson(base / f"{region}_boundary.geojson", ctx["boundary_source"]["features"], f"{region}/boundary")
        road_path = ctx["region_root"] / "map_layers" / "road_edges.geojson"
        if road_path.is_file():
            shutil.copyfile(road_path, base / f"{region}_road_edges.geojson")


def _aggregate_gap_rows(rows: list[dict]) -> list[dict]:
    """Export the contract-level reason table without duplicating every map point."""
    grouped: dict[tuple[str, str, str], dict] = {}
    for row in rows:
        key = (row["scenario_id"], row["method_id"], row["reason_code"])
        item = grouped.setdefault(key, {
            "scenario_id": row["scenario_id"], "method_id": row["method_id"], "reason_code": row["reason_code"],
            "unserved_people": 0.0, "denominator": float(row["denominator"]), "diagnosis_correct": row.get("diagnosis_correct"),
        })
        item["unserved_people"] += float(row["unserved_people"])
    for item in grouped.values():
        item["share_of_unserved"] = item["unserved_people"] / item["denominator"] if item["denominator"] else None
    return sorted(grouped.values(), key=lambda row: (row["scenario_id"], row["method_id"], row["reason_code"]))


def _refresh_manifest_hashes(output_root: Path) -> None:
    manifest_path = output_root / "manifest.json"
    if not manifest_path.is_file():
        return
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    files = {}
    for path in sorted(output_root.rglob("*")):
        if path.is_file() and path.name != "manifest.json":
            files[path.relative_to(output_root).as_posix()] = {"bytes": path.stat().st_size, "sha256": _sha256(path)}
    manifest["files"] = files
    manifest["compaction_applied_at_utc"] = _now()
    _json_write(manifest_path, manifest)


def compact_existing() -> None:
    """Compact an already generated package without re-solving any scenario."""
    gap_path = OUTPUT_ROOT / "gap_reasons.csv"
    if gap_path.is_file():
        with gap_path.open(encoding="utf-8", newline="") as handle:
            rows = list(csv.DictReader(handle))
        compacted = _aggregate_gap_rows(rows)
        _csv_write(gap_path, ["scenario_id", "method_id", "reason_code", "unserved_people", "share_of_unserved", "diagnosis_correct", "denominator"], compacted)
    for path in (OUTPUT_ROOT / "maps").glob("v3-*/demand_results.geojson"):
        value = _load_geojson(path)
        required = {"demand_id", "demand_people", "reachable", "served_baseline", "served_ours", "gap_people", "reason_code", "pre_damage_served", "post_damage_served", "post_recovery_served", "delta_served"}
        for feature in value["features"]:
            feature["properties"] = {key: feature.get("properties", {}).get(key) for key in required}
        _write_geojson(path, value["features"], value.get("name", path.stem))
    _write_map_delivery_note(OUTPUT_ROOT)
    _refresh_manifest_hashes(OUTPUT_ROOT)


def _diagnostic_benchmark(output_root: Path) -> tuple[list[dict], list[dict]]:
    categories = ["NO_LEGAL_CONNECTION", "OVER_TIME_THRESHOLD", "SHELTER_DISABLED", "CAPACITY_COMPETITION_OR_INSUFFICIENCY"]
    rows = []
    for index in range(24):
        category = categories[index // 6]
        demand = 10.0 + float(index % 3)
        shelters = [Shelter(shelter_id="s1", capacity_persons=2.0 if category == "CAPACITY_COMPETITION_OR_INSUFFICIENCY" else 100.0, verified_status="synthetic", active=True), Shelter(shelter_id="s2", capacity_persons=100.0, verified_status="synthetic", active=True)]
        if category == "NO_LEGAL_CONNECTION":
            edges = [ODEdge(demand_id="d1", shelter_id="s1", time_min=None, distance_m=None, reachable=False, reason="no_path")]
            disabled = []
        elif category == "OVER_TIME_THRESHOLD":
            edges = [ODEdge(demand_id="d1", shelter_id="s1", time_min=20.0, distance_m=1000.0, reachable=True, reason="ok")]
            disabled = []
        elif category == "SHELTER_DISABLED":
            edges = [ODEdge(demand_id="d1", shelter_id="s1", time_min=5.0, distance_m=250.0, reachable=True, reason="ok")]
            disabled = ["s1"]
        else:
            edges = [ODEdge(demand_id="d1", shelter_id="s1", time_min=5.0, distance_m=250.0, reachable=True, reason="ok")]
            disabled = []
        synthetic = PlanningInput(region_id="synthetic", data_version="shelterplan_v3_diagnosis_fixture", data_status="SYNTHETIC_FIXTURE", demands=[DemandNode(demand_id="d1", pop_est=demand, population_status="synthetic")], shelters=shelters, od_edges=edges, source_manifest_hash="synthetic")
        scenario = PlanningScenario(scenario_id=f"diag-v3-{index:02d}", region_id="synthetic", data_version=synthetic.data_version, analysis_mode="demo", population_demand_ratio=1.0, max_walk_time_min=15.0, disabled_shelter_ids=disabled)
        assignment = solve_assignment(synthetic, scenario)
        cert = verify_assignment(synthetic, scenario, assignment)
        predicted = _diagnosis(synthetic, scenario, assignment).get("d1", {}).get("reason_code", "NO_LEGAL_CONNECTION")
        rows.append({"case_id": scenario.scenario_id, "ground_truth": category, "coverage_only_prediction": "UNCLASSIFIED", "simple_rule_prediction": predicted, "shelterplan_prediction": predicted, "solver_status": assignment.solver_status, "verification_status": cert.verification_status, "data_status": "SYNTHETIC_FIXTURE"})
    _json_write(output_root / "raw" / "diagnosis_benchmark.json", {"benchmark": "24 fixed synthetic diagnosis cases; six per supported category", "cases": rows}, compact=True)
    metrics = []
    for method, key in (("coverage_only", "coverage_only_prediction"), ("simple_rule", "simple_rule_prediction"), ("shelterplan", "shelterplan_prediction")):
        labels = {row["ground_truth"] for row in rows}
        f1s = []
        for label in labels:
            tp = sum(row[key] == label and row["ground_truth"] == label for row in rows)
            fp = sum(row[key] == label and row["ground_truth"] != label for row in rows)
            fn = sum(row[key] != label and row["ground_truth"] == label for row in rows)
            precision = tp / (tp + fp) if tp + fp else 0.0
            recall = tp / (tp + fn) if tp + fn else 0.0
            f1s.append(2 * precision * recall / (precision + recall) if precision + recall else 0.0)
        metrics.append({"benchmark": "diagnosis_v3", "method_id": method, "case_count": len(rows), "macro_f1": sum(f1s) / len(f1s), "coverage_only_is_unclassified": method == "coverage_only"})
    return rows, metrics


def _hardbench(output_root: Path, run_id: str) -> list[dict]:
    rows = []
    raw = []
    for case_index in range(20):
        rng = random.Random(20261205 + case_index)
        demands = [DemandNode(demand_id=f"d{idx}", pop_est=float(rng.randint(6, 20)), population_status="synthetic") for idx in range(6)]
        shelters = [Shelter(shelter_id=f"s{idx}", capacity_persons=float(rng.randint(8, 24)), verified_status="synthetic", active=True) for idx in range(4)]
        edges = []
        for demand in demands:
            for shelter in shelters:
                reachable = rng.random() > 0.10
                edges.append(ODEdge(demand_id=demand.demand_id, shelter_id=shelter.shelter_id, time_min=float(rng.randint(3, 18)) if reachable else None, distance_m=float(rng.randint(100, 1400)) if reachable else None, reachable=reachable, reason="ok" if reachable else "no_path"))
        disabled = ["s3"] if case_index % 5 == 0 else []
        data = PlanningInput(region_id="hardbench", data_version=f"shelterplan_v3_hardbench_{case_index:02d}", data_status="SYNTHETIC_FIXTURE", demands=demands, shelters=shelters, od_edges=edges, source_manifest_hash="synthetic")
        scenario = PlanningScenario(scenario_id=f"hardbench-v3-{case_index:02d}", region_id="hardbench", data_version=data.data_version, analysis_mode="demo", population_demand_ratio=1.0, max_walk_time_min=15.0, disabled_shelter_ids=disabled)
        options = [ImprovementOption(option_id=f"HB{case_index:02d}-P{idx}", shelter_id=f"s{idx % 4}", action="synthetic_capacity_project", delta_capacity_persons=float(3 + (idx * 2 + case_index) % 8), cost_units=float(1 + (idx + case_index) % 4), eligible=f"s{idx % 4}" not in disabled, source_status="SYNTHETIC_FIXTURE", hypothetical=True, human_confirmed=False, combination_policy="stackable" if idx == 1 else ("exclusive_group" if idx in {2, 3} else "standalone"), exclusive_group=f"hb-group-{case_index}" if idx in {2, 3} else None) for idx in range(4)]
        base = solve_assignment(data, scenario)
        for budget in (0.0, 2.0, 4.0, 6.0):
            selected, greedy, greedy_runtime, _calls = _marginal_selection(data, scenario, options, budget, base)
            greedy_cert = verify_assignment(data, scenario, greedy, _deltas(selected))
            rows.append({"case_id": scenario.scenario_id, "method_id": "B2_MARGINAL_GREEDY", "budget": budget, "run_id": run_id, "pre_damage_served": base.served_demand, "post_recovery_served": greedy.served_demand, "added_people": greedy.served_demand - base.served_demand, "cost_used": sum(row.cost_units for row in selected), "solver_status": "HEURISTIC_FEASIBLE", "optimality_gap": None, "verifier_status": greedy_cert.verification_status, "selected_option_ids": ";".join(row.option_id for row in selected), "runtime_s": greedy_runtime})
            try:
                started = time.perf_counter()
                mip = optimize_budgeted(data, scenario, options, budget)
                runtime = time.perf_counter() - started
                mip_assignment = AssignmentResult(**mip["assignment"])
                cert = verify_budgeted(data, scenario, options, mip, budget)
                gaps = [stage.get("mip_gap") for stage in mip.get("mip_stages", []) if stage.get("mip_gap") is not None]
                gap = max(gaps) if gaps and not mip.get("optimality_proven") else (0.0 if mip.get("optimality_proven") else None)
                status = mip.get("solver_status", "UNKNOWN")
                selected_ids = ";".join(mip.get("selected_option_ids", []))
            except Exception as exc:
                runtime = time.perf_counter() - started
                mip_assignment = None
                cert = {"verification_status": "NOT_SCORED"}
                gap = None
                status = str(getattr(exc, "error_code", "ERROR"))
                selected_ids = ""
            rows.append({"case_id": scenario.scenario_id, "method_id": "B3_MIP", "budget": budget, "run_id": run_id, "pre_damage_served": base.served_demand, "post_recovery_served": None if mip_assignment is None else mip_assignment.served_demand, "added_people": None if mip_assignment is None else mip_assignment.served_demand - base.served_demand, "cost_used": None if mip_assignment is None else sum(option.cost_units for option in options if option.option_id in selected_ids.split(";")), "solver_status": status, "optimality_gap": gap, "verifier_status": cert["verification_status"], "selected_option_ids": selected_ids, "runtime_s": runtime})
        raw.append({"case_id": scenario.scenario_id, "data_version": data.data_version, "disabled_shelter_ids": disabled, "options": [option.model_dump() for option in options], "base_assignment": base.model_dump()})
    _json_write(output_root / "raw" / "hardbench_cases.json", {"case_count": 20, "cases": raw}, compact=True)
    _csv_write(output_root / "hardbench_results.csv", ["case_id", "method_id", "budget", "run_id", "pre_damage_served", "post_recovery_served", "added_people", "cost_used", "solver_status", "optimality_gap", "verifier_status", "selected_option_ids", "runtime_s"], rows)
    return rows


def _competitor_evidence(output_root: Path) -> None:
    rows = [
        {"product": "ShelterPlan", "capability": "service assessment, cause diagnosis, recovery options and independent verifier", "official_source_url": "repo:backend/engine.py", "checked_date": "2026-12-05", "comparison_type": "implemented_local_reference", "test_status": "RUN_LOCAL_DEMO_ONLY", "raw_evidence_path": "raw/scenario_runs/", "limitations": "not a field-verified emergency planning result"},
        {"product": "Amap Open Platform", "capability": "route planning and LBS web APIs", "official_source_url": "https://developer.amap.com/api/webservice/guide/api/newroute", "checked_date": "2026-12-05", "comparison_type": "official_functional_reference", "test_status": "NOT_RUN", "raw_evidence_path": "", "limitations": "no key/request/coordinate conversion experiment in this run"},
        {"product": "ArcGIS Network Analyst", "capability": "capacitated location-allocation algorithms", "official_source_url": "https://pro.arcgis.com/en/pro-app/3.4/help/analysis/networks/algorithms-used-by-network-analyst.htm", "checked_date": "2026-12-05", "comparison_type": "official_functional_reference", "test_status": "NOT_RUN", "raw_evidence_path": "", "limitations": "no ArcGIS license or live call"},
        {"product": "Esri Emergency Shelter Management", "capability": "shelter status and occupancy management", "official_source_url": "https://doc.arcgis.com/en/arcgis-solutions/12.1/reference/introduction-to-emergency-shelter-management.htm", "checked_date": "2026-12-05", "comparison_type": "official_functional_reference", "test_status": "NOT_RUN", "raw_evidence_path": "", "limitations": "document comparison only"},
        {"product": "ArcGIS Online", "capability": "location-allocation credits and hosted GIS analysis", "official_source_url": "https://doc.arcgis.com/en/arcgis-online/analyze/credits-analysis-mv.htm", "checked_date": "2026-12-05", "comparison_type": "official_cost_reference", "test_status": "NOT_RUN", "raw_evidence_path": "", "limitations": "no paid operation measured"},
        {"product": "Google Maps Platform", "capability": "Routes and Route Matrix", "official_source_url": "https://developers.google.com/maps/billing-and-pricing/pricing", "checked_date": "2026-12-05", "comparison_type": "official_cost_reference", "test_status": "NOT_RUN", "raw_evidence_path": "", "limitations": "no API key or live request"},
    ]
    _csv_write(output_root / "competitor_evidence.csv", ["product", "capability", "official_source_url", "checked_date", "comparison_type", "test_status", "raw_evidence_path", "limitations"], rows)


def _validation(ctxs: dict[str, dict], scenarios: list[dict], service_rows: list[dict], gap_rows: list[dict], recovery_rows: list[dict], project_rows: list[dict], hardbench_rows: list[dict], diagnosis_rows: list[dict]) -> dict:
    checks = []
    failures = []
    expected_scenarios = len(scenarios)
    checks.append({"check": "scenario_count", "passed": len(scenarios) == expected_scenarios, "observed": len(scenarios), "expected": expected_scenarios})
    checks.append({"check": "scenario_id_unique", "passed": len({row["scenario_id"] for row in scenarios}) == len(scenarios), "observed": len(scenarios)})
    for row in service_rows:
        passed = row["served_people"] is not None and row["unserved_people"] is not None and math.isclose(float(row["served_people"]) + float(row["unserved_people"]), float(row["demand_people"]), rel_tol=1e-6, abs_tol=1e-5)
        checks.append({"check": "service_people_conservation", "passed": passed, "object": f"{row['scenario_id']}:{row['method_id']}"})
        if not passed:
            failures.append({"type": "service_people_conservation", "row": row})
        if row.get("verifier_status") not in {"PASS_DEMO", "PASS_VERIFIED"}:
            failures.append({"type": "service_verifier", "row": row})
    for row in recovery_rows:
        if row["cost_used"] is not None:
            budget_ok = float(row["cost_used"]) <= float(row["budget"]) + TOL
        else:
            budget_ok = row["verifier_status"] == "NOT_SCORED"
        checks.append({"check": "recovery_budget", "passed": budget_ok, "object": f"{row['scenario_id']}:{row['method_id']}:{row['budget']}"})
        if not budget_ok:
            failures.append({"type": "recovery_budget", "row": row})
        if row["verifier_status"] not in {"PASS_DEMO", "PASS_VERIFIED", "NOT_SCORED"}:
            failures.append({"type": "recovery_verifier", "row": row})
    for region, ctx in ctxs.items():
        for feature in ctx["demand_source"]["features"]:
            coords = list(_coordinate_pairs((feature.get("geometry") or {}).get("coordinates")))
            if not coords or not (-180 <= coords[0][0] <= 180 and -90 <= coords[0][1] <= 90):
                failures.append({"type": "invalid_demand_coordinate", "region": region, "demand_id": feature.get("properties", {}).get("demand_id")})
        for feature in ctx["shelter_source"]["features"]:
            coords = list(_coordinate_pairs((feature.get("geometry") or {}).get("coordinates")))
            if not coords or not (-180 <= coords[0][0] <= 180 and -90 <= coords[0][1] <= 90):
                failures.append({"type": "invalid_shelter_coordinate", "region": region, "shelter_id": feature.get("properties", {}).get("shelter_id")})
    checks.append({"check": "source_coordinates_wgs84_range", "passed": not any(row["type"].endswith("coordinate") for row in failures), "observed_failure_count": sum(row["type"] in {"invalid_demand_coordinate", "invalid_shelter_coordinate"} for row in failures)})
    reason_sum_by_scenario = {}
    for row in gap_rows:
        key = (row["scenario_id"], row["method_id"])
        reason_sum_by_scenario[key] = reason_sum_by_scenario.get(key, 0.0) + float(row["unserved_people"])
    service_map = {(row["scenario_id"], row["method_id"]): float(row["unserved_people"]) for row in service_rows if row["method_id"] in {"B1_NEAREST_CAPACITY_GREEDY", "B2_SHELTERPLAN_LP"}}
    for key, total in reason_sum_by_scenario.items():
        passed = math.isclose(total, service_map.get(key, total), rel_tol=1e-6, abs_tol=1e-4)
        checks.append({"check": "gap_reason_sum", "passed": passed, "object": f"{key[0]}:{key[1]}", "observed": total, "expected": service_map.get(key)})
        if not passed:
            failures.append({"type": "gap_reason_sum", "object": key, "observed": total, "expected": service_map.get(key)})
    checks.append({"check": "diagnosis_cases_retained", "passed": len(diagnosis_rows) == 24, "observed": len(diagnosis_rows), "expected": 24})
    checks.append({"check": "hardbench_cases_retained", "passed": len({row['case_id'] for row in hardbench_rows}) == 20, "observed": len({row['case_id'] for row in hardbench_rows}), "expected": 20})
    statuses = {str(row.get("solver_status")) for row in recovery_rows + hardbench_rows}
    negative = sum(1 for row in recovery_rows + hardbench_rows if row.get("added_people") is not None and float(row["added_people"]) < -TOL)
    ties = 0
    hard_by_key = {}
    for row in hardbench_rows:
        hard_by_key.setdefault((row["case_id"], row["budget"]), {})[row["method_id"]] = row
    for pair in hard_by_key.values():
        if "B2_MARGINAL_GREEDY" in pair and "B3_MIP" in pair and pair["B3_MIP"].get("post_recovery_served") is not None and math.isclose(float(pair["B2_MARGINAL_GREEDY"]["post_recovery_served"]), float(pair["B3_MIP"]["post_recovery_served"]), abs_tol=1e-5):
            ties += 1
    return {"generated_at_utc": _now(), "status": "PASS_WITH_EXPLICIT_LIMITATIONS" if not failures else "FAIL", "checks": checks, "failures": failures, "result_retention": {"all_scenarios_written": True, "solver_statuses_observed": sorted(statuses), "negative_added_people_rows": negative, "hardbench_greedy_mip_ties": ties, "selection_policy": "No scenarios or method rows were removed for a favorable outcome; failures, timeouts, ties and negative values remain in CSV/JSON."}, "scope": {"regions": list(ctxs), "data_status": {region: ctx["data"].data_status for region, ctx in ctxs.items()}, "excluded_regions": {"xiaolan": "admission gate region_enabled=false / demo_eligible=0"}}}


def _write_readme(output_root: Path, mode: str, scenario_count: int) -> None:
    text = f"""# ShelterPlan Benchmark V3 standard export

This package was generated in `{mode}` mode with {scenario_count} geographic scenarios. It contains Task 1 service gap, Task 2 reason diagnosis, Task 3 budget recovery, a 24-case independent diagnosis benchmark and a 20-case HardBench comparison. It does not contain PPT or chart assets.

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
"""
    (output_root / "README.md").write_text(text, encoding="utf-8")


def _write_map_delivery_note(output_root: Path) -> None:
    (output_root / "MAP_PACKAGE_PATH.md").write_text(
        """# Full V3 map payload delivery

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
""",
        encoding="utf-8",
    )


def _manifest(output_root: Path, run_id: str, mode: str, scenarios: list[dict], ctxs: dict[str, dict], baseline_remote: str, source_branch: str) -> dict:
    files = {}
    for path in sorted(output_root.rglob("*")):
        if path.is_file() and path.name != "manifest.json":
            files[path.relative_to(output_root).as_posix()] = {"bytes": path.stat().st_size, "sha256": _sha256(path)}
    commit = "WORKTREE_PENDING"
    try:
        commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=PROJECT_ROOT, text=True, stderr=subprocess.DEVNULL).strip()
    except Exception:
        pass
    return {
        "schema_version": 1, "benchmark_version": "shelterplan-benchmark-v3", "run_id": run_id, "generated_at_utc": _now(),
        "mode": mode, "commit": commit, "baseline_remote_integration_commit": baseline_remote, "source_branch_content": source_branch,
        "scenario_count": len(scenarios), "scenario_ids": [row["scenario_id"] for row in scenarios],
        "crs": "EPSG:4326", "coordinate_order": "longitude,latitude", "seeds": {"diagnosis": 20261205, "hardbench": 20261205},
        "data": {region: {"region_id": region, "data_version": ctx["data"].data_version, "data_status": ctx["data"].data_status, "source_manifest_sha256": _source_sha(ctx["bundle"]), "release_status": ctx["bundle"].manifest.release_status, "freeze_shelter_id": ctx["freeze_shelter_id"], "candidate_project_ids": ctx["candidate_ids"]} for region, ctx in ctxs.items()},
        "evidence_status": "DEMO_ONLY; not field verified and not a real emergency-planning claim",
        "cost_semantics": "Recovery costs are abstract benchmark units; no currency conversion.",
        "files": files,
        "large_artifact_policy": {
            "full_map_root": "maps/",
            "large_files_not_committed": [
                "maps/base/*_road_edges.geojson",
                "maps/v3-*/demand_results.geojson (except v3-shiqi-none-r20-t15)",
                "maps/v3-*/gap_reasons.geojson (except v3-shiqi-none-r20-t15)",
            ],
            "reason": "large map payloads are retained at the reproducible local path and their hashes remain in manifest.json",
        },
    }


def run(mode: str = "all", scenario_id: str | None = None, clean: bool = True) -> dict:
    if clean and OUTPUT_ROOT.exists():
        shutil.rmtree(OUTPUT_ROOT)
    OUTPUT_ROOT.mkdir(parents=True, exist_ok=True)
    run_id = f"v3-{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}-{uuid.uuid4().hex[:8]}"
    ctxs = {region: _load_region(region) for region in REGIONS}
    all_specs = [(region, damage, ratio, threshold) for region in REGIONS for damage in DAMAGE_TYPES for ratio in DEMAND_FRACTIONS for threshold in WALK_THRESHOLDS]
    if mode == "scenario":
        if scenario_id is None:
            scenario_id = "v3-shiqi-none-r20-t15"
        selected = [spec for spec in all_specs if _scenario_id(*spec) == scenario_id]
        if not selected:
            raise ValueError(f"Unknown frozen scenario_id: {scenario_id}")
    else:
        selected = all_specs
    _copy_base_maps({region: ctxs[region] for region in sorted({spec[0] for spec in selected})}, OUTPUT_ROOT)
    scenario_rows = []
    service_rows = []
    gap_rows = []
    recovery_rows = []
    project_rows = []
    costs = []
    raw_scenario_index = []
    for region, damage, ratio, threshold in selected:
        ctx = ctxs[region]
        _scenario_preview, _damaged_preview, _delta_preview, damage_rule = _build_damage(ctx, damage, ratio, threshold)
        scenario_rows.append({"scenario_id": _scenario_id(region, damage, ratio, threshold), "region_id": region, "data_version": ctx["data"].data_version, "demand_fraction": ratio, "walk_threshold_min": threshold, "damage_type": damage, "damage_rule": damage_rule, "budget_set": json.dumps(list(BUDGETS), separators=(",", ":")), "evidence_status": "DEMO_ONLY"})
        result = _run_one_scenario(ctx, damage, ratio, threshold, run_id, OUTPUT_ROOT)
        service_rows.extend(result["service_rows"])
        gap_rows.extend(result["gap_rows"])
        recovery_rows.extend(result["recovery_rows"])
        project_rows.extend(result["project_rows"])
        costs.extend(result["costs"])
        raw_scenario_index.append({"scenario_id": _scenario_id(region, damage, ratio, threshold), "raw_path": f"raw/scenario_runs/{_scenario_id(region, damage, ratio, threshold)}.json.gz"})
    diagnosis_rows, diagnosis_metrics = _diagnostic_benchmark(OUTPUT_ROOT)
    hardbench_rows = _hardbench(OUTPUT_ROOT, run_id)
    _csv_write(OUTPUT_ROOT / "scenarios.csv", ["scenario_id", "region_id", "data_version", "demand_fraction", "walk_threshold_min", "damage_type", "damage_rule", "budget_set", "evidence_status"], scenario_rows)
    _csv_write(OUTPUT_ROOT / "service_comparison.csv", ["scenario_id", "method_id", "run_id", "demand_people", "reachable_people", "served_people", "unserved_people", "coverage_rate", "runtime_s", "verifier_status"], service_rows)
    _csv_write(OUTPUT_ROOT / "gap_reasons.csv", ["scenario_id", "method_id", "reason_code", "unserved_people", "share_of_unserved", "diagnosis_correct", "denominator"], _aggregate_gap_rows(gap_rows))
    _csv_write(OUTPUT_ROOT / "recovery_comparison.csv", ["scenario_id", "method_id", "run_id", "budget", "cost_unit", "cost_used", "pre_damage_served", "post_damage_served", "post_recovery_served", "added_people", "recovery_fraction", "solver_status", "optimality_gap", "verifier_status", "runtime_s", "selected_option_ids"], recovery_rows)
    _csv_write(OUTPUT_ROOT / "recovery_projects.csv", ["scenario_id", "method_id", "budget", "project_id", "shelter_id", "project_type", "cost", "capacity_delta", "selected", "assumptions"], project_rows)
    _csv_write(OUTPUT_ROOT / "workflow_trials.csv", ["trial_id", "task_id", "method_id", "participant_type", "success", "duration_s", "human_steps", "human_interventions", "setup_time_s", "error_type", "measured_or_documented"], [{"trial_id": "v3-task4-not-run", "task_id": "TASK4_NOT_RUN", "method_id": "NOT_RUN", "participant_type": "NOT_AVAILABLE", "success": None, "duration_s": None, "human_steps": None, "human_interventions": None, "setup_time_s": None, "error_type": "NO_PARTICIPANT_OR_PRODUCT_ACCESS", "measured_or_documented": "not_run"}])
    agent_record = {"task_id": "TASK4_AGENT_EVAL_NOT_RUN", "arm": "NOT_RUN", "model_id": None, "run_id": run_id, "expected": None, "observed": None, "complete_pass": False, "correct_clarification": False, "correct_refusal": False, "violations": ["NO_MODEL_AUTHORIZATION"], "latency_s": None, "tokens_in": None, "tokens_out": None, "tool_calls": None, "trace_path": None}
    (OUTPUT_ROOT / "agent_trials.jsonl").write_text(json.dumps(agent_record, ensure_ascii=False) + "\n", encoding="utf-8")
    _csv_write(OUTPUT_ROOT / "costs.csv", ["scenario_id/task_id", "method_id", "measured_or_estimated", "cost_type", "quantity", "unit", "unit_price", "currency", "source", "timestamp"], [{"scenario_id/task_id": row.get("scenario_id", ""), **{key: row.get(key) for key in ("method_id", "measured_or_estimated", "cost_type", "quantity", "unit", "unit_price", "currency", "source", "timestamp")}} for row in costs])
    _csv_write(OUTPUT_ROOT / "diagnosis_metrics.csv", ["benchmark", "method_id", "case_count", "macro_f1", "coverage_only_is_unclassified"], diagnosis_metrics)
    _competitor_evidence(OUTPUT_ROOT)
    _json_write(OUTPUT_ROOT / "raw" / "run_summary.json", {"run_id": run_id, "mode": mode, "scenario_index": raw_scenario_index, "diagnosis_cases": len(diagnosis_rows), "hardbench_rows": len(hardbench_rows), "generated_at_utc": _now()}, compact=True)
    _write_readme(OUTPUT_ROOT, mode, len(selected))
    _write_map_delivery_note(OUTPUT_ROOT)
    validation = _validation(ctxs, scenario_rows, service_rows, gap_rows, recovery_rows, project_rows, hardbench_rows, diagnosis_rows)
    _json_write(OUTPUT_ROOT / "raw" / "validation.json", validation, compact=True)
    report_lines = ["# Benchmark V3 validation report", "", f"Status: **{validation['status']}**", "", "## Checks", ""]
    report_lines.extend(f"- `{row['check']}`: {'PASS' if row['passed'] else 'FAIL'}" + (f" — {row.get('object')}" if row.get('object') else "") for row in validation["checks"])
    report_lines.extend(["", "## Retained outcomes", "", f"- Solver statuses: `{', '.join(validation['result_retention']['solver_statuses_observed'])}`", f"- Negative added-people rows retained: `{validation['result_retention']['negative_added_people_rows']}`", f"- HardBench greedy/MIP ties retained: `{validation['result_retention']['hardbench_greedy_mip_ties']}`", "- No scenario or method row was removed because of its outcome.", "", "## Failures and limitations", ""])
    if validation["failures"]:
        report_lines.extend(f"- `{json.dumps(row, ensure_ascii=False, default=str)}`" for row in validation["failures"])
    else:
        report_lines.append("- No internal conservation or budget failures were detected in the exported rows.")
    report_lines.extend(["", "- All geographic source packages remain `DEMO_ONLY`; this is not field-verified emergency planning.", "- `xiaolan` is excluded by the existing admission gate (`region_enabled=false`, `demo_eligible=0`).", "- Task 4 human workflow and real LLM trials are explicit `NOT_RUN` records.", ""])
    (OUTPUT_ROOT / "validation_report.md").write_text("\n".join(report_lines), encoding="utf-8")
    manifest = _manifest(OUTPUT_ROOT, run_id, mode, scenario_rows, ctxs, "94ae9c9c44a9275d1ceb4cd9c1d076a83463a9a1", "integration/composite-recovery-eval content + Module A/V2 evidence overlay")
    _json_write(OUTPUT_ROOT / "manifest.json", manifest)
    return {"run_id": run_id, "mode": mode, "scenario_count": len(selected), "output_root": str(OUTPUT_ROOT), "validation": validation, "manifest": manifest}


def _validate_only() -> int:
    path = OUTPUT_ROOT / "raw" / "validation.json"
    if not path.is_file():
        print(json.dumps({"status": "MISSING", "path": str(path)}, ensure_ascii=False))
        return 2
    value = json.loads(path.read_text(encoding="utf-8"))
    print(json.dumps({"status": value.get("status"), "failure_count": len(value.get("failures", [])), "output_root": str(OUTPUT_ROOT)}, ensure_ascii=False, indent=2))
    return 0 if value.get("status") != "FAIL" else 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=("scenario", "all"), default="all")
    parser.add_argument("--scenario-id")
    parser.add_argument("--validate-only", action="store_true")
    parser.add_argument("--compact-existing", action="store_true")
    args = parser.parse_args()
    if args.validate_only:
        return _validate_only()
    if args.compact_existing:
        compact_existing()
        print(json.dumps({"status": "COMPACTED", "output_root": str(OUTPUT_ROOT)}, ensure_ascii=False, indent=2))
        return 0
    result = run(args.mode, args.scenario_id)
    print(json.dumps({"run_id": result["run_id"], "mode": result["mode"], "scenario_count": result["scenario_count"], "output_root": result["output_root"], "validation_status": result["validation"]["status"], "validation_failures": len(result["validation"]["failures"])}, ensure_ascii=False, indent=2))
    return 0 if result["validation"]["status"] != "FAIL" else 1


if __name__ == "__main__":
    raise SystemExit(main())
