"""OpenAI-compatible LLM adapter.

Uses the Chat Completions API with native tool calling. Configured entirely
through environment variables so no provider is hard-coded and no credential is
stored in the repository:

    SHELTERPLAN_LLM_BASE_URL   e.g. http://127.0.0.1:11434/v1   (Ollama)
    SHELTERPLAN_LLM_MODEL      e.g. gemma4:e2b
    SHELTERPLAN_LLM_API_KEY    optional; some gateways require a placeholder
    SHELTERPLAN_LLM_TEMPERATURE default 0 (deterministic experiments)
    SHELTERPLAN_LLM_TIMEOUT_S  default 180
    SHELTERPLAN_LLM_MAX_TOKENS default 700

The adapter is provider-agnostic: anything that speaks the OpenAI chat
protocol works. It performs no retries on 4xx, one retry on transport errors
and 5xx, and always returns token usage when the server provides it.
"""
from __future__ import annotations

from dataclasses import dataclass, field
import os
import socket
import threading
import time
from typing import Any
from urllib.parse import urlparse

import httpx

from agent.errors import HarnessError

_LOCAL_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_LOCAL_PROBE_TIMEOUT_S = 0.12
_LOCAL_PROBE_FAILURE_TTL_S = 10.0
_LOCAL_PROBE_LOCK = threading.RLock()
_LOCAL_PROBE_FAILURES: dict[tuple[str, int], float] = {}


def _is_local_port_open(base_url: str) -> tuple[bool, str | None]:
    """Fast TCP probe for loopback LLM servers so offline endpoints fail in <120ms."""
    parsed = urlparse(base_url)
    host = (parsed.hostname or "").lower()
    if host not in _LOCAL_HOSTS:
        return True, None
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    key = (host, int(port))
    now = time.monotonic()
    with _LOCAL_PROBE_LOCK:
        failed_at = _LOCAL_PROBE_FAILURES.get(key)
        if failed_at is not None and (now - failed_at) < _LOCAL_PROBE_FAILURE_TTL_S:
            return False, "ConnectionRefusedError(cached)"
    try:
        with socket.create_connection((host, int(port)), timeout=_LOCAL_PROBE_TIMEOUT_S):
            pass
    except OSError as exc:
        with _LOCAL_PROBE_LOCK:
            _LOCAL_PROBE_FAILURES[key] = time.monotonic()
        return False, exc.__class__.__name__
    with _LOCAL_PROBE_LOCK:
        _LOCAL_PROBE_FAILURES.pop(key, None)
    return True, None


def _env(name: str, default: str) -> str:
    return os.environ.get(name, default)


def _env_float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, default))
    except (TypeError, ValueError):
        return default


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except (TypeError, ValueError):
        return default


@dataclass
class LLMConfig:
    base_url: str = "http://127.0.0.1:11434/v1"
    model: str = "gemma4:e2b"
    api_key: str | None = None
    temperature: float = 0.0
    timeout_s: float = 180.0
    max_tokens: int = 2400
    max_transport_retries: int = 1
    retry_backoff_s: float = 1.0
    # Thinking models (e.g. gemma4 via Ollama) spend tokens on hidden reasoning
    # before the visible answer. Leave this unset (None) to keep the server
    # default; small models here actually NEED reasoning to call tools well.
    # Set SHELTERPLAN_LLM_REASONING_EFFORT=none to try disabling it.
    reasoning_effort: str | None = None

    @classmethod
    def from_env(cls) -> "LLMConfig":
        effort = os.environ.get("SHELTERPLAN_LLM_REASONING_EFFORT") or None
        return cls(
            base_url=_env("SHELTERPLAN_LLM_BASE_URL", "http://127.0.0.1:11434/v1").rstrip("/"),
            model=_env("SHELTERPLAN_LLM_MODEL", "gemma4:e2b"),
            api_key=os.environ.get("SHELTERPLAN_LLM_API_KEY"),
            temperature=_env_float("SHELTERPLAN_LLM_TEMPERATURE", 0.0),
            timeout_s=_env_float("SHELTERPLAN_LLM_TIMEOUT_S", 180.0),
            max_tokens=_env_int("SHELTERPLAN_LLM_MAX_TOKENS", 2400),
            reasoning_effort=(effort or None),
        )


@dataclass
class ChatResult:
    content: str | None
    tool_calls: list[dict[str, Any]] = field(default_factory=list)
    finish_reason: str | None = None
    usage: dict[str, int] = field(default_factory=dict)
    latency_ms: float = 0.0
    raw_message: dict[str, Any] = field(default_factory=dict)

    @property
    def wants_tool(self) -> bool:
        return bool(self.tool_calls)


class LLMAdapter:
    """Minimal OpenAI-compatible client. No SDK dependency, no hidden retries."""

    def __init__(self, config: LLMConfig | None = None, *, transport: httpx.BaseTransport | None = None) -> None:
        self.config = config or LLMConfig.from_env()
        self._custom_transport = transport is not None
        local = any(token in self.config.base_url for token in ("127.0.0.1", "localhost", "::1"))
        self._client = httpx.Client(
            base_url=self.config.base_url,
            trust_env=not local,  # loopback model servers must bypass any proxy
            timeout=httpx.Timeout(self.config.timeout_s, connect=10.0),
            transport=transport,
        )
        self._supports_reasoning_effort = (self.config.reasoning_effort or "").lower() not in {
            "off", "omit", "disabled",
        }
        self.call_count = 0
        self.total_prompt_tokens = 0
        self.total_completion_tokens = 0

    def close(self) -> None:
        self._client.close()

    # ------------------------------------------------------------------ #
    def chat(self, messages: list[dict[str, Any]], *,
             tools: list[dict[str, Any]] | None = None,
             max_tokens: int | None = None,
             response_format: dict[str, Any] | None = None,
             reasoning_effort: str | None = None) -> ChatResult:
        payload: dict[str, Any] = {
            "model": self.config.model,
            "messages": messages,
            "temperature": self.config.temperature,
            "max_tokens": max_tokens or self.config.max_tokens,
        }
        if tools:
            payload["tools"] = tools
            payload["tool_choice"] = "auto"
        if response_format:
            payload["response_format"] = response_format
        effort = reasoning_effort if reasoning_effort is not None else self.config.reasoning_effort
        if (self._supports_reasoning_effort
                and (self.config.reasoning_effort or "").lower() not in {"off", "omit", "disabled"}
                and effort
                and str(effort).lower() not in {"off", "omit", "disabled"}):
            payload["reasoning_effort"] = effort
        headers = {"Content-Type": "application/json"}
        if self.config.api_key:
            headers["Authorization"] = f"Bearer {self.config.api_key}"

        started = time.perf_counter()
        if not self._custom_transport:
            port_ok, probe_err = _is_local_port_open(self.config.base_url)
            if not port_ok:
                raise HarnessError(
                    f"LLM endpoint unreachable: {probe_err}",
                    details={
                        "base_url": self.config.base_url,
                        "model": self.config.model,
                        "fast_probe": True,
                    },
                )
        last_error: Exception | None = None
        reasoning_downgraded = False
        for attempt in range(self.config.max_transport_retries + 1):
            try:
                self.call_count += 1
                response = self._client.post("/chat/completions", json=payload, headers=headers)
            except (httpx.TransportError, httpx.TimeoutException) as exc:
                last_error = exc
                if attempt >= self.config.max_transport_retries:
                    raise HarnessError(
                        f"LLM endpoint unreachable: {exc.__class__.__name__}",
                        details={"base_url": self.config.base_url, "model": self.config.model},
                    ) from exc
                time.sleep(self.config.retry_backoff_s)
                continue
            if ("reasoning_effort" in payload
                    and not reasoning_downgraded
                    and _is_reasoning_effort_unsupported(response.status_code, response.text)):
                self._supports_reasoning_effort = False
                payload.pop("reasoning_effort", None)
                reasoning_downgraded = True
                try:
                    self.call_count += 1
                    response = self._client.post("/chat/completions", json=payload, headers=headers)
                except (httpx.TransportError, httpx.TimeoutException) as exc:
                    last_error = exc
                    if attempt >= self.config.max_transport_retries:
                        raise HarnessError(
                            f"LLM endpoint unreachable: {exc.__class__.__name__}",
                            details={"base_url": self.config.base_url, "model": self.config.model},
                        ) from exc
                    time.sleep(self.config.retry_backoff_s)
                    continue
            if response.status_code >= 500 and attempt < self.config.max_transport_retries:
                last_error = HarnessError(f"LLM endpoint returned HTTP {response.status_code}")
                time.sleep(self.config.retry_backoff_s)
                continue
            return self._decode(response, started)

        raise HarnessError("LLM request failed after retries", details={"error": str(last_error)})

    def _decode(self, response: httpx.Response, started: float) -> ChatResult:
        latency = (time.perf_counter() - started) * 1000
        if response.status_code >= 400:
            raise HarnessError(
                f"LLM endpoint returned HTTP {response.status_code}",
                details={"body": response.text[:400], "model": self.config.model},
            )
        try:
            body = response.json()
        except ValueError as exc:
            raise HarnessError("LLM endpoint returned non-JSON body") from exc
        choices = body.get("choices") or []
        if not choices:
            raise HarnessError("LLM response contained no choices", details={"body": body})
        message = choices[0].get("message") or {}
        usage = body.get("usage") or {}
        self.total_prompt_tokens += int(usage.get("prompt_tokens") or 0)
        self.total_completion_tokens += int(usage.get("completion_tokens") or 0)
        tool_calls = []
        for raw in message.get("tool_calls") or []:
            function = raw.get("function") or {}
            tool_calls.append({
                "id": raw.get("id") or f"call_{len(tool_calls)}",
                "name": function.get("name"),
                "arguments": _parse_arguments(function.get("arguments")),
            })
        return ChatResult(
            content=message.get("content"),
            tool_calls=tool_calls,
            finish_reason=choices[0].get("finish_reason"),
            usage={
                "prompt_tokens": int(usage.get("prompt_tokens") or 0),
                "completion_tokens": int(usage.get("completion_tokens") or 0),
                "total_tokens": int(usage.get("total_tokens") or 0),
            },
            latency_ms=latency,
            raw_message=message,
        )


def _is_reasoning_effort_unsupported(status_code: int, body_text: str) -> bool:
    if status_code not in {400, 422}:
        return False
    text = (body_text or "").lower()
    if "reasoning_effort" in text:
        return True
    if "reasoning" in text and any(
        token in text
        for token in ("unknown", "unrecognized", "extra_forbidden", "unexpected", "not supported", "invalid")
    ):
        return True
    return False


def _parse_arguments(raw: Any) -> dict[str, Any]:
    """Arguments arrive as a JSON string in the OpenAI protocol."""
    if raw is None:
        return {}
    if isinstance(raw, dict):
        return raw
    try:
        parsed = json_loads(raw)
        return parsed if isinstance(parsed, dict) else {"_raw": raw}
    except ValueError:
        return {"_raw": str(raw)}


def json_loads(text: str) -> Any:
    import json
    return json.loads(text)
