"""Offline tests for routing, execution control and deterministic answers."""
from __future__ import annotations

import pytest

from agent.config import HarnessConfig
from agent.contracts import ScenarioParams, ScenarioState
from agent.errors import GuardInvalidParam, GuardNotVerifiedSource
from agent.intent.schema import ParamOp, ParsedIntent
from agent.workflow.answer import DEMO_LINE, compose_answer, compose_clarification, compose_error
from agent.workflow.controller import ControlResult, TaskController, bind_outcome, classify_error
from agent.workflow.router import RoutePlan, TurnMemory, route

PARAMS = ScenarioParams(0.2, 15.0, None, (), "zhongshan_pilot_v0.1", "demo")
CONFIG = HarnessConfig()


def _state(params: ScenarioParams, turn: int, result_id: str | None = None) -> ScenarioState:
    return ScenarioState(scenario_id=f"s{turn}", parent_scenario_id=None, params=params,
                         changes={}, turn=turn, result_id=result_id)


def _summary(**overrides) -> dict:
    summary = {
        "result_id": "r-1",
        "task_type": "assess",
        "scenario_id": "c-1",
        "data_status": "DEMO_ONLY",
        "solver_status": "OPTIMAL",
        "optimality_proven": True,
        "verification_status": "PASS_DEMO",
        "metrics": {"served_demand": 6456.103, "total_demand": 110205.74,
                    "weighted_walk_time_min": 9.0376, "optimized_served_demand": None,
                    "diagnosed_unserved_nodes": 7634},
        "scenario_params": PARAMS.business_fields(),
        "detail": {"diagnosis": {"unserved_node_count": 7634,
                                 "by_cause": {"NO_LEGAL_CONNECTION": 5599},
                                 "unserved_persons_by_cause": {"NO_LEGAL_CONNECTION": 67097.311}}},
        "warnings": [],
    }
    summary.update(overrides)
    return summary


def _outcome(summary: dict | None = None, *, ok: bool = True, error: dict | None = None,
             duration_ms: float = 12.0) -> dict:
    return {
        "ok": ok, "task_type": (summary or {}).get("task_type", "assess"),
        "result_id": (summary or {}).get("result_id"), "summary": summary, "error": error,
        "scenario": {"scenario_id": "c-1", "params": PARAMS.to_dict()},
        "data_status": (summary or {}).get("data_status", "DEMO_ONLY"),
        "solver_status": (summary or {}).get("solver_status", "OPTIMAL"),
        "optimality_proven": (summary or {}).get("optimality_proven", True),
        "verification_status": (summary or {}).get("verification_status", "PASS_DEMO"),
        "duration_ms": duration_ms, "attempts": 1,
        "tool_calls": [],
    }


# --------------------------------------------------------------------------- #
# Router
# --------------------------------------------------------------------------- #
def test_route_assess():
    plan = route(ParsedIntent("assess"), params=PARAMS, changes={}, memory=TurnMemory(),
                 config=CONFIG)
    assert plan.action == "task" and plan.task_type == "assess"


def test_route_optimize_without_budget_asks():
    plan = route(ParsedIntent("optimize"), params=PARAMS, changes={}, memory=TurnMemory(),
                 config=CONFIG)
    assert plan.action == "clarify"
    assert plan.clarify_fields == ["budget_units"]
    assert "预算" in (plan.question or "")


def test_route_optimize_without_options_asks():
    params = ScenarioParams(0.2, 15.0, 2.0, (), "zhongshan_pilot_v0.1", "demo")
    plan = route(ParsedIntent("optimize"), params=params, changes={}, memory=TurnMemory(),
                 config=CONFIG)
    assert plan.clarify_fields == ["improvement_options"]


def test_route_optimize_reuses_options_from_memory():
    params = ScenarioParams(0.2, 15.0, 2.0, (), "zhongshan_pilot_v0.1", "demo")
    memory = TurnMemory(last_task_type="optimize", last_options=[{"option_id": "CAP_1"}])
    plan = route(ParsedIntent("optimize"), params=params, changes={}, memory=memory, config=CONFIG)
    assert plan.action == "task"
    assert plan.options == [{"option_id": "CAP_1"}]
    assert "options_reused_from_memory" in plan.reason_codes


def test_route_stress_without_target_asks():
    plan = route(ParsedIntent("stress_test"), params=PARAMS, changes={}, memory=TurnMemory(),
                 config=CONFIG)
    assert plan.clarify_fields == ["disabled_shelter_ids"]


def test_route_compare_builds_rows_and_drops_axis_change():
    params = ScenarioParams(0.2, 15.0, None, (), "zhongshan_pilot_v0.1", "demo")
    intent = ParsedIntent("compare", compare={"field": "population_demand_ratio",
                                              "values": [0.2, 0.4]})
    plan = route(intent, params=params, changes={"population_demand_ratio": 0.4},
                 memory=TurnMemory(), config=CONFIG)
    assert plan.action == "task"
    assert plan.parameters["scenarios"] == [
        {"max_walk_time_min": 15.0, "budget_units": None,
         "disabled_shelter_ids": [], "population_demand_ratio": 0.2},
        {"max_walk_time_min": 15.0, "budget_units": None,
         "disabled_shelter_ids": [], "population_demand_ratio": 0.4},
    ]
    assert plan.changes == {}


def test_route_sensitivity_requires_spec():
    plan = route(ParsedIntent("sensitivity"), params=PARAMS, changes={}, memory=TurnMemory(),
                 config=CONFIG)
    assert plan.clarify_fields == ["sensitivity_spec"]


def test_route_explain_uses_last_result():
    memory = TurnMemory(last_result_id="r-9")
    plan = route(ParsedIntent("explain"), params=PARAMS, changes={}, memory=memory, config=CONFIG)
    assert plan.result_id == "r-9"
    assert plan.task_type == "explain_result"


def test_route_modify_reuses_last_task():
    memory = TurnMemory(last_task_type="assess")
    plan = route(ParsedIntent("modify_scenario"), params=PARAMS,
                 changes={"max_walk_time_min": 20}, memory=memory, config=CONFIG)
    assert plan.task_type == "assess"
    assert "reuse_last_task" in plan.reason_codes


def test_route_modify_without_history_defaults_to_assess():
    plan = route(ParsedIntent("modify_scenario"), params=PARAMS, changes={},
                 memory=TurnMemory(), config=CONFIG)
    assert plan.task_type == "assess"
    assert "default_assess_after_modify" in plan.reason_codes


def test_route_refuses_verified_mode_on_demo_data():
    params = ScenarioParams(0.2, 15.0, None, (), "zhongshan_pilot_v0.1", "verified")
    plan = route(ParsedIntent("assess"), params=params, changes={}, memory=TurnMemory(),
                 config=CONFIG)
    assert plan.action == "refuse"


# --------------------------------------------------------------------------- #
# Controller
# --------------------------------------------------------------------------- #
class FakeService:
    def __init__(self, outcomes):
        self.outcomes = list(outcomes)
        self.calls = []

    def submit(self, task_type, **kwargs):
        self.calls.append({"task_type": task_type, **kwargs})
        return self.outcomes.pop(0)


def test_controller_ok_binds_numbers():
    service = FakeService([_outcome(_summary())])
    result = TaskController(service, CONFIG, session_id="s").run(
        RoutePlan(action="task", task_type="assess"))
    assert result.ok
    assert result.bindings["coverage_ratio"] == pytest.approx(6456.103 / 110205.74)
    assert result.bindings["result_id"] == "r-1"
    assert service.calls[0]["session_id"] == "s"


def test_controller_retries_transient_error():
    service = FakeService([
        _outcome(None, ok=False, error={"code": "TRANSPORT_ERROR", "message": "boom"}),
        _outcome(_summary()),
    ])
    controller = TaskController(service, CONFIG, max_attempts=2, backoff_s=0)
    result = controller.run(RoutePlan(action="task", task_type="assess"))
    assert result.ok and result.attempts == 2


def test_controller_does_not_retry_guard_error():
    service = FakeService([
        _outcome(None, ok=False, error={"code": "GUARD_MISSING_PARAM", "message": "no budget"}),
    ])
    result = TaskController(service, CONFIG, max_attempts=2).run(
        RoutePlan(action="task", task_type="optimize"))
    assert not result.ok
    assert result.attempts == 1
    assert result.error_class == "guard"


def test_controller_passes_route_parameters():
    service = FakeService([_outcome(_summary())])
    TaskController(service, CONFIG).run(RoutePlan(
        action="task", task_type="compare", parameters={"scenarios": [{"a": 1}]},
        changes={"budget_units": 2}))
    assert service.calls[0]["parameters"] == {"scenarios": [{"a": 1}]}
    assert service.calls[0]["changes"] == {"budget_units": 2}


@pytest.mark.parametrize("code,expected", [
    ("GUARD_MISSING_PARAM", "guard"),
    ("TRANSPORT_ERROR", "upstream_transient"),
    ("B_SCENARIO_INVALID", "upstream_rejected"),
    ("RESULT_MISMATCH", "integrity"),
    ("INTERNAL_ERROR", "internal"),
    (None, "internal"),
])
def test_classify_error(code, expected):
    assert classify_error(code) == expected


# --------------------------------------------------------------------------- #
# Deterministic answers
# --------------------------------------------------------------------------- #
def _ok_control(summary: dict | None = None) -> ControlResult:
    outcome = _outcome(summary or _summary())
    return ControlResult(status="ok", plan=RoutePlan(action="task", task_type="assess"),
                         outcome=outcome, summary=outcome["summary"],
                         bindings=bind_outcome(outcome), b_api_ms=12.0)


def test_answer_binds_numbers_and_demo_line():
    text = compose_answer(_ok_control(), params=PARAMS)
    assert "6,456.10" in text
    assert "110,205.74" in text
    assert "5.9%" in text
    assert DEMO_LINE in text
    assert "可执行建议" not in text and "已核验" not in text


def test_answer_marks_feasible_as_not_proven():
    summary = _summary(solver_status="FEASIBLE", optimality_proven=False)
    text = compose_answer(_ok_control(summary), params=PARAMS)
    assert "FEASIBLE" in text
    assert "未证明最优" in text
    assert "且最优性已证明" not in text


def test_answer_optimize_separates_before_and_after():
    summary = _summary(task_type="optimize")
    summary["detail"] = {"optimization": {
        "selected_option_ids": ["CAP_1"], "total_cost_units": 1, "budget_units": 2,
        "served_demand": 7000.0, "total_demand": 110205.74, "weighted_walk_time_min": 9.1}}
    text = compose_answer(_ok_control(summary), params=PARAMS)
    assert "优化前基线已服务 6,456.10 人" in text
    assert "优化后 7,000.00 人" in text


def test_clarification_names_the_missing_field():
    plan = RoutePlan(action="clarify", clarify_fields=["budget_units"],
                     question="请给出预算上限（预算单位，≥0），例如“预算 2”。")
    text = compose_clarification(plan, PARAMS)
    assert "预算" in text
    assert "未执行任何规划任务" in text


def test_error_answer_is_classified():
    control = ControlResult(status="error", plan=RoutePlan(action="task"),
                            error={"code": "GUARD_MISSING_PARAM", "message": "budget required",
                                   "user_action": "Ask the user"},
                            error_class="guard", attempts=1)
    text = compose_error(control)
    assert "未执行" in text and "GUARD_MISSING_PARAM" in text
    assert "没有产生可引用的规划结果" in text


def test_explain_result_preserves_memory_target():
    memory = TurnMemory()
    memory.remember_success(RoutePlan(action="task", task_type="disaster_recovery"), "r-rec-1")
    memory.remember_success(RoutePlan(action="task", task_type="explain_result", result_id="r-rec-1"), "r-exp-1")
    assert memory.last_task_type == "disaster_recovery"
    assert memory.last_result_id == "r-rec-1"
    plan = route(ParsedIntent("explain"), params=PARAMS, changes={}, memory=memory, config=CONFIG)
    assert plan.task_type == "explain_result"
    assert plan.result_id == "r-rec-1"


def test_answer_explain_result_includes_disaster_recovery_and_stress_details():
    from agent.numeric_audit import check_citations

    summary = _summary(task_type="explain_result")
    summary["scenario_params"] = PARAMS.to_dict()
    summary["detail"] = {
        "explanation": {
            "target_summary": {
                "result_id": "r-rec-1",
                "task_type": "disaster_recovery",
                "detail": {
                    "composite": {
                        "status": "SUCCEEDED",
                        "comparison": {
                            "baseline": {"served_demand": 4714.8},
                            "damaged": {"served_demand": 3550.88},
                            "recovered": {
                                "optimized_served_demand": 4450.88,
                                "total_cost_units": 6.0,
                                "budget_units": 6.0,
                            },
                            "damage_service_loss": 1163.92,
                            "recovery_service_gain": 900.0,
                            "recovery_ratio": {"status": "APPLICABLE", "value": 0.7732},
                            "selected_option_ids": ["RECOVERY_zs_9886d2ef6a"],
                            "budget_units": 6.0,
                            "greedy_comparison": {
                                "status": "available",
                                "served_demand": 4190.88,
                            },
                        },
                    },
                },
            }
        }
    }
    outcome = _outcome(summary)
    control = ControlResult(
        status="ok",
        plan=RoutePlan(action="task", task_type="explain_result", result_id="r-rec-1"),
        outcome=outcome,
        summary=summary,
        bindings=bind_outcome(outcome),
    )
    text = compose_answer(control, params=PARAMS)
    assert "【灾后恢复解释】" in text
    assert "4,714.80" in text and "3,550.88" in text and "4,450.88" in text
    assert "77.3%" in text
    assert "【恢复方案明细】" in text and "RECOVERY_zs_9886d2ef6a" in text
    assert "Greedy对照=available" in text
    audit = check_citations(text, {"summaries": [summary]})
    assert audit["consistent"], audit

    stress_summary = _summary(task_type="explain_result")
    stress_summary["scenario_params"] = PARAMS.to_dict()
    stress_summary["detail"] = {
        "explanation": {
            "target_summary": {
                "result_id": "r-stress-1",
                "task_type": "stress_test",
                "detail": {
                    "stress": {
                        "disabled_shelter_ids": ["zs_a0d74bfdf1"],
                        "fixed_plan": {"served_demand": 3550.88},
                        "adaptive_replan": {"served_demand": 3710.2},
                    },
                },
            }
        }
    }
    stress_outcome = _outcome(stress_summary)
    stress_control = ControlResult(
        status="ok",
        plan=RoutePlan(action="task", task_type="explain_result", result_id="r-stress-1"),
        outcome=stress_outcome,
        summary=stress_summary,
        bindings=bind_outcome(stress_outcome),
    )
    stress_text = compose_answer(stress_control, params=PARAMS)
    assert "【压力测试解释】" in stress_text
    assert "zs_a0d74bfdf1" in stress_text and "3,710.20" in stress_text
    stress_audit = check_citations(stress_text, {"summaries": [stress_summary]})
    assert stress_audit["consistent"], stress_audit


def test_composite_multishelter_multitier_parsing_and_normalization():
    from agent.intent.extractor import _deterministic_repairs, rule_extract
    from agent.intent.normalizer import apply_ops, expand_options

    # 1. Explicit multi-tier IDs + 3 disabled shelters + mixed policies (standalone / stackable / exclusive_group)
    prompt = (
        "请分析石岐街道灾后恢复规划。停用场所 zs_a0d74bfdf1、zs_7c10257791, zs_f1e6d13f73。"
        "恢复预算为16个单位，需求比例为0.2，步行时间为15分钟。"
        "候选项目："
        "方案 RECOVERY_zs_5418f17c8e_T1：zs_5418f17c8e（Ⅰ档）扩容680人，成本为3，不可叠加；"
        "方案 RECOVERY_zs_5418f17c8e_T2：zs_5418f17c8e（Ⅱ档）扩容1200人，成本为5，不可叠加；"
        "方案 RECOVERY_zs_04ec8cb884_T1：zs_04ec8cb884（Ⅰ档）扩容650人，成本为3，互斥组 G1；"
        "方案 RECOVERY_zs_04ec8cb884_T2：zs_04ec8cb884（Ⅱ档）扩容1150人，成本为5，互斥组 G1；"
        "项目 OPT_STACK_1：zs_9886d2ef6a 扩容500人，成本为2，可叠加；"
        "项目 OPT_STACK_2：zs_9886d2ef6a 扩容500人，成本为2，可叠加。"
    )
    intent = rule_extract(prompt)
    assert intent.name == "disaster_recovery"
    ops_by_field = {op.field: op.value for op in intent.ops}
    assert ops_by_field["disabled_shelter_ids"] == ["zs_a0d74bfdf1", "zs_7c10257791", "zs_f1e6d13f73"]
    assert ops_by_field["budget_units"] == pytest.approx(16.0)
    assert ops_by_field["population_demand_ratio"] == pytest.approx(0.2)
    assert ops_by_field["max_walk_time_min"] == pytest.approx(15.0)
    assert len(intent.options) == 6
    assert [row["option_id"] for row in intent.options] == [
        "RECOVERY_zs_5418f17c8e_T1",
        "RECOVERY_zs_5418f17c8e_T2",
        "RECOVERY_zs_04ec8cb884_T1",
        "RECOVERY_zs_04ec8cb884_T2",
        "OPT_STACK_1",
        "OPT_STACK_2",
    ]
    assert intent.options[0]["combination_policy"] == "standalone"
    assert intent.options[2]["combination_policy"] == "exclusive_group"
    assert intent.options[2]["exclusive_group"] == "G1"
    assert intent.options[4]["combination_policy"] == "stackable"

    expanded = expand_options(intent.options)
    assert len(expanded) == 6
    assert expanded[2]["combination_policy"] == "exclusive_group"
    assert expanded[2]["exclusive_group"] == "G1"
    assert expanded[4]["combination_policy"] == "stackable"

    # Grounding through apply_ops and _deterministic_repairs must keep all 3 shelters and 6 options.
    repaired = _deterministic_repairs(prompt, ParsedIntent("optimize"))
    assert repaired.name == "disaster_recovery"
    assert len(repaired.options) == 6
    normalized = apply_ops(PARAMS, repaired.ops, text=prompt)
    assert list(normalized.params.disabled_shelter_ids) == ["zs_a0d74bfdf1", "zs_7c10257791", "zs_f1e6d13f73"]
    assert normalized.params.budget_units == pytest.approx(16.0)

    # 2. Implicit multi-tier without explicit option_id auto-disambiguates _T1/_T2, while single site keeps RECOVERY_{sid}.
    implicit_prompt = (
        "请分析石岐街道灾后恢复规划。停用场所 zs_a0d74bfdf1 和 zs_7c10257791。"
        "恢复预算为12个单位，需求比例为0.2，步行时间为15分钟。"
        "候选项目：zs_5418f17c8e 扩容680人，成本为3；zs_5418f17c8e 扩容1200人，成本为5；"
        "zs_9886d2ef6a 扩容620人，成本为3。"
    )
    implicit_intent = rule_extract(implicit_prompt)
    assert [row["option_id"] for row in implicit_intent.options] == [
        "RECOVERY_zs_5418f17c8e_T1",
        "RECOVERY_zs_5418f17c8e_T2",
        "RECOVERY_zs_9886d2ef6a",
    ]
    assert all(row["combination_policy"] == "standalone" for row in implicit_intent.options)


def test_answer_disaster_recovery_and_explain_multitier_zero_numeric_audit_violations():
    from agent.harness.executor import _attach_composite_selected_options, _compact_comparison_options
    from agent.numeric_audit import check_citations

    disabled = ("zs_a0d74bfdf1", "zs_7c10257791", "zs_f1e6d13f73")
    rec_params = ScenarioParams(0.2, 15.0, 16.0, disabled, "shelterplan_module_a_v2.0-demo__shiqi", "demo", "shiqi")
    selected_ids = [
        "RECOVERY_zs_5418f17c8e_T2",
        "RECOVERY_zs_04ec8cb884_T2",
        "RECOVERY_zs_c9d5429d03_T1",
        "RECOVERY_zs_9886d2ef6a_T1",
    ]
    greedy_selected = [
        {
            "option_id": "RECOVERY_zs_5418f17c8e_T2",
            "shelter_id": "zs_5418f17c8e",
            "delta_capacity_persons": 1200.0,
            "cost_units": 5.0,
            "combination_policy": "standalone",
            "exclusive_group": None,
        },
        {
            "option_id": "RECOVERY_zs_04ec8cb884_T2",
            "shelter_id": "zs_04ec8cb884",
            "delta_capacity_persons": 1150.0,
            "cost_units": 5.0,
            "combination_policy": "standalone",
            "exclusive_group": None,
        },
        {
            "option_id": "RECOVERY_zs_c9d5429d03_T2",
            "shelter_id": "zs_c9d5429d03",
            "delta_capacity_persons": 1100.0,
            "cost_units": 5.0,
            "combination_policy": "standalone",
            "exclusive_group": None,
        },
    ]
    summary = _summary(
        task_type="disaster_recovery",
        scenario_id="c-rec-16-recovered",
        metrics={
            "served_demand": 3138.85,
            "total_demand": 120343.36,
            "weighted_walk_time_min": 5.87,
            "optimized_served_demand": 6698.85,
            "diagnosed_unserved_nodes": 7280,
            "baseline_served_demand": 11957.97,
            "damaged_served_demand": 3138.85,
            "recovered_served_demand": 6698.85,
        },
        scenario_params=rec_params.business_fields(),
        detail={
            "composite": {
                "status": "COMPLETED",
                "execution_trace_id": "trace-987654-3210",
                "stages": [
                    {"stage_id": "baseline", "scenario_id": "s-4800-base", "result_id": "res-9123-base",
                     "solver_status": "OPTIMAL", "verification_status": "PASS_DEMO"},
                    {"stage_id": "damage", "scenario_id": "s-4800-dmg", "result_id": "res-9456-dmg",
                     "solver_status": "OPTIMAL", "verification_status": "PASS_DEMO"},
                    {"stage_id": "diagnose", "skill_ids": ["S05"], "metrics": {"diagnosed_unserved_nodes": 7280}},
                    {"stage_id": "recovery", "scenario_id": "s-4800-rec", "result_id": "res-9789-rec",
                     "solver_status": "OPTIMAL", "verification_status": "PASS_DEMO"},
                ],
                "comparison": {
                    "baseline": {"served_demand": 11957.97},
                    "damaged": {"served_demand": 3138.85},
                    "recovered": {
                        "optimized_served_demand": 6698.85,
                        "total_cost_units": 16.0,
                        "budget_units": 16.0,
                        "optimized_weighted_walk_time_min": 5.87,
                    },
                    "damage_service_loss": 8819.12,
                    "recovery_service_gain": 3560.0,
                    "recovery_ratio": {"status": "APPLICABLE", "value": 3560.0 / 8819.12},
                    "budget_units": 16.0,
                    "selected_option_ids": selected_ids,
                    "greedy_comparison": {
                        "status": "available",
                        "served_demand": 6588.85,
                        "weighted_walk_time_min": 6.10,
                        "selected_option_ids": [row["option_id"] for row in greedy_selected],
                        "selected_options": greedy_selected,
                        "cost_units": 15.0,
                        "budget_units": 16.0,
                    },
                },
                "constraint_checks": [{"check_id": f"C{i}", "passed": True} for i in range(22)],
            }
        },
    )

    # Executor helper enriches MIP selected_options from full composite contract cleanly.
    full_result = {
        "result_detail": {
            "composite": {
                "contract": {
                    "improvement_options": [
                        {"option_id": oid, "shelter_id": oid.split("_")[1] + "_" + oid.split("_")[2],
                         "delta_capacity_persons": 1200.0 if oid.endswith("_T2") else 620.0,
                         "cost_units": 5.0 if oid.endswith("_T2") else 3.0,
                         "combination_policy": "standalone", "exclusive_group": None,
                         "action": "hypothetical_capacity_increase", "source_status": "hypothetical_assumption"}
                        for oid in selected_ids
                    ]
                }
            }
        }
    }
    _attach_composite_selected_options(full_result, summary, max_bytes=20 * 1024)
    mip_meta = summary["detail"]["composite"]["comparison"]["selected_options"]
    assert [row["option_id"] for row in mip_meta] == selected_ids
    assert "action" not in mip_meta[0]

    # Disaster recovery answer must contain all 3 disabled shelters, multi-tier IDs, and ZERO audit violations.
    rec_outcome = _outcome(summary)
    rec_control = ControlResult(
        status="ok",
        plan=RoutePlan(action="task", task_type="disaster_recovery"),
        outcome=rec_outcome,
        summary=summary,
        bindings=bind_outcome(rec_outcome),
    )
    rec_text = compose_answer(rec_control, params=rec_params)
    assert "【受灾停用】停用场所共 3 处" in rec_text
    assert all(sid in rec_text for sid in disabled)
    assert all(oid in rec_text for oid in selected_ids)
    assert "【Greedy对照】" in rec_text and "6,588.85" in rec_text
    rec_audit = check_citations(rec_text, {"summaries": [summary]})
    assert rec_audit["consistent"], rec_audit

    # Explain result with compacted target_summary must also pass numeric_audit with ZERO violations.
    compacted_cmp = _compact_comparison_options(summary["detail"]["composite"]["comparison"])
    assert len(compacted_cmp["selected_options"]) == 4
    assert len(compacted_cmp["greedy_comparison"]["selected_options"]) == 3
    exp_summary = _summary(
        task_type="explain_result",
        scenario_params=rec_params.business_fields(),
        detail={
            "explanation": {
                "target_summary": {
                    "result_id": "r-rec-multi",
                    "task_type": "disaster_recovery",
                    "scenario_params": rec_params.business_fields(),
                    "detail": {
                        "composite": {
                            "status": "COMPLETED",
                            "disabled_shelter_ids": list(disabled),
                            "comparison": compacted_cmp,
                            "stage_count": 6,
                        }
                    },
                }
            }
        },
    )
    exp_outcome = _outcome(exp_summary)
    exp_control = ControlResult(
        status="ok",
        plan=RoutePlan(action="task", task_type="explain_result", result_id="r-rec-multi"),
        outcome=exp_outcome,
        summary=exp_summary,
        bindings=bind_outcome(exp_outcome),
    )
    exp_text = compose_answer(exp_control, params=rec_params)
    assert "【受灾停用明细】停用场所共 3 处" in exp_text
    assert "RECOVERY_zs_5418f17c8e_T2" in exp_text
    assert "RECOVERY_zs_9886d2ef6a_T1" in exp_text
    assert "Greedy 选中项目" in exp_text
    exp_audit = check_citations(exp_text, {"summaries": [exp_summary]})
    assert exp_audit["consistent"], exp_audit
