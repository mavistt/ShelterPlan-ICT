"""Local readiness and per-region version check for B, C, and Streamable MCP."""
from __future__ import annotations

import asyncio
import json
import os
from datetime import datetime, timezone
from typing import Any

import httpx
from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client


B_URL = os.environ.get("SHELTERPLAN_B_HEALTH_URL", "http://127.0.0.1:8000")
C_URL = os.environ.get("SHELTERPLAN_C_HEALTH_URL", "http://127.0.0.1:8080")
MCP_URL = os.environ.get("SHELTERPLAN_MCP_HEALTH_URL", "http://127.0.0.1:8010/mcp")


def _payload(result: Any) -> dict[str, Any]:
    structured = getattr(result, "structuredContent", None)
    if isinstance(structured, dict) and structured:
        return structured
    for item in getattr(result, "content", []) or []:
        text = getattr(item, "text", "")
        if text:
            parsed = json.loads(text)
            if isinstance(parsed, dict):
                return parsed
    return {}


async def main() -> dict[str, Any]:
    async with httpx.AsyncClient(timeout=15.0) as client:
        b_health = (await client.get(f"{B_URL}/healthz")).raise_for_status().json()
        b_caps = (await client.get(f"{B_URL}/v1/capabilities")).raise_for_status().json()
        c_health = (await client.get(f"{C_URL}/healthz")).raise_for_status().json()
        c_regions = (await client.get(f"{C_URL}/v1/regions")).raise_for_status().json()
        a_regions = (await client.get(f"{C_URL}/__a/v2/regions")).raise_for_status().json()

    b_versions = {
        str(row["region_id"]): str(row["data_version"])
        for row in b_caps.get("supported_sources", [])
        if row.get("region_id") and row.get("data_version")
    }
    c_versions = {
        str(row["region_id"]): str(row["data_version"])
        for row in c_regions.get("regions", [])
        if row.get("region_id") and row.get("data_version")
    }
    a_versions = {
        str(row["region_id"]): str(row["data_version"])
        for row in a_regions.get("regions", [])
        if row.get("region_id") and row.get("data_version")
    }
    if not b_versions or b_versions != c_versions or b_versions != a_versions:
        raise RuntimeError(
            "A/B/C region-version catalogs differ: "
            f"B={b_versions}, C={c_versions}, A-v2={a_versions}"
        )

    async with streamablehttp_client(MCP_URL) as (read, write, _):
        async with ClientSession(read, write) as session:
            await session.initialize()
            names = sorted(tool.name for tool in (await session.list_tools()).tools)
            required = {"get_capabilities", "submit_task", "get_job", "get_result"}
            if not required.issubset(names):
                raise RuntimeError(f"MCP tools missing: {sorted(required - set(names))}")
            mcp_caps = _payload(await session.call_tool("get_capabilities", {}))
            if not mcp_caps.get("ok"):
                raise RuntimeError(f"MCP get_capabilities failed: {mcp_caps}")
            mcp_region_id = str(mcp_caps.get("capabilities", {}).get("region_id") or "")
            mcp_data_version = str(mcp_caps.get("capabilities", {}).get("data_version") or "")
            if not mcp_region_id or b_versions.get(mcp_region_id) != mcp_data_version:
                raise RuntimeError(
                    "MCP configured region/version is not present in B's source catalog: "
                    f"region_id={mcp_region_id!r}, data_version={mcp_data_version!r}"
                )

    return {
        "checked_at_utc": datetime.now(timezone.utc).isoformat(),
        "status": "ok",
        "b": {"health": b_health.get("status"), "url": B_URL},
        "c": {"health": c_health.get("status"), "url": C_URL},
        "mcp": {
            "status": "initialized", "url": MCP_URL, "tools": names,
            "region_id": mcp_region_id, "data_version": mcp_data_version,
        },
        "data_status": mcp_caps.get("capabilities", {}).get("data_status"),
        "region_data_versions": b_versions,
    }


if __name__ == "__main__":
    print(json.dumps(asyncio.run(main()), ensure_ascii=False, indent=2))
