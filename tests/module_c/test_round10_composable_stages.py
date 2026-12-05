"""Round 10 Module C tests: cross-stage composability, guards, memory persistence, and greenfield_base layers."""
from __future__ import annotations

import time
import pytest
from fastapi.testclient import TestClient

from agent.api import ConversationService, create_app
from agent.b_client import BClient
from agent.config import HarnessConfig
from agent.contracts import ScenarioParams
from agent.errors import GuardInvalidParam, GuardUnknownResult
from agent.harness import guards
from agent.harness.results import json_bytes
from agent.harness.session import Session
from agent.service import HarnessService
from backend.app import app as b_app
from tests.module_c.rule_llm import RuleLLM
from tests.module_c.scripted_llm import ScriptedLLM, ScriptedResponse, ok_usage, tool_call


def _run_turn(client: TestClient, sid: str, text: str, timeout_s: float = 35.0) -> dict:
    resp = client.post(f"/v1/sessions/{sid}/turns", json={"text": text})
    assert resp.status_code == 202, resp.text
    tid = resp.json()["turn_id"]
    deadline = time.time() + timeout_s
    body = client.get(f"/v1/turns/{tid}").json()
    while body["status"] == "RUNNING" and time.time() < deadline:
        time.sleep(0.05)
        body = client.get(f"/v1/turns/{tid}").json()
    return body


def test_guards_validate_base_greenfield_and_virtual_shelter_ids():
    cfg = HarnessConfig(
        default_region_id="shiqi",
        data_version="shelterplan_module_a_v2.0-demo__shiqi",
    )
    defaults = ScenarioParams(
        0.2, 15.0, None, (), "shelterplan_module_a_v2.0-demo__shiqi", "demo", "shiqi"
    )
    session = Session("r10-guard", defaults, valid_shelter_ids=frozenset({"zs_a0d74bfdf1", "zs_5418f17c8e"}))
    state = session.plan_turn({"disabled_shelter_ids": ["GF_PERM_01"]})

    # Without base_greenfield_result_id, GF_PERM_01 is rejected by region shelter allowlist.
    with pytest.raises(GuardInvalidParam):
        guards.preflight(
            task_type="stress_test",
            state=state,
            config=cfg,
            session=session,
            parameters={"disabled_shelter_ids": ["GF_PERM_01"]},
        )

    # Unknown base_greenfield_result_id raises GuardUnknownResult.
    with pytest.raises(GuardUnknownResult):
        guards.preflight(
            task_type="stress_test",
            state=state,
            config=cfg,
            session=session,
            parameters={"disabled_shelter_ids": ["GF_PERM_01"], "base_greenfield_result_id": "unknown-rid-1234"},
        )

    # Blank base_greenfield_result_id raises GuardInvalidParam.
    with pytest.raises(GuardInvalidParam):
        guards.preflight(
            task_type="assess",
            state=session.current,
            config=cfg,
            session=session,
            parameters={"base_greenfield_result_id": "   "},
        )

    # Once remembered in session, base_greenfield_result_id passes AND allows GF_PERM_* / GF_TEMP_*.
    session.remember_result(
        "gf-rid-12345678",
        scenario_id=session.current.scenario_id,
        data_version=cfg.data_version,
        summary={"result_id": "gf-rid-12345678", "task_type": "greenfield_plan"},
    )
    checked = guards.preflight(
        task_type="stress_test",
        state=state,
        config=cfg,
        session=session,
        parameters={"disabled_shelter_ids": ["GF_PERM_01"], "base_greenfield_result_id": "gf-rid-12345678"},
    )
    assert checked["parameters"]["base_greenfield_result_id"] == "gf-rid-12345678"


def test_round10_stress_to_greenfield_disaster_awareness_and_peacetime_toggle(tmp_path):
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
    try:
        sid = client.post("/v1/sessions", json={"region_id": "shiqi"}).json()["session_id"]

        # 1. Stress test disables zs_a0d74bfdf1.
        t_stress = _run_turn(client, sid, "假设停用 zs_a0d74bfdf1，做压力测试。")
        assert t_stress["status"] == "SUCCEEDED", t_stress

        # 2. Implicit NL follow-up greenfield right after stress_test inherits disabled_shelter_ids!
        t_gf_implicit = _run_turn(
            client,
            sid,
            "请对石岐街道执行新建避难所选址规划，目标覆盖率为90%，建制模式为智能混合，需求比例为0.2，步行时间为15分钟。",
        )
        assert t_gf_implicit["status"] == "SUCCEEDED", t_gf_implicit
        assert t_gf_implicit["task_type"] == "greenfield_plan"
        assert t_gf_implicit["greenfield"]["disabled_shelter_ids"] == ["zs_a0d74bfdf1"]
        assert t_gf_implicit["greenfield"]["disabled_shelter_count"] == 1
        assert t_gf_implicit["greenfield"]["existing_active_count"] == 24
        assert t_gf_implicit["greenfield"]["final_coverage_ratio"] >= 0.90

        # 3. Explicit peacetime toggle ("全部现状场所正常开放") clears disabled_shelter_ids cleanly.
        t_gf_peace = _run_turn(
            client,
            sid,
            "请对石岐街道执行新建避难所选址规划，目标覆盖率为90%，建制模式为智能混合，需求比例为0.2，步行时间为15分钟，在达标前提下尽量节省建设资源（全部现状场所正常开放）。",
        )
        assert t_gf_peace["status"] == "SUCCEEDED", t_gf_peace
        assert t_gf_peace["greenfield"]["disabled_shelter_ids"] == []
        assert t_gf_peace["greenfield"]["existing_active_count"] == 25

        # 4. Explicit disaster-aware prompt ("当前受灾停用场所：zs_a0d74bfdf1") disables zs_a0d74bfdf1 even after peacetime!
        t_gf_explicit_dmg = _run_turn(
            client,
            sid,
            "请对石岐街道执行新建避难所选址规划，目标覆盖率为90%，建制模式为智能混合，需求比例为0.2，步行时间为15分钟，在达标前提下尽量节省建设资源（当前受灾停用场所：zs_a0d74bfdf1）。",
        )
        assert t_gf_explicit_dmg["status"] == "SUCCEEDED", t_gf_explicit_dmg
        assert t_gf_explicit_dmg["greenfield"]["disabled_shelter_ids"] == ["zs_a0d74bfdf1"]
        assert t_gf_explicit_dmg["greenfield"]["existing_active_count"] == 24
    finally:
        conv.close()


def test_round10_greenfield_base_stress_recovery_assess_layers_and_rollback(tmp_path):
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
    try:
        sid = client.post("/v1/sessions", json={"region_id": "shiqi"}).json()["session_id"]

        # 1. Run greenfield_plan -> records last_greenfield_result_id.
        t_gf = _run_turn(
            client,
            sid,
            "请对石岐街道执行新建避难所选址规划，目标覆盖率为90%，建制模式为智能混合，需求比例为0.2，步行时间为15分钟（全部现状场所正常开放）。",
        )
        assert t_gf["status"] == "SUCCEEDED", t_gf
        gf_rid = t_gf["result_id"]
        gf_count = t_gf["greenfield"]["total_new_sites"]
        assert conv.handle(sid).runner._memory.last_greenfield_result_id == gf_rid

        # 2. Implicit NL stress_test right after greenfield_plan automatically uses greenfield base!
        t_stress_impl = _run_turn(client, sid, "假设停用 zs_a0d74bfdf1，步行时间为 15 分钟，需求比例为 0.2，做压力测试。")
        assert t_stress_impl["status"] == "SUCCEEDED", t_stress_impl
        assert t_stress_impl["task_type"] == "stress_test"
        assert t_stress_impl.get("greenfield_base") == {"result_id": gf_rid, "total_new_sites": gf_count}
        assert t_stress_impl["metrics"]["served_demand"] > 90_000.0
        stress_layers = client.get(
            f"/v1/results/{t_stress_impl['result_id']}/layers", params={"session_id": sid}
        )
        assert stress_layers.status_code == 200
        ps_stress = next(
            (row for row in stress_layers.json()["layers"] if row["layer_id"] == "proposed_shelters"),
            None,
        )
        assert ps_stress is not None
        assert ps_stress["variant"] == "greenfield_base"
        assert len(ps_stress["sites"]) == gf_count
        assert ps_stress["sites"] == ps_stress["rows"]

        # 3. Round 9 isolation preserved: plain assess without "基于选址新建" evaluates existing shelters only.
        t_assess_plain = _run_turn(
            client,
            sid,
            "评估石岐街道当前避难服务覆盖情况（全部现状场所正常开放），步行时间为 15 分钟，需求比例为 0.2。",
        )
        assert t_assess_plain["status"] == "SUCCEEDED", t_assess_plain
        assert t_assess_plain["task_type"] == "assess"
        assert t_assess_plain.get("greenfield_base") is None
        assert t_assess_plain["metrics"]["served_demand"] < 20_000.0

        # 4. Explicit assess with "基于选址新建" evaluates on top of greenfield base.
        t_assess_gf = _run_turn(
            client,
            sid,
            "基于选址新建评估石岐街道当前避难服务覆盖情况，步行时间为 15 分钟，需求比例为 0.2。",
        )
        assert t_assess_gf["status"] == "SUCCEEDED", t_assess_gf
        assert t_assess_gf["task_type"] == "assess"
        assert t_assess_gf.get("greenfield_base") == {"result_id": gf_rid, "total_new_sites": gf_count}
        assert t_assess_gf["metrics"]["served_demand"] > 100_000.0

        # 5. Explicit stress_test with "，基于选址新建方案 <gf_rid>" (must NOT be hijacked into greenfield_plan!).
        t_stress_exp = _run_turn(
            client,
            sid,
            f"假设停用 zs_a0d74bfdf1，步行时间为 15 分钟，需求比例为 0.2，做压力测试，基于选址新建方案 {gf_rid}。",
        )
        assert t_stress_exp["status"] == "SUCCEEDED", t_stress_exp
        assert t_stress_exp["task_type"] == "stress_test"
        assert t_stress_exp.get("greenfield_base") == {"result_id": gf_rid, "total_new_sites": gf_count}

        # 6. Negated "仅现状" stress_test does NOT bind greenfield base.
        t_stress_neg = _run_turn(
            client,
            sid,
            "仅现状停用 zs_a0d74bfdf1，步行时间为 15 分钟，需求比例为 0.2，做压力测试。",
        )
        assert t_stress_neg["status"] == "SUCCEEDED", t_stress_neg
        assert t_stress_neg.get("greenfield_base") is None
        assert t_stress_neg["metrics"]["served_demand"] < 20_000.0

        # 7. Composite disaster_recovery with "，基于选址新建方案 <gf_rid>" + dynamic 3-state layers + <=20KB summary.
        t_rec = _run_turn(
            client,
            sid,
            (
                "停用场所 zs_a0d74bfdf1 后先分析受损影响，再在预算 6 内做灾后恢复规划；候选方案："
                "方案 RECOVERY_zs_5418f17c8e_T1: 给 zs_5418f17c8e 扩容 1600 人，成本 3，不可叠加；"
                "方案 RECOVERY_zs_04ec8cb884_T1: 给 zs_04ec8cb884 扩容 1000 人，成本 3，不可叠加，"
                f"基于选址新建方案 {gf_rid}。"
            ),
        )
        assert t_rec["status"] == "SUCCEEDED", t_rec
        assert t_rec["task_type"] == "disaster_recovery"
        assert t_rec.get("greenfield_base") == {"result_id": gf_rid, "total_new_sites": gf_count}
        assert t_rec["metrics"]["baseline_served_demand"] > 100_000.0
        assert t_rec["metrics"]["damaged_served_demand"] < t_rec["metrics"]["baseline_served_demand"]
        rec_summary = service.result(t_rec["result_id"], session_id=sid)
        assert json_bytes(rec_summary) <= cfg.summary_max_bytes
        for var in ("baseline", "damaged", "recovered"):
            lyr_resp = client.get(
                f"/v1/results/{t_rec['result_id']}/layers",
                params={"session_id": sid, "variant": var},
            )
            assert lyr_resp.status_code == 200, lyr_resp.text
            ps_rec = next(
                (row for row in lyr_resp.json()["layers"] if row["layer_id"] == "proposed_shelters"),
                None,
            )
            assert ps_rec is not None and ps_rec["variant"] == "greenfield_base"
            assert len(ps_rec["sites"]) == gf_count

        # 8. Rollback dropping greenfield_plan recomputes last_greenfield_result_id -> None.
        rb = client.post(
            f"/v1/sessions/{sid}/rollback",
            json={"keep_turn_ids": [t_assess_plain["turn_id"]]},
        )
        assert rb.status_code == 200, rb.text
        assert conv.handle(sid).runner._memory.last_greenfield_result_id is None
    finally:
        conv.close()
