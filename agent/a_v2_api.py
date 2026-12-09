"""Read-only production routes for the Module D A-v2 map contract.

Vite's dev/preview adapter serves the same URLs locally. A static production
build needs the routes on an application server, so this router preserves the
existing response shape and verifies every GeoJSON against its region manifest.
"""
from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
from typing import Any

import yaml
from fastapi import APIRouter
from fastapi.responses import JSONResponse, Response


PROJECT_ROOT = Path(os.environ.get(
    "SHELTERPLAN_PROJECT_ROOT", Path(__file__).resolve().parents[1]
)).resolve()
router = APIRouter(prefix="/__a/v2", tags=["module-a-v2-readonly"])


@dataclass(frozen=True)
class Asset:
    layer_id: str
    path: str
    format: str
    description: str | None = None
    fields: tuple[str, ...] = ()
    geometry_type: str | None = None


def _region_catalog() -> list[dict[str, str]]:
    config = yaml.safe_load((PROJECT_ROOT / "configs" / "regions.yaml").read_text(encoding="utf-8")) or {}
    regions = config.get("regions") or {}
    return [
        {"id": str(region_id), "town": str(details.get("town") or region_id),
         "role": str(details.get("role") or "supplementary")}
        for region_id, details in regions.items()
        if isinstance(details, dict)
    ]


def _manifest_for(region_id: str) -> tuple[Path, dict[str, Any], dict[str, Asset]] | None:
    if not re.fullmatch(r"[a-z0-9_]+", region_id):
        return None
    if region_id not in {row["id"] for row in _region_catalog()}:
        return None
    region_dir = PROJECT_ROOT / "data" / "processed" / "regions" / region_id
    manifest_path = region_dir / "manifest.json"
    layer_manifest_path = region_dir / "layers_manifest.json"
    if not manifest_path.is_file() or not layer_manifest_path.is_file():
        return None
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    layer_manifest = json.loads(layer_manifest_path.read_text(encoding="utf-8"))
    assets: dict[str, Asset] = {}
    for row in layer_manifest.get("layers") or []:
        if not isinstance(row, dict) or not isinstance(row.get("layer_id"), str) or not isinstance(row.get("path"), str):
            continue
        assets[row["layer_id"]] = Asset(
            layer_id=row["layer_id"], path=row["path"], format=str(row.get("format") or ""),
            description=row.get("description") if isinstance(row.get("description"), str) else None,
            fields=tuple(str(value) for value in row.get("fields", [])) if isinstance(row.get("fields"), list) else (),
            geometry_type=row.get("geometry_type") if isinstance(row.get("geometry_type"), str) else None,
        )
    extra = {
        "boundary": f"data/processed/regions/{region_id}/boundary.geojson",
        "analysis_area": f"data/processed/regions/{region_id}/analysis_area.geojson",
        "shelters": f"data/processed/regions/{region_id}/shelters.geojson",
        "road_edges": f"data/processed/regions/{region_id}/map_layers/road_edges.geojson",
        "network_buffer": f"data/processed/regions/{region_id}/map_layers/network_buffer.geojson",
    }
    files = manifest.get("files") or {}
    for layer_id, asset_path in extra.items():
        if asset_path in files:
            assets[layer_id] = Asset(layer_id=layer_id, path=asset_path, format="GeoJSON")
    return region_dir, manifest, assets


def _read_verified_geojson(region_id: str, asset: Asset,
                           manifest: dict[str, Any], region_dir: Path) -> tuple[bytes, str]:
    if asset.format.lower() != "geojson":
        raise ValueError("图层不可用或不是 GeoJSON")
    normalized = asset.path.replace("\\", "/")
    prefix = f"data/processed/regions/{region_id}/"
    if not normalized.startswith(prefix) or ".." in normalized.split("/"):
        raise ValueError("图层路径未通过区域白名单检查")
    record = (manifest.get("files") or {}).get(normalized)
    if not isinstance(record, dict) or not isinstance(record.get("sha256"), str):
        raise ValueError("图层不在区域 manifest 中")
    path = (PROJECT_ROOT / normalized).resolve()
    if region_dir.resolve() not in path.parents or not path.is_file():
        raise ValueError("图层路径越界或文件缺失")
    raw = path.read_bytes()
    raw_digest = hashlib.sha256(raw).hexdigest()
    if len(raw) == record.get("bytes") and raw_digest == record["sha256"]:
        return raw, record["sha256"]

    # Match the Vite adapter and Module B's declared-CRLF reconstruction for
    # text artifacts checked out with Git's LF conversion.
    try:
        has_bom = raw.startswith(b"\xef\xbb\xbf")
        text = raw.decode("utf-8-sig")
        reconstructed = text.replace("\r\n", "\n").replace("\r", "\n").replace("\n", "\r\n").encode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError("GeoJSON is not valid UTF-8") from exc
    declared = (b"\xef\xbb\xbf" if has_bom else b"") + reconstructed
    declared_digest = hashlib.sha256(declared).hexdigest()
    if len(declared) != record.get("bytes") or declared_digest != record["sha256"]:
        raise ValueError(f"SHA-256 校验失败：{asset.layer_id}")
    return declared, record["sha256"]


@router.get("/regions", response_model=None)
def list_a_v2_regions() -> dict[str, Any] | JSONResponse:
    try:
        regions: list[dict[str, Any]] = []
        for row in _region_catalog():
            bundle = _manifest_for(row["id"])
            if not bundle:
                continue
            region_dir, manifest, assets = bundle
            quality_rel = f"data/processed/regions/{row['id']}/quality_summary.json"
            quality_path = region_dir / "quality_summary.json"
            if quality_rel not in (manifest.get("files") or {}) or not quality_path.is_file():
                continue
            quality = json.loads(quality_path.read_text(encoding="utf-8"))
            travel_matrix = quality.get("travel_matrix") or {}
            population = quality.get("population") or {}
            layers = []
            for asset in assets.values():
                available = asset.format.lower() == "geojson"
                item: dict[str, Any] = {
                    "layer_id": asset.layer_id,
                    "description": asset.description or asset.layer_id,
                    "geometry_type": asset.geometry_type or "unknown",
                    "format": asset.format,
                    "fields": list(asset.fields),
                    "available": available,
                }
                if not available:
                    item["unavailable_reason"] = "当前地图版本不直接展示 GeoTIFF"
                layers.append(item)
            regions.append({
                "region_id": row["id"], "town": row["town"], "role": row["role"],
                "data_version": manifest.get("data_version"),
                "release_status": manifest.get("release_status"),
                "data_status": quality.get("data_status"),
                "demand_nodes": travel_matrix.get("demand_nodes")
                    if travel_matrix.get("demand_nodes") is not None
                    else population.get("positive_cells"),
                "shelters": quality.get("spatial_shelters"),
                "od_rows": (quality.get("travel_matrix") or {}).get("rows"),
                "reachable_pairs": (quality.get("travel_matrix") or {}).get("reachable_pairs"),
                "population_estimate": population.get("population_sum"),
                "coverage": (quality.get("spatial_analysis") or {}).get("coverage") or {},
                "quality": {
                    "real_pilot_accepted": quality.get("real_pilot_accepted"),
                    "verdict": quality.get("verdict"),
                    "unresolved_shelters": quality.get("unresolved_shelters"),
                    "boundary_status": quality.get("boundary_status"),
                    "blockers": quality.get("blockers") or [],
                },
                "layers": layers,
            })
        return {"regions": regions}
    except (OSError, ValueError, TypeError, json.JSONDecodeError, yaml.YAMLError) as exc:
        return JSONResponse(status_code=500, content={"error": f"区域元数据读取失败: {exc}"})


@router.get("/layers/{region_id}/{layer_id}", response_model=None)
def read_a_v2_layer(region_id: str, layer_id: str) -> Response | JSONResponse:
    bundle = _manifest_for(region_id)
    if not bundle:
        return JSONResponse(status_code=404, content={"error": "未知区域或图层 ID"})
    region_dir, manifest, assets = bundle
    asset = assets.get(layer_id)
    if not asset:
        return JSONResponse(status_code=404, content={"error": "未知区域或图层 ID"})
    try:
        body, digest = _read_verified_geojson(region_id, asset, manifest, region_dir)
    except (OSError, ValueError, UnicodeDecodeError) as exc:
        return JSONResponse(status_code=409, content={"error": str(exc)})
    return Response(
        content=body,
        headers={
            "Content-Type": "application/geo+json; charset=utf-8",
            "Cache-Control": "public, max-age=3600, immutable",
            "X-ShelterPlan-Manifest-SHA256": digest,
        },
    )
