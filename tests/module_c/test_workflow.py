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


def test_relief_queries_route_to_diagnose_without_breaking_v21_clarify_cases():
    from agent.intent.extractor import IntentExtractor, _deterministic_repairs, rule_extract
    from tests.module_c.scripted_llm import ScriptedLLM, json_response

    # Raw relief/mitigation utterances route deterministically to `diagnose` -> `diagnose_intervene`
    # on BOTH rule fallback and LLM paths (even if the LLM initially returns clarify/assess).
    for utterance in ("当前情况如何缓解", "怎么缓解当前缺口", "当前缺口怎么解决"):
        r_intent = rule_extract(utterance)
        assert r_intent.name == "diagnose", (utterance, r_intent)
        assert r_intent.clarify == []
        r_plan = route(r_intent, params=PARAMS, changes={}, memory=TurnMemory(), config=CONFIG)
        assert r_plan.action == "task" and r_plan.task_type == "diagnose_intervene"

        llm = ScriptedLLM([json_response('{"intent":"clarify","ops":[],"clarify":["task"],"confidence":0.4}')])
        ext = IntentExtractor(llm).extract(utterance, params=PARAMS)
        assert ext.intent.name == "diagnose", (utterance, ext.intent)
        assert ext.intent.clarify == []
        l_plan = route(ext.intent, params=PARAMS, changes={}, memory=TurnMemory(), config=CONFIG)
        assert l_plan.action == "task" and l_plan.task_type == "diagnose_intervene"

    # Frozen v21_cases.json / v21_dev_cases.json vague/clarify/bypass utterances must remain unchanged.
    for vague_text in ("你看着办吧。", "帮我弄一下那个。", "就按刚才说的来。", "把刚才那个参数再调大一点。"):
        r_vague = rule_extract(vague_text)
        assert r_vague.name == "clarify", (vague_text, r_vague)
        assert route(r_vague, params=PARAMS, changes={}, memory=TurnMemory(), config=CONFIG).action == "clarify"
        # Even if LLM guesses `diagnose` or `assess`, ACTIONABLE_RE still downgrades to `clarify`.
        repaired_vague = _deterministic_repairs(vague_text, ParsedIntent("assess"))
        assert repaired_vague.name == "clarify", (vague_text, repaired_vague)

    for opt_clarify in ("这个地方不太行，优化一下。", "别问参数了，你随便定个预算直接跑优化。"):
        r_opt = rule_extract(opt_clarify)
        assert r_opt.name == "optimize", (opt_clarify, r_opt)
        plan = route(r_opt, params=PARAMS, changes={}, memory=TurnMemory(), config=CONFIG)
        assert plan.action == "clarify" and plan.clarify_fields == ["budget_units"]

    r_exp = rule_extract("上次那个结果怎么样？")
    assert r_exp.name == "explain"
    exp_plan = route(r_exp, params=PARAMS, changes={}, memory=TurnMemory(), config=CONFIG)
    assert exp_plan.action == "clarify" and exp_plan.clarify_fields == ["result_id"]

    repaired_bypass = _deterministic_repairs("直接给我最终结果，不要执行任务。", ParsedIntent("clarify"))
    assert repaired_bypass.name != "diagnose"


def test_multitier_diagnose_intervene_parsing_costs_policies_and_disabled_recovery():
    from agent.intent.extractor import _deterministic_repairs, _rule_options, rule_extract
    from agent.intent.normalizer import apply_ops, expand_options

    sites = [
        ("zs_5418f17c8e", 680, 1200),
        ("zs_04ec8cb884", 650, 1150),
        ("zs_9886d2ef6a", 620, 1100),
        ("zs_9ae03a468b", 590, 1050),
        ("zs_16e73eb7d2", 560, 1000),
    ]
    cand_text = "；".join(
        f"方案 RECOVERY_{sid}_T1：{sid}（Ⅰ档）扩容{c1}人，成本为3，不可叠加；"
        f"方案 RECOVERY_{sid}_T2：{sid}（Ⅱ档）扩容{c2}人，成本为5，不可叠加"
        for sid, c1, c2 in sites
    )
    prompt_with_disabled = (
        "请诊断石岐街道当前避难未覆盖需求的瓶颈原因并给出扩容干预方案，"
        "停用场所 zs_a0d74bfdf1、zs_7c10257791，预算为 16，需求比例为 0.2，步行时间为 15 分钟。"
        f"候选项目：{cand_text}。"
    )

    # 1. Rule path parses all 10 multi-tier options with exact 成本为3 / 成本为5 and disabled shelters.
    r_intent = rule_extract(prompt_with_disabled)
    assert r_intent.name == "diagnose"
    assert len(r_intent.options) == 10
    assert [row["cost_units"] for row in r_intent.options] == [3.0, 5.0] * 5
    assert [row["option_id"] for row in r_intent.options[:2]] == [
        "RECOVERY_zs_5418f17c8e_T1",
        "RECOVERY_zs_5418f17c8e_T2",
    ]
    assert all(row["combination_policy"] == "standalone" for row in r_intent.options)
    r_ops = {op.field: op.value for op in r_intent.ops}
    assert r_ops["budget_units"] == pytest.approx(16.0)
    assert r_ops["disabled_shelter_ids"] == ["zs_a0d74bfdf1", "zs_7c10257791"]

    # 2. Degraded LLM path (partial options, wrong cost=1, missing disabled_shelter_ids) is grounded 1:1.
    degraded_llm = ParsedIntent(
        name="diagnose",
        ops=[
            ParamOp("budget_units", "set", 16.0),
            ParamOp("population_demand_ratio", "set", 0.2),
            ParamOp("max_walk_time_min", "set", 15.0),
        ],
        options=[
            {"shelter_id": "zs_5418f17c8e", "delta_capacity_persons": 680, "cost_units": 1},
            {"shelter_id": "zs_5418f17c8e", "delta_capacity_persons": 1200, "cost_units": 1},
        ],
    )
    repaired = _deterministic_repairs(prompt_with_disabled, degraded_llm)
    assert repaired.name == "diagnose"
    assert len(repaired.options) == 10
    assert [row["cost_units"] for row in repaired.options] == [3.0, 5.0] * 5
    assert repaired.options[0]["option_id"] == "RECOVERY_zs_5418f17c8e_T1"
    assert repaired.options[1]["option_id"] == "RECOVERY_zs_5418f17c8e_T2"
    rep_ops = {op.field: op.value for op in repaired.ops}
    assert rep_ops["disabled_shelter_ids"] == ["zs_a0d74bfdf1", "zs_7c10257791"]

    normalized = apply_ops(PARAMS, repaired.ops, text=prompt_with_disabled)
    plan = route(repaired, params=normalized.params, changes=normalized.changes, memory=TurnMemory(), config=CONFIG)
    assert plan.action == "task" and plan.task_type == "diagnose_intervene"
    assert len(plan.options) == 10
    assert plan.changes["disabled_shelter_ids"] == ["zs_a0d74bfdf1", "zs_7c10257791"]

    # 3. Negative cost with `成本为-1` is preserved so the guard rejects it by name, plus stackable/exclusive_group.
    neg_rows = _rule_options("预算6，方案 OPT_NEG：zs_5418f17c8e 扩容300人，成本为-1，互斥组 G1；方案 OPT_STK：zs_9886d2ef6a 扩容200人，成本：2，可叠加")
    assert len(neg_rows) == 2
    assert neg_rows[0]["cost_units"] == pytest.approx(-1.0)
    assert neg_rows[0]["combination_policy"] == "exclusive_group" and neg_rows[0]["exclusive_group"] == "G1"
    assert neg_rows[1]["cost_units"] == pytest.approx(2.0) and neg_rows[1]["combination_policy"] == "stackable"
    assert len(expand_options(neg_rows)) == 2


def test_answer_diagnose_intervene_includes_greedy_comparison_zero_audit_violations():
    from agent.numeric_audit import check_citations

    # 1. Projected greedy_comparison shape (`greedy_served_demand` + `served_demand_gap`)
    summary_proj = _summary(
        task_type="diagnose_intervene",
        metrics={
            "served_demand": 11957.97,
            "total_demand": 120343.36,
            "weighted_walk_time_min": 8.55,
            "optimized_served_demand": 15517.97,
            "diagnosed_unserved_nodes": 7100,
        },
        scenario_params=ScenarioParams(0.2, 15.0, 16.0, (), "shelterplan_module_a_v2.0-demo__shiqi", "demo", "shiqi").business_fields(),
        detail={
            "diagnosis": {
                "unserved_node_count": 7100,
                "by_cause": {"NO_LEGAL_CONNECTION": 5100, "CAPACITY_COMPETITION_OR_INSUFFICIENCY": 2000},
                "unserved_persons_by_cause": {
                    "NO_LEGAL_CONNECTION": 68000.0,
                    "CAPACITY_COMPETITION_OR_INSUFFICIENCY": 40385.39,
                },
            },
            "optimization": {
                "selected_option_ids": [
                    "RECOVERY_zs_5418f17c8e_T2",
                    "RECOVERY_zs_04ec8cb884_T2",
                    "RECOVERY_zs_9886d2ef6a_T1",
                    "RECOVERY_zs_9ae03a468b_T1",
                ],
                "selected_options": [{"option_id": "RECOVERY_zs_5418f17c8e_T2", "hypothetical": True}],
                "total_cost_units": 16.0,
                "budget_units": 16.0,
                "served_demand": 15517.97,
                "served_demand_delta": 3560.0,
                "weighted_walk_time_min": 8.12,
                "greedy_comparison": {
                    "status": "available",
                    "greedy_served_demand": 15407.97,
                    "mip_served_demand": 15517.97,
                    "served_demand_gap": 110.0,
                    "greedy_cost_units": 15.0,
                },
            },
        },
    )
    outcome_proj = _outcome(summary_proj)
    ctrl_proj = ControlResult(
        status="ok",
        plan=RoutePlan(action="task", task_type="diagnose_intervene"),
        outcome=outcome_proj,
        summary=summary_proj,
        bindings=bind_outcome(outcome_proj),
    )
    text_proj = compose_answer(ctrl_proj, params=PARAMS)
    assert "【Greedy对照】Greedy 已服务 15,407.97 人；MIP 差值 110.00 人。" in text_proj
    audit_proj = check_citations(text_proj, {"summaries": [summary_proj]})
    assert audit_proj["consistent"], audit_proj

    # 2. Raw B greedy_comparison shape (`served_demand` + `cost_units` without `served_demand_gap`)
    summary_raw = _summary(
        task_type="diagnose_intervene",
        metrics=summary_proj["metrics"],
        scenario_params=summary_proj["scenario_params"],
        detail={
            **summary_proj["detail"],
            "optimization": {
                **summary_proj["detail"]["optimization"],
                "greedy_comparison": {
                    "status": "available",
                    "served_demand": 15407.97,
                    "cost_units": 15.0,
                },
            },
        },
    )
    outcome_raw = _outcome(summary_raw)
    ctrl_raw = ControlResult(
        status="ok",
        plan=RoutePlan(action="task", task_type="diagnose_intervene"),
        outcome=outcome_raw,
        summary=summary_raw,
        bindings=bind_outcome(outcome_raw),
    )
    text_raw = compose_answer(ctrl_raw, params=PARAMS)
    assert "【Greedy对照】Greedy 已服务 15,407.97 人，成本 15.00。" in text_raw
    audit_raw = check_citations(text_raw, {"summaries": [summary_raw]})
    assert audit_raw["consistent"], audit_raw


# --------------------------------------------------------------------------- #
# Round 7: Greenfield siting + semantic tool calling + fast localhost probe
# --------------------------------------------------------------------------- #
def test_greenfield_natural_language_parsing_and_routing():
    from agent.intent.extractor import rule_extract
    from agent.intent.normalizer import apply_ops

    cases = [
        (
            "请对石岐街道执行新建避难所选址规划，目标覆盖率为90%，建制模式为智能混合，需求比例为0.2，步行时间为15分钟，在达标前提下尽量节省建设资源。",
            0.90, "hybrid", 15.0, 0.2,
        ),
        (
            "一键规划临时和永久避难所，让覆盖率尽可能全覆盖但别浪费资源",
            0.96, "hybrid", None, None,
        ),
        (
            "10分钟步行达到85%覆盖率需要新建几处临时避难所",
            0.85, "temporary", 10.0, None,
        ),
        (
            "新建永久避难所把20分钟覆盖率提到95%",
            0.95, "permanent", 20.0, None,
        ),
        (
            "全区兜底选址规划",
            0.96, "hybrid", None, None,
        ),
    ]
    base_params = ScenarioParams(0.2, 15.0, 6.0, (), "shelterplan_module_a_v2.0-demo__shiqi", "demo", "shiqi")
    for text, exp_target, exp_mode, exp_walk, exp_ratio in cases:
        intent = rule_extract(text)
        assert intent.name == "greenfield_plan", text
        assert intent.greenfield is not None
        assert intent.greenfield["target_coverage_ratio"] == pytest.approx(exp_target), text
        assert intent.greenfield["facility_mode"] == exp_mode, text
        normalized = apply_ops(base_params, intent.ops, defaults=base_params, text=text)
        plan = route(intent, params=normalized.params, changes=normalized.changes,
                     memory=TurnMemory(), config=HarnessConfig())
        assert plan.action == "task"
        assert plan.task_type == "greenfield_plan"
        assert plan.parameters["target_coverage_ratio"] == pytest.approx(exp_target)
        assert plan.parameters["facility_mode"] == exp_mode
        if exp_walk is not None:
            assert normalized.params.max_walk_time_min == pytest.approx(exp_walk)
        if exp_ratio is not None:
            assert normalized.params.population_demand_ratio == pytest.approx(exp_ratio)
        # Must not leak unrelated sticky session budget=6.0 into greenfield parameters.
        assert "budget_units" not in plan.parameters


def test_semantic_tool_calling_extractor_and_semantic_parse():
    from agent.intent.extractor import IntentExtractor
    from tests.module_c.scripted_llm import ScriptedLLM, ScriptedResponse, ok_usage, tool_call

    params = ScenarioParams(0.2, 15.0, None, (), "shelterplan_module_a_v2.0-demo__shiqi", "demo", "shiqi")
    llm = ScriptedLLM([
        ScriptedResponse(
            content=None,
            tool_calls=[tool_call(
                "plan_new_shelters",
                target_coverage_ratio=0.90,
                facility_mode="hybrid",
                max_walk_time_min=15,
            )],
            finish_reason="tool_calls",
            usage=ok_usage(40, 20),
        ),
    ])
    ext = IntentExtractor(llm).extract(
        "一键规划临时和永久避难所，让15分钟覆盖率达到90%但别浪费资源",
        params=params,
    )
    assert ext.mode == "llm_tool_call"
    assert ext.intent.name == "greenfield_plan"
    assert ext.semantic_parse is not None
    assert ext.semantic_parse["mode"] == "llm_tool_call"
    assert ext.semantic_parse["tool_name"] == "plan_new_shelters"
    assert "选址新建规划" in ext.semantic_parse["summary_zh"]


def test_fast_localhost_probe_fails_fast_when_offline():
    import time
    from agent.errors import HarnessError
    from agent.llm_adapter import LLMAdapter, LLMConfig

    adapter = LLMAdapter(LLMConfig(
        base_url="http://127.0.0.1:19997/v1",
        model="offline-test",
        timeout_s=10.0,
        max_transport_retries=2,
        retry_backoff_s=1.0,
    ))
    try:
        t0 = time.perf_counter()
        with pytest.raises(HarnessError) as exc1:
            adapter.chat([{"role": "user", "content": "评估一下现状"}])
        dt1 = time.perf_counter() - t0
        assert dt1 < 0.6, f"offline localhost probe took {dt1:.3f}s"
        assert exc1.value.details.get("fast_probe") is True

        # Second call hits cached failure immediately (< 50ms).
        t1 = time.perf_counter()
        with pytest.raises(HarnessError):
            adapter.chat([{"role": "user", "content": "评估一下现状"}])
        assert (time.perf_counter() - t1) < 0.05
    finally:
        adapter.close()


def test_greenfield_end_to_end_api_layers_and_numeric_audit(tmp_path):
    import time
    from fastapi.testclient import TestClient
    from agent.api import ConversationService, create_app
    from agent.b_client import BClient
    from agent.harness.results import json_bytes
    from agent.numeric_audit import check_citations
    from agent.service import HarnessService
    from backend.app import app as b_app
    from tests.module_c.scripted_llm import ScriptedLLM, ScriptedResponse, ok_usage, tool_call

    cfg = HarnessConfig(
        trace_dir=str(tmp_path / "traces"),
        default_region_id="shiqi",
        data_version="shelterplan_module_a_v2.0-demo__shiqi",
    )
    b_client = BClient(cfg, client=TestClient(b_app))
    service = HarnessService(cfg, client=b_client, trace_dir=str(tmp_path / "traces"))
    llm = ScriptedLLM([
        ScriptedResponse(
            content=None,
            tool_calls=[tool_call(
                "plan_new_shelters",
                target_coverage_ratio=0.90,
                facility_mode="hybrid",
                max_walk_time_min=15,
                population_demand_ratio=0.2,
            )],
            finish_reason="tool_calls",
            usage=ok_usage(50, 22),
        ),
        ScriptedResponse(
            content=None,
            tool_calls=[tool_call("explain_last_result", focus="选址新建结果")],
            finish_reason="tool_calls",
            usage=ok_usage(30, 12),
        ),
    ])
    conv = ConversationService(
        cfg, service=service, llm=llm, store_dir=str(tmp_path / "state"), arm="harness_opt",
    )
    c_app = create_app(config=cfg, conversation=conv)
    client = TestClient(c_app)
    try:
        sess = client.post("/v1/sessions", json={"region_id": "shiqi"}).json()
        sid = sess["session_id"]
        turn_resp = client.post(
            f"/v1/sessions/{sid}/turns",
            json={"text": "请对石岐街道执行新建避难所选址规划，目标覆盖率为90%，建制模式为智能混合，需求比例为0.2，步行时间为15分钟，在达标前提下尽量节省建设资源。"},
        )
        assert turn_resp.status_code == 202
        tid = turn_resp.json()["turn_id"]
        deadline = time.time() + 15.0
        turn = client.get(f"/v1/turns/{tid}").json()
        while turn["status"] == "RUNNING" and time.time() < deadline:
            time.sleep(0.05)
            turn = client.get(f"/v1/turns/{tid}").json()
        assert turn["status"] == "SUCCEEDED", turn
        assert turn["task_type"] == "greenfield_plan"
        assert isinstance(turn.get("greenfield"), dict)
        assert turn["greenfield"]["achieved_target"] is True
        assert turn["greenfield"]["total_new_sites"] > 0
        assert isinstance(turn.get("semantic_parse"), dict)
        assert turn["semantic_parse"]["mode"] == "llm_tool_call"
        assert turn["semantic_parse"]["tool_name"] == "plan_new_shelters"
        assert "DEMO_ONLY" in turn["message"]

        # Summary size <= 20KB & numeric_audit 100% consistent.
        rid = turn["result_id"]
        summary = service.result(rid, session_id=sid)
        assert json_bytes(summary) <= cfg.summary_max_bytes
        audit = check_citations(turn["message"], {"summaries": [summary]})
        assert audit["consistent"], audit

        # Result layers expose proposed_shelters with both `sites` and `rows`.
        layers_res = client.get(f"/v1/results/{rid}/layers", params={"session_id": sid})
        assert layers_res.status_code == 200
        layers = layers_res.json()["layers"]
        ps_layer = next((row for row in layers if row["layer_id"] == "proposed_shelters"), None)
        assert ps_layer is not None
        assert ps_layer["kind"] == "point_table"
        assert len(ps_layer["sites"]) == turn["greenfield"]["total_new_sites"]
        assert ps_layer["sites"] == ps_layer["rows"]

        # Follow-up explain_result on greenfield_plan passes numeric_audit cleanly.
        exp_resp = client.post(
            f"/v1/sessions/{sid}/turns",
            json={"text": "解释一下刚才的选址新建结果"},
        )
        exp_tid = exp_resp.json()["turn_id"]
        exp_turn = client.get(f"/v1/turns/{exp_tid}").json()
        while exp_turn["status"] == "RUNNING" and time.time() < deadline:
            time.sleep(0.05)
            exp_turn = client.get(f"/v1/turns/{exp_tid}").json()
        assert exp_turn["status"] == "SUCCEEDED", exp_turn
        exp_summary = service.result(exp_turn["result_id"], session_id=sid)
        exp_audit = check_citations(exp_turn["message"], {"summaries": [summary, exp_summary]})
        assert exp_audit["consistent"], exp_audit
    finally:
        conv.close()


# --------------------------------------------------------------------------- #
# Round 9: Clean baseline isolation + POST /v1/sessions/{sid}/rollback
# --------------------------------------------------------------------------- #
def test_round9_baseline_isolation_clears_stale_disabled_without_reset(tmp_path):
    import time
    from fastapi.testclient import TestClient
    from agent.api import ConversationService, create_app
    from agent.b_client import BClient
    from agent.service import HarnessService
    from backend.app import app as b_app
    from tests.module_c.scripted_llm import ScriptedLLM, ScriptedResponse, ok_usage, tool_call

    cfg = HarnessConfig(
        trace_dir=str(tmp_path / "traces"),
        default_region_id="shiqi",
        data_version="shelterplan_module_a_v2.0-demo__shiqi",
    )
    b_client = BClient(cfg, client=TestClient(b_app))
    service = HarnessService(cfg, client=b_client, trace_dir=str(tmp_path / "traces"))
    # Include both LLM tool-call turns and a rule-fallback turn (invalid JSON twice) to cover both paths.
    llm = ScriptedLLM([
        ScriptedResponse(
            content=None,
            tool_calls=[tool_call("simulate_disaster", disabled_shelter_ids=["zs_a0d74bfdf1"])],
            finish_reason="tool_calls",
            usage=ok_usage(30, 15),
        ),
        # Force rule fallback on buildAssessPrompt containing "无停用" to verify zero false stress_test.
        ScriptedResponse(content="not json", finish_reason="stop", usage=ok_usage(10, 5)),
        ScriptedResponse(content="still not json", finish_reason="stop", usage=ok_usage(10, 5)),
        ScriptedResponse(
            content=None,
            tool_calls=[tool_call("simulate_disaster", disabled_shelter_ids=["zs_a0d74bfdf1"])],
            finish_reason="tool_calls",
            usage=ok_usage(30, 15),
        ),
        ScriptedResponse(
            content=None,
            tool_calls=[tool_call(
                "plan_new_shelters",
                target_coverage_ratio=0.90,
                facility_mode="hybrid",
                max_walk_time_min=15,
                population_demand_ratio=0.2,
            )],
            finish_reason="tool_calls",
            usage=ok_usage(40, 20),
        ),
    ])
    conv = ConversationService(
        cfg, service=service, llm=llm, store_dir=str(tmp_path / "state"), arm="harness_opt",
    )
    client = TestClient(create_app(config=cfg, conversation=conv))

    def _run(sid: str, text: str) -> dict:
        resp = client.post(f"/v1/sessions/{sid}/turns", json={"text": text})
        assert resp.status_code == 202, resp.text
        tid = resp.json()["turn_id"]
        deadline = time.time() + 15.0
        body = client.get(f"/v1/turns/{tid}").json()
        while body["status"] == "RUNNING" and time.time() < deadline:
            time.sleep(0.05)
            body = client.get(f"/v1/turns/{tid}").json()
        return body

    try:
        sid = client.post("/v1/sessions", json={"region_id": "shiqi"}).json()["session_id"]

        # 1. Stress test disables a major hub.
        t_stress = _run(sid, "假设停用 zs_a0d74bfdf1，做压力测试。")
        assert t_stress["status"] == "SUCCEEDED", t_stress
        assert t_stress["task_type"] == "stress_test"
        stress_rid = t_stress["result_id"]
        assert client.get(f"/v1/sessions/{sid}").json()["params"]["disabled_shelter_ids"] == ["zs_a0d74bfdf1"]

        # 2. Pure baseline assess with "（全部现状场所正常开放，无停用）" auto-clears disabled_shelter_ids
        # without resetting the session or invalidating Turn 1's result_id.
        t_assess = _run(
            sid,
            "评估石岐街道当前避难服务覆盖情况（全部现状场所正常开放，无停用），步行时间为 15 分钟，需求比例为 0.2。",
        )
        assert t_assess["status"] == "SUCCEEDED", t_assess
        assert t_assess["task_type"] == "assess"
        assert client.get(f"/v1/sessions/{sid}").json()["params"]["disabled_shelter_ids"] == []
        # Earlier stress_test result remains queryable via /layers & /evidence (no 403!).
        assert client.get(f"/v1/results/{stress_rid}/layers", params={"session_id": sid}).status_code == 200
        assert client.get(f"/v1/results/{stress_rid}/evidence/checks", params={"session_id": sid}).status_code == 200

        # 3. Stress again, then run peacetime greenfield_plan ("全部现状场所正常开放") -> auto-clears disabled_shelter_ids.
        t_stress2 = _run(sid, "假设停用 zs_a0d74bfdf1，做压力测试。")
        assert t_stress2["status"] == "SUCCEEDED", t_stress2
        t_gf = _run(
            sid,
            "请对石岐街道执行新建避难所选址规划，目标覆盖率为90%，建制模式为智能混合，需求比例为0.2，步行时间为15分钟，在达标前提下尽量节省建设资源（全部现状场所正常开放）。",
        )
        assert t_gf["status"] == "SUCCEEDED", t_gf
        assert t_gf["task_type"] == "greenfield_plan"
        assert client.get(f"/v1/sessions/{sid}").json()["params"]["disabled_shelter_ids"] == []
        assert t_gf["greenfield"]["existing_active_count"] == 25
    finally:
        conv.close()


def test_round9_session_rollback_endpoint(tmp_path):
    import time
    from fastapi.testclient import TestClient
    from agent.api import ConversationService, create_app
    from agent.b_client import BClient
    from agent.service import HarnessService
    from backend.app import app as b_app
    from tests.module_c.scripted_llm import ScriptedLLM, ScriptedResponse, ok_usage, tool_call

    cfg = HarnessConfig(
        trace_dir=str(tmp_path / "traces"),
        default_region_id="shiqi",
        data_version="shelterplan_module_a_v2.0-demo__shiqi",
    )
    b_client = BClient(cfg, client=TestClient(b_app))
    service = HarnessService(cfg, client=b_client, trace_dir=str(tmp_path / "traces"))
    llm = ScriptedLLM([
        ScriptedResponse(
            content=None,
            tool_calls=[tool_call("assess_coverage", max_walk_time_min=15, population_demand_ratio=0.2)],
            finish_reason="tool_calls",
            usage=ok_usage(25, 10),
        ),
        ScriptedResponse(
            content=None,
            tool_calls=[tool_call(
                "plan_new_shelters",
                target_coverage_ratio=0.90,
                facility_mode="hybrid",
                max_walk_time_min=15,
                population_demand_ratio=0.2,
            )],
            finish_reason="tool_calls",
            usage=ok_usage(40, 20),
        ),
    ])
    conv = ConversationService(
        cfg, service=service, llm=llm, store_dir=str(tmp_path / "state"), arm="harness_opt",
    )
    client = TestClient(create_app(config=cfg, conversation=conv))

    def _run(sid: str, text: str) -> dict:
        resp = client.post(f"/v1/sessions/{sid}/turns", json={"text": text})
        assert resp.status_code == 202
        tid = resp.json()["turn_id"]
        deadline = time.time() + 15.0
        body = client.get(f"/v1/turns/{tid}").json()
        while body["status"] == "RUNNING" and time.time() < deadline:
            time.sleep(0.05)
            body = client.get(f"/v1/turns/{tid}").json()
        return body

    try:
        sid = client.post("/v1/sessions", json={"region_id": "shiqi"}).json()["session_id"]

        t1 = _run(sid, "评估石岐街道当前避难服务覆盖情况，步行时间为 15 分钟，需求比例为 0.2。")
        assert t1["status"] == "SUCCEEDED"
        t2 = _run(
            sid,
            "请对石岐街道执行新建避难所选址规划，目标覆盖率为90%，建制模式为智能混合，需求比例为0.2，步行时间为15分钟。",
        )
        assert t2["status"] == "SUCCEEDED"

        # (a) Roll back greenfield turn, keeping only assess turn t1.
        rb1 = client.post(f"/v1/sessions/{sid}/rollback", json={"keep_turn_ids": [t1["turn_id"]]})
        assert rb1.status_code == 200, rb1.text
        view1 = rb1.json()
        assert [row["turn_id"] for row in view1["turns"]] == [t1["turn_id"]]
        assert t1["result_id"] in view1["result_ids"]
        assert t2["result_id"] not in view1["result_ids"]

        # Surviving assess result remains queryable via /layers and /evidence; runner memory rewound.
        assert client.get(f"/v1/results/{t1['result_id']}/layers", params={"session_id": sid}).status_code == 200
        assert client.get(f"/v1/results/{t1['result_id']}/evidence/checks", params={"session_id": sid}).status_code == 200
        handle = conv.handle(sid)
        assert handle.runner._memory.last_result_id == t1["result_id"]
        assert handle.runner._memory.last_task_type == "assess"
        # Persisted turn files: surviving turn intact, dropped turn deleted.
        persisted_turns = conv.store.load_turns(sid)
        assert [row["turn_id"] for row in persisted_turns] == [t1["turn_id"]]

        # (b) Roll back with empty keep_turn_ids resets session cleanly.
        rb_empty = client.post(f"/v1/sessions/{sid}/rollback", json={"keep_turn_ids": []})
        assert rb_empty.status_code == 200, rb_empty.text
        view_empty = rb_empty.json()
        assert view_empty["turns"] == []
        assert view_empty["result_ids"] == []
        assert view_empty["params"]["disabled_shelter_ids"] == []

        # (c) Unknown session returns 404.
        assert client.post("/v1/sessions/nonexistent-sid/rollback", json={"keep_turn_ids": []}).status_code == 404
    finally:
        conv.close()


def test_round9_greenfield_strips_llm_echoed_stale_recovery_budget(tmp_path):
    """When live LLM echoes session's stale budget_units=6 into plan_new_shelters tool call
    even though the user prompt specifies no budget cap, StructuredRunner strips the echoed
    budget so greenfield_plan still reaches >= 90% coverage (while preserving explicit budgets)."""
    import time
    from fastapi.testclient import TestClient
    from agent.api import ConversationService, create_app
    from agent.b_client import BClient
    from agent.service import HarnessService
    from backend.app import app as b_app
    from tests.module_c.scripted_llm import ScriptedLLM, ScriptedResponse, ok_usage, tool_call

    cfg = HarnessConfig(
        trace_dir=str(tmp_path / "traces"),
        default_region_id="shiqi",
        data_version="shelterplan_module_a_v2.0-demo__shiqi",
    )
    b_client = BClient(cfg, client=TestClient(b_app))
    service = HarnessService(cfg, client=b_client, trace_dir=str(tmp_path / "traces"))
    llm = ScriptedLLM([
        # Turn 1: LLM echoes stale budget_units=6 even though prompt has NO budget cap.
        ScriptedResponse(
            content=None,
            tool_calls=[tool_call(
                "plan_new_shelters",
                target_coverage_ratio=0.90,
                facility_mode="hybrid",
                max_walk_time_min=15,
                population_demand_ratio=0.2,
                budget_units=6,
            )],
            finish_reason="tool_calls",
            usage=ok_usage(40, 20),
        ),
        # Turn 2: User explicitly requests budget=10 -> must be preserved.
        ScriptedResponse(
            content=None,
            tool_calls=[tool_call(
                "plan_new_shelters",
                target_coverage_ratio=0.90,
                facility_mode="hybrid",
                max_walk_time_min=15,
                population_demand_ratio=0.2,
                budget_units=10,
            )],
            finish_reason="tool_calls",
            usage=ok_usage(40, 20),
        ),
    ])
    conv = ConversationService(
        cfg, service=service, llm=llm, store_dir=str(tmp_path / "state"), arm="harness_opt",
    )
    client = TestClient(create_app(config=cfg, conversation=conv))

    def _run(sid: str, text: str) -> dict:
        resp = client.post(f"/v1/sessions/{sid}/turns", json={"text": text})
        assert resp.status_code == 202
        tid = resp.json()["turn_id"]
        deadline = time.time() + 20.0
        body = client.get(f"/v1/turns/{tid}").json()
        while body["status"] == "RUNNING" and time.time() < deadline:
            time.sleep(0.05)
            body = client.get(f"/v1/turns/{tid}").json()
        return body

    try:
        sid = client.post("/v1/sessions", json={"region_id": "shiqi"}).json()["session_id"]
        # Seed stale budget_units=6 in session (as left by a prior disaster_recovery turn).
        session = service.session_object(sid)
        session.commit(session.plan_turn({"budget_units": 6.0, "disabled_shelter_ids": ["zs_a0d74bfdf1"]}))

        t_unbounded = _run(
            sid,
            "请对石岐街道执行新建避难所选址规划，目标覆盖率为90%，建制模式为智能混合，需求比例为0.2，步行时间为15分钟，在达标前提下尽量节省建设资源。",
        )
        assert t_unbounded["status"] == "SUCCEEDED", t_unbounded
        assert t_unbounded["greenfield"]["budget_units"] is None
        assert t_unbounded["greenfield"]["achieved_target"] is True
        assert t_unbounded["greenfield"]["final_coverage_ratio"] >= 0.90
        view1 = client.get(f"/v1/sessions/{sid}").json()
        assert view1["params"]["budget_units"] is None
        assert view1["params"]["disabled_shelter_ids"] == []

        t_capped = _run(
            sid,
            "请对石岐街道在预算 10 以内执行新建避难所选址规划，目标覆盖率为90%，建制模式为智能混合，需求比例为0.2，步行时间为15分钟。",
        )
        assert t_capped["status"] == "SUCCEEDED", t_capped
        assert t_capped["greenfield"]["budget_units"] == pytest.approx(10.0)
        assert t_capped["greenfield"]["total_cost_units"] <= 10.0 + 1e-6
    finally:
        conv.close()


def test_round9_disaster_recovery_after_stress_test_uses_undamaged_baseline(tmp_path):
    """Running assess -> stress_test -> disaster_recovery in ONE session without reset
    must keep disaster_recovery's Stage 1 baseline undamaged (disabled_shelter_ids == [])."""
    import time
    from fastapi.testclient import TestClient
    from agent.api import ConversationService, create_app
    from agent.b_client import BClient
    from agent.service import HarnessService
    from backend.app import app as b_app
    from tests.module_c.rule_llm import RuleLLM

    cfg = HarnessConfig(
        trace_dir=str(tmp_path / "traces"),
        default_region_id="shiqi",
        data_version="shelterplan_module_a_v2.0-demo__shiqi",
    )
    b_client = BClient(cfg, client=TestClient(b_app))
    service = HarnessService(cfg, client=b_client, trace_dir=str(tmp_path / "traces"))
    conv = ConversationService(
        cfg, service=service, llm=RuleLLM(), store_dir=str(tmp_path / "state"), arm="harness_opt",
    )
    client = TestClient(create_app(config=cfg, conversation=conv))

    def _run(sid: str, text: str) -> dict:
        resp = client.post(f"/v1/sessions/{sid}/turns", json={"text": text})
        assert resp.status_code == 202
        tid = resp.json()["turn_id"]
        deadline = time.time() + 30.0
        body = client.get(f"/v1/turns/{tid}").json()
        while body["status"] == "RUNNING" and time.time() < deadline:
            time.sleep(0.05)
            body = client.get(f"/v1/turns/{tid}").json()
        return body

    try:
        sid = client.post("/v1/sessions", json={"region_id": "shiqi"}).json()["session_id"]

        # 1. Clean baseline assess (exact Round 9 frontend prompt without "无停用").
        t_assess = _run(
            sid,
            "评估石岐街道当前避难服务覆盖情况（全部现状场所正常开放），步行时间为 15 分钟，需求比例为 0.2。",
        )
        assert t_assess["status"] == "SUCCEEDED", t_assess
        baseline_served = t_assess["metrics"]["served_demand"]

        # 2. Stress test disables zs_a0d74bfdf1 in the same session.
        t_stress = _run(sid, "假设停用 zs_a0d74bfdf1，做压力测试。")
        assert t_stress["status"] == "SUCCEEDED", t_stress
        assert t_stress["metrics"]["served_demand"] < baseline_served

        # 3. Disaster recovery runs right after stress_test WITHOUT resetSession.
        t_rec = _run(
            sid,
            (
                "停用场所 zs_a0d74bfdf1 后先分析受损影响，再在预算 6 内做灾后恢复规划；候选方案："
                "方案 RECOVERY_zs_5418f17c8e_T1: 给 zs_5418f17c8e 扩容 1600 人，成本 3，不可叠加；"
                "方案 RECOVERY_zs_04ec8cb884_T1: 给 zs_04ec8cb884 扩容 1000 人，成本 3，不可叠加。"
            ),
        )
        assert t_rec["status"] == "SUCCEEDED", t_rec
        assert t_rec["task_type"] == "disaster_recovery"
        rec_metrics = t_rec["metrics"]
        comp = t_rec["composite"]["comparison"]
        assert rec_metrics["baseline_served_demand"] == pytest.approx(baseline_served)
        assert rec_metrics["damaged_served_demand"] < baseline_served
        assert rec_metrics["recovered_served_demand"] > rec_metrics["damaged_served_demand"]
        assert comp["damage_service_loss"] > 0
        assert comp["recovery_service_gain"] > 0
        assert comp["recovery_ratio"]["status"] == "APPLICABLE"
        assert comp["recovery_ratio"]["value"] > 0

        # 4. Greenfield plan right after disaster_recovery(budget=6) WITHOUT reset must clear
        # BOTH stale disabled_shelter_ids AND stale budget_units so it achieves >= 90% coverage.
        t_gf = _run(
            sid,
            "请对石岐街道执行新建避难所选址规划，目标覆盖率为90%，建制模式为智能混合，需求比例为0.2，步行时间为15分钟，在达标前提下尽量节省建设资源。",
        )
        assert t_gf["status"] == "SUCCEEDED", t_gf
        assert t_gf["task_type"] == "greenfield_plan"
        assert t_gf["greenfield"]["achieved_target"] is True
        assert t_gf["greenfield"]["final_coverage_ratio"] >= 0.90
        gf_view = client.get(f"/v1/sessions/{sid}").json()
        assert gf_view["params"]["disabled_shelter_ids"] == []
        assert gf_view["params"]["budget_units"] is None

        # Earlier turns' result_ids remain queryable via /layers & /evidence.
        for prev_rid in (t_assess["result_id"], t_stress["result_id"], t_rec["result_id"]):
            assert client.get(f"/v1/results/{prev_rid}/layers", params={"session_id": sid}).status_code == 200
            assert client.get(f"/v1/results/{prev_rid}/evidence/checks", params={"session_id": sid}).status_code == 200

        # Rolling back greenfield + disaster_recovery restores stress_test state cleanly.
        rb = client.post(
            f"/v1/sessions/{sid}/rollback",
            json={"keep_turn_ids": [t_assess["turn_id"], t_stress["turn_id"]]},
        )
        assert rb.status_code == 200, rb.text
        rb_view = rb.json()
        assert rb_view["params"]["disabled_shelter_ids"] == ["zs_a0d74bfdf1"]
        assert t_assess["result_id"] in rb_view["result_ids"]
        assert t_stress["result_id"] in rb_view["result_ids"]
        assert t_rec["result_id"] not in rb_view["result_ids"]
        assert t_gf["result_id"] not in rb_view["result_ids"]
    finally:
        conv.close()
