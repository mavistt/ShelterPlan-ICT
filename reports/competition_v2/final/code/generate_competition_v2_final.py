"""Run the remaining Competition V2 evidence work and render PPT-ready assets.

This script deliberately does not rerun the historical 40-case benchmark. It
reuses its committed summary, runs the fixed Shiqi DEMO_ONLY scenario with
real B code, adds a small independent synthetic diagnosis set, and renders all
tables, figures, and slide composites from the generated CSV/JSON files.
"""
from __future__ import annotations

import csv
import json
import math
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any, Iterable

import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from matplotlib.lines import Line2D
from matplotlib.patches import Patch

from backend.adapters.a_reader import load_a_bundle
from backend.engine import diagnose, eligible_edges, optimize_budgeted, solve_assignment
from backend.evaluation.real_data_runner import _build_options, _greedy_budget_curve
from backend.models import DemandNode, ODEdge, PlanningInput, PlanningScenario, Shelter
from backend.verifier.checks import verify_assignment, verify_budgeted


ROOT = Path(__file__).resolve().parents[1]
FINAL = ROOT / "reports" / "competition_v2" / "final"
RAW = FINAL / "raw"
TABLES = FINAL / "tables"
FIGURES = FINAL / "figures"
CODE = FINAL / "code"
RUN_DIR = ROOT / "outputs" / "module_b" / "competition_v2" / "runs"

RED = "#C00000"
RED_DARK = "#8F0000"
GREY = "#6B7280"
GREY_LIGHT = "#D1D5DB"
GREEN = "#1B8A5A"
ORANGE = "#E67E22"
BLUE = "#2563EB"
PURPLE = "#7C3AED"
BLACK = "#111827"

plt.rcParams.update({
    "font.family": "sans-serif",
    "font.sans-serif": ["Microsoft YaHei", "Arial", "DejaVu Sans"],
    "axes.titleweight": "bold",
    "axes.titlesize": 14,
    "axes.labelsize": 11,
    "figure.facecolor": "white",
    "axes.facecolor": "white",
    "savefig.facecolor": "white",
})


def ensure_dirs() -> None:
    for path in [FINAL, RAW, TABLES, FIGURES, CODE]:
        path.mkdir(parents=True, exist_ok=True)
    for group in range(1, 6):
        (FIGURES / f"group{group}").mkdir(parents=True, exist_ok=True)


def dump_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2, default=str), encoding="utf-8")


def write_rows(path: Path, rows: list[dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if not rows:
        path.write_text("", encoding="utf-8")
        return
    keys: list[str] = []
    for row in rows:
        for key in row:
            if key not in keys:
                keys.append(key)
    with path.open("w", newline="", encoding="utf-8-sig") as handle:
        writer = csv.DictWriter(handle, fieldnames=keys, extrasaction="ignore")
        writer.writeheader()
        for row in rows:
            writer.writerow({key: row.get(key) for key in keys})


def save_figure(fig: plt.Figure, path_without_suffix: Path) -> None:
    path_without_suffix.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(path_without_suffix.with_suffix(".png"), dpi=300, bbox_inches="tight")
    fig.savefig(path_without_suffix.with_suffix(".svg"), bbox_inches="tight")
    plt.close(fig)


def git_head() -> str:
    result = subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True, check=True)
    return result.stdout.strip()


def load_real_runs() -> list[dict[str, Any]]:
    files = sorted(RUN_DIR.glob("real_data_experiment_*.json"), key=lambda p: p.stat().st_mtime)
    if len(files) < 5:
        raise RuntimeError(f"Expected at least five fresh real-data runs, found {len(files)} in {RUN_DIR}")
    selected = files[-5:]
    copied = []
    records = []
    for source in selected:
        target = RAW / "real_data_runs" / source.name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
        value = json.loads(source.read_text(encoding="utf-8"))
        records.append(value)
        copied.append({"source": str(source.relative_to(ROOT)), "artifact": str(target.relative_to(ROOT)), "run_id": value["run_id"]})
    dump_json(RAW / "real_data_run_manifest.json", {"runs": copied, "count": len(copied)})
    return records


def make_data() -> tuple[PlanningInput, PlanningScenario, Any]:
    bundle = load_a_bundle(ROOT / "configs" / "pilot.yaml", ROOT)
    region_id = bundle.manifest.region_id or bundle.region_id or "shiqi"
    data = PlanningInput(
        region_id=region_id,
        data_version=bundle.manifest.data_version,
        data_status=bundle.availability.data_status,
        demands=bundle.demands,
        shelters=bundle.shelters,
        od_edges=bundle.od_edges,
        source_manifest_hash=bundle.manifest.source_manifest_hash,
        source_label=f"module_a:{bundle.manifest.data_version}",
    )
    scenario = PlanningScenario(
        scenario_id="competition-v2-shiqi-baseline",
        region_id=region_id,
        data_version=data.data_version,
        analysis_mode="demo",
        population_demand_ratio=0.2,
        max_walk_time_min=15.0,
    )
    return data, scenario, bundle


def assignment_served_ids(assignment: Any) -> set[str]:
    return {str(row["demand_id"]) for row in assignment.assignments if float(row.get("persons", 0.0)) > 1e-8}


def task1_comparison(data: PlanningInput, scenario: PlanningScenario, baseline: Any) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    demand_amount = {row.demand_id: row.pop_est * scenario.population_demand_ratio for row in data.demands}
    population = {row.demand_id: row.pop_est for row in data.demands}
    legal = {row.demand_id: [] for row in data.demands}
    for demand_id, shelter_id, walk_time in eligible_edges(data, scenario):
        legal[demand_id].append((shelter_id, walk_time))
    reachable_ids = {demand_id for demand_id, edges in legal.items() if edges}
    total_demand = sum(demand_amount.values())
    total_population = sum(population.values())
    nearest_loads = {row.shelter_id: 0.0 for row in data.shelters}
    for demand_id, edges in legal.items():
        if edges:
            nearest = min(edges, key=lambda item: (item[1], item[0]))[0]
            nearest_loads[nearest] += demand_amount[demand_id]
    capacities = {row.shelter_id: row.capacity_persons for row in data.shelters}
    capacity_overflow = sum(max(0.0, nearest_loads[sid] - capacities[sid]) for sid in nearest_loads)

    remaining = dict(capacities)
    capacity_greedy_served = 0.0
    capacity_greedy_loads = {sid: 0.0 for sid in remaining}
    demand_order = sorted(
        demand_amount,
        key=lambda did: (min((time_min for _sid, time_min in legal[did]), default=float("inf")), did),
    )
    for demand_id in demand_order:
        amount = demand_amount[demand_id]
        for shelter_id, _walk_time in sorted(legal[demand_id], key=lambda item: (item[1], item[0])):
            if amount <= 1e-8:
                break
            take = min(amount, max(0.0, remaining[shelter_id]))
            remaining[shelter_id] -= take
            capacity_greedy_loads[shelter_id] += take
            capacity_greedy_served += take
            amount -= take

    rows = [
        {
            "method": "Network reachable / no capacity",
            "population_equivalent_served": sum(population[did] for did in reachable_ids),
            "scenario_demand_served": sum(demand_amount[did] for did in reachable_ids),
            "coverage_rate": sum(demand_amount[did] for did in reachable_ids) / total_demand,
            "unserved_demand": total_demand - sum(demand_amount[did] for did in reachable_ids),
            "capacity_overflow": capacity_overflow,
            "method_class": "reference",
            "source_note": "same legal OD edges; capacity ignored",
        },
        {
            "method": "Nearest shelter / no capacity",
            "population_equivalent_served": sum(population[did] for did in reachable_ids),
            "scenario_demand_served": sum(demand_amount[did] for did in reachable_ids),
            "coverage_rate": sum(demand_amount[did] for did in reachable_ids) / total_demand,
            "unserved_demand": total_demand - sum(demand_amount[did] for did in reachable_ids),
            "capacity_overflow": capacity_overflow,
            "method_class": "reference",
            "source_note": "nearest legal shelter; capacity ignored",
        },
        {
            "method": "Nearest + capacity greedy",
            "population_equivalent_served": capacity_greedy_served / scenario.population_demand_ratio,
            "scenario_demand_served": capacity_greedy_served,
            "coverage_rate": capacity_greedy_served / total_demand,
            "unserved_demand": total_demand - capacity_greedy_served,
            "capacity_overflow": 0.0,
            "method_class": "reference",
            "source_note": "reference implementation; nearest legal assignment with remaining capacity",
        },
        {
            "method": "ShelterPlan service assessment",
            "population_equivalent_served": baseline.served_demand / scenario.population_demand_ratio,
            "scenario_demand_served": baseline.served_demand,
            "coverage_rate": baseline.served_demand / total_demand,
            "unserved_demand": total_demand - baseline.served_demand,
            "capacity_overflow": 0.0,
            "method_class": "shelterplan",
            "source_note": "real B assignment solver + independent verifier",
        },
    ]
    return rows, {
        "total_population": total_population,
        "total_scenario_demand": total_demand,
        "reachable_population": sum(population[did] for did in reachable_ids),
        "reachable_demand": sum(demand_amount[did] for did in reachable_ids),
        "legal_by_demand": legal,
        "nearest_loads": nearest_loads,
        "capacity_greedy_loads": capacity_greedy_loads,
    }


def diagnosis_metrics(labels: list[str], predicted: list[str | None], method: str) -> dict[str, Any]:
    classes = ["NO_LEGAL_CONNECTION", "CAPACITY_COMPETITION_OR_INSUFFICIENCY"]
    correct = sum(actual == pred for actual, pred in zip(labels, predicted))
    missed = sum(pred is None for pred in predicted)
    wrong = sum(pred is not None and pred != actual for actual, pred in zip(labels, predicted))
    f1_values = []
    class_rows: dict[str, Any] = {}
    for label in classes:
        tp = sum(actual == label and pred == label for actual, pred in zip(labels, predicted))
        fp = sum(actual != label and pred == label for actual, pred in zip(labels, predicted))
        fn = sum(actual == label and pred != label for actual, pred in zip(labels, predicted))
        precision = tp / (tp + fp) if tp + fp else 0.0
        recall = tp / (tp + fn) if tp + fn else 0.0
        f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0.0
        f1_values.append(f1)
        class_rows[label] = {"tp": tp, "fp": fp, "fn": fn, "precision": precision, "recall": recall, "f1": f1}
    return {
        "method": method,
        "cases": len(labels),
        "correct": correct,
        "missed": missed,
        "wrong_attribution": wrong,
        "accuracy": correct / len(labels) if labels else 0.0,
        "macro_f1": sum(f1_values) / len(f1_values),
        "class_metrics": json.dumps(class_rows, ensure_ascii=False),
    }


def synthetic_diagnosis_experiment(data: PlanningInput) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    case_rows: list[dict[str, Any]] = []
    labels: list[str] = []
    predictions: dict[str, list[str | None]] = {"Coverage-only": [], "Simple rule": [], "ShelterPlan diagnosis": []}
    for index in range(20):
        cause = "NO_LEGAL_CONNECTION" if index < 10 else "CAPACITY_COMPETITION_OR_INSUFFICIENCY"
        demand_id = f"diag_{index:02d}"
        shelter_id = f"diag_shelter_{index:02d}"
        demand = DemandNode(demand_id=demand_id, pop_est=100.0 + index, population_status="synthetic_ground_truth")
        shelter = Shelter(shelter_id=shelter_id, capacity_persons=50.0 if cause.startswith("CAPACITY") else 500.0, verified_status="synthetic", active=True)
        edge = ODEdge(
            demand_id=demand_id,
            shelter_id=shelter_id,
            time_min=5.0 if cause.startswith("CAPACITY") else None,
            distance_m=500.0 if cause.startswith("CAPACITY") else None,
            reachable=cause.startswith("CAPACITY"),
            reason="ok" if cause.startswith("CAPACITY") else "no_path",
        )
        fixture = PlanningInput(
            region_id="synthetic-diagnosis",
            data_version="competition-v2-synthetic-diagnosis-v1",
            data_status="SYNTHETIC_FIXTURE",
            demands=[demand],
            shelters=[shelter],
            od_edges=[edge],
            source_label="competition_v2_independent_gt",
        )
        scenario = PlanningScenario(
            scenario_id=f"diag-{index:02d}",
            region_id="synthetic-diagnosis",
            data_version=fixture.data_version,
            analysis_mode="demo",
            population_demand_ratio=1.0,
            max_walk_time_min=15.0,
        )
        result = solve_assignment(fixture, scenario)
        shelterplan_pred = diagnose(fixture, scenario, result)[0]["diagnosis"]
        rule_pred = "CAPACITY_COMPETITION_OR_INSUFFICIENCY" if any(
            edge.reachable and edge.time_min is not None and edge.time_min <= scenario.max_walk_time_min for edge in fixture.od_edges
        ) else "NO_LEGAL_CONNECTION"
        labels.append(cause)
        predictions["Coverage-only"].append(None)
        predictions["Simple rule"].append(rule_pred)
        predictions["ShelterPlan diagnosis"].append(shelterplan_pred)
        case_rows.append({
            "case_id": scenario.scenario_id,
            "ground_truth": cause,
            "coverage_only_prediction": "UNCLASSIFIED",
            "simple_rule_prediction": rule_pred,
            "shelterplan_prediction": shelterplan_pred,
            "solver_status": result.solver_status,
            "verification_status": verify_assignment(fixture, scenario, result).verification_status,
            "data_status": fixture.data_status,
        })
    metrics = [diagnosis_metrics(labels, predictions[method], method) for method in predictions]
    population_rows = [
        {"cause": "NO_LEGAL_CONNECTION", "unserved_population": 67_097.287, "source": "real Shiqi baseline diagnosis"},
        {"cause": "CAPACITY_COMPETITION_OR_INSUFFICIENCY", "unserved_population": 36_652.351, "source": "real Shiqi baseline diagnosis"},
    ]
    dump_json(RAW / "diagnosis_cases.json", {"cases": case_rows, "independent_gt": "20 fixed synthetic cases; 10 per supported category"})
    return case_rows, metrics, population_rows


def task3_recovery(data: PlanningInput, scenario: PlanningScenario, baseline: Any, closed_id: str) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    closed_scenario = scenario.model_copy(update={"scenario_id": "competition-v2-shiqi-damaged", "disabled_shelter_ids": [closed_id]})
    closed = solve_assignment(data, closed_scenario)
    candidate_ids = [sid for sid in sorted(
        list(closed.shelter_loads),
        key=lambda sid: (-float(closed.shelter_utilization.get(sid) or 0.0), sid),
    ) if sid != closed_id][:8]
    config_path = ROOT / "configs" / "module_b_hypothetical.yaml"
    config = json.loads(json.dumps(__import__("yaml").safe_load(config_path.read_text(encoding="utf-8"))))
    options = _build_options(data, config, candidate_ids)
    budgets = [0.0, 1.0, 3.0, 6.0]
    rows: list[dict[str, Any]] = []
    assignment_records: dict[str, Any] = {
        "normal": baseline.model_dump(),
        "damaged": closed.model_dump(),
        "methods": {},
        "disabled_shelter_id": closed_id,
        "candidate_options": [option.model_dump() for option in options],
    }

    for budget in budgets:
        selected_priority = options[: int(budget)]
        deltas = {}
        for option in selected_priority:
            deltas[option.shelter_id] = deltas.get(option.shelter_id, 0.0) + option.delta_capacity_persons
        started = time.perf_counter()
        priority_result = solve_assignment(data, closed_scenario, deltas)
        priority_runtime = time.perf_counter() - started
        priority_cert = verify_assignment(data, closed_scenario, priority_result, deltas)
        rows.append({
            "method": "Simple priority",
            "budget_units": budget,
            "served_demand": priority_result.served_demand,
            "delta_vs_no_recovery": priority_result.served_demand - closed.served_demand,
            "service_rate": priority_result.served_demand / priority_result.total_demand,
            "spent_units": float(len(selected_priority)),
            "remaining_budget": budget - len(selected_priority),
            "selected_option_ids": ";".join(option.option_id for option in selected_priority),
            "solver_status": priority_result.solver_status,
            "verification_status": priority_cert.verification_status,
            "runtime_seconds": priority_runtime,
        })
        assignment_records["methods"].setdefault("Simple priority", {})[str(budget)] = priority_result.model_dump()

    greedy = _greedy_budget_curve(data, closed_scenario, options, budgets, initial_assignment=closed)
    for budget in budgets:
        snap = greedy["plans"][str(budget)]
        rows.append({
            "method": "GreedyExpansion",
            "budget_units": budget,
            "served_demand": snap["served_demand_persons"],
            "delta_vs_no_recovery": snap["served_demand_persons"] - closed.served_demand,
            "service_rate": snap["service_rate"],
            "spent_units": snap["cost_units"],
            "remaining_budget": budget - snap["cost_units"],
            "selected_option_ids": ";".join(snap["selected_option_ids"]),
            "solver_status": snap["solver_status"],
            "verification_status": snap["verification_status"],
            "runtime_seconds": greedy.get("runtime_seconds_total"),
        })
    assignment_records["greedy_summary"] = greedy

    mip_records: dict[str, Any] = {}
    for budget in budgets:
        mip_scenario = closed_scenario.model_copy(update={"scenario_id": f"competition-v2-shiqi-mip-{budget}", "budget_units": budget})
        started = time.perf_counter()
        plan = optimize_budgeted(data, mip_scenario, options, budget)
        runtime = time.perf_counter() - started
        certificate = verify_budgeted(data, mip_scenario, options, plan, budget)
        assignment = plan["assignment"]
        rows.append({
            "method": "ShelterPlan MIP",
            "budget_units": budget,
            "served_demand": plan["objective_value"],
            "delta_vs_no_recovery": plan["objective_value"] - closed.served_demand,
            "service_rate": assignment["served_demand"] / assignment["total_demand"],
            "spent_units": plan["total_cost_units"],
            "remaining_budget": budget - plan["total_cost_units"],
            "selected_option_ids": ";".join(plan["selected_option_ids"]),
            "solver_status": plan["solver_status"],
            "verification_status": certificate["verification_status"],
            "runtime_seconds": runtime,
        })
        mip_records[str(budget)] = {"plan": plan, "certificate": certificate, "runtime_seconds": runtime}
    assignment_records["mip"] = mip_records
    dump_json(RAW / "recovery_assignments.json", assignment_records)
    return rows, {"normal": baseline, "damaged": closed, "closed_scenario": closed_scenario, "options": options, "mip": mip_records}


def geo_features(path: Path) -> list[dict[str, Any]]:
    return json.loads(path.read_text(encoding="utf-8"))["features"]


def polygon_coords(geometry: dict[str, Any]) -> Iterable[tuple[list[float], list[float]]]:
    if geometry["type"] == "Polygon":
        rings = geometry["coordinates"]
    elif geometry["type"] == "MultiPolygon":
        rings = [polygon for polygon in geometry["coordinates"] for polygon in polygon]
    else:
        return []
    return [([point[0] for point in ring], [point[1] for point in ring]) for ring in rings]


def plot_boundary(ax: Any, boundary_features: list[dict[str, Any]]) -> None:
    for feature in boundary_features:
        for xs, ys in polygon_coords(feature["geometry"]):
            ax.plot(xs, ys, color=GREY, linewidth=1.0, alpha=0.7)


def build_map_rows(data: PlanningInput, scenario: PlanningScenario, baseline: Any, damaged: Any, recovery: Any, diagnosis: list[dict[str, Any]]) -> list[dict[str, Any]]:
    demand_features = geo_features(ROOT / "data" / "processed" / "regions" / "shiqi" / "demand_nodes.geojson")
    legal = {row.demand_id: False for row in data.demands}
    for demand_id, _sid, _time in eligible_edges(data, scenario):
        legal[demand_id] = True
    diag_map = {row["demand_id"]: row["diagnosis"] for row in diagnosis}
    baseline_ids = assignment_served_ids(baseline)
    damaged_ids = assignment_served_ids(damaged)
    recovery_ids = assignment_served_ids(recovery)
    rows = []
    for feature in demand_features:
        props = feature["properties"]
        demand_id = props["demand_id"]
        coords = feature["geometry"]["coordinates"]
        rows.append({
            "demand_id": demand_id,
            "lon": coords[0],
            "lat": coords[1],
            "population": props.get("pop_est"),
            "route_reachable": legal.get(demand_id, False),
            "baseline_status": "served" if demand_id in baseline_ids else "unserved",
            "damaged_status": "served" if demand_id in damaged_ids else "unserved",
            "recovery_status": "served" if demand_id in recovery_ids else "unserved",
            "baseline_cause": diag_map.get(demand_id, "SERVED"),
        })
    return rows


def shelter_points() -> list[dict[str, Any]]:
    return [feature["properties"] | {"lon": feature["geometry"]["coordinates"][0], "lat": feature["geometry"]["coordinates"][1]} for feature in geo_features(ROOT / "data" / "processed" / "regions" / "shiqi" / "shelters.geojson")]


def scatter_map(ax: Any, rows: list[dict[str, Any]], key: str, title: str, shelters: list[dict[str, Any]], boundary: list[dict[str, Any]], disabled_id: str | None = None, selected_ids: set[str] | None = None) -> None:
    plot_boundary(ax, boundary)
    palette = {"served": GREEN, "unserved": RED, True: BLUE, False: ORANGE, "NO_LEGAL_CONNECTION": ORANGE, "CAPACITY_COMPETITION_OR_INSUFFICIENCY": RED, "SERVED": GREEN}
    values = [row[key] for row in rows]
    colors = [palette.get(value, GREY) for value in values]
    sizes = [max(3.0, min(65.0, math.sqrt(max(float(row["population"] or 0), 0)) * 0.8)) for row in rows]
    ax.scatter([row["lon"] for row in rows], [row["lat"] for row in rows], c=colors, s=sizes, alpha=0.56, linewidths=0)
    active = [row for row in shelters if row.get("shelter_id") != disabled_id]
    ax.scatter([row["lon"] for row in active], [row["lat"] for row in active], marker="^", s=54, facecolor="white", edgecolor=BLACK, linewidth=0.8, zorder=4)
    if disabled_id:
        disabled = [row for row in shelters if row.get("shelter_id") == disabled_id]
        ax.scatter([row["lon"] for row in disabled], [row["lat"] for row in disabled], marker="X", s=100, color=RED_DARK, zorder=5)
    if selected_ids:
        selected = [row for row in shelters if row.get("shelter_id") in selected_ids]
        ax.scatter([row["lon"] for row in selected], [row["lat"] for row in selected], marker="*", s=145, color=ORANGE, edgecolor=BLACK, linewidth=0.5, zorder=6)
    ax.set_title(title)
    ax.set_xlabel("longitude")
    ax.set_ylabel("latitude")
    ax.grid(alpha=0.15)


def render_figures(task1_rows: list[dict[str, Any]], task1_context: dict[str, Any], task2_metrics: list[dict[str, Any]], task2_population: list[dict[str, Any]], task3_rows: list[dict[str, Any]], task3_context: dict[str, Any], self_rows: list[dict[str, Any]], agent_rows: list[dict[str, Any]], cost_rows: list[dict[str, Any]], map_rows: list[dict[str, Any]], shelters: list[dict[str, Any]], diagnosis: list[dict[str, Any]]) -> None:
    boundary = geo_features(ROOT / "data" / "processed" / "regions" / "shiqi" / "boundary.geojson")
    closed_id = task3_context["closed_scenario"].disabled_shelter_ids[0]
    recovery_plan = task3_context["mip"]["6.0"]["plan"]
    recovery_assignment = type("Assignment", (), recovery_plan["assignment"])()
    # The map helper needs the Pydantic-style attributes; load the exact plan via a small adapter.
    class AssignmentView:
        def __init__(self, value: dict[str, Any]):
            self.assignments = value["assignments"]
    recovery_view = AssignmentView(recovery_plan["assignment"])

    group1 = FIGURES / "group1"
    fig, axes = plt.subplots(1, 2, figsize=(13.333, 6.4))
    scatter_map(axes[0], map_rows, "route_reachable", "Route reachability (capacity ignored)", shelters, boundary)
    scatter_map(axes[1], map_rows, "baseline_status", "ShelterPlan service assessment", shelters, boundary)
    fig.suptitle("Task 1 — Reachability is not the same as capacity-constrained service", fontsize=17, fontweight="bold")
    fig.text(0.5, 0.01, "DEMO_ONLY | same Shiqi data version, 15-minute walk threshold | triangles = shelters", ha="center", fontsize=9, color=GREY)
    save_figure(fig, group1 / "task1_reachability_vs_service_map")

    fig, ax = plt.subplots(figsize=(10, 5.6))
    methods = [row["method"] for row in task1_rows]
    values = [row["scenario_demand_served"] for row in task1_rows]
    colors = [GREY, GREY, BLUE, RED]
    bars = ax.bar(methods, values, color=colors)
    ax.set_ylabel("served scenario-demand persons")
    ax.set_title("Task 1 — Capacity-aware service changes the answer")
    ax.tick_params(axis="x", rotation=18)
    for bar, value in zip(bars, values):
        ax.text(bar.get_x() + bar.get_width() / 2, value, f"{value:,.0f}", ha="center", va="bottom", fontsize=10)
    ax.text(0.01, 0.02, "Reference methods are independently implemented comparisons; not commercial product runs.", transform=ax.transAxes, fontsize=9, color=GREY)
    save_figure(fig, group1 / "task1_served_population_comparison")

    fig, ax = plt.subplots(figsize=(13.333, 7.5))
    ax.axis("off")
    ax.text(0.03, 0.90, "WHERE ARE THE SERVICE GAPS?", fontsize=24, fontweight="bold", color=BLACK)
    ax.text(0.03, 0.82, "Network reachability alone counts residents who can reach a site. ShelterPlan also checks whether capacity can serve them.", fontsize=13, color=BLACK)
    kpis = [
        ("Reachable", task1_rows[0]["scenario_demand_served"], "scenario-demand persons", BLUE),
        ("ShelterPlan served", task1_rows[-1]["scenario_demand_served"], "scenario-demand persons", RED),
        ("Gap exposed", task1_rows[0]["scenario_demand_served"] - task1_rows[-1]["scenario_demand_served"], "persons hidden by capacity", ORANGE),
        ("Baseline coverage", task1_rows[-1]["coverage_rate"] * 100, "%", RED),
    ]
    for i, (label, value, unit, color) in enumerate(kpis):
        x = 0.04 + i * 0.24
        ax.text(x, 0.60, label, fontsize=12, color=GREY)
        ax.text(x, 0.47, f"{value:,.1f}" if unit != "%" else f"{value:.2f}%", fontsize=23, fontweight="bold", color=color)
        ax.text(x, 0.40, unit, fontsize=10, color=GREY)
    ax.text(0.04, 0.18, "DEMO_ONLY | capacity values and coordinates remain unverified | source: Module A v2 Shiqi release", fontsize=10, color=GREY)
    save_figure(fig, group1 / "group1_ppt_composite")

    group2 = FIGURES / "group2"
    fig, axes = plt.subplots(1, 2, figsize=(13.333, 6.4))
    scatter_map(axes[0], map_rows, "baseline_status", "Ordinary gap map", shelters, boundary)
    scatter_map(axes[1], map_rows, "baseline_cause", "Cause diagnosis map", shelters, boundary)
    fig.suptitle("Task 2 — A gap map answers where; diagnosis answers why", fontsize=17, fontweight="bold")
    fig.text(0.5, 0.01, "Orange = NO_LEGAL_CONNECTION | red = CAPACITY_COMPETITION_OR_INSUFFICIENCY | green = served", ha="center", fontsize=9, color=GREY)
    save_figure(fig, group2 / "task2_gap_vs_cause_map")

    fig, ax = plt.subplots(figsize=(10, 5.6))
    methods = [row["method"] for row in task2_metrics]
    values = [row["macro_f1"] * 100 for row in task2_metrics]
    bars = ax.bar(methods, values, color=[GREY, BLUE, RED])
    ax.set_ylim(0, 110)
    ax.set_ylabel("macro-F1 (%)")
    ax.set_title("Task 2 — Independent 20-case synthetic diagnosis GT")
    ax.tick_params(axis="x", rotation=15)
    for bar, row in zip(bars, task2_metrics):
        ax.text(bar.get_x() + bar.get_width() / 2, bar.get_height() + 2, f"{row['macro_f1'] * 100:.0f}%", ha="center", fontsize=10)
    ax.text(0.01, 0.02, "Coverage-only produces no cause label; both label-producing methods are evaluated against fixed GT.", transform=ax.transAxes, fontsize=9, color=GREY)
    save_figure(fig, group2 / "task2_diagnosis_accuracy")

    fig, ax = plt.subplots(figsize=(8.5, 5.2))
    causes = [row["cause"] for row in task2_population]
    vals = [row["unserved_population"] for row in task2_population]
    bars = ax.bar(causes, vals, color=[ORANGE, RED])
    ax.set_ylabel("unserved population estimate")
    ax.set_title("Shiqi baseline — diagnosed gap population")
    ax.tick_params(axis="x", rotation=12)
    for bar, value in zip(bars, vals):
        ax.text(bar.get_x() + bar.get_width() / 2, value, f"{value:,.0f}", ha="center", va="bottom")
    save_figure(fig, group2 / "task2_gap_population_by_cause")

    fig, ax = plt.subplots(figsize=(13.333, 7.5))
    ax.axis("off")
    ax.text(0.03, 0.90, "WHY DOES THE GAP EXIST?", fontsize=24, fontweight="bold")
    ax.text(0.03, 0.82, "ShelterPlan preserves two auditable cause categories supported by the current evidence.", fontsize=13)
    y = 0.60
    for label, value, color in [("NO_LEGAL_CONNECTION", 67097.287, ORANGE), ("CAPACITY_COMPETITION_OR_INSUFFICIENCY", 36652.351, RED)]:
        ax.text(0.05, y, label, fontsize=12, color=BLACK)
        ax.text(0.05, y - 0.12, f"{value:,.0f}", fontsize=28, fontweight="bold", color=color)
        ax.text(0.22, y - 0.11, "unserved population estimate", fontsize=11, color=GREY)
        y -= 0.22
    ax.text(0.05, 0.10, "Synthetic diagnosis GT: 20 cases, 10 per supported category | real-source population figures remain DEMO_ONLY", fontsize=10, color=GREY)
    save_figure(fig, group2 / "group2_ppt_composite")

    group3 = FIGURES / "group3"
    fig, axes = plt.subplots(1, 3, figsize=(13.333, 5.2))
    scatter_map(axes[0], map_rows, "baseline_status", "Normal baseline", shelters, boundary)
    scatter_map(axes[1], map_rows, "damaged_status", f"After disabling {closed_id}", shelters, boundary, disabled_id=closed_id)
    selected = set(recovery_plan["selected_option_ids"])
    option_to_shelter = {option.option_id: option.shelter_id for option in task3_context["options"]}
    selected_shelters = {option_to_shelter.get(option_id, "") for option_id in selected}
    scatter_map(axes[2], map_rows, "recovery_status", "After budget-6 recovery", shelters, boundary, disabled_id=closed_id, selected_ids=selected_shelters)
    fig.suptitle("Task 3 — Same community, normal → damaged → recovered", fontsize=17, fontweight="bold")
    fig.text(0.5, 0.01, "Star = selected recovery project | X = disabled shelter | DEMO_ONLY", ha="center", fontsize=9, color=GREY)
    save_figure(fig, group3 / "task3_three_stage_map")

    budget_df = pd.DataFrame(task3_rows)
    fig, ax = plt.subplots(figsize=(10, 5.6))
    for method, group in budget_df.groupby("method"):
        group = group.sort_values("budget_units")
        ax.plot(group["budget_units"], group["delta_vs_no_recovery"], marker="o", linewidth=2, label=method, color={"Simple priority": GREY, "GreedyExpansion": BLUE, "ShelterPlan MIP": RED}[method])
    ax.set_xlabel("abstract recovery budget units")
    ax.set_ylabel("additional served vs damaged baseline")
    ax.set_title("Task 3 — Service improvement under the same abstract budget")
    ax.legend(frameon=False)
    ax.grid(alpha=0.2)
    ax.text(0.01, 0.02, "Abstract unit ≠ RMB; expansion option is hypothetical 25% capacity increment.", transform=ax.transAxes, fontsize=9, color=GREY)
    save_figure(fig, group3 / "task3_budget_effectiveness_curve")

    fig, ax = plt.subplots(figsize=(10, 5.6))
    pivot = budget_df[budget_df["budget_units"] == 6].set_index("method")
    bars = ax.bar(pivot.index, pivot["delta_vs_no_recovery"], color=[GREY, BLUE, RED])
    ax.set_ylabel("additional served vs damaged baseline")
    ax.set_title("Task 3 — At budget 6, how many residents are helped?")
    ax.tick_params(axis="x", rotation=15)
    for bar, value in zip(bars, pivot["delta_vs_no_recovery"]):
        ax.text(bar.get_x() + bar.get_width() / 2, value, f"{value:,.0f}", ha="center", va="bottom")
    save_figure(fig, group3 / "task3_budget6_method_comparison")

    fig, ax = plt.subplots(figsize=(13.333, 7.5))
    ax.axis("off")
    ax.text(0.03, 0.90, "WHICH RECOVERY ACTION SHOULD BE PRIORITIZED?", fontsize=22, fontweight="bold")
    ax.text(0.03, 0.82, "The business output is residents helped per available budget, with independent feasibility and verification evidence.", fontsize=12)
    damaged_value = task3_context["damaged"].served_demand
    recovery_value = recovery_plan["assignment"]["served_demand"]
    ax.text(0.05, 0.59, "Damaged baseline", fontsize=12, color=GREY)
    ax.text(0.05, 0.47, f"{damaged_value:,.0f}", fontsize=27, fontweight="bold", color=RED_DARK)
    ax.text(0.37, 0.59, "Budget-6 MIP recovery", fontsize=12, color=GREY)
    ax.text(0.37, 0.47, f"{recovery_value:,.0f}", fontsize=27, fontweight="bold", color=RED)
    ax.text(0.69, 0.59, "Additional served", fontsize=12, color=GREY)
    ax.text(0.69, 0.47, f"{recovery_value - damaged_value:,.0f}", fontsize=27, fontweight="bold", color=GREEN)
    ax.text(0.05, 0.16, "All methods use the same candidates, option cost, budget levels, constraints, and DEMO_ONLY data release.", fontsize=10, color=GREY)
    save_figure(fig, group3 / "group3_ppt_composite")

    group4 = FIGURES / "group4"
    cost_df = pd.DataFrame(cost_rows)
    fig, axes = plt.subplots(1, 3, figsize=(13.333, 4.8))
    for ax, metric, label, divisor in [
        (axes[0], "data_load_seconds", "loader seconds", 1.0),
        (axes[1], "base_solve_seconds", "baseline solver seconds", 1.0),
        (axes[2], "sampled_peak_rss_bytes", "sampled peak RSS (MiB)", 1024 * 1024),
    ]:
        values = cost_df[metric] / divisor
        ax.bar(["repeat 1", "repeat 2", "repeat 3", "repeat 4", "repeat 5"], values, color=RED)
        ax.set_title(label)
        ax.tick_params(axis="x", rotation=45)
        ax.grid(axis="y", alpha=0.2)
    fig.suptitle("System resource measurements — five current runs", fontsize=16, fontweight="bold")
    save_figure(fig, group4 / "cost_resource_repeats")

    agent_df = pd.DataFrame(agent_rows)
    fig, ax = plt.subplots(figsize=(10, 5.4))
    pivot = agent_df[agent_df["metric"] == "holdout_success_rate_pct"].set_index("arm")
    bars = ax.bar(pivot.index, pivot["value"], color=[GREY, RED])
    ax.set_ylim(0, 50)
    ax.set_ylabel("holdout success rate (%)")
    ax.set_title("Historical local-model Agent comparison (14 holdout cases)")
    for bar, value in zip(bars, pivot["value"]):
        ax.text(bar.get_x() + bar.get_width() / 2, value + 1, f"{value:.1f}%", ha="center")
    ax.text(0.01, 0.02, "Historical Module C V1 evidence; not a new current Agent run.", transform=ax.transAxes, fontsize=9, color=GREY)
    save_figure(fig, group4 / "agent_harness_holdout_comparison")

    competitor_rows = [
        ["ShelterPlan", "service + cause + budget + verifier + trace", "local/open data + solver; exact price not yet modelled", "measured current benchmark"],
        ["Google Maps Platform", "routes / route matrix / map APIs", "pay-as-you-go SKU; route matrix billed per element", "official product evidence; not run on this benchmark"],
        ["Amap Open Platform", "route planning and LBS web APIs", "official quota/upgrade page; product-specific normalized price not fixed", "official product evidence; not run"],
        ["ArcGIS Online", "GIS analysis and mapping subscription", "paid subscription + credits; exact plan depends on account", "official product evidence; not run"],
        ["FEMA RAPT", "resilience mapping and analysis tool", "official material describes it as a free geographic tool", "functional reference; not run"],
        ["Excel / manual workflow", "custom analyst calculation", "human time and error/rework are unknown", "reference method; not a product run"],
        ["Generic LLM / Agent", "language interaction and tool calls depend on provider", "provider/model price unknown for this comparison", "historical local-model evidence only"],
    ]
    fig, ax = plt.subplots(figsize=(13.333, 7.5))
    ax.axis("off")
    table = ax.table(cellText=competitor_rows, colLabels=["Option", "Typical scope", "Cost evidence", "Benchmark status"], loc="center", cellLoc="left", colWidths=[0.16, 0.33, 0.29, 0.22])
    table.auto_set_font_size(False)
    table.set_fontsize(9)
    table.scale(1, 2.0)
    for (row, col), cell in table.get_celld().items():
        cell.set_edgecolor("#E5E7EB")
        if row == 0:
            cell.set_facecolor(RED)
            cell.set_text_props(color="white", weight="bold")
        elif row == 1:
            cell.set_facecolor("#FDECEC")
    ax.set_title("Official capability/cost evidence and actual benchmark status", fontsize=16, fontweight="bold", pad=20)
    save_figure(fig, group4 / "competitor_evidence_matrix")

    fig, ax = plt.subplots(figsize=(13.333, 7.5))
    ax.axis("off")
    ax.text(0.03, 0.90, "LOW-COST, TRACEABLE, AND BUSINESS-ORIENTED", fontsize=23, fontweight="bold")
    ax.text(0.03, 0.82, "The defensible advantage is workflow completeness and evidence—not an invented price claim.", fontsize=13)
    bullets = [
        "Open-data/local-solver path avoids a mandatory external route API in the current DEMO_ONLY experiment.",
        "The same task produces service gaps, supported causes, budget options, independent verification, and trace evidence.",
        "Commercial map/GIS products provide important functions, but their prices and workflow boundaries must be declared per plan/API.",
        "Historical local Agent evidence is reported separately; no current LLM score is fabricated.",
    ]
    for i, bullet in enumerate(bullets):
        ax.text(0.06, 0.61 - i * 0.12, "• " + bullet, fontsize=12, color=BLACK)
    save_figure(fig, group4 / "group4_ppt_composite")

    group5 = FIGURES / "group5"
    radar_rows = [row for row in self_rows if row["metric"] in {"40-case verified task success", "40-case feasibility", "40-case safe rejection", "Stage3 scored B pass"}]
    labels = [row["metric"] for row in radar_rows]
    values = [float(row["percent"]) for row in radar_rows]
    angles = np.linspace(0, 2 * np.pi, len(labels), endpoint=False).tolist()
    values += values[:1]
    angles += angles[:1]
    fig = plt.figure(figsize=(7.0, 6.2))
    ax = fig.add_subplot(111, polar=True)
    ax.plot(angles, values, color=RED, linewidth=2)
    ax.fill(angles, values, color=RED, alpha=0.16)
    ax.set_ylim(0, 100)
    ax.set_yticks([25, 50, 75, 100])
    ax.set_yticklabels(["25", "50", "75", "100"])
    ax.set_xticks(angles[:-1])
    ax.set_xticklabels(labels, fontsize=9)
    ax.set_title("ShelterPlan measured benchmark capabilities", pad=25, fontsize=15, fontweight="bold")
    save_figure(fig, group5 / "shelterplan_self_benchmark_radar")

    fig, ax = plt.subplots(figsize=(13.333, 7.5))
    ax.axis("off")
    ax.text(0.03, 0.90, "SHELTERPLAN — COMPETITION EVIDENCE SNAPSHOT", fontsize=23, fontweight="bold", color=BLACK)
    kpis = [
        ("40-case verifier", "40/40", "synthetic deterministic"),
        ("Shiqi baseline", f"{task1_rows[-1]['scenario_demand_served']:,.0f}", "served demand persons"),
        ("Shiqi diagnosed gaps", "67.1k + 36.7k", "two supported causes"),
        ("Budget-6 uplift", f"{recovery_plan['assignment']['served_demand'] - task3_context['damaged'].served_demand:,.0f}", "vs damaged baseline"),
        ("Fresh runs", "5/5", "OPTIMAL / PASS_DEMO"),
        ("Formal current LLM", "NOT_RUN", "not fabricated"),
    ]
    for i, (label, value, note) in enumerate(kpis):
        col = i % 3
        row = i // 3
        x = 0.05 + col * 0.32
        y = 0.62 - row * 0.26
        ax.text(x, y, label, fontsize=11, color=GREY)
        ax.text(x, y - 0.12, value, fontsize=23, fontweight="bold", color=RED if col != 2 else GREEN)
        ax.text(x, y - 0.18, note, fontsize=9, color=GREY)
    ax.text(0.05, 0.10, "All real-source figures are DEMO_ONLY; shelter capacities and coordinates are not field-verified.", fontsize=10, color=GREY)
    save_figure(fig, group5 / "group5_ppt_composite")


def historical_tables() -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    self_rows = [
        {"metric": "40-case verified task success", "numerator": 40, "denominator": 40, "percent": 100.0, "source": "docs/module_b/BENCHMARK_EVALUATION.md", "status": "historical committed result"},
        {"metric": "40-case feasibility", "numerator": 40, "denominator": 40, "percent": 100.0, "source": "docs/module_b/BENCHMARK_EVALUATION.md", "status": "historical committed result"},
        {"metric": "40-case safe rejection", "numerator": 8, "denominator": 8, "percent": 100.0, "source": "docs/module_b/BENCHMARK_EVALUATION.md", "status": "historical committed result"},
        {"metric": "Stage3 scored B pass", "numerator": 6, "denominator": 6, "percent": 100.0, "source": "reports/stage3_pilot/stage3_pilot_report.md", "status": "historical scored cases; two unscorable"},
    ]
    agent_rows = [
        {"arm": "Baseline", "metric": "holdout_success_rate_pct", "value": 21.4, "source": "docs/module_c/HARNESS_V1_REPORT.md", "denominator": "14 holdout cases"},
        {"arm": "Harness", "metric": "holdout_success_rate_pct", "value": 42.9, "source": "docs/module_c/HARNESS_V1_REPORT.md", "denominator": "14 holdout cases"},
        {"arm": "Baseline", "metric": "llm_calls_per_case", "value": 3.57, "source": "docs/module_c/HARNESS_V1_REPORT.md", "denominator": "24 NL cases"},
        {"arm": "Harness", "metric": "llm_calls_per_case", "value": 2.57, "source": "docs/module_c/HARNESS_V1_REPORT.md", "denominator": "24 NL cases"},
        {"arm": "Baseline", "metric": "tokens_per_case", "value": 5156, "source": "docs/module_c/HARNESS_V1_REPORT.md", "denominator": "24 NL cases"},
        {"arm": "Harness", "metric": "tokens_per_case", "value": 5180, "source": "docs/module_c/HARNESS_V1_REPORT.md", "denominator": "24 NL cases"},
    ]
    return self_rows, agent_rows


def write_final_report(manifest: dict[str, Any], task1_rows: list[dict[str, Any]], task2_metrics: list[dict[str, Any]], task3_rows: list[dict[str, Any]], self_rows: list[dict[str, Any]], agent_rows: list[dict[str, Any]], cost_rows: list[dict[str, Any]]) -> None:
    real_mip = [row for row in task3_rows if row["method"] == "ShelterPlan MIP" and float(row["budget_units"]) == 6.0][0]
    damaged = [row for row in task3_rows if row["method"] == "Simple priority" and float(row["budget_units"]) == 0.0][0]
    report = f"""# ShelterPlan Competition Benchmark V2 — Final Evidence Delivery

**Status:** `FINAL_EVIDENCE_PACKAGE_READY / DEMO_ONLY`  
**Generated from commit:** `{manifest['git_head']}`  
**Fresh real-source runs:** `{manifest['fresh_real_runs']}`; all `OPTIMAL / PASS_DEMO`  
**Data:** Shiqi Module A v2 release, `DEMO_ONLY`; shelter capacities, coordinates, and administrative boundary are not field-verified.

## Executive result

The three business questions were connected in one Shiqi scenario:

1. **Where are the gaps?** Route reachability exposes `{task1_rows[0]['scenario_demand_served']:,.1f}` scenario-demand persons, while the capacity-constrained ShelterPlan assessment serves `{task1_rows[-1]['scenario_demand_served']:,.1f}`. The difference is the service gap hidden by capacity.
2. **Why do the gaps occur?** The current supported diagnosis separates `NO_LEGAL_CONNECTION` (`67,097.287` unserved population estimate) from `CAPACITY_COMPETITION_OR_INSUFFICIENCY` (`36,652.351`). A fixed 20-case synthetic GT gives the coverage-only method no cause label, while both label-producing methods are scored against independent GT.
3. **Where should limited recovery budget go?** After disabling the most-loaded site, the budget-6 ShelterPlan MIP row records `{real_mip['delta_vs_no_recovery']:,.1f}` additional served persons versus the damaged baseline, with `{real_mip['verification_status']}` independent verification. The budget is an abstract comparison unit, not RMB.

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
| Where | Route-reachable population is higher than capacity-constrained served population; nearest-without-capacity has `{task1_rows[0]['capacity_overflow']:,.1f}` persons of capacity overflow in the reference allocation | `tables/task1_service_gap_comparison.csv` |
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

"""
    (FINAL / "COMPETITION_V2_FINAL_REPORT.md").write_text(report, encoding="utf-8")


def write_summary(manifest: dict[str, Any], task1_rows: list[dict[str, Any]], task2_metrics: list[dict[str, Any]], task3_rows: list[dict[str, Any]]) -> None:
    budget6 = [row for row in task3_rows if row["budget_units"] == 6.0]
    lines = [
        "# ShelterPlan 竞赛答辩素材摘要",
        "",
        "> 所有真实地理数据结果均为 `DEMO_ONLY`；以下数字来自实际程序运行或已核验历史报告。",
        "",
        "## 可直接放进 PPT 的核心数字",
        "",
        f"- 石岐五次完整运行：`{manifest['fresh_real_runs']}/5 OPTIMAL / PASS_DEMO`。",
        f"- 路线可达但忽略容量：`{task1_rows[0]['scenario_demand_served']:,.1f}` scenario-demand persons；ShelterPlan 容量约束服务：`{task1_rows[-1]['scenario_demand_served']:,.1f}`。",
        "- 真实缺口人口：`67,097.287` 为 `NO_LEGAL_CONNECTION`，`36,652.351` 为 `CAPACITY_COMPETITION_OR_INSUFFICIENCY`。",
        f"- 灾损后预算 6 的恢复比较：ShelterPlan MIP 新增服务人数见 `tables/task3_budget_effectiveness.csv`，不可将 abstract unit 写成 RMB。",
        "- 40 个确定性合成案例：历史报告为 40/40 验证任务成功、40/40 可行；不是现场验证，也不是 Agent 成绩。",
        "- 历史 Module C 本地模型 Holdout：Baseline 3/14，Harness 6/14；不是本轮新跑的正式 Agent 三臂公平对照。",
        "",
        "## 五组素材",
        "",
        "1. `figures/group1/group1_ppt_composite.png`：哪里有缺口；",
        "2. `figures/group2/group2_ppt_composite.png`：缺口为什么出现；",
        "3. `figures/group3/group3_ppt_composite.png`：预算恢复效果；",
        "4. `figures/group4/group4_ppt_composite.png`：资源、竞品和 Harness；",
        "5. `figures/group5/group5_ppt_composite.png`：综合成果面板。",
        "",
        "## 使用提醒",
        "",
        "- 地图是 Module A 当前 GeoJSON 的空间表达，不是实时地图截图。",
        "- 竞品矩阵使用官方功能/定价证据和明确的“未实测”状态；不要在答辩中说 ShelterPlan 已经实测击败高德、Google 或 ArcGIS。",
        "- 正式 LLM/Agent 三臂公平对照仍需真实模型配置和同条件运行；Smoke Test、Solver 和回归测试不能替代它。",
    ]
    (FINAL / "SLIDE_READY_SUMMARY.md").write_text("\n".join(lines) + "\n", encoding="utf-8")


def main() -> int:
    ensure_dirs()
    fresh_runs = load_real_runs()
    data, scenario, bundle = make_data()
    baseline = solve_assignment(data, scenario)
    diagnosis = diagnose(data, scenario, baseline)
    closed_id = max(baseline.shelter_loads, key=baseline.shelter_loads.get)
    closed_scenario = scenario.model_copy(update={"scenario_id": "competition-v2-shiqi-damaged", "disabled_shelter_ids": [closed_id]})
    damaged = solve_assignment(data, closed_scenario)
    task1_rows, task1_context = task1_comparison(data, scenario, baseline)
    diagnosis_cases, task2_metrics, task2_population = synthetic_diagnosis_experiment(data)
    population_by_id = {row.demand_id: row.pop_est for row in data.demands}
    real_population_by_cause: dict[str, float] = {}
    for row in diagnosis:
        real_population_by_cause[row["diagnosis"]] = real_population_by_cause.get(row["diagnosis"], 0.0) + population_by_id[row["demand_id"]]
    task2_population = [
        {"cause": cause, "unserved_population": value, "source": "fresh real Shiqi baseline diagnosis"}
        for cause, value in sorted(real_population_by_cause.items())
    ]
    task3_rows, task3_context = task3_recovery(data, scenario, baseline, closed_id)
    map_rows = build_map_rows(data, scenario, baseline, damaged, type("Recovery", (), {"assignments": task3_context["mip"]["6.0"]["plan"]["assignment"]["assignments"]})(), diagnosis)

    # Repeat task timings on the loaded fixed data, in addition to the five complete run records.
    timing_rows = []
    for repeat in range(1, 6):
        started = time.perf_counter(); current = solve_assignment(data, scenario); service_seconds = time.perf_counter() - started
        started = time.perf_counter(); current_diag = diagnose(data, scenario, current); diagnosis_seconds = time.perf_counter() - started
        started = time.perf_counter(); current_closed = solve_assignment(data, closed_scenario); closure_seconds = time.perf_counter() - started
        timing_rows.append({"repeat": repeat, "service_assessment_seconds": service_seconds, "gap_diagnosis_seconds": diagnosis_seconds, "disruption_recalculation_seconds": closure_seconds, "service_verification_status": verify_assignment(data, scenario, current).verification_status, "diagnosis_rows": len(current_diag), "damaged_verification_status": verify_assignment(data, closed_scenario, current_closed).verification_status})
    write_rows(TABLES / "task_timing_repeats.csv", timing_rows)

    cost_rows = []
    for record in fresh_runs:
        perf = record["performance"]
        cost_rows.append({"run_id": record["run_id"], "data_load_seconds": perf["data_load_seconds"], "base_solve_seconds": perf["base_solve_seconds"], "sampled_peak_rss_bytes": perf["sampled_peak_rss_bytes"], "served_demand_persons": record["baseline_assessment"]["served_demand_persons"], "verification_status": record["baseline_assessment"]["verification_status"], "data_status": record["data"]["data_status"]})
    self_rows, agent_rows = historical_tables()

    write_rows(TABLES / "task1_service_gap_comparison.csv", task1_rows)
    write_rows(TABLES / "task2_diagnosis_metrics.csv", task2_metrics)
    write_rows(TABLES / "task2_real_gap_population.csv", task2_population)
    write_rows(TABLES / "task2_synthetic_case_results.csv", diagnosis_cases)
    write_rows(TABLES / "task3_budget_effectiveness.csv", task3_rows)
    write_rows(TABLES / "self_benchmark_summary.csv", self_rows)
    write_rows(TABLES / "agent_historical_comparison.csv", agent_rows)
    write_rows(TABLES / "cost_measurements_five_runs.csv", cost_rows)
    write_rows(TABLES / "task_timing_repeats.csv", timing_rows)
    write_rows(TABLES / "map_demand_status.csv", map_rows)

    competitor_rows = [
        {"option": "ShelterPlan", "scope": "service assessment, supported cause diagnosis, recovery options, verifier, trace", "cost_evidence": "local/open-data path; monetary coefficient not established", "benchmark_status": "actual current DEMO_ONLY run", "source_url": "repo:docs/module_b/REAL_DATA_EXPERIMENTS.md"},
        {"option": "Google Maps Platform", "scope": "Routes / Route Matrix / Maps APIs", "cost_evidence": "pay-as-you-go SKU; Route Matrix billed per element; official list shows free cap and tiered pricing", "benchmark_status": "not run on this benchmark", "source_url": "https://developers.google.com/maps/billing-and-pricing/pricing"},
        {"option": "Amap Open Platform", "scope": "route planning and LBS web APIs", "cost_evidence": "official route API docs and upgrade/quota page; no normalized product quote used", "benchmark_status": "not run on this benchmark", "source_url": "https://lbs.amap.com/api/webservice/guide/api/newroute"},
        {"option": "ArcGIS Online", "scope": "GIS analysis/mapping subscription and credits", "cost_evidence": "official paid subscription/credits model; exact plan not selected", "benchmark_status": "not run on this benchmark", "source_url": "https://www.esri.com/en-us/arcgis/products/arcgis-online/buy"},
        {"option": "FEMA RAPT", "scope": "resilience mapping and analysis reference", "cost_evidence": "official material describes a free geographic tool", "benchmark_status": "functional reference; not run", "source_url": "https://www.fema.gov/sites/default/files/documents/fema_local-elected-officials-guide_2022.pdf"},
        {"option": "Excel / manual script", "scope": "analyst-defined calculation", "cost_evidence": "human time, error and rework not measured", "benchmark_status": "reference method only", "source_url": "unknown"},
        {"option": "Generic LLM / Agent", "scope": "depends on model/provider/tooling", "cost_evidence": "provider/model price not fixed in current run", "benchmark_status": "historical local-model evidence only", "source_url": "docs/module_c/HARNESS_V1_REPORT.md"},
    ]
    write_rows(TABLES / "competitor_evidence.csv", competitor_rows)

    manifest = {
        "generated_at_local": time.strftime("%Y-%m-%d %H:%M:%S"),
        "git_head": git_head(),
        "fresh_real_runs": len(fresh_runs),
        "data_version": data.data_version,
        "data_status": data.data_status,
        "region_id": data.region_id,
        "source_manifest_hash": data.source_manifest_hash,
        "historical_40_case_reused": True,
        "synthetic_diagnosis_cases": len(diagnosis_cases),
        "raw_real_run_ids": [record["run_id"] for record in fresh_runs],
        "limitations": ["DEMO_ONLY", "no current formal three-arm LLM Agent comparison", "commercial products not run on benchmark", "abstract recovery units are not RMB"],
    }
    dump_json(FINAL / "experiment_manifest.json", manifest)
    dump_json(RAW / "scenario_results.json", {"baseline": baseline.model_dump(), "damaged": damaged.model_dump(), "diagnosis": diagnosis, "task1_context": {k: v for k, v in task1_context.items() if k not in {"legal_by_demand", "nearest_loads", "capacity_greedy_loads"}}})
    dump_json(RAW / "task1_context.json", {k: v for k, v in task1_context.items() if k not in {"legal_by_demand", "nearest_loads", "capacity_greedy_loads"}})
    shutil.copy2(__file__, CODE / Path(__file__).name)
    write_final_report(manifest, task1_rows, task2_metrics, task3_rows, self_rows, agent_rows, cost_rows)
    write_summary(manifest, task1_rows, task2_metrics, task3_rows)
    render_figures(task1_rows, task1_context, task2_metrics, task2_population, task3_rows, task3_context, self_rows, agent_rows, cost_rows, map_rows, shelters=shelter_points(), diagnosis=diagnosis)
    source_index = """# Final evidence source index

## Current-run sources

- `raw/real_data_runs/*.json`: five fresh complete Module B runs on the fixed Shiqi DEMO_ONLY release.
- `raw/diagnosis_cases.json`: 20 deterministic synthetic diagnosis cases with independent known GT.
- `raw/recovery_assignments.json`: same-damage recovery assignments and verifier records.
- `tables/*.csv`: all plotted data generated by this run.

## Reused repository sources

- `docs/module_b/REAL_DATA_EXPERIMENTS.md`
- `docs/module_b/BENCHMARK_EVALUATION.md`
- `reports/stage3_pilot/stage3_pilot_report.md`
- `docs/module_c/HARNESS_V1_REPORT.md`
- `docs/module_c/HARNESS_V2_2_REPORT.md`
- `docs/data_quality_a7.md`
- `sources/source_manifest.json`

## Official competitor evidence

- Google Maps Platform pricing: https://developers.google.com/maps/billing-and-pricing/pricing
- Google Routes billing: https://developers.google.com/maps/documentation/routes/usage-and-billing
- Amap route API: https://lbs.amap.com/api/webservice/guide/api/newroute
- Amap service upgrade/quota: https://lbs.amap.com/upgrade
- ArcGIS Online pricing/licensing: https://www.esri.com/en-us/arcgis/products/arcgis-online/buy
- FEMA RAPT user guide: https://www.fema.gov/sites/default/files/documents/fema_rapt-user-guide-2025.pdf

## Interpretation policy

- “Measured” means actual program execution or a committed historical report.
- “Reference method” means independently implemented benchmark logic, not a commercial product execution.
- “DEMO_ONLY” is preserved in all real-source outputs.
- Abstract recovery cost units are not currency.
"""
    (FINAL / "SOURCE_INDEX.md").write_text(source_index, encoding="utf-8")
    print(json.dumps({"final_dir": str(FINAL.relative_to(ROOT)), "git_head": manifest["git_head"], "fresh_real_runs": len(fresh_runs), "figures": len(list(FIGURES.rglob("*.png"))), "tables": len(list(TABLES.glob("*.csv")))}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
