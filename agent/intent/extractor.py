"""Intent extraction: one small LLM call, deterministic repair, rule fallback.

The expensive part of an agent turn is *semantic judgement*. It is needed
exactly once per user utterance: "what does the user want, and which numbers
did they name?". Everything after that is deterministic.

Failure ladder (cheapest first):

1. decode the model's JSON as-is;
2. repair it deterministically (fences, quotes, trailing commas, prose);
3. re-ask once with the validation error (a real semantic re-judgement);
4. fall back to the rule extractor so the conversation still makes progress.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import re
import time
from typing import Any

from agent.contracts import ScenarioParams
from agent.errors import HarnessError
from agent.intent import quantities
from agent.intent.schema import (
    INTENT_SCHEMA_HINT,
    IntentParseError,
    ParsedIntent,
    ParamOp,
    _parse_greenfield,
    parse_intent_payload,
    repair_json,
)

# OpenAI-compatible function-calling schemas for native semantic tool decomposition.
INTENT_TOOLS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "plan_new_shelters",
            "description": "新建避难所选址规划（临时/永久/混合建制），按目标覆盖率与步行阈值计算最少选址、建制配比和资源节流方案。",
            "parameters": {
                "type": "object",
                "properties": {
                    "target_coverage_ratio": {
                        "type": "number",
                        "description": "目标覆盖率（0.50到1.0，例如0.90表示90%，全覆盖/兜底用0.96）",
                    },
                    "facility_mode": {
                        "type": "string",
                        "enum": ["hybrid", "temporary", "permanent"],
                        "description": "建制模式：hybrid=智能混合（永久+临时），temporary=仅临时避难所，permanent=仅永久避难所",
                    },
                    "max_walk_time_min": {"type": "number", "description": "步行时间阈值（分钟）"},
                    "population_demand_ratio": {"type": "number", "description": "需求人口比例（0到1，如0.2）"},
                    "budget_units": {"type": "number", "description": "可选建设预算上限"},
                    "max_new_sites": {"type": "integer", "description": "可选最大新建点位数"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "assess_coverage",
            "description": "评估当前既有避难所的基线覆盖率、服务人数、步行时间与缺口现状。",
            "parameters": {
                "type": "object",
                "properties": {
                    "population_demand_ratio": {"type": "number", "description": "需求人口比例（0到1）"},
                    "max_walk_time_min": {"type": "number", "description": "步行时间阈值（分钟）"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "simulate_disaster",
            "description": "模拟停用或关停指定避难场所（压力测试），评估服务损失与影响。",
            "parameters": {
                "type": "object",
                "properties": {
                    "disabled_shelter_ids": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "要停用的场所ID列表（zs_开头）",
                    },
                    "population_demand_ratio": {"type": "number"},
                    "max_walk_time_min": {"type": "number"},
                    "budget_units": {"type": "number"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "plan_disaster_recovery",
            "description": "执行灾后恢复复合规划：基线→受损→瓶颈诊断→预算内多档扩容恢复优化→对照→核验。",
            "parameters": {
                "type": "object",
                "properties": {
                    "disabled_shelter_ids": {"type": "array", "items": {"type": "string"}},
                    "budget_units": {"type": "number"},
                    "population_demand_ratio": {"type": "number"},
                    "max_walk_time_min": {"type": "number"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "diagnose_and_intervene",
            "description": "诊断未服务需求的瓶颈原因（距离盲区或容量不足），并视情况结合预算与扩容候选给出缓解方案。",
            "parameters": {
                "type": "object",
                "properties": {
                    "budget_units": {"type": "number"},
                    "disabled_shelter_ids": {"type": "array", "items": {"type": "string"}},
                    "population_demand_ratio": {"type": "number"},
                    "max_walk_time_min": {"type": "number"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "optimize_expansion",
            "description": "在预算约束下从候选扩容措施中选择最优组合以最大化服务人数。",
            "parameters": {
                "type": "object",
                "properties": {
                    "budget_units": {"type": "number"},
                    "population_demand_ratio": {"type": "number"},
                    "max_walk_time_min": {"type": "number"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "compare_scenarios",
            "description": "对比同一参数在不同取值下的避难所覆盖结果差异。",
            "parameters": {
                "type": "object",
                "properties": {
                    "field": {
                        "type": "string",
                        "enum": ["population_demand_ratio", "max_walk_time_min", "budget_units"],
                    },
                    "values": {"type": "array", "items": {"type": "number"}},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "sensitivity_sweep",
            "description": "对预算、需求比例或步行阈值执行多档位敏感性分析。",
            "parameters": {
                "type": "object",
                "properties": {
                    "parameter": {
                        "type": "string",
                        "enum": ["budget_units", "population_demand_ratio", "max_walk_time_min"],
                    },
                    "values": {"type": "array", "items": {"type": "number"}},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "explain_last_result",
            "description": "解释上一条规划结果的数值来源、约束与求解结论。",
            "parameters": {
                "type": "object",
                "properties": {
                    "focus": {"type": "string", "description": "需要解释的关注点"},
                },
            },
        },
    },
]

TOOL_TO_INTENT: dict[str, str] = {
    "plan_new_shelters": "greenfield_plan",
    "assess_coverage": "assess",
    "simulate_disaster": "stress_test",
    "plan_disaster_recovery": "disaster_recovery",
    "diagnose_and_intervene": "diagnose",
    "optimize_expansion": "optimize",
    "compare_scenarios": "compare",
    "sensitivity_sweep": "sensitivity",
    "explain_last_result": "explain",
}

INTENT_TO_TOOL: dict[str, str] = {
    "greenfield_plan": "plan_new_shelters",
    "assess": "assess_coverage",
    "stress_test": "simulate_disaster",
    "disaster_recovery": "plan_disaster_recovery",
    "diagnose": "diagnose_and_intervene",
    "optimize": "optimize_expansion",
    "compare": "compare_scenarios",
    "sensitivity": "sensitivity_sweep",
    "explain": "explain_last_result",
    "modify_scenario": "assess_coverage",
    "clarify": "clarify",
}

TOOL_SYSTEM_PROMPT = (
    "你是 ShelterPlan 应急避难所规划系统的语义意图路由与工具调度器。\n"
    "请根据用户问题，优先直接调用最匹配的一个工具并准确抽取结构化参数：\n"
    "- 涉及新建避难所、选址新建、临时/永久避难所配比、全区兜底选址、按目标覆盖率新建点位 → 调用 plan_new_shelters。\n"
    "- 涉及现状评估、覆盖情况查询 → 调用 assess_coverage。\n"
    "- 涉及停用/关停指定场所并评估损失（压力测试） → 调用 simulate_disaster。\n"
    "- 涉及停用场所并做灾后恢复复合规划 → 调用 plan_disaster_recovery。\n"
    "- 涉及诊断瓶颈、缺口原因或缓解建议 → 调用 diagnose_and_intervene。\n"
    "- 涉及预算内给既有场所扩容优化 → 调用 optimize_expansion。\n"
    "- 涉及两种取值对比 → 调用 compare_scenarios；多档位扫描 → 调用 sensitivity_sweep。\n"
    "- 涉及解释刚才的结果或数字来源 → 调用 explain_last_result。\n"
    "如果只是相对修改上一轮参数（如“预算减半”“步行改成20分钟其它不变”），或信息不足需要澄清，"
    "可直接输出严格 JSON（不调用工具）：\n" + INTENT_SCHEMA_HINT
)

SYSTEM_PROMPT = (
    "你是 ShelterPlan 规划助手的意图解析器。只输出一个 JSON 对象，不要解释，不要 Markdown。\n"
    "JSON 结构：\n" + INTENT_SCHEMA_HINT + "\n"
    "示例（照此风格，字段可省略）：\n"
    '用户：评估一下现状 -> {"intent":"assess","ops":[],"options":[],"compare":null,'
    '"sensitivity":null,"confidence":0.9,"clarify":[]}\n'
    '用户：预算6，给 zs_abc 扩容300人成本1，做优化 -> {"intent":"optimize","ops":'
    '[{"field":"budget_units","op":"set","value":6}],"options":'
    '[{"shelter_id":"zs_abc","delta_capacity_persons":300,"cost_units":1}],'
    '"compare":null,"sensitivity":null,"confidence":0.9,"clarify":[]}\n'
    '用户：预算减半 -> {"intent":"modify_scenario","ops":'
    '[{"field":"budget_units","op":"scale","value":0.5}],"confidence":0.9}\n'
    '用户：步行阈值改成20分钟，其它不变 -> {"intent":"modify_scenario","ops":'
    '[{"field":"max_walk_time_min","op":"set","value":20}],"confidence":0.9}\n'
    '用户：比较需求比例0.2和0.4 -> {"intent":"compare","ops":[],"compare":'
    '{"field":"population_demand_ratio","values":[0.2,0.4]},"confidence":0.9}\n'
    '用户：想优化但没说预算 -> {"intent":"optimize","ops":[],"clarify":["budget_units"]}\n'
    "规则：\n"
    "1. 扩容候选只放 options，格式 {shelter_id, delta_capacity_persons, cost_units}"
    "（如明确提及方案编号、可叠加或互斥组，可附带 option_id、"
    "combination_policy=standalone|stackable|exclusive_group 及 exclusive_group）；"
    "不要写成 disabled_shelter_ids。\n"
    "2. 只有“关停/停用/关闭/禁用”才用 disabled_shelter_ids。\n"
    "3. 用户本轮没提到的参数不要写进 ops；“其它不变”等于什么都不写。\n"
    "4. 改成/设为 -> set；再加/减少 -> delta；减半/翻倍/乘以 -> scale；恢复/还原 -> restore。\n"
    "5. 缺少预算、候选、停用场所等关键参数时，把字段名放进 clarify，不要编造数值。\n"
    "6. 场所 ID 原样保留。"
)

MAX_ATTEMPTS = 2

COMPOSITE_RECOVERY_RE = re.compile(r"(?:恢复规划|灾后恢复|恢复方案|恢复优化|修复并重新开放|灾后.*恢复)", re.I)
COMPOSITE_DAMAGE_RE = re.compile(r"(?:关停|停用|关闭|禁用|受损|损坏|damaged|disabled)", re.I)
COMPOSITE_ANALYSIS_RE = re.compile(r"(?:先|然后|再|并|比较|对比|分析|评估|诊断|影响|before|after)", re.I)
COMPOSITE_NEGATED_DAMAGE_RE = re.compile(r"(?:不要|不需要|无需|不得|不能|避免)\s*(?:关停|停用|关闭|禁用)")
COMPOSITE_ID_RE = re.compile(r"(?<![0-9a-zA-Z_])zs_[0-9a-z]{6,}(?![0-9a-zA-Z_])", re.I)
COMPOSITE_BUDGET_RE = re.compile(r"(?:预算|经费|budget)\s*(?:上限|不超过|为|是|[:：=])?\s*(-?\d+(?:\.\d+)?)", re.I)
COMPOSITE_RATIO_RE = re.compile(r"(?:需求比例|需求率|population_demand_ratio)\s*(?:为|是|[:：=])?\s*(\d+(?:\.\d+)?)\s*(%)?", re.I)
COMPOSITE_WALK_RE = re.compile(r"(?:步行时间|步行阈值|步行)\s*(?:上限|阈值|为|是|[:：=])?\s*(\d+(?:\.\d+)?)\s*(?:分钟|min)", re.I)
COMPOSITE_OPTION_RE = re.compile(
    r"(?<![0-9a-zA-Z_])(?P<sid>zs_[0-9a-z]{6,})(?![0-9a-zA-Z_])"
    r"(?:(?!关停|停用|关闭|禁用|受损|损毁|损坏|damaged|disabled)[^。；，,\n]){0,20}?"
    r"(?:扩容|增加容量|增容)\s*(?P<capacity>\d+(?:\.\d+)?)\s*(?:人|persons?)?",
    re.I,
)
COMPOSITE_COST_RE = re.compile(r"(?:成本|造价|费用|cost)\s*(?:为|是|[:：=])?\s*(-?\d+(?:\.\d+)?)", re.I)
COMPOSITE_NEGATED_DAMAGE_SPAN_RE = re.compile(
    r"(?:不要|不需要|无需|不得|不能|避免)\s*(?:再)?\s*(?:关停|停用|关闭|禁用)"
    r"(?:\s*(?:场所|任何场所|zs_[0-9a-z]{6,}(?:[\s、,，和与及]+zs_[0-9a-z]{6,})*))?",
    re.I,
)
COMPOSITE_DAMAGE_AFTER_RE = re.compile(
    r"(?:关停|停用|关闭|禁用|受损|损毁|损坏|damaged|disabled)"
    r"\s*(?:场所|避难场所|避难所|点位|目标|shelters?)?\s*[:：]?\s*"
    r"(?P<ids>(?<![0-9a-zA-Z_])zs_[0-9a-z]{6,}(?![0-9a-zA-Z_])"
    r"(?:[\s、,，和与及]+(?<![0-9a-zA-Z_])zs_[0-9a-z]{6,}(?![0-9a-zA-Z_]))*)",
    re.I,
)
COMPOSITE_DAMAGE_BEFORE_RE = re.compile(
    r"(?P<ids>(?<![0-9a-zA-Z_])zs_[0-9a-z]{6,}(?![0-9a-zA-Z_])"
    r"(?:[\s、,，和与及]+(?<![0-9a-zA-Z_])zs_[0-9a-z]{6,}(?![0-9a-zA-Z_]))*)"
    r"\s*(?:同时|全部|均|都|发生|出现)?\s*(?:关停|停用|关闭|禁用|受损|损毁|损坏|damaged|disabled)",
    re.I,
)


@dataclass
class ExtractionResult:
    intent: ParsedIntent
    mode: str  # llm_tool_call | llm | llm_repaired | llm_retry | rules | rules_fallback
    llm_calls: int = 0
    llm_latency_ms: float = 0.0
    prompt_tokens: int = 0
    completion_tokens: int = 0
    error: str | None = None
    raw_text: str | None = None
    call_stats: list[dict[str, Any]] = field(default_factory=list)
    semantic_parse: dict[str, Any] | None = None

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "intent": self.intent.to_dict(),
            "mode": self.mode,
            "llm_calls": self.llm_calls,
            "llm_latency_ms": round(self.llm_latency_ms, 1),
            "error": self.error,
        }
        if self.semantic_parse is not None:
            out["semantic_parse"] = self.semantic_parse
        return out


class IntentExtractor:
    """Wraps any object exposing `chat(messages, ...)` (adapter or scripted LLM)."""

    def __init__(self, llm: Any, *, max_tokens: int = 900,
                 reasoning_effort: str | None = None,
                 use_tool_calling: bool = True) -> None:
        self.llm = llm
        self.max_tokens = max_tokens
        # Extraction is classification + slot filling, not open-ended reasoning.
        # Disabling hidden thinking on this single call is a 5-10x latency win
        # when the model supports it; None keeps the server default.
        self.reasoning_effort = reasoning_effort
        self.use_tool_calling = use_tool_calling

    def extract(self, text: str, *, params: ScenarioParams,
                last_task: str | None = None,
                last_actions: list[str] | None = None) -> ExtractionResult:
        messages = self._messages(text, params, last_task, last_actions, use_tools=self.use_tool_calling)
        total_latency = 0.0
        prompt_tokens = completion_tokens = 0
        last_error: str | None = None
        calls = 0
        call_stats: list[dict[str, Any]] = []

        for attempt in range(1, MAX_ATTEMPTS + 1):
            started = time.perf_counter()
            use_tools_now = self.use_tool_calling and attempt == 1
            try:
                if use_tools_now:
                    result = self.llm.chat(
                        messages,
                        tools=INTENT_TOOLS,
                        max_tokens=self.max_tokens,
                        reasoning_effort=self.reasoning_effort,
                    )
                else:
                    result = self.llm.chat(
                        messages,
                        max_tokens=self.max_tokens,
                        response_format={"type": "json_object"},
                        reasoning_effort=self.reasoning_effort,
                    )
            except HarnessError as exc:
                elapsed = (time.perf_counter() - started) * 1000
                total_latency += elapsed
                last_error = f"{exc.code}: {exc.message[:160]}"
                calls += 1
                call_stats.append({"latency_ms": round(elapsed, 1),
                                   "prompt_tokens": 0, "completion_tokens": 0})
                break
            calls += 1
            elapsed = (time.perf_counter() - started) * 1000
            total_latency += elapsed
            call_prompt = int(result.usage.get("prompt_tokens") or 0)
            call_completion = int(result.usage.get("completion_tokens") or 0)
            prompt_tokens += call_prompt
            completion_tokens += call_completion
            call_stats.append({"latency_ms": round(elapsed, 1),
                               "prompt_tokens": call_prompt,
                               "completion_tokens": call_completion})

            # Path 1: Native OpenAI function/tool call decomposition.
            tool_calls = getattr(result, "tool_calls", None) or []
            if tool_calls:
                first_call = tool_calls[0]
                tool_name = str(first_call.get("name") or "")
                raw_args = first_call.get("arguments")
                tool_args = dict(raw_args) if isinstance(raw_args, dict) else {}
                parsed = _tool_call_to_intent(tool_name, tool_args, text, params=params)
                if parsed is not None:
                    parsed = _deterministic_repairs(text, parsed)
                    sem = _build_semantic_parse("llm_tool_call", parsed, tool_name=tool_name, arguments=tool_args)
                    return ExtractionResult(
                        intent=parsed,
                        mode="llm_tool_call",
                        llm_calls=calls,
                        llm_latency_ms=total_latency,
                        prompt_tokens=prompt_tokens,
                        completion_tokens=completion_tokens,
                        raw_text=f"{tool_name}({_compact(tool_args)})"[:600],
                        call_stats=call_stats,
                        semantic_parse=sem,
                    )

            # Path 2: JSON-mode response (backward compatible with JSON LLMs and scripted tests).
            content = result.content or ""
            payload, repaired = _decode(content)
            if payload is not None:
                try:
                    parsed = parse_intent_payload(payload)
                    parsed = _deterministic_repairs(text, parsed)
                except IntentParseError as exc:
                    last_error = f"{exc.code}: {exc.message}"
                else:
                    if attempt > 1:
                        mode = "llm_retry"
                    elif repaired:
                        mode = "llm_repaired"
                    else:
                        mode = "llm"
                    sem = _build_semantic_parse("llm_json", parsed)
                    return ExtractionResult(
                        intent=parsed, mode=mode, llm_calls=calls,
                        llm_latency_ms=total_latency, prompt_tokens=prompt_tokens,
                        completion_tokens=completion_tokens,
                        raw_text=content[:600], call_stats=call_stats,
                        semantic_parse=sem,
                    )
            else:
                last_error = "INTENT_PARSE_ERROR: response contained no tool call or JSON object"

            if attempt < MAX_ATTEMPTS:
                messages = self._messages(text, params, last_task, last_actions, use_tools=False) + [
                    {"role": "assistant", "content": content[:800]},
                    {"role": "user", "content": (
                        "上面的输出不是合法 JSON 或不符合结构：" + (last_error or "") +
                        "。请只输出一个 JSON 对象，字段与枚举严格遵守前面的定义。")},
                ]

        fallback = rule_extract(text)
        fallback.warnings.append(f"llm extraction failed: {last_error}")
        sem = _build_semantic_parse("semantic_rules", fallback)
        return ExtractionResult(
            intent=fallback, mode="rules_fallback", llm_calls=calls,
            llm_latency_ms=total_latency, prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens, error=last_error,
            raw_text=None, call_stats=call_stats,
            semantic_parse=sem,
        )

    # ------------------------------------------------------------------ #
    def _messages(self, text: str, params: ScenarioParams,
                  last_task: str | None, last_actions: list[str] | None,
                  *, use_tools: bool = False) -> list[dict[str, Any]]:
        snapshot = {key: value for key, value in params.business_fields().items()}
        context = (
            "当前参数：" + _compact(snapshot) + "\n"
            f"上一轮任务：{last_task or '无'}\n"
            f"最近动作：{', '.join((last_actions or [])[-3:]) or '无'}\n"
            f"用户：{text}"
        )
        prompt = TOOL_SYSTEM_PROMPT if use_tools else SYSTEM_PROMPT
        return [{"role": "system", "content": prompt},
                {"role": "user", "content": context}]


def _deterministic_repairs(text: str, intent: ParsedIntent) -> ParsedIntent:
    """Fix field-level mistakes that are 100% decidable from the text itself.

    These are not new model calls: they are the "cheap repair" layer, and they
    are also the safety layer. Three cases where trusting the model would
    silently change the plan:

    * a literal negative budget ("budget -5") can only mean `set -5`;
    * an explicitly stated ratio ("ratio 150%") is a target value, never a
      multiplier - it must reach the guard even when out of range;
    * a shelter id the user never typed must never reach Module B, whether as
      a shutdown target or as an improvement option.
    """
    mentioned_ids = set(ID_RE.findall(text))

    if _is_composite_recovery(text):
        # Composite numbers and candidate costs must be grounded in the user's
        # text. A model cannot fill omitted costs or fabricate shelter IDs.
        intent.name = "disaster_recovery"
        intent.ops = _composite_explicit_ops(text)
        intent.options = _composite_options(text)
        intent.compare = None
        intent.sensitivity = None
        intent.warnings.append("composite recovery slots grounded in user text")
        return intent

    if intent.name == "greenfield_plan" or _is_greenfield_request(text):
        intent.name = "greenfield_plan"
        rule_gf = _rule_greenfield(text)
        merged_gf = dict(intent.greenfield or {})
        # Text-grounded target/mode/limits override guesses while preserving model slots when text omits them.
        for key, value in rule_gf.items():
            if key in {"target_coverage_ratio", "facility_mode", "max_new_sites", "budget_units"}:
                if key == "target_coverage_ratio" and not _has_explicit_greenfield_target(text) and key in merged_gf:
                    continue
                if key == "facility_mode" and not _has_explicit_greenfield_mode(text) and key in merged_gf:
                    continue
                merged_gf[key] = value
        merged_gf.setdefault("target_coverage_ratio", 0.90)
        merged_gf.setdefault("facility_mode", "hybrid")
        intent.greenfield = _parse_greenfield(merged_gf) or {"target_coverage_ratio": 0.90, "facility_mode": "hybrid"}
        intent.compare = None
        intent.sensitivity = None
        intent.options = []
        intent.clarify = []
        # Ground scenario scalar ops (walk time, demand ratio) cleanly without misreading coverage %.
        gf_ops = _greenfield_scenario_ops(text, intent.ops)
        intent.ops = gf_ops
        return intent

    if (_has_explicit_damage(text) and re.search(r"比较|对比|影响", text)
            and intent.name in {"compare", "stress_test"}):
        intent.name = "stress_test"
        intent.compare = None
        disabled_ids = _composite_disabled_ids(text)
        if disabled_ids:
            intent.ops = [op for op in intent.ops if op.field != "disabled_shelter_ids"]
            intent.ops.append(ParamOp("disabled_shelter_ids", "set", disabled_ids))
        intent.warnings.append("damage plus impact comparison retained as stress_test")

    # 1. literal negative budget -------------------------------------------
    if intent.name not in {"compare", "sensitivity"}:
        match = LITERAL_NEGATIVE_RE.search(text)
        if match:
            value = float(match.group(1))
            intent.ops = [ParamOp("budget_units", "set", value)
                          if op.field == "budget_units" else op
                          for op in intent.ops]
            if not any(op.field == "budget_units" for op in intent.ops):
                intent.ops.append(ParamOp("budget_units", "set", value))

    # 2. explicit ratio literal -------------------------------------------
    if intent.name not in {"compare", "sensitivity"}:
        ratio = RATIO_LITERAL_RE.search(text)
        if ratio:
            raw = float(ratio.group(1))
            is_percent = "%" in text[ratio.start():ratio.end()]
            value = raw / 100.0 if is_percent else raw
            intent.ops = [op for op in intent.ops if op.field != "population_demand_ratio"]
            intent.ops.append(ParamOp("population_demand_ratio", "set", value))

    # 2a. phrasing that has exactly one arithmetic reading wins over the model.
    # "预算翻倍" is x2, "步行半小时" is 30 minutes. A model that answered
    # `scale: 6` or `scale: 7.5` was not misunderstood - it was wrong, and the
    # sentence is the authority. Every override is recorded as a warning so the
    # trace shows what changed and why.
    if intent.name not in {"compare", "sensitivity"}:
        for quantity in quantities.derive_ops(text):
            same = any(op.field == quantity.field and op.op == quantity.op
                       and _same_op_value(op.value, quantity.value) for op in intent.ops)
            if same:
                continue
            intent.ops = [op for op in intent.ops if op.field != quantity.field]
            intent.ops.append(quantity.as_op())
            intent.warnings.append(f"op from text: {quantity.rule} = {quantity.value!r}")

    # 2a2. a correction inside the same sentence, or an explicit reference to
    # a previous turn's value. Both are statements about *which value to use*,
    # not new arithmetic, so they must not depend on what the model guessed.
    if intent.name not in {"compare", "sensitivity"}:
        targets = list(TARGET_VALUE_RE.finditer(text))
        if CORRECTION_RE.search(text) and targets:
            match = targets[-1]
            value = float(match.group(1))
            unit = match.group(2) or ""
            if unit in {"%", "个百分点", "百分点"}:
                value /= 100.0
            elif unit == "成":
                value /= 10.0
            field = _nearest_field(text, match.start())
            if field:
                intent.ops = [op for op in intent.ops if op.field != field]
                intent.ops.append(ParamOp(field, "set", value))
                intent.warnings.append(f"corrected target wins: {field}={value!r}")
        reference = quantities.history_reference(text)
        if reference:
            field, evidence = reference
            intent.ops = [op for op in intent.ops if op.field != field]
            intent.ops.append(ParamOp(field, "restore", "last"))
            intent.warnings.append(
                f"history reference: {field} <- last snapshot ({evidence})")

    # 2b. "expansion" is not "shutdown", and no-op zero-delta fillers for
    # unmentioned fields are model template hallucinations. -----------------
    if re.search(r"扩容|增加容量|加容量", text) and not _effective_disable(text):
        if any(op.field == "disabled_shelter_ids" for op in intent.ops):
            intent.ops = [op for op in intent.ops if op.field != "disabled_shelter_ids"]
            intent.warnings.append("dropped shutdown op from an expansion request")
    _field_cue_patterns = {
        "population_demand_ratio": re.compile(r"比例|需求率|系数|population|ratio|百分比|%", re.IGNORECASE),
        "max_walk_time_min": re.compile(r"步行|阈值|分钟|走|walk|time", re.IGNORECASE),
        "budget_units": re.compile(r"预算|资金|经费|budget", re.IGNORECASE),
    }
    kept_ops: list[ParamOp] = []
    for op in intent.ops:
        cue_re = _field_cue_patterns.get(op.field)
        if (
            op.op == "delta"
            and isinstance(op.value, (int, float))
            and not isinstance(op.value, bool)
            and float(op.value) == 0.0
            and cue_re is not None
            and not cue_re.search(text)
        ):
            intent.warnings.append(f"dropped ungrounded zero-delta filler for {op.field}")
            continue
        kept_ops.append(op)
    intent.ops = kept_ops
    if not intent.options and re.search(r"扩容\s*-?\d+\s*人", text):
        repaired = _rule_options(text)
        if repaired:
            intent.options = repaired
            intent.warnings.append("options recovered by rule parser")
    elif intent.options:
        hinted = _rule_options(text)
        if hinted:
            has_explicit_ids = any(
                isinstance(item.get("option_id"), str)
                and item["option_id"].upper().startswith(("RECOVERY_", "OPT_", "CAP_"))
                for item in hinted
            )
            if has_explicit_ids and len(hinted) >= len(intent.options):
                intent.options = hinted
                intent.warnings.append("options grounded from explicit multi-option text")
            else:
                enriched = False
                used_hints: set[int] = set()
                for idx, row in enumerate(intent.options):
                    if not isinstance(row, dict):
                        continue
                    sid = str(row.get("shelter_id") or "")
                    try:
                        cap = float(row.get("delta_capacity_persons", row.get("capacity")))
                    except (TypeError, ValueError):
                        cap = None
                    hint_idx = None
                    if (
                        idx < len(hinted)
                        and idx not in used_hints
                        and hinted[idx].get("shelter_id") == sid
                        and (cap is None or abs(float(hinted[idx].get("delta_capacity_persons", 0)) - cap) <= 1e-6)
                    ):
                        hint_idx = idx
                    else:
                        for j, item in enumerate(hinted):
                            if j in used_hints or item.get("shelter_id") != sid:
                                continue
                            if cap is not None and abs(float(item.get("delta_capacity_persons", 0)) - cap) <= 1e-6:
                                hint_idx = j
                                break
                        if hint_idx is None:
                            for j, item in enumerate(hinted):
                                if j not in used_hints and item.get("shelter_id") == sid:
                                    hint_idx = j
                                    break
                    if hint_idx is None:
                        continue
                    used_hints.add(hint_idx)
                    hint = hinted[hint_idx]
                    if not row.get("option_id") and hint.get("option_id"):
                        row["option_id"] = hint["option_id"]
                        enriched = True
                    if not row.get("combination_policy") and hint.get("combination_policy"):
                        row["combination_policy"] = hint["combination_policy"]
                        if hint.get("exclusive_group") and not row.get("exclusive_group"):
                            row["exclusive_group"] = hint["exclusive_group"]
                        enriched = True
                if enriched:
                    intent.warnings.append("option metadata enriched by rule parser")

    # 2c. plans the model described but did not structure -------------------
    if intent.name == "sensitivity" and not intent.sensitivity:
        repaired = _rule_sensitivity(text)
        if repaired:
            intent.sensitivity = repaired
            intent.warnings.append("sensitivity spec recovered by rule parser")
        else:
            folded = _fold_sensitivity_ops(intent.ops)
            if folded:
                intent.sensitivity = folded
                intent.warnings.append("sensitivity spec folded from repeated set ops")
    if intent.name == "sensitivity" and isinstance(intent.sensitivity, dict):
        sweep_param = intent.sensitivity.get("parameter")
        if sweep_param and any(op.field == sweep_param for op in intent.ops):
            intent.ops = [op for op in intent.ops if op.field != sweep_param]
            intent.warnings.append(f"removed sweep parameter {sweep_param} from base ops")
        for extra_op in _non_sweep_ops_from_text(text, sweep_param):
            if not any(op.field == extra_op.field for op in intent.ops):
                intent.ops.append(extra_op)
                intent.warnings.append(f"recovered non-sweep op {extra_op.field}={extra_op.value!r}")
    if intent.name == "compare" and not intent.compare:
        repaired = _rule_compare(text)
        if repaired:
            intent.compare = repaired
            intent.warnings.append("compare spec recovered by rule parser")
        else:
            folded_cmp = _fold_compare_ops(intent.ops)
            if folded_cmp:
                intent.compare = folded_cmp
                intent.warnings.append("compare spec folded from repeated set ops")
    if intent.name == "compare" and isinstance(intent.compare, dict):
        cmp_field = intent.compare.get("field")
        if cmp_field and any(op.field == cmp_field for op in intent.ops):
            intent.ops = [op for op in intent.ops if op.field != cmp_field]
            intent.warnings.append(f"removed compared parameter {cmp_field} from base ops")

    # 2d. a "compare" without any comparison wording is a misread ----------
    if intent.name == "compare" and not re.search(r"比较|对比|差异|VS|vs", text):
        intent.compare = None
        intent.name = "assess" if re.search(r"评估|现状", text) else "clarify"
        intent.warnings.append("downgraded compare without comparison wording")

    # 2e. task slots the sentence states but the model did not structure.
    # "比较预算2和预算5" often arrives as two `budget set` ops and no compare
    # spec; "给 X 扩容…预算2，但不要停用" often arrives as a stress test.
    # Neither is a guess: the wording is explicit, so the rule layer wins.
    if (intent.name not in {"compare", "sensitivity", "optimize", "stress_test", "diagnose"}
            and COMPARE_CUE_RE.search(text)
            and not re.search(r"优化|压力测试|敏感性|诊断", text)):
        spec = _rule_compare(text)
        if spec:
            intent.name = "compare"
            intent.compare = spec
            intent.ops = [op for op in intent.ops if op.field != spec["field"]]
            intent.warnings.append("comparison intent and paired values recovered by rule parser")
    if (OPTIMIZE_CUE_RE.search(text)
            and re.search(r"预算|成本|优化", text)
            and intent.name not in {"optimize", "compare", "sensitivity", "diagnose"}
            and not re.search(r"压力测试|敏感性|比较|对比|诊断|瓶颈", text)):
        intent.name = "optimize"
        intent.warnings.append("optimization intent recovered from expansion table")
    if (_effective_diagnose(text)
            and intent.name in {"optimize", "assess", "modify_scenario", "clarify"}
            and not re.search(r"压力测试|敏感性|比较|对比", text)):
        if intent.name != "diagnose":
            intent.name = "diagnose"
            intent.clarify = []
            intent.warnings.append("diagnosis intent recovered from explicit bottleneck/diagnosis request")

    # 2f. a stated bound that contradicts a stated target is not a plan.
    contradiction = _contradictory_bound(text)
    if contradiction and intent.name not in {"compare", "sensitivity"}:
        field, wanted, limit = contradiction
        intent.name = "clarify"
        intent.ops = []
        intent.compare = None
        intent.sensitivity = None
        intent.clarify = [field]
        intent.warnings.append(
            f"contradictory bound: target {wanted:g} exceeds limit {limit:g}")
        return intent

    # 2g. an optimisation (or diagnosis+intervention with options) cannot run
    # without a budget when the sentence stated one: recover the literal rather
    # than asking the user to repeat it.
    if ((intent.name == "optimize" or (intent.name == "diagnose" and bool(intent.options)))
            and not any(op.field == "budget_units" for op in intent.ops)):
        budget_match = BUDGET_RE.search(text)
        if budget_match:
            intent.ops.append(ParamOp("budget_units", "set",
                                      float(budget_match.group(1))))
            intent.warnings.append("budget literal recovered from text")

    # 2h. a diagnosis/optimization turn that explicitly disables shelters must
    # preserve disabled_shelter_ids even if the model dropped the shutdown op.
    if (intent.name in {"diagnose", "optimize"}
            and _effective_disable(text)
            and not any(op.field == "disabled_shelter_ids" for op in intent.ops)):
        disabled_ids = _composite_disabled_ids(text)
        if disabled_ids:
            intent.ops.append(ParamOp("disabled_shelter_ids", "set", disabled_ids))
            intent.warnings.append("disabled_shelter_ids recovered from text")

    # 3. never accept a shelter id the user did not mention ----------------
    if any(op.field == "disabled_shelter_ids" and
           any(str(shelter) not in mentioned_ids for shelter in (op.value or []))
           for op in intent.ops):
        intent.ops = [op for op in intent.ops if op.field != "disabled_shelter_ids"]
        intent.warnings.append("dropped disabled_shelter_ids not mentioned by the user")
    if intent.options:
        kept = [row for row in intent.options
                if str(row.get("shelter_id") or "") in mentioned_ids]
        if len(kept) != len(intent.options):
            intent.warnings.append("dropped improvement options with unmentioned shelter ids")
        intent.options = kept

    # 3a. "上次那个结果怎么样？" is a request to explain a result, not an
    # under-specified new analysis. With no result in the session the correct
    # clarification is `result_id`, never a generic "which task?" question.
    if (intent.name in {"clarify", "assess", "modify_scenario"}
            and EXPLAIN_CUE_RE.search(text)
            and not re.search(r"评估|现状|优化|比较|对比|压力测试|敏感性|诊断", text)):
        intent.name = "explain"
        intent.clarify = []
        intent.warnings.append("result explanation recognised deterministically")

    # 3b. no actionable content at all -> ask, do not guess a task ---------
    # "你看着办吧" / "帮我弄一下那个" have no verb, no parameter and no id. Any
    # task chosen here is the model's invention, so the correct action is to
    # ask which analysis the user wants.
    if intent.name not in {"clarify"} and not ACTIONABLE_RE.search(text):
        intent.name = "clarify"
        if not intent.clarify:
            intent.clarify = ["task"]
        intent.warnings.append("downgraded a task intent with no actionable content")

    # 4. an explicit evaluation verb outranks a bare parameter mention -----
    if intent.name == "modify_scenario" and re.search(r"评估|看一下现状|看看现状", text) \
            and not re.search(r"优化|比较|对比|压力测试|敏感性|诊断|解释", text):
        intent.name = "assess"

    # 5. shutdown verb with no id (a negated shutdown is not one) ----------
    if (_effective_disable(text) and not mentioned_ids
            and not re.search(r"评估|现状", text)
            and intent.name not in {"stress_test", "clarify"}):
        intent.name = "stress_test"
    if _effective_disable(text) and not mentioned_ids:
        if "disabled_shelter_ids" not in intent.clarify:
            intent.clarify.append("disabled_shelter_ids")
    return intent


def _unit_scale(unit: str | None) -> float:
    if unit in {"%", "个百分点", "百分点"}:
        return 0.01
    if unit == "成":
        return 0.1
    return 1.0


def _contradictory_bound(text: str) -> tuple[str, float, float] | None:
    """(field, stated target, stated upper bound) when they cannot both hold."""
    target = TARGET_SET_RE.search(text)
    bound = BOUND_RE.search(text)
    if not target or not bound:
        return None
    target_field = _nearest_field(text, target.start())
    bound_field = _nearest_field(text, bound.start())
    if target_field and bound_field and target_field != bound_field:
        return None
    wanted = float(target.group(1)) * _unit_scale(target.group(2))
    limit = float(bound.group(1)) * _unit_scale(bound.group(2))
    if _unit_scale(target.group(2)) != _unit_scale(bound.group(2)):
        return None
    if wanted <= limit + 1e-9:
        return None
    return (target_field or bound_field or "task"), wanted, limit


def _nearest_field(text: str, before: int) -> str | None:
    """Field anchor closest to (and before) a position in the sentence."""
    best: tuple[int, str] | None = None
    for field, pattern in quantities.FIELD_ANCHORS:
        for match in pattern.finditer(text[:before]):
            if best is None or match.start() > best[0]:
                best = (match.start(), field)
    return best[1] if best else None


def _same_op_value(left: Any, right: Any) -> bool:
    if isinstance(left, (list, tuple)) or isinstance(right, (list, tuple)):
        return list(left or []) == list(right or [])
    try:
        return abs(float(left) - float(right)) <= 1e-9
    except (TypeError, ValueError):
        return left == right


def _decode(content: str) -> tuple[dict[str, Any] | None, bool]:
    """Return (payload, repaired). `repaired` is True when the raw text was not
    already a bare JSON object (fenced block, prose wrapper, smart quotes)."""
    import json
    if not content or not content.strip():
        return None, False
    try:
        parsed = json.loads(content.strip())
    except ValueError:
        parsed = None
    if isinstance(parsed, dict):
        return parsed, False
    return repair_json(content), True


def _compact(value: Any) -> str:
    import json
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


# --------------------------------------------------------------------------- #
# Rule extractor: deterministic, dependency-free, used when the model cannot
# produce a valid envelope (or when running fully offline). Deliberately
# conservative: it only fires on unambiguous lexical patterns.
# --------------------------------------------------------------------------- #
ID_RE = re.compile(r"(?<![0-9a-zA-Z_])zs_[0-9a-z]{6,}(?![0-9a-zA-Z_])", re.I)
BUDGET_RE = re.compile(
    r"(?<!增加)(?<!减少)(?<!提高)(?<!降低)(?<!上调)(?<!下调)(?<!剩余)"
    r"预算\s*(?:上限(?:设为|改成|调整为|为|是|=)?|设为|改成|调整为|为|是|=)?\s*(-?\d+(?:\.\d+)?)"
)
BUDGET_HALF_RE = re.compile(r"预算[^。；，]*?(减半|翻倍|一半|两倍)")
BUDGET_DELTA_RE = re.compile(
    r"(?:预算\s*(?:再|又)?\s*(增加|加|减少|减|提高|降低|上调|下调)"
    r"|(增加|减少|提高|降低|上调|下调)\s*预算)\s*(\d+(?:\.\d+)?)"
)
RATIO_PCT_RE = re.compile(r"(?:需求)?比例[^0-9]{0,6}(\d+(?:\.\d+)?)\s*%")
RATIO_CHENG_RE = re.compile(r"([一二三四五六七八九十\d]+)\s*成")
RATIO_DECIMAL_RE = re.compile(r"(?:需求)?比例[^0-9]{0,6}(\d*\.\d+|\d+)")
WALK_RE = re.compile(r"步行[^0-9]{0,8}(\d+(?:\.\d+)?)\s*分钟")
DISABLE_RE = re.compile(r"(关停|停用|关闭|禁用)")
DISABLE_SEGMENT_RE = re.compile(r"(?:关停|停用|关闭|禁用)([^。；\n]*)")
OPTION_RE = re.compile(
    r"(?<![0-9a-zA-Z_])(zs_[0-9a-z]+)(?![0-9a-zA-Z_])[^。；，,\n]{0,20}?(?:扩容|增加|加)\s*(-?\d+)\s*人",
    re.I,
)
LITERAL_NEGATIVE_RE = re.compile(r"预算\s*(-\d+(?:\.\d+)?)")
RATIO_LITERAL_RE = re.compile(
    r"(?:需求)?比例\s*(?:设为|改成|调整为|调成|按|为|是|=|:|：)?\s*(\d+(?:\.\d+)?)\s*%?")
# The sign matters: "-1" must reach the guard as -1 and be rejected there.
# Dropping the minus turned "cost -1" into a free expansion (V2.1 §4.4).
OPTION_COST_RE = re.compile(r"(?:成本|造价|费用)\s*(?:为|是|[:：=])?\s*(-?\d+(?:\.\d+)?)")
OPTION_ID_TOKEN_RE = re.compile(
    r"(?<![A-Za-z0-9_])((?:RECOVERY|OPT|CAP)_[A-Za-z0-9_-]{1,40})(?![A-Za-z0-9_])"
    r"|(?:项目|方案|选项)\s*[:：]?\s*([A-Za-z0-9_-]{1,40})",
    re.I,
)
EXCLUSIVE_GROUP_RE = re.compile(r"互斥组\s*[:：=]?\s*([A-Za-z0-9_\-\u4e00-\u9fa5]{1,24})")
# "预算2和预算5" repeats the field name between the conjunction and the number;
# a short non-numeric gap keeps the pair in one clause without swallowing whole
# sentences.
COMPARE_NUMBERS_RE = re.compile(
    r"(\d+(?:\.\d+)?)\s*(%|成|分钟|min)?\s*(?:和|、|与|vs\.?|对比)\s*[^0-9]{0,8}?\s*"
    r"(\d+(?:\.\d+)?)\s*(%|成|分钟|min)?")
# "不要停用任何场所" is an instruction NOT to disable, not a stress test.
NEGATED_DISABLE_RE = re.compile(
    r"(?:不要|不用|别|无需|不必|取消|撤销)\s*(?:再)?\s*(?:停用|关停|关闭|禁用)")
NEGATED_DIAGNOSE_RE = re.compile(
    r"(?:不要|不用|别|无需|不必)\s*(?:做|进行)?\s*(?:瓶颈)?(?:诊断|分析瓶颈)")
DIAGNOSE_CUE_RE = re.compile(r"诊断|瓶颈|缓解|未服务.*(?:原因|节点|瓶颈)|(?:缺口|盲区).*(?:解决|应对|改善|处理)")
# The last explicitly corrected target wins: "先按30%算……不对，改成0.45".
# Only explicit "the earlier value was wrong" cues. A plain "改成 20 分钟"
# is a normal target, not a correction, and must not override other fields.
CORRECTION_RE = re.compile(r"不对|不是|算了|其实|更正|纠正|说错|写错|先按|刚才按|原本")
TARGET_VALUE_RE = re.compile(
    r"(?:改成|改为|设为|调整为|调成|定为|按|用)\s*"
    r"(-?\d+(?:\.\d+)?)\s*(%|个百分点|百分点|成)?")
EXPLAIN_CUE_RE = re.compile(
    r"结果怎么样|上次那个结果|上一条结果|这个结果|那个结果|每个数字|"
    r"结果.*(?:原因|来源|怎么样)|解释|说明一下|为什么.*(?:覆盖|结果)")
OPTIMIZE_CUE_RE = re.compile(r"扩容\s*-?\d+\s*人")
COMPARE_CUE_RE = re.compile(r"比较|对比|差异|两种|两档")
# "改成 0.4，但不超过 0.2" is contradictory. Planning on either number would
# be inventing a resolution the user never gave, so the turn becomes a question.
TARGET_SET_RE = re.compile(
    r"(?:改成|改为|设为|调整为|调成|定为|为)\s*(\d+(?:\.\d+)?)\s*(%|个百分点|百分点|成)?")
BOUND_RE = re.compile(
    r"(?:不超过|不大于|不高于|最多|上限为|上限是|上限|小于等于|≤)\s*"
    r"(\d+(?:\.\d+)?)\s*(%|个百分点|百分点|成)?")
# Any lexical trace of an actual planning request: a task verb, a parameter
# name, a shelter id, or a number the user wants planned with.
ACTIONABLE_RE = re.compile(
    r"评估|现状|优化|扩容|比较|对比|差异|压力测试|敏感性|诊断|缓解|缺口|盲区|解释|模拟|结果|"
    r"预算|比例|步行|阈值|停用|关停|关闭|覆盖|新建|选址|临时|永久|兜底|zs_|\d")

GREENFIELD_CUE_RE = re.compile(
    r"(?:新建.{0,8}避难|选址.{0,6}规划|选址新建|一键规划.{0,10}避难|"
    r"新建几[处个座].{0,8}避难|全区兜底.{0,6}选址|兜底选址|"
    r"临时[和与及]永久避难|规划.{0,6}(?:临时|永久)避难|"
    r"(?:临时|永久)避难所.{0,12}(?:覆盖率|全覆盖|新建|选址)|"
    r"覆盖率.{0,10}(?:新建|临时避难所|永久避难所))",
    re.I,
)
GREENFIELD_TARGET_PCT_RE = re.compile(
    r"(?:目标覆盖率|覆盖率|覆盖(?:达到|提到|提升到|提至|到|至)?|达到|提到|提升到|提至)"
    r"[^0-9%]{0,8}(\d+(?:\.\d+)?)\s*%",
    re.I,
)
GREENFIELD_FULL_COV_RE = re.compile(r"(?:尽可能|尽量|力争)?全覆盖|全区兜底|兜底选址|最大化覆盖")
GREENFIELD_MAX_SITES_RE = re.compile(r"(?:最多|不超过|至多|上限)\s*(?:新建|布设|规划)?\s*(\d+)\s*(?:处|个|座|点位)")
GREENFIELD_WALK_BEFORE_RE = re.compile(r"(\d+(?:\.\d+)?)\s*(?:分钟|min)\s*(?:步行|内|覆盖|可达|步距)", re.I)
GREENFIELD_RATIO_RE = re.compile(
    r"(?:需求比例|人口比例|需求率|population_demand_ratio)\s*(?:为|是|设为|按|[:：=])?\s*(\d+(?:\.\d+)?)\s*(%)?",
    re.I,
)


def _is_greenfield_request(text: str) -> bool:
    if not text or _is_composite_recovery(text):
        return False
    if COMPOSITE_OPTION_RE.search(text) or OPTION_RE.search(text):
        return False
    return bool(GREENFIELD_CUE_RE.search(text))


def _has_explicit_greenfield_target(text: str) -> bool:
    return bool(GREENFIELD_TARGET_PCT_RE.search(text or "") or GREENFIELD_FULL_COV_RE.search(text or ""))


def _has_explicit_greenfield_mode(text: str) -> bool:
    text = text or ""
    return bool(re.search(r"智能混合|混合建制|混合模式|临时[和与及]永久|永久[和与及]临时|临时避难所|永久避难所|仅临时|纯临时|仅永久|纯永久", text))


def _rule_greenfield(text: str) -> dict[str, Any]:
    text = text or ""
    spec: dict[str, Any] = {}
    pct_match = GREENFIELD_TARGET_PCT_RE.search(text)
    if pct_match:
        val = float(pct_match.group(1)) / 100.0
        spec["target_coverage_ratio"] = round(max(0.50, min(1.0, val)), 4)
    elif GREENFIELD_FULL_COV_RE.search(text):
        spec["target_coverage_ratio"] = 0.96
    else:
        spec["target_coverage_ratio"] = 0.90

    has_temp = bool(re.search(r"临时", text))
    has_perm = bool(re.search(r"永久", text))
    has_hybrid = bool(re.search(r"混合|智能混合", text))
    if has_hybrid or (has_temp and has_perm):
        spec["facility_mode"] = "hybrid"
    elif has_temp and not has_perm:
        spec["facility_mode"] = "temporary"
    elif has_perm and not has_temp:
        spec["facility_mode"] = "permanent"
    else:
        spec["facility_mode"] = "hybrid"

    max_sites_match = GREENFIELD_MAX_SITES_RE.search(text)
    if max_sites_match:
        spec["max_new_sites"] = int(max_sites_match.group(1))
    budget_match = BUDGET_RE.search(text)
    if budget_match:
        bval = float(budget_match.group(1))
        if bval >= 0:
            spec["budget_units"] = bval
    return spec


def _greenfield_scenario_ops(text: str, existing_ops: list[ParamOp]) -> list[ParamOp]:
    """Extract text-grounded scenario ops (walk time, demand ratio) for greenfield_plan.

    Unmentioned fields are intentionally omitted so Session inherits current values
    without tripping normalizer grounding on echoed defaults or coverage percentages.
    """
    del existing_ops
    ops: list[ParamOp] = []
    walk_match = WALK_RE.search(text or "") or COMPOSITE_WALK_RE.search(text or "") or GREENFIELD_WALK_BEFORE_RE.search(text or "")
    if walk_match:
        ops.append(ParamOp("max_walk_time_min", "set", float(walk_match.group(1))))

    ratio_match = GREENFIELD_RATIO_RE.search(text or "")
    if ratio_match:
        rval = float(ratio_match.group(1))
        if ratio_match.group(2):
            rval /= 100.0
        ops.append(ParamOp("population_demand_ratio", "set", rval))

    disabled_ids = _composite_disabled_ids(text or "")
    if disabled_ids:
        ops.append(ParamOp("disabled_shelter_ids", "set", disabled_ids))
    return ops


def _tool_call_to_intent(
    tool_name: str,
    arguments: dict[str, Any],
    text: str,
    *,
    params: ScenarioParams | None = None,
) -> ParsedIntent | None:
    """Convert an OpenAI function/tool call into a validated ParsedIntent."""
    intent_name = TOOL_TO_INTENT.get(tool_name)
    if intent_name is None:
        return None
    ops: list[ParamOp] = []
    for scalar_field in ("population_demand_ratio", "max_walk_time_min", "budget_units"):
        if scalar_field in arguments and arguments[scalar_field] is not None:
            if intent_name == "greenfield_plan" and scalar_field == "budget_units":
                continue
            raw_v = arguments[scalar_field]
            try:
                num = float(raw_v)
            except (TypeError, ValueError):
                continue
            if scalar_field == "population_demand_ratio" and num > 1.0 and num <= 100.0 and "%" in (text or ""):
                num /= 100.0
            # Skip unchanged echoed session defaults so normalizer text-grounding never blocks a turn.
            if params is not None:
                cur_val = getattr(params, scalar_field, None)
                if isinstance(cur_val, (int, float)) and abs(float(cur_val) - num) <= 1e-9:
                    continue
            ops.append(ParamOp(scalar_field, "set", num))
    if isinstance(arguments.get("disabled_shelter_ids"), list) and arguments["disabled_shelter_ids"]:
        ops.append(ParamOp("disabled_shelter_ids", "set", [str(x) for x in arguments["disabled_shelter_ids"]]))

    compare = None
    sensitivity = None
    greenfield = None
    if intent_name == "compare" and arguments.get("field") and isinstance(arguments.get("values"), list):
        compare = {"field": str(arguments["field"]), "values": [float(v) for v in arguments["values"] if isinstance(v, (int, float))]}
    if intent_name == "sensitivity" and arguments.get("parameter") and isinstance(arguments.get("values"), list):
        sensitivity = {"parameter": str(arguments["parameter"]), "values": [float(v) for v in arguments["values"] if isinstance(v, (int, float))]}
    if intent_name == "greenfield_plan":
        greenfield = _parse_greenfield({
            "target_coverage_ratio": arguments.get("target_coverage_ratio"),
            "facility_mode": arguments.get("facility_mode"),
            "max_new_sites": arguments.get("max_new_sites"),
            "budget_units": arguments.get("budget_units"),
        })

    return ParsedIntent(
        name=intent_name,
        ops=ops,
        compare=compare,
        sensitivity=sensitivity,
        greenfield=greenfield,
        options=[],
        confidence=0.92,
        clarify=[],
        reason=f"tool_call:{tool_name}",
        source="llm",
        raw={"tool_name": tool_name, "arguments": dict(arguments)},
    )


def _build_semantic_parse(
    mode: str,
    intent: ParsedIntent,
    *,
    tool_name: str | None = None,
    arguments: dict[str, Any] | None = None,
) -> dict[str, Any]:
    resolved_tool = tool_name or INTENT_TO_TOOL.get(intent.name, intent.name)
    resolved_args: dict[str, Any] = dict(arguments or {})
    if not resolved_args:
        for op in intent.ops:
            resolved_args[op.field] = op.value
        if isinstance(intent.greenfield, dict):
            resolved_args.update(intent.greenfield)
        if isinstance(intent.compare, dict):
            resolved_args.update(intent.compare)
        if isinstance(intent.sensitivity, dict):
            resolved_args.update(intent.sensitivity)
    elif isinstance(intent.greenfield, dict):
        resolved_args.update(intent.greenfield)

    tool_zh = {
        "plan_new_shelters": "选址新建规划",
        "assess_coverage": "现状覆盖评估",
        "simulate_disaster": "停用压力测试",
        "plan_disaster_recovery": "灾后恢复复合规划",
        "diagnose_and_intervene": "瓶颈诊断与缓解",
        "optimize_expansion": "预算扩容优化",
        "compare_scenarios": "情景对比分析",
        "sensitivity_sweep": "多档敏感性扫描",
        "explain_last_result": "结果证据解释",
    }.get(resolved_tool, resolved_tool)

    parts: list[str] = [tool_zh]
    if intent.name == "greenfield_plan" and isinstance(intent.greenfield, dict):
        tgt = intent.greenfield.get("target_coverage_ratio")
        fmode = {"hybrid": "智能混合", "temporary": "仅临时", "permanent": "仅永久"}.get(
            str(intent.greenfield.get("facility_mode") or "hybrid"), "智能混合"
        )
        if isinstance(tgt, (int, float)):
            parts.append(f"目标覆盖 {tgt * 100:.0f}%")
        parts.append(f"建制 {fmode}")
    for op in intent.ops:
        if op.field == "max_walk_time_min" and isinstance(op.value, (int, float)):
            parts.append(f"步行 {op.value:g} 分钟")
        elif op.field == "population_demand_ratio" and isinstance(op.value, (int, float)):
            parts.append(f"需求比例 {op.value:g}")
        elif op.field == "budget_units" and isinstance(op.value, (int, float)):
            parts.append(f"预算 {op.value:g}")
        elif op.field == "disabled_shelter_ids" and isinstance(op.value, list) and op.value:
            parts.append(f"停用 {len(op.value)} 处")

    return {
        "mode": mode,
        "tool_name": resolved_tool,
        "arguments": resolved_args,
        "summary_zh": " · ".join(parts),
    }


def _effective_disable(text: str) -> bool:
    """True only when the sentence really asks to disable shelters."""
    return bool(DISABLE_RE.search(NEGATED_DISABLE_RE.sub("", text or "")))


def _effective_diagnose(text: str) -> bool:
    """True only when the sentence asks for diagnosis/bottleneck analysis (not negated)."""
    return bool(DIAGNOSE_CUE_RE.search(NEGATED_DIAGNOSE_RE.sub("", text or "")))


def _fold_sensitivity_ops(ops: list[ParamOp]) -> dict[str, Any] | None:
    """If the model emitted >=2 `set` ops on the same scalar field for a sensitivity
    intent instead of populating `sensitivity`, fold them into a sweep spec."""
    by_field: dict[str, list[float]] = {}
    for op in ops:
        if op.op == "set" and op.field in {"budget_units", "population_demand_ratio", "max_walk_time_min"}:
            if isinstance(op.value, (int, float)) and not isinstance(op.value, bool):
                by_field.setdefault(op.field, []).append(float(op.value))
    for field_name, vals in by_field.items():
        if len(vals) >= 2:
            return {"parameter": field_name, "values": vals[:20]}
    return None


def _fold_compare_ops(ops: list[ParamOp]) -> dict[str, Any] | None:
    """Fold >=2 `set` ops on the same comparable field into a compare spec."""
    folded = _fold_sensitivity_ops(ops)
    if folded is None:
        return None
    return {"field": folded["parameter"], "values": folded["values"][:12]}


def _non_sweep_ops_from_text(text: str, sweep_param: str | None) -> list[ParamOp]:
    """Recover explicit base-scenario scalar settings from clauses other than the sweep clause."""
    out: list[ParamOp] = []
    for clause in re.split(r"[，,。；;\n]", text or ""):
        if not clause.strip() or re.search(r"敏感性|档位", clause):
            continue
        if len(re.findall(r"(?<![\d.])(\d+(?:\.\d+)?)(?![\d.])", clause)) >= 2:
            continue
        if sweep_param != "budget_units":
            b_match = BUDGET_RE.search(clause)
            if b_match and not BUDGET_HALF_RE.search(clause) and not BUDGET_DELTA_RE.search(clause):
                out.append(ParamOp("budget_units", "set", float(b_match.group(1))))
        if sweep_param != "max_walk_time_min":
            w_match = WALK_RE.search(clause)
            if w_match:
                out.append(ParamOp("max_walk_time_min", "set", float(w_match.group(1))))
        if sweep_param != "population_demand_ratio":
            r_match = RATIO_PCT_RE.search(clause)
            if r_match:
                out.append(ParamOp("population_demand_ratio", "set", float(r_match.group(1)) / 100.0))
    return out


def rule_extract(text: str) -> ParsedIntent:
    """Conservative lexical extraction. It never guesses a number the user did
    not say; anything ambiguous is left out so the router asks."""
    text = text or ""
    warnings: list[str] = ["rule-based fallback"]

    if _is_composite_recovery(text):
        return ParsedIntent(
            name="disaster_recovery", ops=_composite_explicit_ops(text),
            options=_composite_options(text), confidence=0.9,
            source="rules", warnings=warnings + ["composite recovery slots extracted from explicit text"],
            reason="finite disaster recovery workflow",
        )

    if _is_greenfield_request(text):
        gf_spec = _rule_greenfield(text)
        return ParsedIntent(
            name="greenfield_plan",
            ops=_greenfield_scenario_ops(text, []),
            greenfield=gf_spec,
            options=[],
            confidence=0.9,
            source="rules",
            warnings=warnings + ["greenfield siting slots extracted from explicit text"],
            reason="greenfield shelter siting plan",
        )

    disabled_ids: list[str] = []
    for match in DISABLE_SEGMENT_RE.finditer(NEGATED_DISABLE_RE.sub("", text)):
        clause = re.split(r"候选|给|然后|预算|做|进行|评估|并", match.group(1))[0]
        for found in ID_RE.findall(clause):
            if found not in disabled_ids:
                disabled_ids.append(found)

    # Intent first: a sensitivity sweep must not also "set" the first value.
    has_ops = bool(BUDGET_RE.search(text) or WALK_RE.search(text) or RATIO_PCT_RE.search(text)
                   or RATIO_CHENG_RE.search(text) or disabled_ids)
    intent = _rule_intent(text, has_ops=has_ops, ids=disabled_ids)

    ops: list[ParamOp] = []
    if intent == "sensitivity":
        sensitivity = _rule_sensitivity(text)
        compare = None
    elif intent == "compare":
        sensitivity = None
        compare = _rule_compare(text)
    else:
        for match in BUDGET_HALF_RE.finditer(text):
            token = match.group(1)
            factor = 0.5 if token in ("减半", "一半") else 2.0
            ops.append(ParamOp("budget_units", "scale", factor))
        delta_match = BUDGET_DELTA_RE.search(text)
        if delta_match:
            verb = delta_match.group(1) or delta_match.group(2) or ""
            amount = float(delta_match.group(3))
            direction = -1.0 if verb in ("减少", "减", "降低", "下调") else 1.0
            ops.append(ParamOp("budget_units", "delta", direction * amount))
        elif BUDGET_RE.search(text) and not BUDGET_HALF_RE.search(text):
            ops.append(ParamOp("budget_units", "set", float(BUDGET_RE.search(text).group(1))))

        ratio_match = RATIO_PCT_RE.search(text)
        if ratio_match:
            ops.append(ParamOp("population_demand_ratio", "set",
                               float(ratio_match.group(1)) / 100.0))
        else:
            cheng = RATIO_CHENG_RE.search(text)
            decimal = RATIO_DECIMAL_RE.search(text)
            if cheng:
                ops.append(ParamOp("population_demand_ratio", "set",
                                   _chinese_number(cheng.group(1)) / 10.0))
            elif decimal:
                ops.append(ParamOp("population_demand_ratio", "set",
                                   float(decimal.group(1))))

        walk_match = WALK_RE.search(text)
        if walk_match:
            ops.append(ParamOp("max_walk_time_min", "set", float(walk_match.group(1))))

        if disabled_ids:
            ops.append(ParamOp("disabled_shelter_ids", "set", disabled_ids))
        sensitivity = None
        compare = None

    clarify = []
    if intent == "optimize" and not any(op.field == "budget_units" for op in ops) and "预算" not in text:
        clarify.append("budget_units")
    parsed = ParsedIntent(
        name=intent, ops=ops, compare=compare, sensitivity=sensitivity,
        options=_rule_options(text), confidence=0.4, clarify=clarify,
        source="rules", warnings=warnings, reason="rule-based extraction",
    )
    # The same safety layer the model path gets. Without this, "步行半小时"
    # extracted by rules would stay a bare "no walk change" while the model path
    # repaired it - two code paths drifting apart is exactly what V2.1 measured.
    return _deterministic_repairs(text, parsed)


def _rule_intent(text: str, *, has_ops: bool, ids: list[str]) -> str:
    if _is_composite_recovery(text):
        return "disaster_recovery"
    if _is_greenfield_request(text):
        return "greenfield_plan"
    if _has_explicit_damage(text) and re.search(r"比较|对比|影响", text):
        return "stress_test"
    if re.search(r"解释|说明一下|每个数字|来源", text):
        return "explain"
    if re.search(r"比较|对比|差异", text) or (re.search(r"和|与", text) and _rule_compare(text)):
        return "compare"
    if re.search(r"敏感性|档位|不同预算|预算.*从", text):
        return "sensitivity"
    if _effective_diagnose(text) or re.search(r"原因|为什么.*没", NEGATED_DIAGNOSE_RE.sub("", text or "")):
        return "diagnose"
    if re.search(r"压力测试|模拟.*(关|停)", text) and not re.search(r"(?:做|进行|执行)优化", text):
        return "stress_test"
    if re.search(r"优化|扩容", text) or re.search(r"预算.*(改善|提升)", text):
        return "optimize"
    if re.search(r"压力测试|模拟.*(关|停)", text) or _effective_disable(text):
        return "stress_test"
    if re.search(r"评估|现状|够不够|覆盖情况|服务情况", text):
        return "assess"
    if has_ops or re.search(r"改成|设为|调整为|减半|恢复到", text):
        return "modify_scenario"
    return "clarify"


def _option_segment_splits(text: str, matches: list[re.Match[str]]) -> list[int]:
    splits = [0]
    for idx in range(len(matches) - 1):
        gap_start, gap_end = matches[idx].end(), matches[idx + 1].start()
        gap = text[gap_start:gap_end]
        delim_match = None
        for cand in re.finditer(
            r"[，,；;。]\s*(?=(?:项目|方案|选项)\s*[:：]?\s*[A-Za-z0-9_-]|(?:RECOVERY|OPT|CAP)_[A-Za-z0-9_-])",
            gap,
            re.I,
        ):
            delim_match = cand
        if delim_match is not None:
            delim = delim_match.start() + 1
        else:
            last_major = None
            for cand in re.finditer(r"[；;。]", gap):
                last_major = cand.end()
            if last_major is not None:
                delim = last_major
            else:
                marker = re.search(
                    r"(?:项目|方案|选项)\s*[:：]?\s*[A-Za-z0-9_-]{1,40}"
                    r"|(?<![A-Za-z0-9_])(?:RECOVERY|OPT|CAP)_[A-Za-z0-9_-]{1,40}(?![A-Za-z0-9_])",
                    gap,
                    re.I,
                )
                if marker is not None:
                    delim = marker.start()
                else:
                    last_sep = None
                    for cand in re.finditer(r"[，,]", gap):
                        last_sep = cand.end()
                    delim = last_sep if last_sep is not None else len(gap)
        splits.append(gap_start + delim)
    splits.append(len(text))
    return splits


def _extract_explicit_option_id(segment: str) -> str | None:
    for id_match in OPTION_ID_TOKEN_RE.finditer(segment):
        prefixed = (id_match.group(1) or "").strip()
        if prefixed:
            return prefixed
        short_tok = (id_match.group(2) or "").strip()
        if not short_tok or ID_RE.fullmatch(short_tok):
            continue
        if short_tok.upper().startswith(("RECOVERY_", "OPT_", "CAP_")):
            return short_tok
        return f"OPT_{short_tok}"
    return None


def _rule_options(text: str) -> list[dict[str, Any]]:
    matches = list(OPTION_RE.finditer(text))
    if not matches:
        return []
    splits = _option_segment_splits(text, matches)

    global_stackable = bool(
        re.search(r"(?:均|都|全部|所有候选[^。；;\n]{0,6})(?:可|允许|支持)叠加", text)
        and not re.search(r"不可叠加|不能叠加", text)
    )

    rows: list[dict[str, Any]] = []
    for index, match in enumerate(matches):
        seg_start, seg_end = splits[index], splits[index + 1]
        prefix = text[max(seg_start, match.start() - 64):match.start()]
        local_prefix = re.split(r"[，,；;。]", prefix)[-1]
        tail = text[match.end():min(len(text), seg_end)]
        head_tail = re.split(r"[，,；;。]", tail)[0]
        context_seg = f"{local_prefix} {tail}"

        cost_match = (
            OPTION_COST_RE.search(tail)
            or OPTION_COST_RE.search(context_seg)
            or OPTION_COST_RE.search(text)
        )
        row: dict[str, Any] = {
            "shelter_id": match.group(1),
            "delta_capacity_persons": float(match.group(2)),
            "cost_units": float(cost_match.group(1)) if cost_match else 1.0,
        }

        explicit_id = _extract_explicit_option_id(local_prefix) or _extract_explicit_option_id(head_tail)
        if explicit_id:
            row["option_id"] = explicit_id

        group_match = EXCLUSIVE_GROUP_RE.search(context_seg)
        if group_match:
            row["combination_policy"] = "exclusive_group"
            row["exclusive_group"] = group_match.group(1)
        elif re.search(r"不可叠加|不能叠加|独立方案|standalone", context_seg, re.I):
            row["combination_policy"] = "standalone"
        elif re.search(r"可叠加|允许叠加|支持叠加|stackable", context_seg, re.I) or global_stackable:
            row["combination_policy"] = "stackable"

        rows.append(row)
    return rows[:12]


def _is_composite_recovery(text: str) -> bool:
    cleaned = COMPOSITE_NEGATED_DAMAGE_RE.sub("", text or "")
    return bool(COMPOSITE_DAMAGE_RE.search(cleaned)
                and COMPOSITE_RECOVERY_RE.search(cleaned)
                and COMPOSITE_ANALYSIS_RE.search(cleaned))


def _has_explicit_damage(text: str) -> bool:
    return bool(COMPOSITE_DAMAGE_RE.search(
        COMPOSITE_NEGATED_DAMAGE_RE.sub("", text or "")))


def _composite_options(text: str) -> list[dict[str, Any]]:
    text = text or ""
    matches = list(COMPOSITE_OPTION_RE.finditer(text))[:12]
    if not matches:
        return []
    splits = _option_segment_splits(text, matches)
    global_stackable = bool(
        re.search(r"(?:均|都|全部|所有候选[^。；;\n]{0,6})(?:可|允许|支持)叠加", text)
        and not re.search(r"不可叠加|不能叠加", text)
    )

    shelter_counts: dict[str, int] = {}
    for match in matches:
        sid = match.group("sid")
        shelter_counts[sid] = shelter_counts.get(sid, 0) + 1

    rows: list[dict[str, Any]] = []
    explicit_ids: set[str] = set()
    for index, match in enumerate(matches):
        seg_start, seg_end = splits[index], splits[index + 1]
        prefix = text[max(seg_start, match.start() - 64):match.start()]
        local_prefix = re.split(r"[，,；;。]", prefix)[-1]
        tail = text[match.end():min(len(text), seg_end)]
        context_seg = f"{local_prefix} {tail}"

        cost = COMPOSITE_COST_RE.search(tail)
        if cost is None:
            # A capacity without an explicit cost is not a candidate contract.
            return []

        shelter_id = match.group("sid")
        explicit_id = _extract_explicit_option_id(local_prefix) or _extract_explicit_option_id(tail)
        if explicit_id:
            explicit_ids.add(explicit_id)

        row: dict[str, Any] = {
            "option_id": explicit_id,
            "shelter_id": shelter_id,
            "delta_capacity_persons": float(match.group("capacity")),
            "cost_units": float(cost.group(1)),
        }
        group_match = EXCLUSIVE_GROUP_RE.search(context_seg)
        if group_match:
            row["combination_policy"] = "exclusive_group"
            row["exclusive_group"] = group_match.group(1)
        elif re.search(r"不可叠加|不能叠加|独立方案|standalone", context_seg, re.I):
            row["combination_policy"] = "standalone"
        elif re.search(r"可叠加|允许叠加|支持叠加|stackable", context_seg, re.I) or global_stackable:
            row["combination_policy"] = "stackable"
        else:
            row["combination_policy"] = "standalone"
        rows.append(row)

    used_ids = set(explicit_ids)
    tier_counters: dict[str, int] = {}
    for row in rows:
        if row["option_id"]:
            continue
        sid = row["shelter_id"]
        if shelter_counts[sid] == 1 and f"RECOVERY_{sid}" not in used_ids:
            oid = f"RECOVERY_{sid}"
        else:
            tier = tier_counters.get(sid, 0) + 1
            while f"RECOVERY_{sid}_T{tier}" in used_ids:
                tier += 1
            tier_counters[sid] = tier
            oid = f"RECOVERY_{sid}_T{tier}"
        row["option_id"] = oid
        used_ids.add(oid)
    return rows


def _composite_disabled_ids(text: str) -> list[str]:
    text = text or ""
    candidate_starts = {match.start("sid") for match in COMPOSITE_OPTION_RE.finditer(text)}
    cleaned = COMPOSITE_NEGATED_DAMAGE_SPAN_RE.sub(lambda m: " " * len(m.group(0)), text)

    found: list[tuple[int, str]] = []
    offset = 0
    for sentence in re.split(r"([。；;\n])", cleaned):
        if len(sentence) == 1 and sentence in "。；;\n":
            offset += len(sentence)
            continue
        sentence_hits: list[tuple[int, str]] = []
        for pattern in (COMPOSITE_DAMAGE_AFTER_RE, COMPOSITE_DAMAGE_BEFORE_RE):
            for match in pattern.finditer(sentence):
                ids_start = offset + match.start("ids")
                for id_match in COMPOSITE_ID_RE.finditer(match.group("ids")):
                    abs_pos = ids_start + id_match.start()
                    if abs_pos not in candidate_starts:
                        sentence_hits.append((abs_pos, id_match.group(0)))
        if sentence_hits:
            found.extend(sentence_hits)
        elif _has_explicit_damage(sentence):
            clause_offset = offset
            for clause in re.split(r"([，,])", sentence):
                if len(clause) == 1 and clause in "，,":
                    clause_offset += len(clause)
                    continue
                if _has_explicit_damage(clause):
                    for id_match in COMPOSITE_ID_RE.finditer(clause):
                        abs_pos = clause_offset + id_match.start()
                        if abs_pos not in candidate_starts:
                            found.append((abs_pos, id_match.group(0)))
                clause_offset += len(clause)
        offset += len(sentence)

    found.sort(key=lambda pair: pair[0])
    return list(dict.fromkeys(sid for _pos, sid in found))

def _composite_explicit_ops(text: str) -> list[ParamOp]:
    ops: list[ParamOp] = []
    budget = COMPOSITE_BUDGET_RE.search(text or "")
    if budget:
        ops.append(ParamOp("budget_units", "set", float(budget.group(1))))
    ratio = COMPOSITE_RATIO_RE.search(text or "")
    if ratio:
        value = float(ratio.group(1))
        ops.append(ParamOp("population_demand_ratio", "set",
                           value / 100.0 if ratio.group(2) else value))
    walk = COMPOSITE_WALK_RE.search(text or "")
    if walk:
        ops.append(ParamOp("max_walk_time_min", "set", float(walk.group(1))))
    disabled = _composite_disabled_ids(text)
    if disabled:
        ops.append(ParamOp("disabled_shelter_ids", "set", disabled))
    return ops


def _rule_compare(text: str) -> dict[str, Any] | None:
    match = COMPARE_NUMBERS_RE.search(text)
    if not match:
        return None
    left, left_unit, right, right_unit = match.groups()
    unit = left_unit or right_unit
    values = [float(left), float(right)]
    prefix = text[max(0, match.start() - 12):match.start()]
    if unit == "%":
        values = [value / 100.0 for value in values]
        field_name = "population_demand_ratio"
    elif unit == "成":
        values = [value / 10.0 for value in values]
        field_name = "population_demand_ratio"
    elif unit in {"分钟", "min"} or "步行" in prefix or "步距" in prefix:
        field_name = "max_walk_time_min"
    elif "比例" in prefix or "需求" in prefix:
        field_name = "population_demand_ratio"
    else:
        field_name = "budget_units"
    return {"field": field_name, "values": values}


SENSITIVITY_PARAM_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("max_walk_time_min", re.compile(r"步行阈值|步行时间|步行|步距")),
    ("population_demand_ratio", re.compile(r"需求比例|人口比例|需求占比|比例")),
    ("budget_units", re.compile(r"预算上限|预算")),
)


def _rule_sensitivity(text: str) -> dict[str, Any] | None:
    raw_clauses = [c.strip() for c in re.split(r"[，,。；;\n]", text or "") if c and c.strip()]
    if not raw_clauses:
        return None

    # Prefer the clause that explicitly names sensitivity/sweep levels, or has >=2 numbers.
    ordered_clauses = sorted(
        raw_clauses,
        key=lambda c: (
            0 if re.search(r"敏感性|档位", c) else 1,
            0 if len(re.findall(r"(?<![\d.])(\d+(?:\.\d+)?)(?![\d.])", c)) >= 2 else 1,
        ),
    )

    for clause in ordered_clauses:
        hits: list[tuple[int, str, re.Match[str]]] = []
        for param, pattern in SENSITIVITY_PARAM_PATTERNS:
            m = pattern.search(clause)
            if m:
                hits.append((m.start(), param, m))
        if not hits:
            continue
        hits.sort(key=lambda item: item[0])
        _, parameter, match = hits[0]
        tail = clause[match.end():]
        # Stop before any other parameter anchor inside the same clause
        stop_pos = len(tail)
        for other_param, other_pat in SENSITIVITY_PARAM_PATTERNS:
            if other_param == parameter:
                continue
            om = other_pat.search(tail)
            if om and om.start() < stop_pos:
                stop_pos = om.start()
        segment = tail[:stop_pos]
        numbers = re.findall(r"(?<![\d.])(\d+(?:\.\d+)?)(?![\d.])", segment)
        values = [float(value) for value in numbers[:20]]
        if len(values) < 2:
            continue
        if parameter == "population_demand_ratio" and "%" in segment:
            values = [v / 100.0 if v > 1.0 else v for v in values]
        return {"parameter": parameter, "values": values}
    return None


CHINESE_DIGITS = {"一": 1, "二": 2, "三": 3, "四": 4, "五": 5,
                  "六": 6, "七": 7, "八": 8, "九": 9, "十": 10}


def _chinese_number(token: str) -> float:
    if token.isdigit():
        return float(token)
    return float(CHINESE_DIGITS.get(token, 0))
