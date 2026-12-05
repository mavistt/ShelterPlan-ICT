"""Resource-parsimonious greenfield emergency shelter siting solver.

Combines Module A real 100m WorldPop demand nodes, road-network snap audit
admission (`snap_ok`), and existing active shelter baseline allocation with a
two-phase spatial micro-clustering + HiGHS mixed-integer linear program (MILP)
for joint temporary/permanent facility siting, zero-waste post-pruning, exact
fine-grid allocation, Pareto frontier scanning, and independent verification.
"""
from __future__ import annotations

from dataclasses import dataclass
import csv
import json
import math
from pathlib import Path
import re
import threading
import time
from typing import Any

import numpy as np
from scipy.optimize import Bounds, LinearConstraint, linprog, milp
from scipy.spatial import cKDTree
from scipy.sparse import coo_matrix
import yaml

from backend.engine import NUMERIC_TOLERANCE
from backend.errors import ScenarioError
from backend.models import AssignmentResult, ODEdge, PlanningInput, PlanningScenario, Shelter
from backend.storage import JsonResultStore

PROJECT_ROOT = Path(__file__).resolve().parents[1]

# Physics matching Module A walking network assumptions.
WALK_SPEED_M_PER_MIN = 66.0  # 1.1 m/s
ROAD_DETOUR_FACTOR = 1.28
ACCESS_SNAP_OVERHEAD_M = 60.0
MIN_EXISTING_SHELTER_GAP_M = 200.0
MAX_SNAP_DISTANCE_M = 200.0

# Facility unit specifications.
TEMPORARY_UNIT_CAPACITY = 1800.0
TEMPORARY_UNIT_COST = 2.0
PERMANENT_UNIT_CAPACITY = 5000.0
PERMANENT_UNIT_COST = 5.0

FACILITY_MODES = ("hybrid", "temporary", "permanent")
PARETO_DEFAULT_TARGETS = (0.60, 0.75, 0.85, 0.90, 0.96)

_BUREAU_LABELS = frozenset({
    "市教体局", "市文广旅", "市人社局", "市卫健局", "市国资委", "市住建局",
    "市应急管理局", "市城管局", "市民政局", "市政府",
})
_PREFIX_STRIP_RE = re.compile(r"^(?:广东省|中山市|石岐街道|东区街道|石岐区|东区街道办|石岐|东区)+")
_LOCALITY_COMMUNITY_RE = re.compile(r"([一-龥]{2,4}(?:社区|村|片区))")
_STRIP_TOKENS = (
    "广东省", "中山市", "中山", "石岐街道", "东区街道", "石岐区", "石岐", "东区",
    "室内应急避护场所", "室外应急避护场所", "应急避护场所", "应急避难场所",
    "应急避护中心", "避护中心", "党群服务中心办公楼", "党群服务中心",
    "办公楼", "经联社", "前广场", "室内", "室外",
)

_SPATIAL_CACHE: dict[str, "RegionSpatialData"] = {}
_SPATIAL_LOCK = threading.RLock()


@dataclass(frozen=True)
class RegionSpatialData:
    region_key: str
    region_label_zh: str
    lon0: float
    lat0: float
    cos_lat: float
    demand_ids: tuple[str, ...]
    demand_index: dict[str, int]
    demand_lon: np.ndarray
    demand_lat: np.ndarray
    demand_x: np.ndarray
    demand_y: np.ndarray
    demand_pop: np.ndarray
    snap_ok: np.ndarray
    shelter_ids: tuple[str, ...]
    shelter_lon: np.ndarray
    shelter_lat: np.ndarray
    shelter_x: np.ndarray
    shelter_y: np.ndarray
    shelter_locality: tuple[str, ...]


def _lonlat_to_xy(
    lon: np.ndarray | float,
    lat: np.ndarray | float,
    lon0: float,
    lat0: float,
    cos_lat: float,
) -> tuple[Any, Any]:
    x = (lon - lon0) * 111320.0 * cos_lat
    y = (lat - lat0) * 110540.0
    return x, y


def _xy_to_lonlat(
    x: float,
    y: float,
    lon0: float,
    lat0: float,
    cos_lat: float,
) -> tuple[float, float]:
    lon = lon0 + x / (111320.0 * cos_lat)
    lat = lat0 + y / 110540.0
    return float(lon), float(lat)


def effective_walk_catchment_m(max_walk_time_min: float) -> float:
    return max(180.0, (WALK_SPEED_M_PER_MIN * float(max_walk_time_min) - ACCESS_SNAP_OVERHEAD_M) / ROAD_DETOUR_FACTOR)


def _clean_shelter_locality(props: dict[str, Any], town_label: str) -> str:
    name_demo = str(props.get("shelter_name_demo") or props.get("shelter_name_candidate") or "").strip()
    address_demo = str(props.get("address_demo") or props.get("address_candidate") or "").strip()
    community = str(props.get("community_name") or "").strip()

    for raw_text in (name_demo, address_demo):
        stripped = raw_text
        for prefix in ("广东省", "中山市", "石岐街道", "东区街道", "石岐区", "东区"):
            stripped = stripped.replace(prefix, "")
        match = _LOCALITY_COMMUNITY_RE.search(stripped)
        if match:
            cand = match.group(1)
            if cand not in _BUREAU_LABELS and cand != town_label and not cand.startswith("街道"):
                return cand

    if community and community not in _BUREAU_LABELS and community != town_label:
        cleaned_comm = _PREFIX_STRIP_RE.sub("", community) or community
        if any(token in cleaned_comm for token in ("社区", "村", "片区")):
            return cleaned_comm
        return f"{cleaned_comm}片区"

    cleaned = name_demo
    for token in _STRIP_TOKENS:
        cleaned = cleaned.replace(token, "")
    cleaned = re.sub(r"[（(].*?[）)]", "", cleaned).strip("·-—_ \t")
    if cleaned and len(cleaned) >= 2:
        short = cleaned[:7]
        if not short.endswith(("社区", "村", "片区", "路", "街")):
            return f"{short}片区"
        return short
    return f"{town_label}片区"


def _compass_label(x: float, y: float, region_label_zh: str) -> str:
    if abs(x) < 400.0 and abs(y) < 400.0:
        return f"{region_label_zh}中心片区"
    ew = "东" if x >= 350.0 else ("西" if x <= -350.0 else "")
    ns = "北" if y >= 350.0 else ("南" if y <= -350.0 else "")
    direction = f"{ew}{ns}" or "中"
    if len(direction) == 1:
        direction = f"{direction}部"
    return f"{region_label_zh}{direction}片区"


def _resolve_region_dir(data: PlanningInput) -> tuple[Path | None, str]:
    region_id = data.region_id
    if not region_id and data.source_label.startswith("synthetic_fixture"):
        return None, "演示片区"
    try:
        module_b = yaml.safe_load((PROJECT_ROOT / "configs" / "module_b.yaml").read_text(encoding="utf-8")) or {}
        mb = module_b.get("module_b") or {}
        sources = dict(mb.get("region_source_configs") or {})
        if mb.get("region_id") and mb.get("source_config"):
            sources.setdefault(str(mb["region_id"]), mb["source_config"])
        config_rel = sources.get(str(region_id)) if region_id else mb.get("source_config")
        if config_rel:
            adapter_path = (PROJECT_ROOT / str(config_rel)).resolve()
            if adapter_path.is_file():
                adapter = yaml.safe_load(adapter_path.read_text(encoding="utf-8")) or {}
                demand_rel = (adapter.get("paths") or {}).get("demand_nodes")
                if demand_rel:
                    rdir = (PROJECT_ROOT / str(demand_rel)).resolve().parent
                    if rdir.is_dir():
                        label = {"shiqi": "石岐", "east_district": "东区"}.get(str(region_id or ""), str(region_id or "片区"))
                        return rdir, label
    except Exception:
        pass
    if region_id:
        fallback_dir = PROJECT_ROOT / "data" / "processed" / "regions" / str(region_id)
        if fallback_dir.is_dir():
            label = {"shiqi": "石岐", "east_district": "东区"}.get(str(region_id), str(region_id))
            return fallback_dir, label
    return None, "演示片区"


def _build_synthetic_spatial(data: PlanningInput) -> RegionSpatialData:
    n_demands = len(data.demands)
    n_shelters = len(data.shelters)
    lon0, lat0 = 113.38, 22.52
    cos_lat = math.cos(math.radians(lat0))
    cols = max(1, int(math.ceil(math.sqrt(max(1, n_demands)))))
    d_ids = tuple(d.demand_id for d in data.demands)
    d_x = np.array([(idx % cols) * 180.0 - (cols * 90.0) for idx in range(n_demands)], dtype=float)
    d_y = np.array([(idx // cols) * 180.0 - (cols * 90.0) for idx in range(n_demands)], dtype=float)
    d_lon = lon0 + d_x / (111320.0 * cos_lat)
    d_lat = lat0 + d_y / 110540.0
    d_pop = np.array([float(d.pop_est) for d in data.demands], dtype=float)
    snap_blocked = {e.demand_id for e in data.od_edges if e.reason == "demand_snap_too_far"}
    snap_ok = np.array([did not in snap_blocked for did in d_ids], dtype=bool)
    s_ids = tuple(s.shelter_id for s in data.shelters)
    s_x = np.array([((idx % max(1, cols)) * 450.0) - 300.0 for idx in range(n_shelters)], dtype=float)
    s_y = np.array([((idx // max(1, cols)) * 450.0) - 300.0 for idx in range(n_shelters)], dtype=float)
    s_lon = lon0 + s_x / (111320.0 * cos_lat)
    s_lat = lat0 + s_y / 110540.0
    localities = tuple(f"演示社区{idx + 1}" for idx in range(n_shelters))
    return RegionSpatialData(
        region_key=f"synthetic:{data.data_version}:{n_demands}:{n_shelters}",
        region_label_zh="演示片区",
        lon0=lon0,
        lat0=lat0,
        cos_lat=cos_lat,
        demand_ids=d_ids,
        demand_index={did: i for i, did in enumerate(d_ids)},
        demand_lon=d_lon,
        demand_lat=d_lat,
        demand_x=d_x,
        demand_y=d_y,
        demand_pop=d_pop,
        snap_ok=snap_ok,
        shelter_ids=s_ids,
        shelter_lon=s_lon,
        shelter_lat=s_lat,
        shelter_x=s_x,
        shelter_y=s_y,
        shelter_locality=localities,
    )


def load_region_spatial(data: PlanningInput) -> RegionSpatialData:
    """Load and cache real Module A spatial geometry + snap audit per region."""
    cache_key = f"{data.region_id or 'legacy'}|{data.data_version}|{len(data.demands)}|{len(data.shelters)}"
    with _SPATIAL_LOCK:
        cached = _SPATIAL_CACHE.get(cache_key)
        if cached is not None:
            return cached

    region_dir, region_label_zh = _resolve_region_dir(data)
    if region_dir is None or not (region_dir / "demand_nodes.geojson").is_file():
        spatial = _build_synthetic_spatial(data)
        with _SPATIAL_LOCK:
            _SPATIAL_CACHE[cache_key] = spatial
        return spatial

    demand_raw = json.loads((region_dir / "demand_nodes.geojson").read_text(encoding="utf-8"))
    coords_by_did: dict[str, tuple[float, float]] = {}
    for feat in demand_raw.get("features") or []:
        props = feat.get("properties") or {}
        coords = (feat.get("geometry") or {}).get("coordinates") or []
        did = str(props.get("demand_id") or "")
        if did and len(coords) >= 2:
            coords_by_did[did] = (float(coords[0]), float(coords[1]))

    snap_by_did: dict[str, bool] = {}
    audit_path = region_dir / "demand_snap_audit.csv"
    if audit_path.is_file():
        with audit_path.open("r", encoding="utf-8-sig", newline="") as handle:
            for row in csv.DictReader(handle):
                did = str(row.get("demand_id") or "")
                if not did:
                    continue
                ok_flag = str(row.get("snap_ok", "")).strip().lower() in {"true", "1", "yes"}
                try:
                    snap_dist = float(row.get("snap_distance_m", "inf"))
                except (TypeError, ValueError):
                    snap_dist = float("inf")
                snap_by_did[did] = bool(ok_flag and snap_dist <= MAX_SNAP_DISTANCE_M + 1e-6)
    else:
        blocked = {e.demand_id for e in data.od_edges if e.reason == "demand_snap_too_far"}
        for d in data.demands:
            snap_by_did[d.demand_id] = d.demand_id not in blocked

    shelters_path = region_dir / "map_layers" / "shelter_capacity.geojson"
    if not shelters_path.is_file():
        shelters_path = region_dir / "shelters.geojson"
    shelter_raw = json.loads(shelters_path.read_text(encoding="utf-8"))
    town_full = {"石岐": "石岐街道", "东区": "东区街道"}.get(region_label_zh, region_label_zh)
    shelter_meta: dict[str, tuple[float, float, str]] = {}
    for feat in shelter_raw.get("features") or []:
        props = feat.get("properties") or {}
        coords = (feat.get("geometry") or {}).get("coordinates") or []
        sid = str(props.get("shelter_id") or "")
        if sid and len(coords) >= 2:
            locality = _clean_shelter_locality(props, town_full)
            shelter_meta[sid] = (float(coords[0]), float(coords[1]), locality)

    d_ids = tuple(d.demand_id for d in data.demands)
    n_demands = len(d_ids)
    d_lon = np.empty(n_demands, dtype=float)
    d_lat = np.empty(n_demands, dtype=float)
    d_pop = np.empty(n_demands, dtype=float)
    snap_ok = np.empty(n_demands, dtype=bool)
    fallback_lon, fallback_lat = (
        next(iter(coords_by_did.values())) if coords_by_did else (113.38, 22.52)
    )
    for idx, node in enumerate(data.demands):
        lon, lat = coords_by_did.get(node.demand_id, (fallback_lon, fallback_lat))
        d_lon[idx] = lon
        d_lat[idx] = lat
        d_pop[idx] = float(node.pop_est)
        snap_ok[idx] = bool(snap_by_did.get(node.demand_id, False))

    lon0 = float(np.mean(d_lon)) if n_demands else 113.38
    lat0 = float(np.mean(d_lat)) if n_demands else 22.52
    cos_lat = math.cos(math.radians(lat0))
    d_x, d_y = _lonlat_to_xy(d_lon, d_lat, lon0, lat0, cos_lat)

    s_ids = tuple(s.shelter_id for s in data.shelters)
    n_shelters = len(s_ids)
    s_lon = np.empty(n_shelters, dtype=float)
    s_lat = np.empty(n_shelters, dtype=float)
    s_loc: list[str] = []
    for idx, shelter in enumerate(data.shelters):
        lon, lat, loc = shelter_meta.get(shelter.shelter_id, (lon0, lat0, f"{region_label_zh}片区"))
        s_lon[idx] = lon
        s_lat[idx] = lat
        s_loc.append(loc)
    s_x, s_y = _lonlat_to_xy(s_lon, s_lat, lon0, lat0, cos_lat)

    spatial = RegionSpatialData(
        region_key=cache_key,
        region_label_zh=region_label_zh,
        lon0=lon0,
        lat0=lat0,
        cos_lat=cos_lat,
        demand_ids=d_ids,
        demand_index={did: i for i, did in enumerate(d_ids)},
        demand_lon=d_lon,
        demand_lat=d_lat,
        demand_x=d_x,
        demand_y=d_y,
        demand_pop=d_pop,
        snap_ok=snap_ok,
        shelter_ids=s_ids,
        shelter_lon=s_lon,
        shelter_lat=s_lat,
        shelter_x=s_x,
        shelter_y=s_y,
        shelter_locality=tuple(s_loc),
    )
    with _SPATIAL_LOCK:
        _SPATIAL_CACHE[cache_key] = spatial
    return spatial


def _cluster_residual_demand(
    fine_x: np.ndarray,
    fine_y: np.ndarray,
    fine_u: np.ndarray,
    walk_radius_m: float,
    target_clusters: int = 240,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Aggregate fine 100m residual demand nodes into compact spatial micro-clusters."""
    n_nodes = len(fine_u)
    if n_nodes == 0:
        return (
            np.empty(0, dtype=float),
            np.empty(0, dtype=float),
            np.empty(0, dtype=float),
            np.empty(0, dtype=int),
        )

    span_x = float(np.max(fine_x) - np.min(fine_x)) + 1.0
    span_y = float(np.max(fine_y) - np.min(fine_y)) + 1.0
    area = max(1.0, span_x * span_y)
    ideal_cell = math.sqrt(area / max(140.0, float(target_clusters) * 1.45))
    max_cell = max(200.0, walk_radius_m * 0.62)
    cell_m = max(180.0, min(max_cell, max(230.0, min(600.0, ideal_cell))))

    min_x = float(np.min(fine_x))
    min_y = float(np.min(fine_y))

    for _ in range(5):
        gx = np.floor((fine_x - min_x) / cell_m).astype(np.int64)
        gy = np.floor((fine_y - min_y) / cell_m).astype(np.int64)
        keys = gx * 1_000_000 + gy
        uniq, inv = np.unique(keys, return_inverse=True)
        if len(uniq) <= int(target_clusters * 1.35) or cell_m >= max_cell:
            break
        cell_m = min(max_cell, cell_m * 1.25)

    n_clusters = len(uniq)
    c_u = np.bincount(inv, weights=fine_u, minlength=n_clusters)
    c_wx = np.bincount(inv, weights=fine_x * fine_u, minlength=n_clusters)
    c_wy = np.bincount(inv, weights=fine_y * fine_u, minlength=n_clusters)
    safe_u = np.where(c_u > 1e-12, c_u, 1.0)
    c_x = c_wx / safe_u
    c_y = c_wy / safe_u
    return c_x, c_y, c_u, inv


def _generate_candidates(
    c_x: np.ndarray,
    c_y: np.ndarray,
    c_u: np.ndarray,
    active_sx: np.ndarray,
    active_sy: np.ndarray,
    walk_radius_m: float,
    facility_mode: str,
    n_fine_residual: int = 0,
) -> tuple[np.ndarray, np.ndarray]:
    """Vectorized capacitated candidate seeding (>= 200m from active shelters)."""
    n_clusters = len(c_u)
    if n_clusters == 0:
        return np.empty(0, dtype=float), np.empty(0, dtype=float)

    c_coords = np.column_stack([c_x, c_y])
    eligible = np.ones(n_clusters, dtype=bool)
    if len(active_sx) > 0:
        shelter_tree = cKDTree(np.column_stack([active_sx, active_sy]))
        dists, _ = shelter_tree.query(c_coords, k=1)
        eligible = dists >= MIN_EXISTING_SHELTER_GAP_M - 1e-6

    eligible_indices = np.flatnonzero(eligible)
    if len(eligible_indices) == 0:
        eligible_indices = np.arange(n_clusters, dtype=int)

    n_elig = len(eligible_indices)
    total_residual = float(np.sum(c_u))
    unit_cap = (
        TEMPORARY_UNIT_CAPACITY if facility_mode == "temporary"
        else (2200.0 if facility_mode == "hybrid" else PERMANENT_UNIT_CAPACITY)
    )
    cap_needed = int(math.ceil(total_residual / max(1.0, unit_cap)))
    pop_area_m2 = max(1.0, float(n_fine_residual or n_clusters) * 7900.0)
    circle_area_m2 = max(1.0, math.pi * walk_radius_m * walk_radius_m)
    geo_needed = int(math.ceil((pop_area_m2 / circle_area_m2) * 1.45))
    max_candidates = min(
        n_elig,
        max(95, min(320, max(int(cap_needed * 1.55) + 28, int(geo_needed * 1.15) + 12))),
    )

    cluster_tree = cKDTree(c_coords)
    nbrs_per_elig = cluster_tree.query_ball_point(c_coords[eligible_indices], r=walk_radius_m)

    # Sparse adjacency matrix (n_elig x n_clusters) for O(nnz) vectorized catchment scoring.
    adj_rows: list[int] = []
    adj_cols: list[int] = []
    sorted_nbrs: list[np.ndarray] = []
    for pos, nbrs in enumerate(nbrs_per_elig):
        ci = eligible_indices[pos]
        arr = np.asarray(nbrs, dtype=int)
        if len(arr) > 1:
            dx = c_x[arr] - c_x[ci]
            dy = c_y[arr] - c_y[ci]
            arr = arr[np.argsort(dx * dx + dy * dy)]
        sorted_nbrs.append(arr)
        if len(arr):
            adj_rows.extend([pos] * len(arr))
            adj_cols.extend(arr.tolist())

    adj = coo_matrix(
        (np.ones(len(adj_rows), dtype=float), (adj_rows, adj_cols)),
        shape=(n_elig, n_clusters),
    ).tocsr()
    raw_potential = np.asarray(adj @ c_u, dtype=float)

    base_sep = max(135.0, min(230.0, walk_radius_m * 0.27))
    core_sep = max(85.0, min(135.0, walk_radius_m * 0.16))
    elig_x = c_x[eligible_indices]
    elig_y = c_y[eligible_indices]

    selected_elig_pos: list[int] = []
    selected_mask = np.zeros(n_elig, dtype=bool)
    min_dist_sq_to_sel = np.full(n_elig, np.inf, dtype=float)
    rem_u = c_u.copy()

    # Phase 1: capacitated greedy seeding using vectorized matrix-vector scoring.
    phase1_limit = min(max_candidates, max(70, int(max_candidates * 0.86)))
    for _ in range(phase1_limit):
        if float(np.sum(rem_u)) <= 10.0:
            break
        avails = np.asarray(adj @ rem_u, dtype=float)
        avails[selected_mask] = -1.0
        req_sep_sq = np.where(avails >= unit_cap * 0.85, core_sep * core_sep, base_sep * base_sep)
        spaced = avails.copy()
        spaced[min_dist_sq_to_sel < req_sep_sq] = -1.0
        best_pos = int(np.argmax(spaced))
        if spaced[best_pos] <= 10.0:
            best_pos = int(np.argmax(avails))
            if avails[best_pos] <= 10.0:
                break
        selected_mask[best_pos] = True
        selected_elig_pos.append(best_pos)
        dx = elig_x - elig_x[best_pos]
        dy = elig_y - elig_y[best_pos]
        np.minimum(min_dist_sq_to_sel, dx * dx + dy * dy, out=min_dist_sq_to_sel)

        # Absorb up to unit_cap from nearest clusters in catchment.
        rem_cap = unit_cap
        for c_idx in sorted_nbrs[best_pos]:
            if rem_cap <= 1e-6:
                break
            take = min(float(rem_u[c_idx]), rem_cap)
            if take > 0.0:
                rem_u[c_idx] -= take
                rem_cap -= take

    # Phase 2: add alternative high-potential sites for MILP flexibility.
    alt_sep_sq = (base_sep * 0.72) ** 2
    for pos in np.argsort(-raw_potential):
        if len(selected_elig_pos) >= max_candidates:
            break
        pos_int = int(pos)
        if selected_mask[pos_int] or raw_potential[pos_int] <= 100.0:
            continue
        if min_dist_sq_to_sel[pos_int] < alt_sep_sq:
            continue
        selected_mask[pos_int] = True
        selected_elig_pos.append(pos_int)
        dx = elig_x - elig_x[pos_int]
        dy = elig_y - elig_y[pos_int]
        np.minimum(min_dist_sq_to_sel, dx * dx + dy * dy, out=min_dist_sq_to_sel)

    chosen_clusters = eligible_indices[selected_elig_pos]
    return c_x[chosen_clusters].copy(), c_y[chosen_clusters].copy()


@dataclass
class _ClusterCandidateGraph:
    n_clusters: int
    n_candidates: int
    c_u: np.ndarray
    edge_c: np.ndarray
    edge_j: np.ndarray
    edge_avail: np.ndarray
    edge_time: np.ndarray
    cand_edges: list[list[tuple[int, float, float]]]
    max_coverable_demand: float


def _build_cluster_candidate_graph(
    fine_x: np.ndarray,
    fine_y: np.ndarray,
    fine_u: np.ndarray,
    fine_cluster: np.ndarray,
    c_u: np.ndarray,
    cand_x: np.ndarray,
    cand_y: np.ndarray,
    walk_radius_m: float,
) -> _ClusterCandidateGraph:
    """Compute exact fine-grid-backed cluster-to-candidate capacities and walk times."""
    n_clusters = len(c_u)
    n_candidates = len(cand_x)
    if n_clusters == 0 or n_candidates == 0 or len(fine_u) == 0:
        return _ClusterCandidateGraph(
            n_clusters=n_clusters,
            n_candidates=n_candidates,
            c_u=c_u,
            edge_c=np.empty(0, dtype=int),
            edge_j=np.empty(0, dtype=int),
            edge_avail=np.empty(0, dtype=float),
            edge_time=np.empty(0, dtype=float),
            cand_edges=[[] for _ in range(n_candidates)],
            max_coverable_demand=0.0,
        )

    fine_tree = cKDTree(np.column_stack([fine_x, fine_y]))
    cand_coords = np.column_stack([cand_x, cand_y])
    fine_nbrs_list = fine_tree.query_ball_point(cand_coords, r=walk_radius_m)

    covered_fine = np.zeros(len(fine_u), dtype=bool)
    edge_c_list: list[int] = []
    edge_j_list: list[int] = []
    edge_avail_list: list[float] = []
    edge_time_list: list[float] = []
    cand_edges: list[list[tuple[int, float, float]]] = [[] for _ in range(n_candidates)]

    for j, fine_idx in enumerate(fine_nbrs_list):
        if not fine_idx:
            continue
        idx_arr = np.asarray(fine_idx, dtype=int)
        covered_fine[idx_arr] = True
        dx = fine_x[idx_arr] - cand_x[j]
        dy = fine_y[idx_arr] - cand_y[j]
        dists = np.sqrt(dx * dx + dy * dy)
        times = (dists * ROAD_DETOUR_FACTOR + ACCESS_SNAP_OVERHEAD_M) / WALK_SPEED_M_PER_MIN
        u_vals = fine_u[idx_arr]
        cl_vals = fine_cluster[idx_arr]

        uniq_c, inv = np.unique(cl_vals, return_inverse=True)
        avail = np.bincount(inv, weights=u_vals, minlength=len(uniq_c))
        wtime = np.bincount(inv, weights=u_vals * times, minlength=len(uniq_c))
        local_list: list[tuple[int, float, float]] = []
        for k, cid in enumerate(uniq_c):
            a = float(avail[k])
            if a <= 1e-9:
                continue
            t = float(wtime[k] / a)
            edge_c_list.append(int(cid))
            edge_j_list.append(j)
            edge_avail_list.append(a)
            edge_time_list.append(t)
            local_list.append((int(cid), a, t))
        # Sort candidate edges by ascending walk time for clean greedy absorption.
        local_list.sort(key=lambda item: item[2])
        cand_edges[j] = local_list

    return _ClusterCandidateGraph(
        n_clusters=n_clusters,
        n_candidates=n_candidates,
        c_u=c_u,
        edge_c=np.asarray(edge_c_list, dtype=int),
        edge_j=np.asarray(edge_j_list, dtype=int),
        edge_avail=np.asarray(edge_avail_list, dtype=float),
        edge_time=np.asarray(edge_time_list, dtype=float),
        cand_edges=cand_edges,
        max_coverable_demand=float(np.sum(fine_u[covered_fine])),
    )


def _selection_cost(selected: list[tuple[int, str]]) -> float:
    return sum(
        PERMANENT_UNIT_COST if ftype == "permanent" else TEMPORARY_UNIT_COST
        for _, ftype in selected
    )


def _greedy_siting_constructive(
    graph: _ClusterCandidateGraph,
    added_target: float,
    facility_mode: str,
    budget_units: float | None,
    max_new_sites: int | None,
) -> tuple[list[tuple[int, str]], float]:
    """Capacity-aware cost-efficiency greedy constructive siting."""
    if added_target <= 1e-6 or graph.n_candidates == 0 or len(graph.edge_avail) == 0:
        return [], 0.0
    rem_c = graph.c_u.copy()
    used: set[int] = set()
    chosen: list[tuple[int, str]] = []
    spent = 0.0
    served = 0.0
    allowed_types = (
        ("permanent", "temporary") if facility_mode == "hybrid"
        else (facility_mode,)
    )

    while served + 1e-6 < added_target:
        if max_new_sites is not None and len(chosen) >= max_new_sites:
            break
        remaining_need = max(0.0, added_target - served)
        best_key: tuple[float, float, float] | None = None
        best_pick: tuple[int, str, float] | None = None

        for j in range(graph.n_candidates):
            if j in used or not graph.cand_edges[j]:
                continue
            avail_total = 0.0
            for c_idx, avail, _t in graph.cand_edges[j]:
                avail_total += min(float(rem_c[c_idx]), avail)
            if avail_total <= 1e-6:
                continue
            for ftype in allowed_types:
                cap = PERMANENT_UNIT_CAPACITY if ftype == "permanent" else TEMPORARY_UNIT_CAPACITY
                cost = PERMANENT_UNIT_COST if ftype == "permanent" else TEMPORARY_UNIT_COST
                if budget_units is not None and spent + cost > budget_units + 1e-9:
                    continue
                gain = min(avail_total, cap, remaining_need)
                if gain <= 1e-6:
                    continue
                # Cost efficiency (persons served per unit cost) naturally selects permanent (1000/u)
                # in dense cores and temporary (900/u) in medium/fringe pockets & tail gaps.
                eff = gain / cost
                util = gain / cap
                key = (eff, util, gain)
                if best_key is None or key > best_key:
                    best_key = key
                    best_pick = (j, ftype, cap)
        if best_pick is None:
            break
        j_sel, ftype_sel, cap_sel = best_pick
        used.add(j_sel)
        chosen.append((j_sel, ftype_sel))
        spent += PERMANENT_UNIT_COST if ftype_sel == "permanent" else TEMPORARY_UNIT_COST
        rem_cap = cap_sel
        for c_idx, avail, _t in graph.cand_edges[j_sel]:
            if rem_cap <= 1e-9:
                break
            take = min(float(rem_c[c_idx]), avail, rem_cap)
            if take > 0.0:
                rem_c[c_idx] -= take
                rem_cap -= take
                served += take

    return chosen, served


def _solve_cluster_milp(
    graph: _ClusterCandidateGraph,
    added_target: float,
    facility_mode: str,
    *,
    budget_units: float | None = None,
    max_new_sites: int | None = None,
    time_limit_s: float = 0.60,
    mip_rel_gap: float = 0.015,
) -> tuple[list[tuple[int, str]], str, bool]:
    """Solve joint temporary/permanent siting via HiGHS MILP with constructive warm bound."""
    if added_target <= 1e-6 or graph.n_candidates == 0 or len(graph.edge_avail) == 0:
        return [], "OPTIMAL", True

    if budget_units is not None:
        min_cost = TEMPORARY_UNIT_COST if facility_mode != "permanent" else PERMANENT_UNIT_COST
        if budget_units + 1e-9 < min_cost:
            return [], "OPTIMAL", True
    if max_new_sites is not None and max_new_sites <= 0:
        return [], "OPTIMAL", True

    effective_target = min(float(added_target), graph.max_coverable_demand)
    if effective_target <= 1e-6:
        return [], "OPTIMAL", True

    # Constructive cost-efficiency baseline (gives guaranteed feasible upper bound & active pool).
    greedy_sel, greedy_served = _greedy_siting_constructive(
        graph, effective_target, facility_mode, budget_units, max_new_sites,
    )
    if facility_mode == "hybrid":
        # Since temporary-only is a valid subset of hybrid, compare against it too so hybrid
        # never pays more than temporary-only on medium-density districts.
        temp_sel, temp_served = _greedy_siting_constructive(
            graph, effective_target, "temporary", budget_units, max_new_sites,
        )
        if temp_sel:
            g_hit = greedy_served + 5.0 >= effective_target
            t_hit = temp_served + 5.0 >= effective_target
            if (t_hit and not g_hit) or (
                t_hit == g_hit
                and (
                    (t_hit and _selection_cost(temp_sel) < _selection_cost(greedy_sel) - 1e-6)
                    or (not t_hit and temp_served > greedy_served + 5.0)
                )
            ):
                greedy_sel, greedy_served = temp_sel, temp_served
    greedy_cost = _selection_cost(greedy_sel)
    greedy_hit_target = greedy_served + 5.0 >= effective_target

    # If the required site set is very large (e.g. >145 sites on huge districts), skip the
    # truncated MILP so we never drop valid greedy sites and stay strictly within latency budget.
    if len(greedy_sel) > 145:
        return greedy_sel, "FEASIBLE", False

    # Select compact candidate subset for MILP (always includes all greedy candidates + top alternates).
    cand_potential = np.array(
        [sum(a for _c, a, _t in graph.cand_edges[j]) for j in range(graph.n_candidates)],
        dtype=float,
    )
    max_milp_cands = max(len(greedy_sel) + 18, 72)
    max_milp_cands = min(graph.n_candidates, max(len(greedy_sel), min(160, max_milp_cands)))
    if graph.n_candidates <= max_milp_cands:
        active_j = list(range(graph.n_candidates))
    else:
        chosen_set = {j for j, _ in greedy_sel}
        active_j = sorted(chosen_set)
        for j in np.argsort(-cand_potential):
            if len(active_j) >= max_milp_cands:
                break
            ji = int(j)
            if ji not in chosen_set and cand_potential[ji] > 1e-6:
                chosen_set.add(ji)
                active_j.append(ji)
        active_j.sort()

    j_to_local = {orig_j: local_idx for local_idx, orig_j in enumerate(active_j)}
    m = len(active_j)

    sub_edge_c: list[int] = []
    sub_edge_j: list[int] = []
    sub_edge_avail: list[float] = []
    sub_edge_time: list[float] = []
    for local_j, orig_j in enumerate(active_j):
        for c_idx, avail, wtime in graph.cand_edges[orig_j]:
            sub_edge_c.append(c_idx)
            sub_edge_j.append(local_j)
            sub_edge_avail.append(avail)
            sub_edge_time.append(wtime)

    e = len(sub_edge_avail)
    if e == 0:
        return greedy_sel, "FEASIBLE", False

    sub_avail_arr = np.asarray(sub_edge_avail, dtype=float)
    sub_time_arr = np.asarray(sub_edge_time, dtype=float)

    # Determine whether we can use a clean hard target constraint (tighter LP!) or need shortfall slack.
    use_shortfall = (
        not greedy_hit_target
        or budget_units is not None
        or max_new_sites is not None
    )

    n_vars = 2 * m + e + (1 if use_shortfall else 0)
    s_idx = 2 * m + e if use_shortfall else -1

    c = np.zeros(n_vars, dtype=float)
    c[:m] = TEMPORARY_UNIT_COST + 0.02
    c[m:2 * m] = PERMANENT_UNIT_COST + 0.02
    c[2 * m:2 * m + e] = 1e-5 * sub_time_arr
    if use_shortfall:
        # Moderate penalty: 0.025/person -> 40 persons = 1 cost unit (20x permanent cost/person).
        c[s_idx] = 0.025

    integrality = np.zeros(n_vars, dtype=int)
    integrality[:2 * m] = 1

    lb = np.zeros(n_vars, dtype=float)
    ub = np.empty(n_vars, dtype=float)
    ub[:m] = 0.0 if facility_mode == "permanent" else 1.0
    ub[m:2 * m] = 0.0 if facility_mode == "temporary" else 1.0
    ub[2 * m:2 * m + e] = sub_avail_arr
    if use_shortfall:
        ub[s_idx] = effective_target

    # Compress touched clusters for compact constraint rows.
    touched_c, local_c = np.unique(np.asarray(sub_edge_c, dtype=int), return_inverse=True)
    n_tc = len(touched_c)

    rows: list[int] = []
    cols: list[int] = []
    vals: list[float] = []
    lhs: list[float] = []
    rhs: list[float] = []
    row_cursor = 0

    # 1. Mutual exclusivity per candidate site (hybrid).
    if facility_mode == "hybrid":
        for lj in range(m):
            rows.extend((row_cursor, row_cursor))
            cols.extend((lj, m + lj))
            vals.extend((1.0, 1.0))
            lhs.append(-np.inf)
            rhs.append(1.0)
            row_cursor += 1

    # 2. Cluster demand conservation: sum_j f_{c,j} <= c_u[c].
    cluster_base = row_cursor
    for k in range(e):
        rows.append(cluster_base + int(local_c[k]))
        cols.append(2 * m + k)
        vals.append(1.0)
    lhs.extend([-np.inf] * n_tc)
    rhs.extend([float(graph.c_u[int(cid)]) for cid in touched_c])
    row_cursor += n_tc

    # 3. Candidate capacity coupling: sum_c f_{c,j} - C_t*y_t - C_p*y_p <= 0.
    cap_base = row_cursor
    for k in range(e):
        rows.append(cap_base + sub_edge_j[k])
        cols.append(2 * m + k)
        vals.append(1.0)
    for lj in range(m):
        if facility_mode != "permanent":
            rows.append(cap_base + lj)
            cols.append(lj)
            vals.append(-TEMPORARY_UNIT_CAPACITY)
        if facility_mode != "temporary":
            rows.append(cap_base + lj)
            cols.append(m + lj)
            vals.append(-PERMANENT_UNIT_CAPACITY)
    lhs.extend([-np.inf] * m)
    rhs.extend([0.0] * m)
    row_cursor += m

    # 4. Target served demand constraint.
    for k in range(e):
        rows.append(row_cursor)
        cols.append(2 * m + k)
        vals.append(1.0)
    if use_shortfall:
        rows.append(row_cursor)
        cols.append(s_idx)
        vals.append(1.0)
    lhs.append(effective_target)
    rhs.append(np.inf)
    row_cursor += 1

    # 5. Upper-bound cost cut (budget_units OR greedy upper bound when unconstrained target hit).
    cost_cap: float | None = budget_units
    if cost_cap is None and not use_shortfall and greedy_hit_target and greedy_cost > 0:
        cost_cap = greedy_cost
    if cost_cap is not None:
        for lj in range(m):
            if facility_mode != "permanent":
                rows.append(row_cursor)
                cols.append(lj)
                vals.append(TEMPORARY_UNIT_COST)
            if facility_mode != "temporary":
                rows.append(row_cursor)
                cols.append(m + lj)
                vals.append(PERMANENT_UNIT_COST)
        lhs.append(-np.inf)
        rhs.append(float(cost_cap) + 1e-6)
        row_cursor += 1

    # 6. Optional max_new_sites constraint.
    if max_new_sites is not None:
        for lj in range(m):
            if facility_mode != "permanent":
                rows.append(row_cursor)
                cols.append(lj)
                vals.append(1.0)
            if facility_mode != "temporary":
                rows.append(row_cursor)
                cols.append(m + lj)
                vals.append(1.0)
        lhs.append(-np.inf)
        rhs.append(float(max_new_sites))
        row_cursor += 1

    a_mat = coo_matrix((vals, (rows, cols)), shape=(row_cursor, n_vars)).tocsc()
    constraints = LinearConstraint(a_mat, np.asarray(lhs, dtype=float), np.asarray(rhs, dtype=float))
    res = milp(
        c=c,
        integrality=integrality,
        bounds=Bounds(lb, ub),
        constraints=constraints,
        options={"time_limit": max(0.08, float(time_limit_s)), "mip_rel_gap": float(mip_rel_gap)},
    )

    if res.x is None:
        return greedy_sel, "FEASIBLE", False

    x = res.x
    milp_sel: list[tuple[int, str]] = []
    for lj in range(m):
        y_t = float(x[lj])
        y_p = float(x[m + lj])
        if y_p > 0.5:
            milp_sel.append((active_j[lj], "permanent"))
        elif y_t > 0.5:
            milp_sel.append((active_j[lj], "temporary"))

    milp_served = float(np.sum(x[2 * m:2 * m + e]))
    milp_cost = _selection_cost(milp_sel)
    proven = int(getattr(res, "status", -1)) == 0

    # Keep the strictly superior plan between HiGHS MILP and constructive greedy.
    if greedy_sel:
        if use_shortfall:
            if milp_served + 5.0 < greedy_served:
                return greedy_sel, "FEASIBLE", False
            if abs(milp_served - greedy_served) <= 5.0 and milp_cost > greedy_cost + 1e-6:
                return greedy_sel, "FEASIBLE", False
        else:
            if milp_served + 5.0 < effective_target or milp_cost > greedy_cost + 1e-6:
                return greedy_sel, "FEASIBLE", False

    return milp_sel, ("OPTIMAL" if proven else "FEASIBLE"), proven


@dataclass
class _FineAllocation:
    total_new_served: float
    total_new_walk_weighted: float
    site_served: np.ndarray
    site_covered_nodes: np.ndarray
    node_new_served: np.ndarray
    max_edge_dist_m: float


def _allocate_fine_grid(
    fine_x: np.ndarray,
    fine_y: np.ndarray,
    fine_u: np.ndarray,
    site_x: np.ndarray,
    site_y: np.ndarray,
    site_cap: np.ndarray,
    walk_radius_m: float,
    *,
    fine_tree: cKDTree | None = None,
) -> _FineAllocation:
    """Exact fine-grid LP allocation of residual 100m snap_ok demand to proposed sites."""
    n_sites = len(site_cap)
    n_fine = len(fine_u)
    if n_sites == 0 or n_fine == 0:
        return _FineAllocation(
            total_new_served=0.0,
            total_new_walk_weighted=0.0,
            site_served=np.zeros(n_sites, dtype=float),
            site_covered_nodes=np.zeros(n_sites, dtype=int),
            node_new_served=np.zeros(n_fine, dtype=float),
            max_edge_dist_m=0.0,
        )

    tree = fine_tree if fine_tree is not None else cKDTree(np.column_stack([fine_x, fine_y]))
    site_coords = np.column_stack([site_x, site_y])
    nbrs_per_site = tree.query_ball_point(site_coords, r=walk_radius_m)

    edge_i_parts: list[np.ndarray] = []
    edge_j_parts: list[np.ndarray] = []
    edge_dist_parts: list[np.ndarray] = []
    for j, nbrs in enumerate(nbrs_per_site):
        if not nbrs:
            continue
        idx_arr = np.asarray(nbrs, dtype=int)
        dx = fine_x[idx_arr] - site_x[j]
        dy = fine_y[idx_arr] - site_y[j]
        dists = np.sqrt(dx * dx + dy * dy)
        edge_i_parts.append(idx_arr)
        edge_j_parts.append(np.full(len(idx_arr), j, dtype=int))
        edge_dist_parts.append(dists)

    if not edge_i_parts:
        return _FineAllocation(
            total_new_served=0.0,
            total_new_walk_weighted=0.0,
            site_served=np.zeros(n_sites, dtype=float),
            site_covered_nodes=np.zeros(n_sites, dtype=int),
            node_new_served=np.zeros(n_fine, dtype=float),
            max_edge_dist_m=0.0,
        )

    edge_i = np.concatenate(edge_i_parts)
    edge_j = np.concatenate(edge_j_parts)
    edge_dist = np.concatenate(edge_dist_parts)
    n_edges = len(edge_i)
    edge_time = (edge_dist * ROAD_DETOUR_FACTOR + ACCESS_SNAP_OVERHEAD_M) / WALK_SPEED_M_PER_MIN

    touched_nodes, local_i = np.unique(edge_i, return_inverse=True)
    n_touched = len(touched_nodes)
    touched_u = fine_u[touched_nodes]

    c = -1.0 + 1e-4 * edge_time
    row_idx = np.concatenate([local_i, n_touched + edge_j])
    col_idx = np.concatenate([np.arange(n_edges), np.arange(n_edges)])
    data_vals = np.ones(2 * n_edges, dtype=float)
    a_ub = coo_matrix((data_vals, (row_idx, col_idx)), shape=(n_touched + n_sites, n_edges)).tocsr()
    b_ub = np.concatenate([touched_u, site_cap])

    lp = linprog(
        c=c,
        A_ub=a_ub,
        b_ub=b_ub,
        bounds=(0.0, None),
        method="highs",
        options={"time_limit": 2.0},
    )
    if lp.x is None:
        flows = np.zeros(n_edges, dtype=float)
        rem_u = touched_u.copy()
        rem_cap = site_cap.copy()
        for k in np.argsort(edge_dist):
            li = int(local_i[k])
            sj = int(edge_j[k])
            take = min(float(rem_u[li]), float(rem_cap[sj]))
            if take > 1e-12:
                flows[k] = take
                rem_u[li] -= take
                rem_cap[sj] -= take
    else:
        flows = np.maximum(0.0, lp.x)

    site_served = np.bincount(edge_j, weights=flows, minlength=n_sites)
    active_edge = flows > 1e-6
    site_covered_nodes = (
        np.bincount(edge_j[active_edge], minlength=n_sites)
        if np.any(active_edge)
        else np.zeros(n_sites, dtype=int)
    )
    node_new_served = np.zeros(n_fine, dtype=float)
    np.add.at(node_new_served, edge_i, flows)
    max_used_dist = float(np.max(edge_dist[active_edge])) if np.any(active_edge) else 0.0
    return _FineAllocation(
        total_new_served=float(np.sum(flows)),
        total_new_walk_weighted=float(np.sum(flows * edge_time)),
        site_served=site_served,
        site_covered_nodes=site_covered_nodes,
        node_new_served=node_new_served,
        max_edge_dist_m=max_used_dist,
    )


def _zero_waste_postpass(
    selected: list[tuple[int, str]],
    cand_x: np.ndarray,
    cand_y: np.ndarray,
    fine_x: np.ndarray,
    fine_y: np.ndarray,
    fine_u: np.ndarray,
    walk_radius_m: float,
    facility_mode: str,
    required_added_demand: float,
    *,
    fine_tree: cKDTree | None = None,
    aggressive: bool = True,
) -> tuple[list[tuple[int, str]], _FineAllocation]:
    """Prune zero-load sites and downsize under-utilized permanent sites to temporary."""
    current = list(selected)
    if not current:
        empty = _allocate_fine_grid(
            fine_x, fine_y, fine_u,
            np.empty(0), np.empty(0), np.empty(0), walk_radius_m, fine_tree=fine_tree,
        )
        return [], empty

    def _eval(sites: list[tuple[int, str]]) -> _FineAllocation:
        if not sites:
            return _allocate_fine_grid(
                fine_x, fine_y, fine_u,
                np.empty(0), np.empty(0), np.empty(0), walk_radius_m, fine_tree=fine_tree,
            )
        sx = np.array([cand_x[j] for j, _ in sites], dtype=float)
        sy = np.array([cand_y[j] for j, _ in sites], dtype=float)
        scap = np.array(
            [PERMANENT_UNIT_CAPACITY if t == "permanent" else TEMPORARY_UNIT_CAPACITY for _, t in sites],
            dtype=float,
        )
        return _allocate_fine_grid(fine_x, fine_y, fine_u, sx, sy, scap, walk_radius_m, fine_tree=fine_tree)

    alloc = _eval(current)

    # Pass 1: prune zero-load sites and direct-downsize permanent sites with load <= 1800.
    changed = False
    pruned: list[tuple[int, str]] = []
    for idx, (j, ftype) in enumerate(current):
        load = float(alloc.site_served[idx])
        if load <= 1e-6:
            changed = True
            continue
        if facility_mode == "hybrid" and ftype == "permanent" and load <= TEMPORARY_UNIT_CAPACITY + 1e-5:
            pruned.append((j, "temporary"))
            changed = True
        else:
            pruned.append((j, ftype))
    if changed:
        current = pruned
        alloc = _eval(current)

    if not aggressive:
        return current, alloc

    # Pass 2: if in hybrid mode on moderate grids and total served exceeds required_added_demand
    # with slack, try downsizing up to 2 lowest-load permanent sites while still hitting target.
    if facility_mode == "hybrid" and len(fine_u) <= 12000 and current and alloc.total_new_served > required_added_demand + 200.0:
        for _ in range(min(2, len(current))):
            perm_indices = [
                (float(alloc.site_served[i]), i)
                for i, (_, ftype) in enumerate(current)
                if ftype == "permanent" and float(alloc.site_served[i]) < PERMANENT_UNIT_CAPACITY * 0.72
            ]
            if not perm_indices:
                break
            perm_indices.sort()
            _, cand_pos = perm_indices[0]
            trial = list(current)
            trial[cand_pos] = (trial[cand_pos][0], "temporary")
            trial_alloc = _eval(trial)
            if trial_alloc.total_new_served + 1e-4 >= required_added_demand:
                current = trial
                alloc = trial_alloc
            else:
                break

    # Pass 3: prune redundant low-load sites when fine-grid allocation overshoots required target.
    if current and alloc.total_new_served > required_added_demand + 120.0:
        if len(fine_u) > 12000:
            # Fast single-batch tail prune for large districts (1 LP evaluation).
            slack = alloc.total_new_served - required_added_demand
            order = sorted(range(len(current)), key=lambda i: float(alloc.site_served[i]))
            drop_set: set[int] = set()
            acc = 0.0
            for idx in order:
                load = float(alloc.site_served[idx])
                cap = PERMANENT_UNIT_CAPACITY if current[idx][1] == "permanent" else TEMPORARY_UNIT_CAPACITY
                if load >= cap * 0.65:
                    continue
                if acc + load <= slack * 0.85:
                    drop_set.add(idx)
                    acc += load
            if drop_set:
                trial = [row for i, row in enumerate(current) if i not in drop_set]
                trial_alloc = _eval(trial)
                if trial_alloc.total_new_served + 1e-4 >= required_added_demand:
                    current = trial
                    alloc = trial_alloc
        else:
            for _ in range(min(2, len(current))):
                order = sorted(range(len(current)), key=lambda i: float(alloc.site_served[i]))
                dropped = False
                for idx in order[:2]:
                    cap = PERMANENT_UNIT_CAPACITY if current[idx][1] == "permanent" else TEMPORARY_UNIT_CAPACITY
                    if float(alloc.site_served[idx]) >= cap * 0.55:
                        continue
                    trial = current[:idx] + current[idx + 1:]
                    trial_alloc = _eval(trial)
                    if trial_alloc.total_new_served + 1e-4 >= required_added_demand:
                        current = trial
                        alloc = trial_alloc
                        dropped = True
                        break
                if not dropped:
                    break

    return current, alloc


def _build_proposed_site_records(
    selected: list[tuple[int, str]],
    alloc: _FineAllocation,
    cand_x: np.ndarray,
    cand_y: np.ndarray,
    spatial: RegionSpatialData,
    walk_radius_m: float,
) -> list[dict[str, Any]]:
    """Build ordered proposed site payloads with clean Chinese neighborhood names."""
    if not selected:
        return []
    shelter_tree = (
        cKDTree(np.column_stack([spatial.shelter_x, spatial.shelter_y]))
        if len(spatial.shelter_x) > 0
        else None
    )

    order = sorted(
        range(len(selected)),
        key=lambda i: (
            -float(alloc.site_served[i]),
            0 if selected[i][1] == "permanent" else 1,
            selected[i][0],
        ),
    )

    perm_seq = 0
    temp_seq = 0
    records: list[dict[str, Any]] = []
    for idx in order:
        j, ftype = selected[idx]
        served = float(alloc.site_served[idx])
        if served <= 1e-6:
            continue
        x_val, y_val = float(cand_x[j]), float(cand_y[j])
        lon, lat = _xy_to_lonlat(x_val, y_val, spatial.lon0, spatial.lat0, spatial.cos_lat)

        if shelter_tree is not None:
            dist_s, near_s = shelter_tree.query([x_val, y_val], k=1)
            if float(dist_s) <= 1350.0:
                nearest_community = spatial.shelter_locality[int(near_s)]
            else:
                nearest_community = _compass_label(x_val, y_val, spatial.region_label_zh)
        else:
            nearest_community = _compass_label(x_val, y_val, spatial.region_label_zh)

        if ftype == "permanent":
            perm_seq += 1
            site_id = f"GF_PERM_{perm_seq:02d}"
            name = f"{nearest_community}·拟建永久所{perm_seq:02d}"
            cap = PERMANENT_UNIT_CAPACITY
            cost = PERMANENT_UNIT_COST
        else:
            temp_seq += 1
            site_id = f"GF_TEMP_{temp_seq:02d}"
            name = f"{nearest_community}·拟建临时所{temp_seq:02d}"
            cap = TEMPORARY_UNIT_CAPACITY
            cost = TEMPORARY_UNIT_COST

        records.append({
            "site_id": site_id,
            "name": name,
            "facility_type": ftype,
            "lon": round(lon, 6),
            "lat": round(lat, 6),
            "capacity_persons": float(cap),
            "served_persons": round(served, 2),
            "utilization": round(min(1.0, served / cap), 4),
            "cost_units": float(cost),
            "covered_nodes": int(alloc.site_covered_nodes[idx]),
            "catchment_radius_m": round(walk_radius_m, 1),
            "nearest_community": nearest_community,
        })
    return records


def _verify_greenfield(
    *,
    data: PlanningInput,
    scenario: PlanningScenario,
    spatial: RegionSpatialData,
    baseline_served: float,
    total_demand: float,
    fine_indices: np.ndarray,
    fine_u: np.ndarray,
    alloc: _FineAllocation,
    proposed_sites: list[dict[str, Any]],
    facility_mode: str,
    walk_radius_m: float,
    budget_units: float | None,
    max_new_sites: int | None,
    existing_active_count: int,
) -> dict[str, Any]:
    """Independent hard verifier for greenfield siting results."""
    checks: list[dict[str, Any]] = []
    tol = 1e-4

    existing_served = float(baseline_served)
    new_served = float(alloc.total_new_served)
    final_served = existing_served + new_served
    sum_site_served = float(np.sum(alloc.site_served))

    conservation_ok = (
        abs(new_served - sum_site_served) <= tol
        and final_served <= total_demand + tol
        and new_served >= -tol
    )
    checks.append({
        "check_id": "GF_DEMAND_CONSERVATION",
        "object_id": scenario.scenario_id,
        "passed": conservation_ok,
        "observed": {"existing_served": round(existing_served, 4), "new_served": round(new_served, 4), "final_served": round(final_served, 4)},
        "limit": round(total_demand, 4),
        "tolerance": tol,
        "evidence_ref": "greenfield.conservation",
        "message": "Existing + new served demand matches total allocation and stays within total regional demand.",
    })

    max_node_excess = float(np.max(alloc.node_new_served - fine_u)) if len(fine_u) else 0.0
    min_node_alloc = float(np.min(alloc.node_new_served)) if len(fine_u) else 0.0
    all_snap_ok = bool(np.all(spatial.snap_ok[fine_indices])) if len(fine_indices) else True
    node_bound_ok = max_node_excess <= tol and min_node_alloc >= -tol and all_snap_ok
    checks.append({
        "check_id": "GF_SNAP_AND_NODE_BOUNDS",
        "object_id": scenario.scenario_id,
        "passed": node_bound_ok,
        "observed": {"max_node_excess": round(max_node_excess, 6), "all_snap_ok": all_snap_ok},
        "limit": 0.0,
        "tolerance": tol,
        "evidence_ref": "greenfield.fine_allocation",
        "message": "All fine-grid allocations respect residual node demand and road snap_ok admission.",
    })

    max_cap_excess = 0.0
    for site in proposed_sites:
        cap = float(site["capacity_persons"])
        expected_cap = PERMANENT_UNIT_CAPACITY if site["facility_type"] == "permanent" else TEMPORARY_UNIT_CAPACITY
        if abs(cap - expected_cap) > tol:
            max_cap_excess = max(max_cap_excess, abs(cap - expected_cap))
        max_cap_excess = max(max_cap_excess, float(site["served_persons"]) - cap)
    cap_ok = max_cap_excess <= 0.05 and all(
        0.0 <= float(site["served_persons"]) <= float(site["capacity_persons"]) + 0.02
        for site in proposed_sites
    )
    checks.append({
        "check_id": "GF_SITE_CAPACITY_BOUND",
        "object_id": scenario.scenario_id,
        "passed": bool(cap_ok),
        "observed": round(max_cap_excess, 4),
        "limit": 0.0,
        "tolerance": 0.05,
        "evidence_ref": "greenfield.proposed_sites",
        "message": "Every proposed virtual shelter respects its temporary/permanent capacity ceiling.",
    })

    walk_ok = alloc.max_edge_dist_m <= walk_radius_m + 1e-3
    checks.append({
        "check_id": "GF_WALK_CATCHMENT_BOUND",
        "object_id": scenario.scenario_id,
        "passed": walk_ok,
        "observed": round(alloc.max_edge_dist_m, 2),
        "limit": round(walk_radius_m, 2),
        "tolerance": 1e-3,
        "evidence_ref": "greenfield.catchment",
        "message": "All assigned fine demand nodes lie within the Module A equivalent walking catchment radius.",
    })

    perm_cnt = sum(1 for s in proposed_sites if s["facility_type"] == "permanent")
    temp_cnt = sum(1 for s in proposed_sites if s["facility_type"] == "temporary")
    mode_ok = (
        (facility_mode == "hybrid")
        or (facility_mode == "temporary" and perm_cnt == 0)
        or (facility_mode == "permanent" and temp_cnt == 0)
    )
    ids_unique = len({s["site_id"] for s in proposed_sites}) == len(proposed_sites)
    coords_valid = all(
        -180.0 <= float(s["lon"]) <= 180.0 and -90.0 <= float(s["lat"]) <= 90.0
        for s in proposed_sites
    )
    checks.append({
        "check_id": "GF_FACILITY_MODE_AND_GEO",
        "object_id": scenario.scenario_id,
        "passed": bool(mode_ok and ids_unique and coords_valid),
        "observed": {"facility_mode": facility_mode, "permanent": perm_cnt, "temporary": temp_cnt},
        "limit": facility_mode,
        "tolerance": None,
        "evidence_ref": "greenfield.proposed_sites",
        "message": "Proposed sites conform to facility_mode policy, unique IDs, and WGS84 coordinates.",
    })

    total_cost = perm_cnt * PERMANENT_UNIT_COST + temp_cnt * TEMPORARY_UNIT_COST
    reported_cost = sum(float(s["cost_units"]) for s in proposed_sites)
    budget_ok = budget_units is None or total_cost <= float(budget_units) + 1e-6
    sites_ok = max_new_sites is None or len(proposed_sites) <= int(max_new_sites)
    cost_ok = abs(total_cost - reported_cost) <= 1e-6 and budget_ok and sites_ok
    checks.append({
        "check_id": "GF_COST_AND_LIMITS",
        "object_id": scenario.scenario_id,
        "passed": cost_ok,
        "observed": {"total_cost_units": total_cost, "total_new_sites": len(proposed_sites)},
        "limit": {"budget_units": budget_units, "max_new_sites": max_new_sites},
        "tolerance": 1e-6,
        "evidence_ref": "greenfield.cost",
        "message": "Total cost equals 5*permanent + 2*temporary and obeys optional budget/site caps.",
    })

    disabled_set = set(scenario.disabled_shelter_ids)
    expected_active_count = sum(
        1 for s in data.shelters if s.active and s.shelter_id not in disabled_set
    )
    disabled_excl_ok = int(existing_active_count) == int(expected_active_count)
    if disabled_set or not disabled_excl_ok:
        checks.append({
            "check_id": "GF_DISABLED_SHELTER_EXCLUSION",
            "object_id": scenario.scenario_id,
            "passed": bool(disabled_excl_ok),
            "observed": {
                "existing_active_count": int(existing_active_count),
                "disabled_shelter_count": len(disabled_set),
            },
            "limit": int(expected_active_count),
            "tolerance": 0,
            "evidence_ref": "greenfield.disabled_shelters",
            "message": "Disabled shelters are excluded from existing_active_count and baseline capacity.",
        })

    all_passed = all(row["passed"] for row in checks)
    if not all_passed:
        status = "FAIL"
    elif data.data_status == "VERIFIED" and scenario.analysis_mode == "verified":
        status = "PASS_VERIFIED"
    else:
        status = "PASS_DEMO"

    return {
        "verification_status": status,
        "verified_for_demo": all_passed,
        "verified_for_real_planning": status == "PASS_VERIFIED",
        "checks": checks,
    }


def _parse_greenfield_params(parameters: dict[str, Any]) -> tuple[float, str, int | None, float | None]:
    raw_target = parameters.get("target_coverage_ratio", 0.90)
    try:
        target = float(raw_target)
    except (TypeError, ValueError) as exc:
        raise ScenarioError("target_coverage_ratio must be a number in [0.50, 1.0].") from exc
    if not math.isfinite(target) or not (0.50 - 1e-9 <= target <= 1.0 + 1e-9):
        raise ScenarioError(
            "target_coverage_ratio must be in [0.50, 1.0].",
            details={"field": "target_coverage_ratio", "value": raw_target},
        )
    target = min(1.0, max(0.50, target))

    facility_mode = str(parameters.get("facility_mode") or "hybrid").strip().lower()
    if facility_mode not in FACILITY_MODES:
        raise ScenarioError(
            "facility_mode must be one of hybrid, temporary, permanent.",
            details={"field": "facility_mode", "value": facility_mode},
        )

    max_new_sites_raw = parameters.get("max_new_sites")
    max_new_sites: int | None = None
    if max_new_sites_raw is not None:
        if isinstance(max_new_sites_raw, bool):
            raise ScenarioError("max_new_sites must be a positive integer.")
        try:
            max_new_sites = int(max_new_sites_raw)
        except (TypeError, ValueError) as exc:
            raise ScenarioError("max_new_sites must be a positive integer.") from exc
        if max_new_sites < 1 or max_new_sites > 500 or float(max_new_sites_raw) != float(max_new_sites):
            raise ScenarioError("max_new_sites must be an integer in [1, 500].")

    budget_raw = parameters.get("budget_units")
    budget_units: float | None = None
    if budget_raw is not None:
        if isinstance(budget_raw, bool):
            raise ScenarioError("budget_units must be a finite number >= 0.")
        try:
            budget_units = float(budget_raw)
        except (TypeError, ValueError) as exc:
            raise ScenarioError("budget_units must be a finite number >= 0.") from exc
        if not math.isfinite(budget_units) or budget_units < 0.0:
            raise ScenarioError("budget_units must be a finite number >= 0.")

    return target, facility_mode, max_new_sites, budget_units


def solve_greenfield_plan(
    data: PlanningInput,
    scenario: PlanningScenario,
    baseline_result: AssignmentResult,
    parameters: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Execute G01 (clustering) -> G02 (siting MILP + fine alloc) -> G03 (Pareto + all-perm)."""
    target_ratio, facility_mode, max_new_sites, budget_units = _parse_greenfield_params(parameters or {})
    walk_radius_m = effective_walk_catchment_m(scenario.max_walk_time_min)

    # ------------------------------------------------------------------ #
    # G01: Spatial load, baseline residual extraction, micro-clustering & candidates
    # ------------------------------------------------------------------ #
    g01_tick = time.perf_counter()
    spatial = load_region_spatial(data)

    total_demand = float(baseline_result.total_demand)
    baseline_served = float(baseline_result.served_demand)
    baseline_ratio = (baseline_served / total_demand) if total_demand > NUMERIC_TOLERANCE else 0.0

    disabled_set = set(scenario.disabled_shelter_ids)
    active_mask = np.array(
        [bool(s.active and s.shelter_id not in disabled_set) for s in data.shelters],
        dtype=bool,
    )
    existing_active_count = int(np.sum(active_mask))
    existing_total_capacity = float(
        sum(float(s.capacity_persons) for s, act in zip(data.shelters, active_mask) if act)
    )
    active_sx = spatial.shelter_x[active_mask]
    active_sy = spatial.shelter_y[active_mask]

    node_demand = spatial.demand_pop * float(scenario.population_demand_ratio)
    residual_all = np.zeros(len(data.demands), dtype=float)
    for row in baseline_result.deficits:
        did = str(row.get("demand_id") or "")
        idx = spatial.demand_index.get(did)
        if idx is not None:
            residual_all[idx] = max(0.0, float(row.get("unserved_persons") or 0.0))

    base_served_per_node = np.maximum(0.0, node_demand - residual_all)
    reachable_demand_mask = spatial.snap_ok | (base_served_per_node > 1e-6)
    max_reachable_ratio = (
        float(np.sum(node_demand[reachable_demand_mask])) / total_demand
        if total_demand > NUMERIC_TOLERANCE
        else 0.0
    )
    max_reachable_ratio = min(1.0, max(baseline_ratio, max_reachable_ratio))

    fine_mask = spatial.snap_ok & (residual_all > 1e-6)
    fine_indices = np.flatnonzero(fine_mask)
    fine_x = spatial.demand_x[fine_indices]
    fine_y = spatial.demand_y[fine_indices]
    fine_u = residual_all[fine_indices]
    fine_tree = cKDTree(np.column_stack([fine_x, fine_y])) if len(fine_u) > 0 else None

    target_clusters = 190 if len(data.demands) <= 12000 else 270
    c_x, c_y, c_u, fine_cluster = _cluster_residual_demand(
        fine_x, fine_y, fine_u, walk_radius_m, target_clusters=target_clusters,
    )
    cand_x, cand_y = _generate_candidates(
        c_x, c_y, c_u, active_sx, active_sy, walk_radius_m, facility_mode,
        n_fine_residual=len(fine_u),
    )
    graph = _build_cluster_candidate_graph(
        fine_x, fine_y, fine_u, fine_cluster, c_u, cand_x, cand_y, walk_radius_m,
    )
    g01_ms = round((time.perf_counter() - g01_tick) * 1000, 3)

    # ------------------------------------------------------------------ #
    # G02: Hybrid / Temporary / Permanent MILP + Zero-Waste Post-Pass + Fine Allocation
    # ------------------------------------------------------------------ #
    g02_tick = time.perf_counter()
    reachable_cap_ratio = max(baseline_ratio, max_reachable_ratio - 0.002)
    effective_target_ratio = min(target_ratio, reachable_cap_ratio)
    required_added_demand = max(0.0, effective_target_ratio * total_demand - baseline_served)

    milp_added_target = min(graph.max_coverable_demand, required_added_demand * 1.003)
    selected_raw, solver_status, optimality_proven = _solve_cluster_milp(
        graph,
        milp_added_target,
        facility_mode,
        budget_units=budget_units,
        max_new_sites=max_new_sites,
        time_limit_s=0.55,
        mip_rel_gap=0.015,
    )
    selected_final, alloc = _zero_waste_postpass(
        selected_raw,
        cand_x,
        cand_y,
        fine_x,
        fine_y,
        fine_u,
        walk_radius_m,
        facility_mode,
        required_added_demand,
        fine_tree=fine_tree,
        aggressive=True,
    )

    # Small cluster->fine top-up pass (up to 3 sites) if fine-grid fell slightly short of target.
    if (
        required_added_demand > 1e-3
        and alloc.total_new_served + 5.0 < required_added_demand
        and alloc.total_new_served < graph.max_coverable_demand - 20.0
        and fine_tree is not None
    ):
        for _ in range(3):
            if max_new_sites is not None and len(selected_final) >= max_new_sites:
                break
            spent = _selection_cost(selected_final)
            remaining_gap = max(0.0, required_added_demand - alloc.total_new_served)
            add_type = (
                "permanent"
                if (facility_mode == "permanent" or (facility_mode == "hybrid" and remaining_gap > 2600.0))
                else "temporary"
            )
            add_cost = PERMANENT_UNIT_COST if add_type == "permanent" else TEMPORARY_UNIT_COST
            if budget_units is not None and spent + add_cost > budget_units + 1e-9:
                if facility_mode == "hybrid" and add_type == "permanent" and spent + TEMPORARY_UNIT_COST <= budget_units + 1e-9:
                    add_type = "temporary"
                else:
                    break
            rem_fine_u = np.maximum(0.0, fine_u - alloc.node_new_served)
            if float(np.sum(rem_fine_u)) <= 1e-3:
                break
            used_j = {j for j, _ in selected_final}
            best_j = -1
            best_gain = 1e-3
            for j in range(len(cand_x)):
                if j in used_j:
                    continue
                nbrs = fine_tree.query_ball_point([cand_x[j], cand_y[j]], r=walk_radius_m)
                if not nbrs:
                    continue
                gain = float(np.sum(rem_fine_u[nbrs]))
                if gain > best_gain:
                    best_gain = gain
                    best_j = j
            if best_j < 0:
                break
            trial = [*selected_final, (best_j, add_type)]
            sx = np.array([cand_x[j] for j, _ in trial], dtype=float)
            sy = np.array([cand_y[j] for j, _ in trial], dtype=float)
            scap = np.array(
                [PERMANENT_UNIT_CAPACITY if t == "permanent" else TEMPORARY_UNIT_CAPACITY for _, t in trial],
                dtype=float,
            )
            trial_alloc = _allocate_fine_grid(
                fine_x, fine_y, fine_u, sx, sy, scap, walk_radius_m, fine_tree=fine_tree,
            )
            if trial_alloc.total_new_served > alloc.total_new_served + 1e-3:
                selected_final = trial
                alloc = trial_alloc
                if solver_status == "OPTIMAL":
                    solver_status = "FEASIBLE"
                    optimality_proven = False
            else:
                break
            if alloc.total_new_served + 5.0 >= required_added_demand:
                break
        selected_final, alloc = _zero_waste_postpass(
            selected_final, cand_x, cand_y, fine_x, fine_y, fine_u,
            walk_radius_m, facility_mode, required_added_demand,
            fine_tree=fine_tree, aggressive=False,
        )

    proposed_sites = _build_proposed_site_records(
        selected_final, alloc, cand_x, cand_y, spatial, walk_radius_m,
    )
    g02_ms = round((time.perf_counter() - g02_tick) * 1000, 3)

    new_served = float(alloc.total_new_served)
    final_served = baseline_served + new_served
    final_ratio = (final_served / total_demand) if total_demand > NUMERIC_TOLERANCE else 0.0
    permanent_count = sum(1 for s in proposed_sites if s["facility_type"] == "permanent")
    temporary_count = sum(1 for s in proposed_sites if s["facility_type"] == "temporary")
    total_new_sites = permanent_count + temporary_count
    new_total_capacity = permanent_count * PERMANENT_UNIT_CAPACITY + temporary_count * TEMPORARY_UNIT_CAPACITY
    new_cap_util = (new_served / new_total_capacity) if new_total_capacity > 1e-9 else 0.0
    total_cost_units = permanent_count * PERMANENT_UNIT_COST + temporary_count * TEMPORARY_UNIT_COST

    base_walk = baseline_result.weighted_walk_time_min
    if final_served > NUMERIC_TOLERANCE:
        base_weighted = (float(base_walk) * baseline_served) if base_walk is not None else 0.0
        weighted_walk_time_min: float | None = round(
            (base_weighted + alloc.total_new_walk_weighted) / final_served, 4
        )
    else:
        weighted_walk_time_min = None

    achieved_target = bool(
        final_ratio + 5e-4 >= effective_target_ratio
        and target_ratio <= max_reachable_ratio + 1e-4
    )

    # ------------------------------------------------------------------ #
    # G03: All-Permanent baseline comparison + Pareto marginal frontier
    # ------------------------------------------------------------------ #
    g03_tick = time.perf_counter()
    if facility_mode == "permanent" or total_new_sites == 0:
        all_permanent_cost_units = float(total_cost_units)
    else:
        # Fair comparison: what would permanent-only cost to reach the same achieved coverage?
        perm_target_added = max(0.0, min(new_served, required_added_demand if achieved_target else new_served))
        if graph.n_candidates <= 150:
            perm_sel, _, _ = _solve_cluster_milp(
                graph,
                perm_target_added,
                "permanent",
                budget_units=None,
                max_new_sites=None,
                time_limit_s=0.14,
                mip_rel_gap=0.025,
            )
            perm_served_est = perm_target_added
        else:
            perm_sel, perm_served_est = _greedy_siting_constructive(
                graph, perm_target_added, "permanent", None, None,
            )
        all_permanent_cost_units = float(len(perm_sel) * PERMANENT_UNIT_COST)
        if perm_served_est + 50.0 < perm_target_added:
            extra_sites = int(math.ceil((perm_target_added - perm_served_est) / PERMANENT_UNIT_CAPACITY))
            all_permanent_cost_units += extra_sites * PERMANENT_UNIT_COST
        if facility_mode == "hybrid" and all_permanent_cost_units < total_cost_units:
            all_permanent_cost_units = float(total_cost_units)

    cost_saved_units = round(all_permanent_cost_units - total_cost_units, 4)
    cost_saved_ratio = (
        round(cost_saved_units / all_permanent_cost_units, 6)
        if all_permanent_cost_units > 1e-9
        else 0.0
    )

    pareto_curve: list[dict[str, Any]] = [{
        "target_ratio": round(baseline_ratio, 4),
        "coverage_ratio": round(baseline_ratio, 6),
        "served_demand": round(baseline_served, 2),
        "cost_units": 0.0,
        "new_sites": 0,
        "permanent_count": 0,
        "temporary_count": 0,
    }]
    raw_targets = sorted(set(PARETO_DEFAULT_TARGETS) | {round(target_ratio, 4)})
    unconstrained_primary = (budget_units is None and max_new_sites is None)
    for t_ratio in raw_targets:
        if t_ratio <= baseline_ratio + 1e-4:
            continue
        if unconstrained_primary and abs(t_ratio - target_ratio) <= 1e-4:
            pareto_curve.append({
                "target_ratio": round(t_ratio, 4),
                "coverage_ratio": round(final_ratio, 6),
                "served_demand": round(final_served, 2),
                "cost_units": float(total_cost_units),
                "new_sites": total_new_sites,
                "permanent_count": permanent_count,
                "temporary_count": temporary_count,
            })
            continue
        capped_t = min(t_ratio, reachable_cap_ratio)
        add_need = max(0.0, capped_t * total_demand - baseline_served)
        if add_need <= 1e-3:
            continue
        p_sel, p_added = _greedy_siting_constructive(
            graph,
            min(graph.max_coverable_demand, add_need),
            facility_mode,
            None,
            None,
        )
        if graph.n_candidates <= 135:
            p_milp, _, _ = _solve_cluster_milp(
                graph,
                min(graph.max_coverable_demand, add_need),
                facility_mode,
                budget_units=None,
                max_new_sites=None,
                time_limit_s=0.09,
                mip_rel_gap=0.03,
            )
            if p_milp and _selection_cost(p_milp) <= _selection_cost(p_sel):
                p_sel = p_milp
                p_added = min(graph.max_coverable_demand, add_need)
        p_perm = sum(1 for _, t in p_sel if t == "permanent")
        p_temp = sum(1 for _, t in p_sel if t == "temporary")
        p_cost = float(p_perm * PERMANENT_UNIT_COST + p_temp * TEMPORARY_UNIT_COST)
        p_served = baseline_served + float(p_added)
        p_cov = (p_served / total_demand) if total_demand > NUMERIC_TOLERANCE else 0.0
        pareto_curve.append({
            "target_ratio": round(t_ratio, 4),
            "coverage_ratio": round(p_cov, 6),
            "served_demand": round(p_served, 2),
            "cost_units": p_cost,
            "new_sites": p_perm + p_temp,
            "permanent_count": p_perm,
            "temporary_count": p_temp,
        })

    pareto_curve.sort(key=lambda row: (row["target_ratio"], row["cost_units"]))
    g03_ms = round((time.perf_counter() - g03_tick) * 1000, 3)

    certificate = _verify_greenfield(
        data=data,
        scenario=scenario,
        spatial=spatial,
        baseline_served=baseline_served,
        total_demand=total_demand,
        fine_indices=fine_indices,
        fine_u=fine_u,
        alloc=alloc,
        proposed_sites=proposed_sites,
        facility_mode=facility_mode,
        walk_radius_m=walk_radius_m,
        budget_units=budget_units,
        max_new_sites=max_new_sites,
        existing_active_count=existing_active_count,
    )

    greenfield_payload: dict[str, Any] = {
        "facility_mode": facility_mode,
        "target_coverage_ratio": round(target_ratio, 4),
        "achieved_target": achieved_target,
        "max_reachable_coverage_ratio": round(max_reachable_ratio, 6),
        "baseline_served_demand": round(baseline_served, 2),
        "final_served_demand": round(final_served, 2),
        "added_served_demand": round(new_served, 2),
        "total_demand": round(total_demand, 2),
        "baseline_coverage_ratio": round(baseline_ratio, 6),
        "final_coverage_ratio": round(final_ratio, 6),
        "weighted_walk_time_min": weighted_walk_time_min,
        "walk_catchment_m": round(walk_radius_m, 1),
        "existing_active_count": existing_active_count,
        "existing_served_demand": round(baseline_served, 2),
        "existing_total_capacity": round(existing_total_capacity, 2),
        "disabled_shelter_ids": list(scenario.disabled_shelter_ids),
        "disabled_shelter_count": len(set(scenario.disabled_shelter_ids)),
        "total_new_sites": total_new_sites,
        "permanent_count": permanent_count,
        "temporary_count": temporary_count,
        "permanent_unit_capacity": PERMANENT_UNIT_CAPACITY,
        "temporary_unit_capacity": TEMPORARY_UNIT_CAPACITY,
        "permanent_unit_cost": PERMANENT_UNIT_COST,
        "temporary_unit_cost": TEMPORARY_UNIT_COST,
        "new_total_capacity": round(new_total_capacity, 2),
        "new_served_demand": round(new_served, 2),
        "new_capacity_utilization": round(new_cap_util, 4),
        "total_cost_units": float(total_cost_units),
        "all_permanent_cost_units": float(all_permanent_cost_units),
        "cost_saved_units": float(cost_saved_units),
        "cost_saved_ratio": float(cost_saved_ratio),
        "budget_units": budget_units,
        "max_new_sites": max_new_sites,
        "solver_status": solver_status,
        "optimality_proven": optimality_proven,
        "proposed_sites": proposed_sites,
        "pareto_curve": pareto_curve,
    }

    return {
        "greenfield": greenfield_payload,
        "certificate": certificate,
        "timings_ms": {"G01": g01_ms, "G02": g02_ms, "G03": g03_ms},
        "diagnostics": {
            "residual_snap_ok_nodes": int(len(fine_indices)),
            "micro_clusters": int(graph.n_clusters),
            "candidate_sites": int(graph.n_candidates),
            "cluster_candidate_edges": int(len(graph.edge_avail)),
            "max_coverable_residual_demand": round(graph.max_coverable_demand, 2),
        },
    }


def augment_input_with_greenfield(
    data: PlanningInput,
    proposed_sites: list[dict[str, Any]],
    *,
    max_walk_time_min: float = 30.0,
) -> PlanningInput:
    """Return a validated PlanningInput augmented with virtual greenfield shelters & OD edges."""
    existing_ids = {s.shelter_id for s in data.shelters}
    seen_new: set[str] = set()
    new_shelters: list[Shelter] = []
    for site in proposed_sites:
        if not isinstance(site, dict):
            raise ScenarioError("Proposed greenfield site must be a JSON object.")
        site_id = str(site.get("site_id") or "").strip()
        if not site_id:
            raise ScenarioError("Proposed greenfield site is missing site_id.")
        if site_id in existing_ids or site_id in seen_new:
            raise ScenarioError(
                f"Proposed greenfield site_id '{site_id}' collides with an existing shelter.",
                details={"site_id": site_id},
            )
        seen_new.add(site_id)
        try:
            cap = float(site["capacity_persons"])
            lon = float(site["lon"])
            lat = float(site["lat"])
        except (KeyError, TypeError, ValueError) as exc:
            raise ScenarioError(
                f"Proposed greenfield site '{site_id}' has invalid capacity or coordinates.",
                details={"site_id": site_id},
            ) from exc
        if not (math.isfinite(cap) and cap >= 0.0 and math.isfinite(lon) and math.isfinite(lat)):
            raise ScenarioError(
                f"Proposed greenfield site '{site_id}' has non-finite capacity or coordinates.",
                details={"site_id": site_id},
            )
        new_shelters.append(
            Shelter(
                shelter_id=site_id,
                capacity_persons=cap,
                verified_status="demo_virtual",
                active=True,
            )
        )

    new_edges: list[ODEdge] = []
    if proposed_sites:
        spatial = load_region_spatial(data)
        walk_horizon = max(float(max_walk_time_min), 15.0)
        radius_m = effective_walk_catchment_m(walk_horizon) + 1e-3
        snap_indices = np.flatnonzero(spatial.snap_ok)
        if len(snap_indices) > 0:
            snap_coords = np.column_stack(
                [spatial.demand_x[snap_indices], spatial.demand_y[snap_indices]]
            )
            tree = cKDTree(snap_coords)
            for site in proposed_sites:
                site_id = str(site["site_id"]).strip()
                sx, sy = _lonlat_to_xy(
                    float(site["lon"]), float(site["lat"]),
                    spatial.lon0, spatial.lat0, spatial.cos_lat,
                )
                hit_positions = tree.query_ball_point([float(sx), float(sy)], r=radius_m)
                for pos in hit_positions:
                    idx = int(snap_indices[pos])
                    dx = float(spatial.demand_x[idx]) - float(sx)
                    dy = float(spatial.demand_y[idx]) - float(sy)
                    dist_m = math.hypot(dx, dy)
                    t_min = (dist_m * ROAD_DETOUR_FACTOR + ACCESS_SNAP_OVERHEAD_M) / WALK_SPEED_M_PER_MIN
                    if t_min <= walk_horizon + 1e-6:
                        new_edges.append(
                            ODEdge(
                                demand_id=spatial.demand_ids[idx],
                                shelter_id=site_id,
                                time_min=round(t_min, 6),
                                distance_m=round(dist_m, 3),
                                reachable=True,
                                reason="ok",
                            )
                        )

    return PlanningInput(
        region_id=data.region_id,
        data_version=data.data_version,
        data_status=data.data_status,
        demands=list(data.demands),
        shelters=[*data.shelters, *new_shelters],
        od_edges=[*data.od_edges, *new_edges],
        source_manifest_hash=data.source_manifest_hash,
        source_label=f"{data.source_label}+greenfield({len(proposed_sites)})",
    )


def load_greenfield_sites_for_augmentation(
    base_greenfield_result_id: str,
    data: PlanningInput,
    analysis_mode: str,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Load and validate a stored greenfield_plan result for downstream augmentation."""
    if analysis_mode == "verified":
        raise ScenarioError(
            "Verified planning cannot run on top of a hypothetical greenfield blueprint.",
            details={
                "error_code": "DATA_NOT_VERIFIED",
                "base_greenfield_result_id": base_greenfield_result_id,
            },
        )
    doc = JsonResultStore("outputs/module_b/runs").get(base_greenfield_result_id)
    if doc is None:
        raise ScenarioError(
            "Base greenfield result ID was not found.",
            details={
                "error_code": "RESULT_NOT_FOUND",
                "result_id": base_greenfield_result_id,
            },
        )
    if doc.get("data_version") != data.data_version:
        raise ScenarioError(
            "Base greenfield result uses a different data_version.",
            details={
                "error_code": "VERSION_MISMATCH",
                "expected": data.data_version,
                "received": doc.get("data_version"),
            },
        )
    if data.region_id is not None and doc.get("region_id") != data.region_id:
        raise ScenarioError(
            "Base greenfield result uses a different region_id.",
            details={
                "error_code": "REGION_MISMATCH",
                "expected": data.region_id,
                "received": doc.get("region_id"),
            },
        )
    gf_detail = (doc.get("result_detail") or {}).get("greenfield")
    if not isinstance(gf_detail, dict):
        raise ScenarioError(
            "Referenced result is not a greenfield_plan result.",
            details={
                "error_code": "INVALID_GREENFIELD_BASE",
                "result_id": base_greenfield_result_id,
            },
        )
    proposed_sites = [
        dict(row) for row in (gf_detail.get("proposed_sites") or []) if isinstance(row, dict)
    ]
    return proposed_sites, doc
