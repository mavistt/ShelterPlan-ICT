"""Round 10 Module B tests: MIP hardening, disaster-aware greenfield, and greenfield-base composability."""
from __future__ import annotations

from unittest.mock import patch
import uuid

import numpy as np
import pytest
from scipy.optimize import OptimizeResult

from backend.engine import optimize_budgeted, solve_assignment
from backend.errors import ScenarioError
from backend.evaluation.real_data_runner import _greedy_budget_curve
from backend.graph.composite_recovery import execute_disaster_recovery
from backend.graph.executor import execute_task, load_fixture, load_task_source
from backend.greenfield import (
    augment_input_with_greenfield,
    load_greenfield_sites_for_augmentation,
)
from backend.models import (
    DisasterRecoveryRequest,
    ImprovementOption,
    PlanningScenario,
    TaskRequest,
)
from backend.storage import JsonResultStore
from backend.verifier.checks import verify_budgeted


def _opt(
    oid: str,
    sid: str,
    delta: float,
    cost: float,
    policy: str = "standalone",
    group: str | None = None,
) -> ImprovementOption:
    return ImprovementOption(
        option_id=oid,
        shelter_id=sid,
        action="hypothetical_capacity_increase",
        delta_capacity_persons=delta,
        cost_units=cost,
        eligible=True,
        source_status="hypothetical",
        hypothetical=True,
        human_confirmed=False,
        combination_policy=policy,
        exclusive_group=group,
    )


# --------------------------------------------------------------------------- #
# 1. MIP Hardening: eff_delta tightening, post-MIP LP re-solve, timeout greedy
# --------------------------------------------------------------------------- #
def test_mip_prunes_zero_gain_options_and_keeps_nominal_deltas_for_verifier():
    data, scenario, _ = load_fixture("tests/module_b/fixtures/toy_case.json")
    # Shelter B has capacity 50, reachable demand D2=100 (so B can use +50).
    # Give shelter B a huge base capacity (500 >= 100 reachable) so an expansion on B has eff_delta=0!
    oversized_b = data.model_copy(
        update={
            "shelters": [
                data.shelters[0],  # A: cap 100, reachable 200
                data.shelters[1].model_copy(update={"capacity_persons": 500.0}),
            ]
        }
    )
    options = [
        _opt("A_HUGE", "A", delta=5000.0, cost=5.0, policy="standalone"),  # eff_delta tightened to 100
        _opt("B_ZERO_GAIN", "B", delta=300.0, cost=1.0, policy="standalone"),  # eff_delta = 0 -> pruned
    ]
    res = optimize_budgeted(oversized_b, scenario, options, budget=10.0)
    assert res["solver_status"] == "OPTIMAL"
    assert res["optimality_proven"] is True
    assert res["selected_option_ids"] == [] or res["selected_option_ids"] == ["A_HUGE"]
    assert "B_ZERO_GAIN" not in res["selected_option_ids"]
    cert = verify_budgeted(oversized_b, scenario, options, res, 10.0)
    assert cert["verification_status"] == "PASS_DEMO", cert


def test_mip_post_lp_resolve_eliminates_binary_slack_verification_failure():
    """Even if HiGHS MIP returns 1e-4 binary slack on an unselected option that leaks
    phantom capacity in raw MIP flow x, post-MIP exact LP re-solve guarantees verify_budgeted passes."""
    data, scenario, _ = load_fixture("tests/module_b/fixtures/toy_case.json")
    # Single option with huge delta=100000: binary slack y=1e-4 would allow +10 phantom persons!
    options = [_opt("A_GIANT", "A", delta=100_000.0, cost=10.0, policy="standalone")]
    # Variable layout: 3 edges (D1->A, D2->A, D2->B) + 2 unserved (D1, D2) + 1 binary (A_GIANT)
    # Raw MIP x claims 110 persons into A with y=1e-4 (< 0.5, NOT chosen!) -> would fail SHELTER_CAPACITY!
    leaky_mip = OptimizeResult(
        status=0,
        success=True,
        x=np.asarray([100.0, 10.0, 50.0, 0.0, 40.0, 1e-4], dtype=float),
        fun=-160.0,
        message="optimal with tiny binary slack",
    )
    with patch("backend.engine.milp", return_value=leaky_mip):
        res = optimize_budgeted(data, scenario, options, budget=10.0)
    assert res["selected_option_ids"] == []
    assert res["objective_value"] == pytest.approx(150.0, abs=1e-6)
    cert = verify_budgeted(data, scenario, options, res, 10.0)
    assert cert["verification_status"] == "PASS_DEMO", cert


def test_mip_timeout_greedy_safeguard_beats_stale_incumbent():
    """When HiGHS times out on a multi-option instance with a poor incumbent, the greedy
    safeguard adopts a strictly better valid plan while keeping solver_status='FEASIBLE'."""
    data, scenario, _ = load_fixture("tests/module_b/fixtures/toy_case.json")
    constrained = data.model_copy(
        update={
            "shelters": [s.model_copy(update={"capacity_persons": 50.0}) for s in data.shelters],
        }
    )
    options = [
        _opt("A_T1", "A", delta=50.0, cost=4.0, policy="standalone"),
        _opt("B_T1", "B", delta=50.0, cost=4.0, policy="standalone"),
    ]
    # 3 edges + 2 unserved + 2 options = 7 vars; mock timeout incumbent selects NEITHER option (served=100).
    timeout_incumbent = OptimizeResult(
        status=1,
        success=False,
        x=np.asarray([50.0, 0.0, 50.0, 50.0, 50.0, 0.0, 0.0], dtype=float),
        message="time limit",
    )
    with patch("backend.engine.milp", return_value=timeout_incumbent):
        res = optimize_budgeted(constrained, scenario, options, budget=8.0)
    assert res["solver_status"] == "FEASIBLE"
    assert res["optimality_proven"] is False
    assert res["objective_value"] == pytest.approx(200.0, abs=1e-6)
    assert set(res["selected_option_ids"]) == {"A_T1", "B_T1"}
    cert = verify_budgeted(constrained, scenario, options, res, 8.0)
    assert cert["verification_status"] == "PASS_DEMO", cert


def test_real_shiqi_multitier_mip_beats_or_matches_greedy_and_verifies():
    data, base_scenario, _ = load_task_source(None, "shiqi", "shelterplan_module_a_v2.0-demo__shiqi")
    scenario = base_scenario.model_copy(
        update={
            "population_demand_ratio": 0.2,
            "max_walk_time_min": 15.0,
            "disabled_shelter_ids": ["zs_a0d74bfdf1"],
            "budget_units": 8.0,
        }
    )
    options = [
        _opt("OPT_5418_T1", "zs_5418f17c8e", delta=1600.0, cost=3.0, policy="standalone"),
        _opt("OPT_5418_T2", "zs_5418f17c8e", delta=3200.0, cost=5.0, policy="standalone"),
        _opt("OPT_04EC_T1", "zs_04ec8cb884", delta=1000.0, cost=3.0, policy="standalone"),
        _opt("OPT_04EC_T2", "zs_04ec8cb884", delta=2200.0, cost=5.0, policy="standalone"),
        _opt("OPT_9886_T1", "zs_9886d2ef6a", delta=1400.0, cost=4.0, policy="standalone"),
        _opt("OPT_9AE0_T1", "zs_9ae03a468b", delta=900.0, cost=2.0, policy="standalone"),
    ]
    mip_res = optimize_budgeted(data, scenario, options, budget=8.0)
    greedy_plan = _greedy_budget_curve(data, scenario, options, [8.0])["plans"]["8.0"]
    assert mip_res["objective_value"] + 1e-6 >= float(greedy_plan["served_demand_persons"])
    cert = verify_budgeted(data, scenario, options, mip_res, 8.0)
    assert cert["verification_status"] == "PASS_DEMO", cert


# --------------------------------------------------------------------------- #
# 2. Disaster-Aware Greenfield + Greenfield-Base Augmentation & Composability
# --------------------------------------------------------------------------- #
def test_disaster_aware_greenfield_metadata_and_verification():
    peace_doc = execute_task(
        TaskRequest(
            task_type="greenfield_plan",
            region_id="shiqi",
            data_version="shelterplan_module_a_v2.0-demo__shiqi",
            changes={"population_demand_ratio": 0.2, "max_walk_time_min": 15.0, "disabled_shelter_ids": []},
            parameters={"target_coverage_ratio": 0.90, "facility_mode": "hybrid"},
        )
    )
    dmg_doc = execute_task(
        TaskRequest(
            task_type="greenfield_plan",
            region_id="shiqi",
            data_version="shelterplan_module_a_v2.0-demo__shiqi",
            changes={
                "population_demand_ratio": 0.2,
                "max_walk_time_min": 15.0,
                "disabled_shelter_ids": ["zs_a0d74bfdf1"],
            },
            parameters={"target_coverage_ratio": 0.90, "facility_mode": "hybrid"},
        )
    )
    gf_peace = peace_doc["result_detail"]["greenfield"]
    gf_dmg = dmg_doc["result_detail"]["greenfield"]
    assert gf_peace["disabled_shelter_ids"] == []
    assert gf_peace["disabled_shelter_count"] == 0
    assert gf_peace["existing_active_count"] == 25

    assert gf_dmg["disabled_shelter_ids"] == ["zs_a0d74bfdf1"]
    assert gf_dmg["disabled_shelter_count"] == 1
    assert gf_dmg["existing_active_count"] == 24
    assert gf_dmg["baseline_served_demand"] < gf_peace["baseline_served_demand"]
    assert gf_dmg["achieved_target"] is True
    assert gf_dmg["final_coverage_ratio"] >= 0.90
    checks = {c["check_id"]: c for c in dmg_doc["certificate"]["checks"]}
    assert "GF_DISABLED_SHELTER_EXCLUSION" in checks
    assert checks["GF_DISABLED_SHELTER_EXCLUSION"]["passed"] is True


def test_greenfield_base_augmentation_and_downstream_assess_stress_recovery():
    store = JsonResultStore("outputs/module_b/runs")
    data, base_scenario, _ = load_task_source(None, "shiqi", "shelterplan_module_a_v2.0-demo__shiqi")

    gf_doc = execute_task(
        TaskRequest(
            task_type="greenfield_plan",
            region_id="shiqi",
            data_version="shelterplan_module_a_v2.0-demo__shiqi",
            changes={"population_demand_ratio": 0.2, "max_walk_time_min": 15.0},
            parameters={"target_coverage_ratio": 0.90, "facility_mode": "hybrid"},
        )
    )
    gf_id = gf_doc["result_id"]
    store.save(gf_id, gf_doc)
    proposed = gf_doc["result_detail"]["greenfield"]["proposed_sites"]
    assert len(proposed) > 0

    try:
        # 1. Direct augmentation contract + error checks.
        aug_data = augment_input_with_greenfield(data, proposed, max_walk_time_min=15.0)
        assert len(aug_data.shelters) == len(data.shelters) + len(proposed)
        assert len(aug_data.od_edges) > len(data.od_edges)
        assert aug_data.source_manifest_hash == data.source_manifest_hash
        assert f"+greenfield({len(proposed)})" in aug_data.source_label
        with pytest.raises(ScenarioError):
            augment_input_with_greenfield(aug_data, proposed[:1], max_walk_time_min=15.0)
        with pytest.raises(ScenarioError) as exc_missing:
            load_greenfield_sites_for_augmentation(f"missing-{uuid.uuid4()}", data, "demo")
        assert exc_missing.value.details.get("error_code") == "RESULT_NOT_FOUND"
        with pytest.raises(ScenarioError) as exc_verified:
            load_greenfield_sites_for_augmentation(gf_id, data, "verified")
        assert exc_verified.value.details.get("error_code") == "DATA_NOT_VERIFIED"

        # 2. Assess with base_greenfield_result_id vs plain assess (cache key isolation!).
        aug_assess = execute_task(
            TaskRequest(
                task_type="assess",
                region_id="shiqi",
                data_version="shelterplan_module_a_v2.0-demo__shiqi",
                changes={"population_demand_ratio": 0.2, "max_walk_time_min": 15.0},
                parameters={"base_greenfield_result_id": gf_id},
            )
        )
        plain_assess = execute_task(
            TaskRequest(
                task_type="assess",
                region_id="shiqi",
                data_version="shelterplan_module_a_v2.0-demo__shiqi",
                changes={"population_demand_ratio": 0.2, "max_walk_time_min": 15.0},
            )
        )
        assert aug_assess["verification_status"] == "PASS_DEMO"
        assert aug_assess["result_summary"]["served_demand"] > 100_000.0
        assert plain_assess["result_summary"]["served_demand"] < 20_000.0
        assert aug_assess["result_detail"]["greenfield_base"]["result_id"] == gf_id
        assert aug_assess["result_detail"]["greenfield_base"]["total_new_sites"] == len(proposed)
        assert any("HYPOTHETICAL_GREENFIELD_BASE" in w for w in aug_assess["warnings"])

        # 3. Stress test disabling a built hub AND disabling a virtual GF_* site on top of greenfield base.
        virtual_sid = proposed[0]["site_id"]
        stress_doc = execute_task(
            TaskRequest(
                task_type="stress_test",
                region_id="shiqi",
                data_version="shelterplan_module_a_v2.0-demo__shiqi",
                changes={
                    "population_demand_ratio": 0.2,
                    "max_walk_time_min": 15.0,
                    "disabled_shelter_ids": ["zs_a0d74bfdf1", virtual_sid],
                },
                parameters={
                    "disabled_shelter_ids": ["zs_a0d74bfdf1", virtual_sid],
                    "base_greenfield_result_id": gf_id,
                },
            )
        )
        assert stress_doc["verification_status"] == "PASS_DEMO"
        assert stress_doc["result_detail"]["greenfield_base"]["result_id"] == gf_id
        fixed_assign = stress_doc["result_detail"]["stress"]["fixed_plan_stress"]["assignment"]
        assert fixed_assign["shelter_loads"][virtual_sid] == pytest.approx(0.0, abs=1e-6)
        assert fixed_assign["served_demand"] < aug_assess["result_summary"]["served_demand"]
        assert fixed_assign["served_demand"] > 90_000.0

        # 4. Composite disaster_recovery on top of greenfield base (no double-augmentation!).
        rec_doc = execute_disaster_recovery(
            DisasterRecoveryRequest(
                region_id="shiqi",
                data_version="shelterplan_module_a_v2.0-demo__shiqi",
                scenario=PlanningScenario(
                    scenario_id="r10-rec-base",
                    region_id="shiqi",
                    data_version="shelterplan_module_a_v2.0-demo__shiqi",
                    analysis_mode="demo",
                    population_demand_ratio=0.2,
                    max_walk_time_min=15.0,
                ),
                damaged_shelter_ids=["zs_a0d74bfdf1"],
                budget_units=6.0,
                improvement_options=[
                    _opt("REC_5418", "zs_5418f17c8e", delta=1600.0, cost=3.0),
                    _opt("REC_04EC", "zs_04ec8cb884", delta=1000.0, cost=3.0),
                ],
                base_greenfield_result_id=gf_id,
            )
        )
        assert rec_doc["status"] == "COMPLETED"
        assert rec_doc["verification_status"] == "PASS_DEMO"
        assert rec_doc["result_detail"]["greenfield_base"]["result_id"] == gf_id
        assert rec_doc["result_detail"]["greenfield_base"]["total_new_sites"] == len(proposed)
        assert any("HYPOTHETICAL_GREENFIELD_BASE" in w for w in rec_doc["warnings"])
        rs = rec_doc["result_summary"]
        assert rs["baseline_served_demand"] > 100_000.0
        assert rs["damaged_served_demand"] < rs["baseline_served_demand"]
        assert rs["recovered_served_demand"] >= rs["damaged_served_demand"]
    finally:
        # Clean up persisted temporary run artifact so test runs stay tidy.
        path = store.root / f"{gf_id}.json"
        path.unlink(missing_ok=True)


# --------------------------------------------------------------------------- #
# 3. Round 11: Zero-Gain Budget Waste Guard in _solve_budget_mip
# --------------------------------------------------------------------------- #
def test_round11_zero_gain_budget_mip_spends_zero_cost():
    """When expansions add +0 served persons (even if they would shave walk time),
    optimize_budgeted must skip secondary walk-time spending and return cost=0.0;
    when expansions add positive served demand, full 4-stage lexicographic tie-breaking runs."""
    data, scenario, _ = load_fixture("tests/module_b/fixtures/toy_case.json")

    # (a) Zero-gain case: B already has plenty of capacity (500 >= 100), so baseline serves 200/200
    # (D1->A @ 5 min, D2->B @ 9 min -> avg 7.0 min). Expanding A by +100 could move D2 to A (7 min,
    # shaving 1.0 min avg walk time), but serves +0 additional people -> MUST spend 0.0 budget!
    fully_served_data = data.model_copy(
        update={
            "shelters": [
                data.shelters[0],  # A: cap 100
                data.shelters[1].model_copy(update={"capacity_persons": 500.0}),  # B: cap 500
            ]
        }
    )
    base_zero = solve_assignment(fully_served_data, scenario)
    assert base_zero.served_demand == pytest.approx(200.0, abs=1e-6)

    zero_gain_options = [
        _opt("A_SHAVE_WALK", "A", delta=100.0, cost=6.0, policy="standalone"),
    ]
    res_zero = optimize_budgeted(fully_served_data, scenario, zero_gain_options, budget=6.0)
    assert res_zero["solver_status"] == "OPTIMAL"
    assert res_zero["optimality_proven"] is True
    assert res_zero["selected_option_ids"] == []
    assert res_zero["total_cost_units"] == pytest.approx(0.0, abs=1e-9)
    assert res_zero["objective_value"] == pytest.approx(base_zero.served_demand, abs=1e-6)
    assert [row["stage"] for row in res_zero["mip_stages"]] == ["maximize_served_demand"]
    cert_zero = verify_budgeted(fully_served_data, scenario, zero_gain_options, res_zero, 6.0)
    assert cert_zero["verification_status"] == "PASS_DEMO", cert_zero

    # (b) Positive-gain case: standard toy_case (baseline serves 150/200) -> must spend budget and
    # run all 4 lexicographic tie-breaking stages (preferring cheaper option that hits 200).
    pos_options = [
        _opt("A_CHEAP", "A", delta=50.0, cost=4.0, policy="standalone"),
        _opt("A_PRICEY", "A", delta=50.0, cost=8.0, policy="standalone"),
    ]
    res_pos = optimize_budgeted(data, scenario, pos_options, budget=10.0)
    assert res_pos["solver_status"] == "OPTIMAL"
    assert res_pos["optimality_proven"] is True
    assert res_pos["objective_value"] == pytest.approx(200.0, abs=1e-6)
    assert res_pos["selected_option_ids"] == ["A_CHEAP"]
    assert res_pos["total_cost_units"] == pytest.approx(4.0, abs=1e-9)
    assert [row["stage"] for row in res_pos["mip_stages"]] == [
        "maximize_served_demand",
        "minimize_weighted_walk_time",
        "minimize_option_cost",
        "minimize_option_count",
    ]
    cert_pos = verify_budgeted(data, scenario, pos_options, res_pos, 10.0)
    assert cert_pos["verification_status"] == "PASS_DEMO", cert_pos
